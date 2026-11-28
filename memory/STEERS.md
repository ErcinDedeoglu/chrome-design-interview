# Repository steers

Explicit user direction for this repository: corrections and confirmations, newest
first. Record the user's own words with date and scope; do not turn a paraphrase
into authority. Redact secrets. Mark superseded directions and link replacements.
Promoting a steer into a standing AGENTS rule still requires approval.

<!--
- Rule: <imperative>
  Why: user, <YYYY-MM-DD>: "<verbatim quote>"
  Applies: <scope and trigger>
  Evidence: <conversation or user-approved record>
-->

- Rule: Own the team review tool and the contract with our harness.
  Why: user, 2026-11-28: "We need to build our own. We should not follow someone else."
  Applies: Team widget, shared feedback, inbox, and harness handoff.
  Evidence: [daily/2026-11-28.md](daily/2026-11-28.md).

- Rule: Provide visible sidebar buttons for navigating comments and marking them done.
  Why: user, 2026-10-21: "instead these shortcuts, i need buttons."
  Applies: chrome-extension sidebar comment navigation.
  Evidence: [daily/2026-10-21.md](daily/2026-10-21.md).

- Rule: Keep the target outlined while its comment is being written.
  Why: user, 2026-10-20: "while doing comment, it should keep hovering so user can know where they are commenting."
  Applies: chrome-extension comment editor.
  Evidence: [daily/2026-10-20.md](daily/2026-10-20.md).

- Rule: Open the element's comment thread when its numbered badge is clicked.
  Why: user, 2026-10-20: "if i click to comment buble (number) it should also show comment no?"
  Applies: chrome-extension comment badges.
  Evidence: [daily/2026-10-20.md](daily/2026-10-20.md).

- Rule: Focus the text field when opening the comment editor.
  Why: user, 2026-10-20: "when i click to add new comment, it should focus on input."
  Applies: chrome-extension comment editor.
  Evidence: [daily/2026-10-20.md](daily/2026-10-20.md).

- Rule: A click anchors a comment to the element under the pointer, never to a commented ancestor.
  Why: user, 2026-10-19: "ok if i add comment to one text in a div, it appears. if i add another message to that div not text it also appears. but if i try to add another text inside that div, it wont let me pick it will put master div. so imagione if i place commment to top tag which is body, it will not let me add other comments to inner dom elements."
  Applies: chrome-extension capture targeting (click, hover chip, hover preview). Supersedes the 2026-10-19 ancestor-walk that treated any hit inside a commented container as a hit on that container.
  Evidence: memory/daily/2026-10-19.md, section "A container comment must not swallow its children".
