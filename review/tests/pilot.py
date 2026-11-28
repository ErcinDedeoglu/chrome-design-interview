"""Exercise the team's CX feedback workflow in isolated WebKit and Chromium."""

import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[2]
SERVER = ["node", "review/server/main.mjs"]
COMMENT = "Give the transfer action a more descriptive label."
COMMENTS_API = "/__review/api/comments?project=cx-mock&page=%2Fcx"


def request(url, *, origin=None, body=None, bearer=None):
    headers = {}
    if origin:
        headers["Origin"] = origin
    if body is not None:
        headers["Content-Type"] = "application/json"
    if bearer:
        headers["Authorization"] = "Bearer " + bearer
    request_data = None if body is None else json.dumps(body).encode()
    try:
        with urlopen(Request(url, data=request_data, headers=headers), timeout=2) as response:
            return response.status, json.load(response)
    except HTTPError as response:
        return response.code, json.load(response)


def invite(environment, email, role):
    result = subprocess.run(
        [*SERVER, "invite", email, role],
        cwd=ROOT, env=environment, check=True, capture_output=True, text=True, timeout=5,
    )
    return parse_qs(urlsplit(result.stdout.strip()).fragment)["invite"][0]


def start_server(environment, base, log):
    process = subprocess.Popen(SERVER, cwd=ROOT, env=environment, stdout=log, stderr=log)
    try:
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            code = process.poll()
            if code is not None:
                raise RuntimeError(f"Review server exited during startup ({code})")
            try:
                status, _ = request(base + "/__review/api/session")
                if status == 401:
                    return process
            except URLError:
                time.sleep(0.05)
        raise RuntimeError("Review server never became ready")
    except BaseException:
        stop_server(process)
        raise


def stop_server(process):
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def sign_in(page, base, token, return_to_preview=False):
    return_query = "?return=/cx" if return_to_preview else ""
    page.goto(base + f"/__review/inbox{return_query}#invite={token}")
    expect(page.get_by_role("button", name="Sign in", exact=True)).to_be_enabled()
    page.get_by_role("button", name="Sign in", exact=True).click()
    if return_to_preview:
        expect(page).to_have_url(base + "/cx")
    else:
        expect(page).to_have_url(base + "/__review/inbox")
    assert page.evaluate("async () => (await fetch('/__review/api/session')).ok")


def browser_request(page, endpoint, payload=None):
    return page.evaluate(
        """async ({endpoint, payload}) => {
            const options = payload === null ? {} : {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            };
            const response = await fetch(endpoint, options);
            return {status: response.status, data: await response.json()};
        }""",
        {"endpoint": endpoint, "payload": payload},
    )


def verify_route_boundary(page, base):
    launcher = page.get_by_role("button", name="Leave feedback", exact=True)
    if launcher.is_visible():
        launcher.click()
    page.locator("#accounts-heading").click()
    page.locator("#uxfb-editor-text").fill("Draft must stay on the approved screen.")

    requests = []

    def remember_review_request(request):
        if "/__review/api/comments?" in request.url:
            requests.append((request.method, request.url))

    page.on("request", remember_review_request)
    try:
        page.evaluate("""() => {
            const staleSave = document.querySelector('#uxfb-editor-save');
            history.pushState({}, '', '/not-approved');
            staleSave.click();
        }""")
        expect(page.locator("#uxfb-editor")).to_have_count(0)
        expect(page.locator("#uxfb-existing")).to_have_count(0)
        expect(page.locator(".uxfb-badge")).to_have_count(0)
        expect(page.locator(".uxfb-row-text")).to_have_count(0)
        expect(page.locator("#uxfb-sidebar")).to_be_hidden()
        expect(launcher).to_be_hidden()
        page.locator("#transfer-action").click()
        expect(page).to_have_url(base + "/not-approved#transfer-panel")
        assert not requests, "the widget made a comments request outside its approved page"

        page.evaluate("history.replaceState({}, '', '/cx?preview-tab=activity')")
        expect(launcher).to_be_visible()
        expect(page.locator(".uxfb-badge").first).to_have_text("1")
        assert requests and all(
            method == "GET" and url == base + COMMENTS_API for method, url in requests
        )
    finally:
        page.remove_listener("request", remember_review_request)


