/**
 * Browser acceptance checks against the genuinely loaded extension.
 *
 * This exists because the AC evidence cannot be produced by the headless suite:
 * AC-1..AC-6 are all browser observations, and running them revealed two bugs
 * the headless harness structurally could not catch.
 *
 * It launches Chrome for Testing (an unbranded build — branded Chrome 137+
 * ignores --load-extension), loads chrome-extension/ unpacked, and drives the
 * page's isolated world over raw CDP. The isolated world is where the real
 * chrome.storage / chrome.runtime live; the main world is only used to click
 * and read the shared DOM.
 *
 * Requires the global WebSocket (Node 22+). No dependencies.
 *
 * Usage: node chrome-extension/tests/browser-ac.js
 * Env:   CFT_BIN   path to the Chrome for Testing binary (auto-detected)
 *       CDP_PORT   debugging port (default 9334)
 */
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const http = require('http');
const { once } = require('events');

const PORT = Number(process.env.CDP_PORT || 9334);
const DEMO_PORT = Number(process.env.DEMO_PORT || 8741);
const EXT_DIR = path.join(__dirname, '..');
// The downloads directory is outside the workspace by default (macOS
// os.tmpdir() is a per-user private dir that other tooling may be denied
// access to). Set DOWNLOAD_DIR to place the artifact somewhere reachable.
const DOWNLOAD_PARENT = path.resolve(process.env.DOWNLOAD_DIR || os.tmpdir());
const DEMO_URL = `http://127.0.0.1:${DEMO_PORT}/index.html`;
const HOSTED_URL = `http://uxfb-demo.test:${DEMO_PORT}/index.html`;
const CONTAINER_URL = `http://127.0.0.1:${DEMO_PORT}/container.html`;
const INITIAL_TEXT = 'Move the Leave site link below the checkout actions';
const EDITED_TEXT = 'Move the Leave site link below the checkout actions on mobile';
const SECOND_TEXT = 'Make the footer heading smaller';

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '\n        ' + detail : '')); }
}

