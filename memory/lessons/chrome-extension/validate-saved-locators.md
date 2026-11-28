# validate-saved-locators

- **Domain:** chrome-extension
- **Date:** 2026-11-28
- **Pattern-Key:** validate-saved-locators
- **Confidence:** high
- **Evidence:** [2026-11-28 daily evidence](../../daily/2026-11-28.md) and `node chrome-extension/tests/browser-ac.js`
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

## Situation

A selector can still match after a demo replaces or reorders a node. A comment
using that selector can appear attached to the wrong element.

## Decision

Validate a current match against captured identifying attributes and a unique
text match where needed. Keep unavailable comments visible with blank export
locators and their original capture metadata.

## Reasoning

A locator describes a position or identifier. Comparing the capture with the
current DOM can expose reuse of that identifier.

## Outcome

Chrome resolved both downloaded locators to the clicked link. After the
fixture reused its ID for a different link, the comment stayed visible and
its export locators were empty.

## Lesson

Corroborate saved DOM locators before reusing them for navigation or export.