def verify_approved_page_bootstrap(page, base):
    outside_page = base + "/not-approved"

    def serve_ordinary_spa_entry(route):
        response = route.fetch(url=base + "/cx")
        html = response.text()
        if 'data-page="/cx"' not in html:
            html = html.replace('data-project="cx-mock"', 'data-page="/cx" data-project="cx-mock"', 1)
        route.fulfill(response=response, body=html)

    requests = []

    def remember_api_call(request):
        if "/__review/api/" in request.url:
            requests.append(request.url)

    page.route(outside_page, serve_ordinary_spa_entry)
    page.on("request", remember_api_call)
    try:
        page.goto(outside_page, wait_until="networkidle")
        expect(page.locator("#uxfb-web-launch")).to_have_count(0)
        expect(page.locator("#uxfb-sidebar")).to_have_count(0)
        assert not requests, "an unapproved entry page initialized the widget"

        page.evaluate("history.pushState({}, '', '/cx')")
        expect(page.get_by_role("button", name="Leave feedback", exact=True)).to_be_enabled()
        expect(page.locator(".uxfb-badge").first).to_have_text("1")
    finally:
        page.remove_listener("request", remember_api_call)
        page.unroute(outside_page, serve_ordinary_spa_entry)


def verify_cross_origin_preview(browser):
    central = "https://feedback.dbsdev.example.test"
    preview = "https://backoffice.dbsdev.example.test"
    prefix = "/ux-feedback-preview"
    legacy_page = prefix + "/payments/direct-debit"
    other_page = prefix + "/customers/Customer%2012"
    inbox = central + "/__review/inbox"
    central_host = urlsplit(central).netloc
    preview_host = urlsplit(preview).netloc
    page = browser.new_page()
    writes = []
    reads = []
    html = f"""<!doctype html><button id="pick" data-review-id="pick">Review target</button>
    <script src="/__review/widget.js" data-project="ex-review" data-screen="direct-debit"
      data-revision="preview-v1" data-page="{legacy_page}" data-preview-prefix="{prefix}"
      data-default-screen="ex-backoffice" data-api-origin="{central}" defer></script>"""
    inbox_html = (ROOT / "review/pages/inbox.html").read_text().replace(
        "__REVIEW_PROJECT__", "ex-review",
    ).replace("__REVIEW_PAGE__", legacy_page)
    files = {
        "/__review/widget.js": "review/widget/widget.js",
        "/__review/content.js": "chrome-extension/scripts/content.js",
        "/__review/content.css": "chrome-extension/styles/content.css",
        "/__review/inbox.js": "review/pages/inbox.js",
        "/__review/review.css": "review/pages/review.css",
    }
    cors = {
        "access-control-allow-origin": preview,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "content-type",
    }

    def authenticated(incoming):
        if browser.browser_type.name == "webkit":
            # WebKit does not expose Cookie in intercepted requests.
            return any(cookie["name"] == "uxfb_review_session" for cookie in page.context.cookies(central))
        return "uxfb_review_session=fixture" in (incoming.header_value("cookie") or "")

    def serve_fixture(route):
        incoming = route.request
        url = urlsplit(incoming.url)
        if url.path in files:
            content_type = "text/javascript" if url.path.endswith(".js") else "text/css"
            route.fulfill(body=(ROOT / files[url.path]).read_text(), content_type=content_type)
            return
        if url.netloc == central_host:
            if url.path == "/__review/inbox":
                route.fulfill(body=inbox_html, content_type="text/html")
            elif url.path == "/__review/api/previews":
                route.fulfill(json={"previews": [
                    {"origin": preview, "project": "ex-review", "page": legacy_page, "prefix": prefix},
                ]})
            elif incoming.method == "OPTIONS":
                route.fulfill(status=204, headers=cors)
            elif not authenticated(incoming):
                route.fulfill(status=401, headers=cors, json={"error": "Sign in"})
            elif url.path == "/__review/api/session":
                route.fulfill(headers=cors, json={"user": {"id": "test-user", "name": "Tester", "role": "designer"}})
            else:
                parameters = parse_qs(url.query)
                assert parameters["project"] == ["ex-review"]
                if incoming.method == "POST":
                    writes.append((parameters["page"][0], incoming.post_data_json["screen"]))
                elif "page" in parameters:
                    reads.append(parameters["page"][0])
                route.fulfill(headers=cors, json={"comments": []})
        elif url.netloc == preview_host:
            route.fulfill(body=html, content_type="text/html")
        else:
            route.abort()

    def add_note():
        page.get_by_role("button", name="Leave feedback", exact=True).click()
        page.locator("#pick").click()
        page.locator("#uxfb-editor-text").fill("Route-specific feedback")
        page.get_by_role("button", name="Save", exact=True).click()
        expect(page.locator("#uxfb-editor")).to_have_count(0)

    try:
        page.add_init_script(
            """window.feedbackCredentials = [];
            const requestFeedback = window.fetch;
            window.fetch = (url, options) => {
              if (new URL(url, location.href).origin !== location.origin) {
                window.feedbackCredentials.push(options.credentials);
              }
              return requestFeedback(url, options);
            };"""
        )
        page.route("https://**/*", serve_fixture)
        page.goto(preview + legacy_page)
        link = page.get_by_role("link", name="Sign in to leave feedback")
        expect(link).to_be_visible()
        page.evaluate("path => history.pushState({}, '', path)", other_page + "?tab=accounts")
        expect(link).to_have_attribute(
            "href", inbox + "?project=ex-review&return=https%3A%2F%2Fbackoffice.dbsdev.example.test"
            "%2Fux-feedback-preview%2Fcustomers%2FCustomer%252012",
        )
        page.context.add_cookies([{
            "name": "uxfb_review_session", "value": "fixture", "url": central,
            "sameSite": "Strict", "secure": True, "httpOnly": True,
        }])
        link.click()
        expect(page).to_have_url(preview + other_page)
        expect(page.get_by_role("button", name="Leave feedback", exact=True)).to_be_enabled()
        add_note()
        page.evaluate("path => history.pushState({}, '', path)", legacy_page)
        add_note()
        assert writes == [(other_page, "ex-backoffice"), (legacy_page, "direct-debit")]
        assert set(page.evaluate("window.feedbackCredentials")) == {"include"}

        launcher = page.get_by_role("button", name="Leave feedback", exact=True)
        page.evaluate("history.pushState({}, '', '/ux-feedback-preview-copy/customers')")
        expect(launcher).to_be_hidden()
        assert set(reads) == {legacy_page, other_page}
        page.goto(inbox + "?return=https://unauthorized.example.test/ux-feedback-preview/customers")
        expect(page.get_by_role("heading", name="No feedback yet")).to_be_visible()
        assert page.url.startswith(inbox)
    finally:
        page.close()


