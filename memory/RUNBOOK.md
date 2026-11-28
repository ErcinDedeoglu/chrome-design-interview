# Repository runbook

Verified procedures for operating, developing, diagnosing, and recovering this
repository. Root AGENTS.md keeps the command index; link it rather than copying it.
Record prerequisites, working directory, expected result, verification date, and
evidence. Commands not executed and observed stay `UNVERIFIED`.

## Procedures

| Task | Procedure or canonical pointer | Status | Evidence |
|------|--------------------------------|--------|----------|
| Run the extension tests | From the repository root, follow [the test entrypoint and prerequisites](../chrome-extension/tests/TESTING.md). The full run loads the unpacked extension in Chrome for Testing. | verified 2026-11-28 | [Daily evidence](daily/2026-11-28.md) |
| Run the team review pilot | Follow [the pilot guide](../review/README.md) from the repository root. The cross-engine test exercises the inbox, server storage, and harness handoff. | verified 2026-11-28 | [Daily evidence](daily/2026-11-28.md) |
| Prepare the sandbox release | Follow the separate artifact, container build, and local Helm render in the [deployment guide](../review/deploy/README.md). | verified 2026-11-28 for local build and render | [Daily evidence](daily/2026-11-28.md) |

## Recovery

No recovery procedure verified yet. Record the failure condition, recovery steps,
and the check proving recovery when one is actually exercised.
