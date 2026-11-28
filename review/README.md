# Team feedback pilot

Open the mock CX preview, select **Leave feedback**, click an element, and save a
note. The feedback inbox shows the author, screen, preview revision, and
element anchor. Reviewers can select **Ready for AI** and see the harness's
proposal link when it is available.

## Start the pilot

Use Node 26. The local server uses SQLite and binds to loopback on port 4178.
The database lives at `.review-local/pilot.sqlite` by default. Set
`REVIEW_PORT` and `REVIEW_DB` to use another port or database.

```sh
node review/server/main.mjs
```

In another terminal, generate an invite for each person. Use the same database
and port as the server.

```sh
node review/server/main.mjs invite designer@example.test designer
node review/server/main.mjs invite reviewer@example.test reviewer
```

Each command prints a sign-in link valid for one use within 30 minutes. Share
it privately with the intended recipient. A newly issued link for the same
work email restores the same account in another browser.

The pilot remembers a browser profile for 365 days. When you return 30 or
more days after sign-in or the last renewal, the session renews for another
365 days. Sign-out revokes the session. The session cookie is scoped to the
feedback host. A shared DBS rollout would use the approved work identity
provider and audience.

The preview is at `http://127.0.0.1:4178/cx` and the inbox is at
`http://127.0.0.1:4178/__review/inbox`. The preview contains synthetic data.
Only signed-in pilot members can read or save comments. Authors can edit and
delete their own notes. Reviewers can queue feedback for AI.

## Harness handoff

Set a private random `REVIEW_HARNESS_TOKEN` of at least 32 characters in the
server and harness environments before starting the server. The harness sends
it as an `Authorization: Bearer …` header.

| Request | Payload and result |
| --- | --- |
| `GET /__review/api/harness/ready` | Returns `{comments}` with the note, author, project, page, screen, build revision, anchor, and `updatedAt`. |
| `POST /__review/api/harness/proposal` | Accepts `project`, `page`, `id`, `expectedUpdatedAt`, `summary`, and `previewUrl`. Returns the updated `{comment}`. |

Use the queued `updatedAt` as `expectedUpdatedAt`. If the note changes
while the harness is working, the server returns `409`. The harness should
open the referenced preview revision and verify the element before drafting a
change. A unique `data-review-id` is the strongest anchor. CSS and XPath are
also provided for lookup in the captured build. The browser capture sends the
user's note and anchor identifiers. It does not send screenshots, form values,
page text, or URL query parameters.

## Preview artifact

The pilot uses the same script-tag insertion function as the packaging command.
For a static review build, run the command with the clean application output
and a new output directory.

```sh
node review/preview/package.mjs --app app-dist review-dist cx-web BUILD_SHA
node review/preview/package.mjs check-clean app-dist
```

The command copies the built app, adds the widget to the copy's `index.html`,
and includes the widget bundle under `/__review/`. The release check rejects
the injected entry or the review asset directory. The review artifact is
ready for the preview's static server. Its origin must route
`/__review/api/` and the inbox pages to the authenticated review server,
or use an enrolled preview with a separate feedback origin. The widget uses
the active path to keep each screen's notes together. The local mock uses
one fixed page.

For an approved HTTPS preview behind an internal proxy, set `REVIEW_ORIGIN`
to the preview origin. Preserve that host header when proxying to the loopback
server. The server uses it for its invite URLs, cookie security, and browser
write checks.

For a review release on a deployed application, see the
[sandbox deployment guide](deploy/README.md). It covers the separate
application copy, container, and preview registry.

## Verification

```sh
node --test review/tests/*.test.mjs
python3 review/tests/pilot.py
sh chrome-extension/tests/run-all.sh
```

The pilot browser test uses Python Playwright with Chromium and WebKit
installed. It creates an isolated loopback server, temporary database, and
browser profiles. See the [Chrome extension test guide](../chrome-extension/tests/TESTING.md)
for its separate unpacked-browser gate.