def run_browser_flow(playwright, environment, base, harness_token):
    webkit = playwright.webkit.launch()
    chromium = playwright.chromium.launch()
    designer = webkit.new_page()
    second_device = chromium.new_page()
    # Exercise browsers without the Navigation API as well as the native path.
    second_device.add_init_script(
        "Object.defineProperty(window, 'navigation', { value: undefined });"
    )
    reviewer = chromium.new_page()
    designer_token = invite(environment, "designer@example.test", "designer")
    try:
        designer.goto(base + "/cx", wait_until="networkidle")
        assert browser_request(designer, COMMENTS_API)["status"] == 401
        expect(designer.locator("#uxfb-editor")).to_have_count(0)
        assert request(
            base + "/__review/api/sign-in", origin="https://other.example.test",
            body={"token": designer_token},
        )[0] == 403
        sign_in(designer, base, designer_token, return_to_preview=True)
        replay_status, _ = request(
            base + "/__review/api/sign-in", origin=base, body={"token": designer_token},
        )
        assert replay_status >= 400, "an invite could be used twice"

        designer.evaluate("""() => {
            const target = document.querySelector('#transfer-action');
            target.setAttribute('data-draft-value', 'synthetic-private-attribute');
            target.textContent = 'synthetic-private-rendered-text';
            window.transferClicks = 0;
            target.addEventListener('click', () => window.transferClicks++);
        }""")
        designer.get_by_role("button", name="Leave feedback", exact=True).click()
        designer.locator("#transfer-action").click()
        expect(designer.locator("#uxfb-editor-text")).to_be_focused()
        designer.locator("#uxfb-editor-text").fill(COMMENT)
        with designer.expect_request(lambda request: (
            "/__review/api/comments?" in request.url and request.method == "POST"
        )) as saved_request:
            designer.get_by_role("button", name="Save", exact=True).click()
        expect(designer.locator("#uxfb-editor")).to_have_count(0)
        expect(designer.locator(".uxfb-badge").first).to_have_text("1")
        assert designer.evaluate("window.transferClicks") == 0
        request_text = saved_request.value.post_data
        assert "synthetic-private-" not in request_text
        wire_anchor = json.loads(request_text)["operation"]["comment"]["metadata"]
        assert set(wire_anchor) == {"id", "tagName", "reviewId", "selectorSteps", "xpathSteps"}
        assert wire_anchor["reviewId"] == "transfer-action" and wire_anchor["selectorSteps"] == []
        assert wire_anchor["xpathSteps"][-1]["tagName"] == "a"
        stored = browser_request(designer, COMMENTS_API)["data"]["comments"][0]
        assert stored["text"] == COMMENT
        assert stored["screen"] == "cx-home" and stored["revision"] == "mock-cx-v1"
        assert stored["metadata"]["reviewId"] == "transfer-action"
        assert set(stored["metadata"]) == {"id", "selector", "xpath", "tagName", "reviewId"}
        assert designer.evaluate(
            """selector => document.querySelector(selector) === document.querySelector('#transfer-action')""",
            stored["metadata"]["selector"],
        )
        print("PASS WebKit authored a comment on the exact clicked element with a minimized payload")
        verify_route_boundary(designer, base)

        sign_in(
            second_device, base, invite(environment, "designer@example.test", "designer"),
            return_to_preview=True,
        )
        expect(second_device.locator(".uxfb-badge").first).to_have_text("1")
        second_device.locator(".uxfb-badge").first.click()
        expect(second_device.locator("#uxfb-existing")).to_contain_text(COMMENT)
        restored = browser_request(second_device, COMMENTS_API)["data"]["comments"][0]
        assert restored["id"] == stored["id"] and restored["author"] == stored["author"]
        assert browser_request(second_device, "/__review/api/session")["data"]["user"]["id"] == stored["author"]["id"]
        print("PASS Chromium restored the same author and numbered thread after independent sign-in")
        verify_route_boundary(second_device, base)
        verify_approved_page_bootstrap(second_device, base)
        print("PASS SPA route scope blocked unapproved startup, requests and stale drafts, and restored the approved page")
        for browser in (chromium, webkit):
            verify_cross_origin_preview(browser)
        print("PASS both browsers shared one feedback identity across origins and kept preview routes separate")

        target = {"project": stored["project"], "page": stored["page"], "id": stored["id"]}
        denied = browser_request(second_device, "/__review/api/ready", target)
        assert denied["status"] == 403
        sign_in(reviewer, base, invite(environment, "reviewer@example.test", "reviewer"))
        assert browser_request(reviewer, COMMENTS_API, {
            "screen": stored["screen"],
            "revision": stored["revision"],
            "operation": {"kind": "edit", "id": stored["id"], "text": "Edit by another user"},
        })["status"] == 403
        expect(reviewer.get_by_text(COMMENT, exact=True)).to_be_visible()
        reviewer.get_by_role("button", name="Ready for AI", exact=True).click()
        expect(reviewer.get_by_text("Ready for AI", exact=True)).to_be_visible()
        harness_url = base + "/__review/api/harness/"
        status, _ = request(harness_url + "ready")
        assert status == 401, "the harness endpoint allowed an anonymous request"
        status, ready = request(harness_url + "ready", bearer=harness_token)
        assert status == 200 and len(ready["comments"]) == 1
        assert ready["comments"][0]["metadata"] == stored["metadata"]
        assert ready["comments"][0]["id"] == stored["id"]
        proposal_url = "https://preview.example.test/review/transfer-label"
        proposal = {
            **target,
            "expectedUpdatedAt": ready["comments"][0]["updatedAt"],
            "summary": "Drafted a clearer transfer label.",
            "previewUrl": proposal_url,
        }
        assert request(
            harness_url + "proposal", body={**proposal, "expectedUpdatedAt": stored["updatedAt"]},
            bearer=harness_token,
        )[0] == 409
        assert request(harness_url + "proposal", body=proposal, bearer=harness_token)[0] == 200
        reviewer.reload()
        expect(reviewer.get_by_role("link", name="Open proposed preview")).to_have_attribute("href", proposal_url)
        assert request(harness_url + "ready", bearer=harness_token)[1]["comments"] == []
        print("PASS reviewer queued the note, the harness rejected stale work, and the inbox showed the proposal")
        return stored["id"]
    finally:
        webkit.close()
        chromium.close()


