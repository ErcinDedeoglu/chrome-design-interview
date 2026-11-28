# comment-card-stays-on-screen

- **Domain:** chrome-extension
- **Date:** 2026-10-20
- **Pattern-Key:** comment-card-stays-on-screen
- **Confidence:** high
- **Evidence:** memory/daily/2026-10-20.md; `node chrome-extension/tests/content.test.js` → passed: 166 failed: 0
- **Status:** active

<!-- agent-kit:context:begin -->
Branch: main
Revision: 8994d3ce6b6832a7ca8096b7d5aae7060afac441
Scope: checkout
Verification: not-recorded
Integration: unknown
Target: unknown
Integration-evidence: none
Deployment: unknown
Owner: repository
<!-- agent-kit:context:end -->

Checkout-scoped. Applies to this extension's comment card and selector capture.

## Situation

A designer commented on top-level divs. Clicking those divs again did nothing: the page click was swallowed and no card appeared.

## Decision

Place the existing-comments card at the click, then clamp it into the viewport. Do not put body or html state classes in the saved selector, and retry old selectors with those classes stripped.

Rejected: anchoring the card to the element's geometric center, and keeping the full body class list in the selector.

## Reasoning

`#mw-content-text` was 10031px tall. The card was positioned at the element's center, `top: 5243`, in a 940px window. Flipping above that point was still off-screen. Two other comments failed to resolve because the selector included `vector-below-page-title`, a body class that disappears on scroll.

> user, 2026-10-20: "another problem. if i make comment to top level divs, if i click them again, they become unresponsive and even doesnt show anything."

## Outcome

After reloading the extension, a second click on that div opened the card at top 292, bottom 411, on screen. The two broken selectors recovered. Headless suite: passed 166, failed 0.

## Lesson

Never place a comment card at the center of a large element, and never save body or html state classes in its selector. A second click must show the existing comments inside the viewport.
