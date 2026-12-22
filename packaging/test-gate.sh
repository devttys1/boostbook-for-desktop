#!/bin/bash
# The web app's tests as a release gate, for tools/publish-web.sh (the private tree and the public copy) and
# packaging/build.sh: the node tests (tests/js) and pytest, in the given folder.
#   packaging/test-gate.sh <folder>
# Fails when a suite fails or can't run, and when the browser tests (tests/ui) ran none: without Playwright they all
# skip themselves, and a pytest run that only skips still ends "passed". Prints what passed and what was skipped, with
# the reasons, so a gate line never hides skips.
# PYTEST: the pytest command (default python3 -m pytest), in an environment with the app and its "dev" and "ui" extras
# installed (pip install -e '.[dev,ui]', then python -m playwright install chromium).
set -euo pipefail
DIR="${1:?usage: packaging/test-gate.sh <folder>}"
command -v node >/dev/null || { echo "Test gate: no node for tests/js." >&2; exit 1; }
LOG="$(mktemp)" JUNIT="$(mktemp)"
trap 'rm -f "$LOG" "$JUNIT"' EXIT
(cd "$DIR" && node --test tests/js/*.test.mjs >"$LOG" 2>&1) || { tail -30 "$LOG"; echo "Test gate: tests/js failed in $DIR." >&2; exit 1; }
JS="$(sed -n 's/^ℹ pass //p' "$LOG" | tail -1)"
# python -m puts the folder first on sys.path, so its bmw_service_manager is the one tested. No __pycache__ or
# .pytest_cache is left in the folder (a public copy is scanned afterwards); the JUnit report is outside it.
(cd "$DIR" && PYTHONDONTWRITEBYTECODE=1 ${PYTEST:-python3 -m pytest} -q -p no:cacheprovider --junitxml="$JUNIT" >"$LOG" 2>&1) || {
    tail -30 "$LOG"; echo "Test gate: pytest failed or couldn't run in $DIR (PYTEST=...)." >&2; exit 1; }
# What ran and what skipped, overall and in tests/ui, from the JUnit report.
python3 -I - "$JUNIT" "${JS:-0}" <<'EOF'
import collections, sys, xml.etree.ElementTree as ET
cases = ET.parse(sys.argv[1]).getroot().iter("testcase")
count = collections.Counter()
reasons = collections.Counter()
for c in cases:
    ui = c.get("classname", "").startswith("tests.ui.")
    skip = c.find("skipped")
    kind = "skipped" if skip is not None else "passed"
    count[kind] += 1
    count[("ui", kind)] += 1 if ui else 0
    if skip is not None:
        reasons[(skip.get("message") or "no reason").splitlines()[0][:100]] += 1
print(f"Test gate: tests/js {sys.argv[2]} passed; pytest {count['passed']} passed, {count['skipped']} skipped "
      f"(tests/ui: {count[('ui', 'passed')]} passed, {count[('ui', 'skipped')]} skipped)")
for reason, n in reasons.most_common():
    print(f"  skipped {n}: {reason}")
if count[("ui", "passed")] == 0:
    print("Test gate: tests/ui ran nothing (no Playwright or no browser in PYTEST's environment?).", file=sys.stderr)
    sys.exit(1)
EOF
