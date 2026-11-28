# Testing — UX Feedback Chrome extension

Baseline and the single entrypoint for all automated checks. Product files are
`chrome-extension/`; tests live in `chrome-extension/tests/`.

## One-click entrypoint

Run from the repository root:

```sh
sh chrome-extension/tests/run-all.sh          # full suite: syntax + headless + real Chrome
sh chrome-extension/tests/run-all.sh --fast   # syntax + headless only, no browser
```

The full suite is exactly `sh chrome-extension/tests/run-all.sh`. It runs, in
order: `node --check` on every JS file, a manifest JSON parse, the headless
suite, then the real-browser suite. Each step prints its own exit code and
duration; the run ends with `RESULT: PASS` or `RESULT: FAIL`.

`--fast` is an explicit opt-out for quick inner-loop work. It prints that the
browser acceptance suite was skipped by request and never skips anything else.

### Missing-browser policy

No silent skip: a missing Chrome for Testing makes the full suite fail with a
non-zero exit. `browser-ac.js` exits 2 when it cannot find an unbranded Chrome,
and `run-all.sh` propagates that as a failed step and exits 1. `--fast` is the
only way to omit browser checks, and it must be requested on the command line.
There are no retries and no automatic fallback.

## Baseline — 2026-10-31

Measured from the repository root at `HEAD 8994d3c`, with pre-existing
uncommitted edits to `scripts/content.js`, `styles/content.css` and
`tests/content.test.js` present in the working tree.

| Suite | Passed | Failed | Exit code | Duration |
|---|---:|---:|---:|---:|
| `node chrome-extension/tests/content.test.js` (headless) | 183 | 0 | 0 | 0.06s |
| `node chrome-extension/tests/browser-ac.js` (real Chrome) | 34 | 0 | 0 | 34.34s |
| `node --check` × 5 JS + manifest JSON parse | 6 checks | 0 | 0 | < 1s |
| `sh chrome-extension/tests/run-all.sh` (full) | 8 steps | 0 | 0 | 35s |

- Headless: 183 passed, 0 failed, exit code 0, real 0.06s (user 0.05s, sys 0.01s).
- Browser: 34 passed, 0 failed, exit code 0, real 34.34s (user 2.05s, sys 1.39s).
- Syntax/manifest: 6 checks passed, 0 failed, exit code 0, under 1s.
- Full entrypoint: 8/8 steps passed, exit code 0, 35s total.
- Fast mode: exit code 0, 0s total; browser suite intentionally not run.
- Missing-browser simulation (`HOME=/tmp/uxfb-empty-home CFT_BIN=/nonexistent/chrome`):
  browser step exit code 2, entrypoint exit code 1, `RESULT: FAIL`.

Exact logs: `/tmp/uxfb-content-baseline.log`, `/tmp/uxfb-browser-baseline.log`,
`/tmp/uxfb-run-all.log`, `/tmp/uxfb-run-fast.log`, `/tmp/uxfb-run-nobrowser.log`.

## Prerequisites

- Node.js v26.0.0 was used for this baseline (macOS arm64). `browser-ac.js`
  needs Node 22+ for the built-in global `WebSocket`; there is no `package.json`
  and no npm dependency to install.
- Chrome for Testing (unbranded build). `browser-ac.js` auto-detects
  `~/Library/Caches/ms-playwright/chromium-*/chrome-mac-arm64/Google Chrome for
  Testing.app/Contents/MacOS/Google Chrome for Testing`; set `CFT_BIN` to an
  explicit path elsewhere. Branded Chrome 137+ ignores `--load-extension`, so a
  branded build cannot run this suite.
- Free TCP ports 9334 (CDP) and 8741 (demo page), override with `CDP_PORT` and
  `DEMO_PORT`. The suite writes a temporary profile and downloads to the OS temp
  directory. Set `DOWNLOAD_DIR` to retain the JSON artifact in a chosen directory.
- `run-all.sh` is POSIX `sh` and uses `date +%s` for step durations.

## Coverage matrix

Every JS file and `manifest.json`, with its automated coverage mark.

| File | Role | Covered by | Mark |
|---|---|---|---|
| `manifest.json` | MV3 manifest, permissions, content-script wiring | `browser-ac.js` loads the unpacked extension and exercises AC-1/2/4/5/6; `content.test.js` asserts the `downloads` permission; `run-all.sh` parses it as JSON | covered |
| `scripts/content.js` | Content script: capture, badges, sidebar, editor, export | `content.test.js` and `browser-ac.js` | covered |
| `scripts/background.js` | MV3 service worker and demo-site access | `browser-ac.js` exercises mode routing, access checks, and real downloads through the toolbar controls | covered |
| `scripts/comment-storage.js` | Serialized local comment updates | `content.test.js` exercises concurrent updates, edit history, deletion, quota errors, and retries. `browser-ac.js` checks persistence across reload and restart | covered |
| `popup/popup.js` | Toolbar popup controls and comment list | `browser-ac.js` clicks the real popup controls and verifies mode, download, clipboard payload, and comment display | covered |
| `tests/content.test.js` | Headless suite (DOM/chrome shim) | Executed by `run-all.sh` | covered |
| `tests/browser-ac.js` | Real-browser acceptance suite over CDP | Executed by `run-all.sh` | covered |
| `tests/run-all.sh` | Full/fast entrypoint | Exercised for full, fast and missing-browser runs | covered |
| `styles/content.css` | Injected UI styles | `browser-ac.js` measures the sidebar, editor, popover, scroll, and temporary outline in Chrome | covered |
| `popup/popup.html` | Popup markup | `browser-ac.js` loads the manifest's popup document | covered |

### Behavioral coverage in the suites

- `content.test.js`: mode toggle and click suppression, metadata capture,
  badge non-mutation, sidebar and navigation, export JSON contract,
  persistence and per-page isolation, reload restore, hover highlight, grouped
  comments, edit/delete/done flows, keyboard-independent sidebar buttons,
  background routing (static), and manifest/download wiring.
- `browser-ac.js` exercises the toolbar workflow, captures real pointer and key events,
  checks comment edits and deletion, reads the exported JSON file, and verifies
  that user-created data and badges survive reload and restart.

## Known gaps

- The browser harness loads the real toolbar popup document while keeping the demo
  tab active. It intercepts the clipboard write in that document to verify the text
  without changing the system clipboard.
- Browser auto-detection is macOS-specific; other platforms must set `CFT_BIN`.
- The browser suite uses fixed ports and a temp profile, so parallel runs on one
  machine conflict unless `CDP_PORT`/`DEMO_PORT` are overridden.