def main():
    with socket.socket() as socket_for_port:
        socket_for_port.bind(("127.0.0.1", 0))
        port = socket_for_port.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    harness_token = secrets.token_urlsafe(48)
    with tempfile.TemporaryDirectory(prefix="uxfb-pilot-") as work:
        environment = {
            **os.environ, "REVIEW_PORT": str(port),
            "REVIEW_DB": str(Path(work) / "pilot.sqlite"),
            "REVIEW_HARNESS_TOKEN": harness_token,
        }
        with (Path(work) / "server.log").open("w+") as log:
            server = start_server(environment, base, log)
            try:
                with sync_playwright() as playwright:
                    stored_id = run_browser_flow(playwright, environment, base, harness_token)
                    stop_server(server)
                    server = start_server(environment, base, log)
                    browser = playwright.chromium.launch()
                    try:
                        page = browser.new_page()
                        sign_in(
                            page, base, invite(environment, "designer@example.test", "designer"),
                            return_to_preview=True,
                        )
                        expect(page.locator(".uxfb-badge").first).to_have_text("1")
                        comment = browser_request(page, COMMENTS_API)["data"]["comments"][0]
                        assert comment["id"] == stored_id and comment["reviewStatus"] == "proposed"
                    finally:
                        browser.close()
                    print("PASS SQLite retained the comment, author and proposal after a real server restart")
            finally:
                stop_server(server)


if __name__ == "__main__":
    main()
