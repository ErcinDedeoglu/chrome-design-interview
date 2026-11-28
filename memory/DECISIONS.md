# Repository decisions

Record consequential choices with date, scope, rationale, alternatives, authority
and evidence. Do not invent decisions during scaffolding. Submodule-specific
choices belong in the mapped sidecar DECISIONS.md; link shared decisions here.
Each choice includes checkout context or a precise daily-session citation, scope,
and separate integration status. Experimental choices are not trunk architecture.

## 2026-11-28 — Enable feedback across enrolled application previews

- **Scope** Review packaging, browser navigation, and central inbox. Evidence is in the [daily record](daily/2026-11-28.md).
- **Choice** Package the app once and scope its notes by project and pathname. Enroll exact origins at the central service so approved same-site previews can reuse a host-only browser session.
- **Reason** The design team can navigate between screens and preview apps with one feedback sign-in. The separate artifact preserves the ordinary application's entry point.
- **Authority** The user requested “whole backoffice and cx also” and portable setup.

## 2026-11-28 — Remember the pilot browser

- **Scope** Current feedback origin and browser session. Evidence is in the [daily record](daily/2026-11-28.md).
- **Choice** Use a host-only 365-day session. Renew a valid session when the browser returns at least 30 days after sign-in or renewal. Keep invite expiration and sign-out revocation.
- **Reason** A browser that comes back after a month should still have access. Shared preview sign-in needs a central identity and enrolled origins so sibling sandbox hosts can't receive the remembered credential.
- **Authority** The user said “it should be permanent for the browser.”

## 2026-11-28 — Send typed element anchors from the review widget

- **Scope** Review widget comment requests. Checkout evidence is in the [daily record](daily/2026-11-28.md).
- **Choice** Send structured element names and positions. Reconstruct CSS and XPath after server validation so existing records, harness consumers, and legacy clients continue to work.
- **Reason** The sandbox gateway rejected valid nested locator strings in a comment request. Typed steps keep the request limited to the locator syntax the server supports.
- **Authority** The user requested a working sandbox pilot. Integration and deployment evidence are recorded separately from this choice.

## 2026-11-28 — Isolate the sandbox review release

- **Scope** Pilot hosting and generated application artifacts. Checkout evidence is in the [daily record](daily/2026-11-28.md).
- **Choice** Serve one screen and build from a private HTTPS preview. Run the inbox and feedback store in a separate service with its own persistent volume, and route review requests on the preview's origin.
- **Reason** The review artifact, data, and deployment can be verified independently of the shared sandbox application release.
- **Authority** The user requested a real pilot and supplied a target namespace. The [deployment guide](../review/deploy/README.md) records the verified local delivery path.

## 2026-11-28 — Own the team review workflow

- **Scope** Local mock CX pilot and preview artifacts. Checkout evidence is in the [daily record](daily/2026-11-28.md).
- **Choice** Share the extension's browser capture interface with a review-only web widget. Use a private feedback store and versioned harness requests. Package a separate preview artifact from built HTML.
- **Reason** An owned API lets the team control how a design note reaches the harness. A separate artifact gives the release check a clear boundary.
- **Authority** The user approved building an independent pilot. Their direction is in [steers](STEERS.md).

## 2026-11-28 — Demo access and locator validation

- **Scope** Chrome extension. Checkout evidence is in the [daily log](daily/2026-11-28.md).
- **Access** Loopback demos open automatically. A hosted demo requires the designer to grant Chrome access for its scheme and host. This implements the goal's demo-only scope while supporting multiple hosted demos.
- **Identity** A positional match needs a unique corroborating fingerprint. Export uses current locators for validated elements and preserves the note and captured metadata when the element is unavailable.
- **Authority** Demo-only and element-precise outcomes in the [goal](../goals/GOAL-20261015-2208-UXFEEDBACK.md).

## 2026-10-20 — A comment click anchors to the element under the pointer

- **Scope:** chrome-extension capture targeting (click, hover chip, hover preview). Checkout-scoped. Integration: unknown. Deployment: unknown.
- **Choice:** Match comments with `commentsFor()` on the exact element. A text-node event target falls back to its parent element.
- **Rejected:** `findCommentedAncestor()`, which treated any hit inside a commented container as a hit on that container. A note on `body` then blocked every inner element.
- **Authority:** user, 2026-10-19. Verbatim quote is in [STEERS.md](STEERS.md).
- **Evidence:** [daily/2026-10-19.md](daily/2026-10-19.md) section "A container comment must not swallow its children"; [daily/2026-10-20.md](daily/2026-10-20.md). Parent revision at record time: `69466a7b23a6`.

