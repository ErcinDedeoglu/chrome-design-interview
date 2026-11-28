# Repository notes

Current, non-obvious facts about the owned repository. Cite source paths and the
revision or test evidence checked. Update when those facts change; unverified
assumptions stay explicitly labelled. No implementation review has been performed
by the installer.

## Purpose and boundaries

The unpacked Manifest V3 extension captures feedback on demo pages. Loopback
pages load the sidebar automatically. Hosted demos use an explicit Chrome host
permission and a persistent content script. See [the installation and review
steps](../README.md) and [the acceptance record](../goals/GOAL-20261015-2208-UXFEEDBACK.md).

## Integration points

The [team pilot](../review/README.md) shares the extension's capture interface
and uses a same-origin server for prototype feedback and harness proposals.
Its packager copies the built app before adding the review assets. See the
[cross-engine evidence](daily/2026-11-28.md).

The [sandbox release](../review/deploy/README.md) binds review capture to one
explicit screen path and an HTTPS origin. Helm renders the separate service
and database volume. The private host and application copy are supplied by
the sandbox deployment path.

The service worker serializes comment changes by the existing origin and
pathname storage key. The sidebar updates from committed storage changes.
Evidence is in [the 2026-11-28 log](daily/2026-11-28.md).

## Constraints and gotchas

An unavailable anchor keeps its editable comment and capture metadata. Export
uses empty locator strings in that case. See [the acceptance record](../goals/GOAL-20261015-2208-UXFEEDBACK.md).
