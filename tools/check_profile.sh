#!/bin/bash
# Host-side CI check. No Docker, downloads or writes to the source tree.
set -euo pipefail
cd "$(dirname "$0")/.."
profile="seccomp/docker-$(node -p "require('./tools/profile-pins.json').engine")-narrow.json"
generated=$(mktemp "${TMPDIR:-/tmp}/render-seccomp.XXXXXXXX")
trap 'rm -f -- "$generated"' EXIT
python3 -I -B tools/make_profile.py --output - > "$generated"
if ! cmp -s "$profile" "$generated"; then
  echo "committed_profile_mismatch: $profile differs from frozen regeneration" >&2
  diff -u --label committed --label generated "$profile" "$generated" >&2 || true
  exit 1
fi
node --test --test-reporter=spec test/profile.test.mjs
echo "profile_ok: $(sha256sum "$profile")"