// ── Locate a Chrome for Testing binary ────────────────────────────────
function findChrome() {
  if (process.env.CFT_BIN && fs.existsSync(process.env.CFT_BIN)) return process.env.CFT_BIN;
  const base = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (!fs.existsSync(base)) return null;
  for (const d of fs.readdirSync(base).sort().reverse()) {
    if (!d.startsWith('chromium-')) continue;
    const exe = path.join(base, d, 'chrome-mac-arm64',
      'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

// ── Tiny static server for the demo page ─────────────────────────────
const DEMO_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>Demo Checkout</title><style>body{font-family:system-ui,sans-serif;margin:0;padding:40px}
h1{font-size:28px}.panel{border:1px solid #ddd;padding:16px;border-radius:8px;max-width:420px}
button{padding:8px 14px;margin-right:8px}</style></head><body>
<h1 id="checkout-title">Checkout</h1>
<div class="panel" id="order-summary"><p>Order total: <strong>$42.00</strong></p>
<button id="pay-button">Pay now</button><button id="cancel-button">Cancel</button></div>
<p><a id="nav-link" href="/navigated">Leave site</a></p>
<div style="height:1200px"></div><h2 id="footer-heading">Footer</h2>
<div style="height:3000px"></div></body></html>`;

// ── CDP plumbing ─────────────────────────────────────────────────────
async function httpJson(url) { return (await fetch(url)).json(); }

function connect(wsUrl, onEvent) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 1; const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method && onEvent) onEvent(m);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        clearTimeout(p.timer);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      }
    };
    ws.onerror = () => reject(new Error('ws error'));
    ws.onclose = () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP socket closed'));
      }
      pending.clear();
    };
    ws.onopen = () => resolve({
      send(method, params = {}) {
        const n = id++;
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pending.delete(n);
            rej(new Error('CDP timed out: ' + method));
          }, 8000);
          pending.set(n, { resolve: res, reject: rej, timer });
          ws.send(JSON.stringify({ id: n, method, params }));
        });
      },
      close: () => ws.close(),
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(description, read, timeout = 5000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

async function evaluate(cdp, ctx, expression, awaitPromise = true) {
  const result = await cdp.send('Runtime.evaluate', {
    contextId: ctx?.id, expression, awaitPromise, returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(JSON.stringify(result.exceptionDetails.exception));
  }
  return result.result.value;
}

async function connectPage(port) {
  const list = await httpJson(`http://127.0.0.1:${port}/json/list`);
  const target = list.find((entry) => entry.type === 'page');
  const contexts = new Map();
  const page = { contexts, onDialog: null };
  const cdp = await connect(target.webSocketDebuggerUrl, (message) => {
    if (message.method === 'Runtime.executionContextCreated') {
      const context = message.params.context;
      contexts.set(context.id, context);
    }
    if (message.method === 'Runtime.executionContextDestroyed') {
      contexts.delete(message.params.executionContextId);
    }
    if (message.method === 'Runtime.executionContextsCleared') contexts.clear();
    if (message.method === 'Page.javascriptDialogOpening') {
      const accept = page.onDialog?.(message.params) ?? false;
      void cdp.send('Page.handleJavaScriptDialog', { accept });
    }
  });
  page.cdp = cdp;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return page;
}

async function navigate(page, url, { reload = false, injected = true } = {}) {
  const { cdp, contexts } = page;
  const previous = [...contexts.values()];
  if (reload) await cdp.send('Page.reload');
  else await cdp.send('Page.navigate', { url });
  const freshContext = (matches) => [...contexts.values()].find((context) =>
    matches(context) && !previous.some((prior) => prior.uniqueId === context.uniqueId));
  const main = await waitFor('the page execution context', () =>
    freshContext((context) => context.auxData?.isDefault === true));
  await waitFor('the demo document to load', () =>
    evaluate(cdp, main, 'document.readyState === "complete" && !!document.querySelector("#nav-link")'));
  if (!injected) return { main };
  const iso = await waitFor('the extension isolated world', () =>
    freshContext((context) => /UX Feedback/i.test(context.name)));
  await waitFor('the sidebar', () =>
    evaluate(cdp, main, '!!document.getElementById("uxfb-sidebar")'));
  return { main, iso };
}

async function click(cdp, context, selector, inset = null) {
  const { x, y } = await evaluate(cdp, context, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error('No element matching ' + ${JSON.stringify(selector)});
    const rect = element.getBoundingClientRect();
    const inset = ${JSON.stringify(inset)};
    return { x: rect.left + (inset ?? rect.width / 2), y: rect.top + (inset ?? rect.height / 2) };
  })()`);
  const point = { x, y, button: 'left', clickCount: 1 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
}

async function save(cdp, context, text) {
  await waitFor('the focused comment editor before saving', () =>
    evaluate(cdp, context, 'document.activeElement?.id === "uxfb-editor-text"'));
  await cdp.send('Input.insertText', { text });
  await click(cdp, context, '#uxfb-editor-save');
}

async function getComments(cdp, context, url = DEMO_URL) {
  return evaluate(cdp, context, `(async () => {
    const key = ${JSON.stringify('ux_feedback_comments:' + url)};
    return (await chrome.storage.local.get(key))[key] || [];
  })()`);
}

async function openPopup(serviceWorker, popupUrl) {
  // Keep the reviewed tab active, just as the toolbar popup does. Debugger-driven
  // chrome.action.openPopup() cannot dependably present native browser chrome.
  await evaluate(serviceWorker, null, 'chrome.tabs.create({ active: false, url: ' + JSON.stringify(popupUrl) + ' })');
  const target = await waitFor('the toolbar document target', async () => {
    const targets = await httpJson(`http://127.0.0.1:${PORT}/json/list`);
    return targets.find((entry) => entry.url === popupUrl);
  });
  const popup = await connect(target.webSocketDebuggerUrl);
  await waitFor('the popup document', () =>
    evaluate(popup, null, 'document.readyState === "complete" && !!document.querySelector("#toggle-btn")'));
  return { ...popup, targetId: target.id };
}

async function closePopup(browserCdp, popup) {
  await browserCdp.send('Target.closeTarget', { targetId: popup.targetId });
  popup.close();
}

async function waitForChrome() {
  return waitFor('Chrome debugging endpoint', () =>
    httpJson(`http://127.0.0.1:${PORT}/json/version`).catch(() => null), 20000);
}

