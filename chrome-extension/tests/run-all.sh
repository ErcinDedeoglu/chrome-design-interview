#!/bin/sh
# One-click test entrypoint for the UX Feedback Chrome extension.
#
# Usage:
#   sh chrome-extension/tests/run-all.sh          # full suite (headless + real Chrome)
#   sh chrome-extension/tests/run-all.sh --fast   # headless + syntax only, no browser
#
# Exit codes: 0 = every selected check passed; 1 = at least one check failed;
# 2 = usage error. The full suite deliberately fails when Chrome for Testing is
# missing instead of silently skipping the browser checks.

set -u

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd) || exit 1
cd "$ROOT" || exit 1

FAST=0
for arg in "$@"; do
  case "$arg" in
    --fast) FAST=1 ;;
    -h|--help)
      sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "run-all: unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

failed=0
total_start=$(date +%s)

step() {
  label=$1
  shift
  echo ""
  echo "== $label"
  start=$(date +%s)
  "$@"
  code=$?
  end=$(date +%s)
  echo "-- $label: exit $code, $((end - start))s"
  if [ "$code" -ne 0 ]; then
    failed=$((failed + 1))
  fi
  return 0
}

step "syntax: content.js" node --check chrome-extension/scripts/content.js
step "syntax: background.js" node --check chrome-extension/scripts/background.js
step "syntax: comment-storage.js" node --check chrome-extension/scripts/comment-storage.js
step "syntax: popup.js" node --check chrome-extension/popup/popup.js
step "syntax: content.test.js" node --check chrome-extension/tests/content.test.js
step "syntax: browser-ac.js" node --check chrome-extension/tests/browser-ac.js
step "manifest: JSON parse" node -e 'JSON.parse(require("fs").readFileSync("chrome-extension/manifest.json", "utf8"))'
step "headless: content.test.js" node chrome-extension/tests/content.test.js

if [ "$FAST" -eq 1 ]; then
  echo ""
  echo "== fast mode: browser acceptance suite skipped by request"
else
  step "browser: browser-ac.js" node chrome-extension/tests/browser-ac.js
fi

total_end=$(date +%s)
echo ""
echo "== run-all summary: $failed failed step(s), $((total_end - total_start))s total"
if [ "$failed" -ne 0 ]; then
  echo "RESULT: FAIL"
  exit 1
fi
echo "RESULT: PASS"
exit 0