function startChrome(chrome, profile) {
  const { spawn } = require('child_process');
  return spawn(chrome, [
    `--user-data-dir=${profile}`,
    `--load-extension=${EXT_DIR}`,
    `--remote-debugging-port=${PORT}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=1280,900',
    '--disable-background-timer-throttling', '--no-proxy-server',
    '--host-resolver-rules=MAP uxfb-demo.test 127.0.0.1',
    'about:blank',
  ], { stdio: 'ignore' });
}

async function stopChrome(chrome) {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return;
  const ended = once(chrome, 'exit');
  chrome.kill('SIGTERM');
  const timeout = setTimeout(() => chrome.kill('SIGKILL'), 5000);
  try { await ended; } finally { clearTimeout(timeout); }
}

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.log('No Chrome for Testing binary found. Set CFT_BIN.');
    process.exitCode = 2;
    return;
  }
  console.log('\nUX Feedback — browser acceptance checks (real loaded extension)');
  console.log('binary: ' + chrome);

  let demoHtml = DEMO_HTML;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(demoHtml);
  });
  server.listen(DEMO_PORT, '127.0.0.1');
  await once(server, 'listening');

  let chromeProcess, profile, page, browserCdp, worker, popup;
  try {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'uxfb-ac-profile-'));
    fs.mkdirSync(DOWNLOAD_PARENT, { recursive: true });
    const downloads = fs.mkdtempSync(path.join(DOWNLOAD_PARENT, 'uxfb-ac-downloads-'));
    const readDownload = (previous = []) => waitFor('the completed JSON file from Export JSON', () => {
      const name = fs.readdirSync(downloads).find((candidate) => candidate.endsWith('.json') &&
        !previous.includes(candidate));
      return name && path.join(downloads, name);
    });
    // Configure the isolated profile at startup. Browser.setDownloadBehavior
    // would override Chrome's choice of output filename with download.json.
    const defaultProfile = path.join(profile, 'Default');
    fs.mkdirSync(defaultProfile);
    fs.writeFileSync(path.join(defaultProfile, 'Preferences'), JSON.stringify({
      download: { default_directory: downloads, prompt_for_download: false },
    }));
    chromeProcess = startChrome(chrome, profile);
    const info = await waitForChrome();
    browserCdp = await connect(info.webSocketDebuggerUrl);

    page = await connectPage(PORT);
    const { cdp } = page;
    let { iso, main: mainCtx } = await navigate(page, DEMO_URL);
    const view = (expression) => evaluate(cdp, mainCtx, expression);
    const clickPage = (selector) => click(cdp, mainCtx, selector);
    const saveComment = (text) => save(cdp, mainCtx, text);
    const currentComments = () => getComments(cdp, iso);
    let dialog;
    page.onDialog = (details) => {
      dialog = details;
      return details.type === 'confirm' && /^Delete comment #/.test(details.message);
    };

    console.log('\nAC-1 sidebar on page load');
    check('the unpacked extension created its isolated world', !!iso);
    const sidebar = await view(`(() => {
      const element = document.getElementById('uxfb-sidebar');
      const style = getComputedStyle(element);
      return {
        heading: element.querySelector('h2').textContent,
        pinned: style.position === 'fixed' && style.right === '0px',
        width: element.getBoundingClientRect().width,
      };
    })()`);
    check('sidebar heading is "UX Feedback" before toggling mode', sidebar.heading === 'UX Feedback');
    check('sidebar is pinned to the right edge and visible', sidebar.pinned && sidebar.width > 0);

    const workerTarget = await waitFor('the extension service worker', async () => {
      const targets = await httpJson(`http://127.0.0.1:${PORT}/json/list`);
      return targets.find((target) => target.type === 'service_worker' &&
        target.url.endsWith('/scripts/background.js'));
    });
    worker = await connect(workerTarget.webSocketDebuggerUrl);
    await worker.send('Runtime.enable');
    await waitFor('the worker’s extension APIs', () => evaluate(worker, null,
      `typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function'`));
    const popupUrl = 'chrome-extension://' + new URL(workerTarget.url).host + '/popup/popup.html';
    const showPopup = async () => {
      popup = await openPopup(worker, popupUrl);
      return (expression) => evaluate(popup, null, expression);
    };
    const hidePopup = async () => {
      await closePopup(browserCdp, popup);
      popup = null;
      await cdp.send('Page.bringToFront');
    };
    const mode = () => view(`document.querySelector('#uxfb-capture-toggle').textContent`);

    console.log('\nAC-2 toolbar toggle and click interception');
    let popupView = await showPopup();
    const start = Date.now();
    await waitFor('the toolbar ready state', () =>
      popupView(`document.querySelector('#status').textContent === 'Feedback mode: OFF'`));
    await click(popup, null, '#toggle-btn');
    await waitFor('the popup mode to turn on', () =>
      popupView(`document.querySelector('#status').textContent === 'Feedback mode: ON'`));
    check('the toolbar toggle starts capture on the active demo tab',
      await mode() === 'Stop commenting');
    await hidePopup();
    await view(`window.pageClickHandled = false;
      document.addEventListener('click', () => { window.pageClickHandled = true; });`);
    await clickPage('#nav-link');
    check('the captured link click leaves the URL unchanged', await view('location.href') === DEMO_URL);
    check('the demo page click handler never ran', await view('window.pageClickHandled') === false);
    const editor = await view(`(() => {
      const editor = document.querySelector('#uxfb-editor');
      if (!editor) return null;
      const box = editor.getBoundingClientRect();
      const anchor = document.querySelector('#nav-link').getBoundingClientRect();
      return { near: Math.abs(box.left - anchor.left) < 150 && Math.abs(box.top - anchor.top) < 150,
        visible: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
        focused: document.activeElement.id === 'uxfb-editor-text' };
    })()`);
    check('the focused editor opens on screen near the clicked link',
      editor?.near && editor.visible && editor.focused, JSON.stringify(editor));
    await saveComment(INITIAL_TEXT);
    const first = await waitFor('the first UI comment in chrome.storage.local', async () =>
      (await currentComments()).find((comment) => comment.text === INITIAL_TEXT));
    check('real storage contains the exact clicked element', first.metadata.selector === '#nav-link');

    console.log('\nBadge and element threads');
    await waitFor('the first badge', () => view(`!!document.querySelector('.uxfb-badge')`));
    await clickPage('.uxfb-badge');
    check('clicking the numbered badge opens the right thread', await view(`
      document.querySelector('.uxfb-existing-text')?.textContent.includes(${JSON.stringify(INITIAL_TEXT)})
    `) === true);
    if (await view(`!!document.querySelector('.uxfb-existing-close')`)) {
      await clickPage('.uxfb-existing-close');
    }
    await view(`document.querySelector('#footer-heading').scrollIntoView({ block: 'center' })`);
    await clickPage('#footer-heading');
    await saveComment(SECOND_TEXT);
    await waitFor('the second UI comment in storage', async () =>
      (await currentComments()).some((comment) => comment.text === SECOND_TEXT));

    console.log('\nAC-5 sidebar navigation');
    await view('scrollTo(0, 0)');
    check('the footer starts below the viewport', await view(`
      scrollY === 0 && document.querySelector('#footer-heading').getBoundingClientRect().top > innerHeight
    `));
    await clickPage('.uxfb-group:last-child .uxfb-row-text');
    const outline = () => view(`document.querySelector('#footer-heading').style.outline`);
    check('the sidebar item flashes the corresponding footer', /66,\s*133,\s*244/.test(await outline()));
    await waitFor('the footer to scroll through the viewport centre', () => view(`(() => {
      const rect = document.querySelector('#footer-heading').getBoundingClientRect();
      return scrollY > 0 && Math.abs((rect.top + rect.bottom) / 2 - innerHeight / 2) <= 2;
    })()`));
    check('the sidebar scrolls the footer into view centre', true);
    await waitFor('the blue outline to clear', async () => (await outline()) === '');
    check('the temporary flash restores the original outline', true);

    console.log('\nEdit, plain text, and AC-4 JSON download through the toolbar');
    await clickPage('.uxfb-row-edit');
    await saveComment(EDITED_TEXT);
    const edited = await waitFor('the saved edit and its history', async () =>
      (await currentComments()).find((comment) => comment.id === first.id && comment.text === EDITED_TEXT));
    check('edit preserves the ID, creation time, and original anchor metadata',
      edited.id === first.id && edited.createdAt === first.createdAt &&
      JSON.stringify(edited.metadata) === JSON.stringify(first.metadata));
    const edit = edited.editHistory[0];
    check('edit history records the previous text, new text and edit time',
      edited.editHistory.length === 1 && edit.field === 'text' && edit.oldValue === INITIAL_TEXT &&
      edit.newValue === EDITED_TEXT && !Number.isNaN(Date.parse(edit.at)));

    popupView = await showPopup();
    await waitFor('the saved comments in the toolbar', () =>
      popupView(`document.querySelectorAll('.comment-item').length === 2`));
    const popupText = await popupView(`document.querySelector('#comment-list').innerText`);
    check('the toolbar lists both real comments with usable anchor metadata',
      popupText.includes(EDITED_TEXT) && popupText.includes(SECOND_TEXT) &&
      popupText.includes('#nav-link') && !popupText.includes('undefined'), popupText);
    await popupView(`Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true, value: async (value) => {
        window.copiedFeedback = { value, userActivation: navigator.userActivation.isActive };
      },
    })`);
    await click(popup, null, '#copy-btn');
    const copied = await waitFor('the plain-text clipboard payload', () => popupView('window.copiedFeedback'));
    check('Copy sends plain text with exact selectors to the clipboard API during user activation',
      copied.userActivation && copied.value.includes(DEMO_URL) && copied.value.includes(EDITED_TEXT) &&
      copied.value.includes(SECOND_TEXT) && copied.value.includes('#nav-link') &&
      copied.value.includes('#footer-heading'));

    await click(popup, null, '#export-btn');
    const file = await readDownload();
    const elapsed = Date.now() - start;
    const raw = fs.readFileSync(file);
    const parsed = JSON.parse(raw.toString('utf8'));
    const element = parsed.comments[0]?.element;
    check('the toolbar workflow takes under two minutes in the browser test',
      elapsed < 120000, 'elapsed milliseconds: ' + elapsed);
    check('Chrome saves the file with the requested UX Feedback name',
      /^ux-feedback-127\.0\.0\.1-\d+\.json$/.test(path.basename(file)), path.basename(file));
    check('the file contains page URL and context plus both feedback comments',
      parsed.page.url === DEMO_URL && parsed.pageContext.title === 'Demo Checkout' &&
      parsed.comments.length === 2 && parsed.comments[0].text === EDITED_TEXT &&
      parsed.comments[1].text === SECOND_TEXT);
    const targetIdentity = await view(`(() => {
      const selector = ${JSON.stringify(element.selector)};
      const xpath = ${JSON.stringify(element.xpath)};
      const expected = document.querySelector('#nav-link');
      return document.querySelectorAll(selector).length === 1 &&
        document.querySelector(selector) === expected &&
        document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE).singleNodeValue === expected;
    })()`);
    check('the exported selector and XPath both identify the exact clicked link', targetIdentity);
    const styles = Object.values(element.computedStyle);
    check('all 16 exported computed styles are populated',
      styles.length === 16 && styles.every((style) => typeof style === 'string' && style.length > 0));
    const finiteRect = (rect) => ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(rect?.[key]));
    check('the export includes DOM, interaction, visibility, and page and viewport rect metadata',
      element.tagName === 'a' && element.text === 'Leave site' && element.attributes.id === 'nav-link' &&
      Array.isArray(element.ancestors) && element.ancestors.length > 0 && Array.isArray(element.siblings) &&
      element.visibility === true && typeof element.interactionState === 'object' &&
      finiteRect(element.rects.viewport) && finiteRect(element.rects.page));
    check('the downloaded comment retains the edit history',
      parsed.comments[0].editHistory[0].oldValue === INITIAL_TEXT);
    console.log('  artifact: ' + file);
    console.log('  bytes: ' + raw.length);
    console.log('  sha256: ' + crypto.createHash('sha256').update(raw).digest('hex'));
    console.log('  page.url = ' + parsed.page.url);
    console.log('  element.selector = ' + element.selector);
    console.log('  element.computedStyle keys = ' + styles.length);
    console.log('  element.rects.viewport = ' + JSON.stringify(element.rects.viewport));
    console.log('  toolbar-to-download milliseconds: ' + elapsed);
    await hidePopup();

    console.log('\nKeyboard shortcuts (real key events)');
    const press = async (key, modifiers = 0) => {
      const base = key === 'Escape'
        ? { key, code: key, windowsVirtualKeyCode: 27 }
        : { key, code: 'Key' + key.toUpperCase(), windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) };
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, modifiers });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base, modifiers });
    };
    const active = () => view(`document.querySelector('.uxfb-row.active .uxfb-row-number')?.textContent`);
    const firstDone = () => view(`document.querySelector('.uxfb-row .uxfb-check').getAttribute('aria-pressed')`);
    await press('j');
    check('J focuses the first comment', await active() === '#1');
    await press('j');
    check('J advances to the next comment', await active() === '#2');
    await press('k');
    check('K goes back', await active() === '#1');
    await press('r');
    await waitFor('R to mark the focused comment done', async () => (await firstDone()) === 'true');
    check('R marks the focused comment done', true);
    await press('r');
    await waitFor('R to clear the focused done state', async () => (await firstDone()) === 'false');
    check('R clears the focused done state', true);
    await press('Escape');
    check('Esc leaves comment mode', await mode() === 'Start commenting');
    await press('c', 1);
    await waitFor('Alt+C to restart comment mode', async () => (await mode()) === 'Stop commenting');
    check('Alt+C turns comment mode back on', true);

    console.log('\nDelete a saved comment');
    await clickPage('.uxfb-group:last-child .uxfb-row-delete');
    await waitFor('deletion to persist', async () => (await currentComments()).length === 1);
    check('Delete prompts for confirmation with the selected comment text',
      dialog?.type === 'confirm' && dialog.message.includes(SECOND_TEXT));
    check('only the targeted comment and badge are removed',
      (await currentComments())[0].id === first.id &&
      await view(`document.querySelectorAll('.uxfb-row').length === 1 &&
        document.querySelectorAll('.uxfb-badge').length === 1`));

    console.log('\nAC-3 reload restores the saved comment and numbered badge');
    ({ iso, main: mainCtx } = await navigate(page, DEMO_URL, { reload: true }));
    await waitFor('the original row and badge after reload', () => view(`
      document.querySelector('.uxfb-row-text')?.textContent === ${JSON.stringify(EDITED_TEXT)} &&
      document.querySelector('.uxfb-badge')?.textContent === '1'`));
    check('the saved row and numbered badge are restored without enabling capture',
      await mode() === 'Start commenting' && (await currentComments())[0].id === first.id);
    await view(`history.pushState({}, '', '/other-route.html')`);
    await waitFor('the new client-side route’s empty comment list', () => view(`
      !document.querySelector('.uxfb-row') && !document.querySelector('.uxfb-badge')`));
    await view('history.back()');
    await waitFor('the original route’s comment and badge', () => view(`
      location.href === ${JSON.stringify(DEMO_URL)} &&
      document.querySelector('.uxfb-row-text')?.textContent === ${JSON.stringify(EDITED_TEXT)} &&
      document.querySelector('.uxfb-badge')?.textContent === '1'`));
    check('same-document navigation and Back use the correct per-page comments', true);

    console.log('\nA saved locator must not drift to another element');
    demoHtml = DEMO_HTML.replace('>Leave site</a>', '>Other destination</a>');
    ({ iso, main: mainCtx } = await navigate(page, DEMO_URL, { reload: true }));
    await waitFor('the note after the reused link label', () => view(
      `document.querySelector('.uxfb-group-title')?.textContent.includes('element unavailable')`));
    check('a reused ID with different captured text does not restore a badge',
      await view(`!document.querySelector('.uxfb-badge')`));
    demoHtml = DEMO_HTML.replace('href="/navigated">Leave site', 'href="/replacement">Other destination');
    ({ iso, main: mainCtx } = await navigate(page, DEMO_URL, { reload: true }));
    await waitFor('the stale comment to render', () => view(
      `document.querySelector('.uxfb-group-title')?.textContent.includes('element unavailable')`));
    check('a different link reusing the old ID has no badge, and the saved note stays visible',
      await view(`!document.querySelector('.uxfb-badge') &&
        document.querySelector('.uxfb-row-text')?.textContent === ${JSON.stringify(EDITED_TEXT)}`));
    popupView = await showPopup();
    await waitFor('the toolbar to load the saved note', () =>
      popupView(`document.querySelectorAll('.comment-item').length === 1`));
    await click(popup, null, '#export-btn');
    const staleFile = await readDownload([path.basename(file)]);
    const [unresolved] = JSON.parse(fs.readFileSync(staleFile, 'utf8')).comments;
    check('export retains the note and captured metadata without a locator for the wrong link',
      unresolved.id === first.id && unresolved.element.attributes.id === 'nav-link' &&
      unresolved.element.selector === '' && unresolved.element.xpath === '');
    await hidePopup();

    console.log('\nA large ancestor thread stays visible and its child remains selectable');
    demoHtml = DEMO_HTML.replace('<div style="height:1200px"></div>',
      '<div id="long-section" style="height:2500px;padding:24px"><h2 id="nested-heading">Nested heading</h2></div>');
    ({ iso, main: mainCtx } = await navigate(page, CONTAINER_URL));
    check('a different page starts without the first demo page’s comments',
      (await getComments(cdp, iso, CONTAINER_URL)).length === 0 &&
      await view(`document.querySelectorAll('.uxfb-row').length === 0`));
    await view('window.scrollTo(0, 0)');
    await clickPage('#uxfb-capture-toggle');
    await waitFor('capture enabled on the container fixture', async () => await mode() === 'Stop commenting');
    await click(cdp, mainCtx, '#long-section', 8);
    await saveComment('Review the whole section spacing');
    await waitFor('the large container comment', async () =>
      (await getComments(cdp, iso, CONTAINER_URL)).some((comment) => comment.metadata.selector === '#long-section'));
    await click(cdp, mainCtx, '#long-section', 8);
    check('clicking the large section again reopens its thread in the visible viewport', await view(`(() => {
      const anchor = document.querySelector('#long-section').getBoundingClientRect();
      const thread = document.querySelector('#uxfb-existing');
      const box = thread?.getBoundingClientRect();
      return (anchor.top + anchor.bottom) / 2 > innerHeight && box && box.top >= 0 &&
        box.bottom <= innerHeight && thread.textContent.includes('Review the whole section spacing');
    })()`));
    await clickPage('.uxfb-existing-close');
    await clickPage('#nested-heading');
    await saveComment('Rename this heading');
    await waitFor('the nested heading comment', async () =>
      (await getComments(cdp, iso, CONTAINER_URL)).some((comment) => comment.metadata.selector === '#nested-heading'));
    check('a comment on the ancestor does not redirect a later click on its child',
      (await getComments(cdp, iso, CONTAINER_URL)).length === 2);
    demoHtml = DEMO_HTML;

    console.log('\nHosted demo scope');
    ({ main: mainCtx } = await navigate(page, HOSTED_URL, { injected: false }));
    check('the non-loopback demo fixture has no injected interface before approval',
      await view(`!document.querySelector('#uxfb-sidebar')`));
    popupView = await showPopup();
    await waitFor('the hosted-site approval state', () =>
      popupView(`document.querySelector('#status').textContent === 'Demo site approval required'`));
    check('the toolbar requires explicit approval before capture on a hosted site',
      await popupView(`!document.querySelector('#demo-approval').hidden &&
        document.querySelector('#feedback-actions').hidden &&
        document.querySelector('#demo-site-hint').textContent.includes('uxfb-demo.test')`));
    await hidePopup();

    console.log('\nAC-6 the comment survives restarting Chrome with the same profile');
    cdp.close();
    worker.close();
    worker = null;
    browserCdp.close();
    browserCdp = null;
    await stopChrome(chromeProcess);
    const firstPid = chromeProcess.pid;
    chromeProcess = startChrome(chrome, profile);
    await waitForChrome();
    check('Chrome was relaunched in a new browser process', chromeProcess.pid !== firstPid);
    page = await connectPage(PORT);
    const after = await navigate(page, DEMO_URL);
    const restored = await getComments(page.cdp, after.iso);
    check('the UI-created comment, edit and history survived the restart',
      restored.length === 1 && restored[0].id === first.id && restored[0].text === EDITED_TEXT &&
      restored[0].editHistory[0].oldValue === INITIAL_TEXT);
    await waitFor('the sidebar text and numbered badge after restart', () =>
      evaluate(page.cdp, after.main, `document.querySelector('.uxfb-row-text')?.textContent === ${JSON.stringify(EDITED_TEXT)} &&
        document.querySelector('.uxfb-badge')?.textContent === '1'`));
    check('the sidebar note and numbered badge render after browser restart', true);
  } finally {
    if (popup) popup.close();
    if (worker) worker.close();
    if (browserCdp) browserCdp.close();
    if (page) page.cdp.close();
    if (chromeProcess) await stopChrome(chromeProcess);
    if (profile) fs.rmSync(profile, { recursive: true, force: true });
    server.close();
  }

  console.log('\n' + '-'.repeat(52));
  console.log('passed: ' + passed + '   failed: ' + failed);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('ERROR', error.message);
  process.exitCode = 1;
});
