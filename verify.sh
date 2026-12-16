#!/bin/bash
# Build the worker image and prove the sandbox inside it.
# Runs on the build host via sudo. Nothing is published; every container is removed.
set -eu
set -o pipefail
cd "$(dirname "$0")"
LOG=verify-$(date +%Y%m%dT%H%M%S).log
exec > >(tee -a "$LOG") 2>&1
echo "=== verify start $(date -Is)"

echo "=== frozen seccomp inputs"
engine=$(docker version --format '{{.Server.Version}}')
expected=$(node -p "require('./tools/profile-pins.json').engine")
if [[ $engine != "$expected" ]]; then
  echo "engine_version_mismatch: expected $expected, got $engine" >&2
  exit 14
fi
bash tools/check_profile.sh

echo "=== build"
node tools/check_images.mjs
docker build -q -t render-worker:dev . || { echo BUILD_FAILED; exit 10; }
docker image inspect render-worker:dev --format 'image={{.Id}}'

FLAGS=(--rm --user 1000:1000 --cap-drop=ALL --security-opt no-new-privileges --read-only
  --tmpfs /tmp:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700
  --memory 1g --memory-swap 1g --cpus 2 --pids-limit 512 --shm-size 512m --init
  --network none)
PROFILE="$(pwd)/seccomp/docker-$engine-narrow.json"

echo "=== unit suite inside the container (browser test stays skipped)"
unit_exit=0
unit_output=$(docker run "${FLAGS[@]}" --security-opt seccomp="$PROFILE" \
  --entrypoint node render-worker:dev --test 2>&1) || unit_exit=$?
printf '%s\n' "$unit_output" | tail -n 12
echo "unit_exit=$unit_exit"

echo "=== sandbox proof: real Chromium, shipped profile, no network"
narrow_exit=0
narrow_output=$(docker run "${FLAGS[@]}" --security-opt seccomp="$PROFILE" \
  --entrypoint node render-worker:dev tools/verify_sandbox.mjs 2>&1) || narrow_exit=$?
printf '%s\n' "$narrow_output" | tail -n 40
echo "narrow_exit=$narrow_exit"

echo "=== control: same image, DEFAULT profile (must refuse to render)"
default_exit=0
default_output=$(docker run "${FLAGS[@]}" \
  --entrypoint node render-worker:dev tools/verify_sandbox.mjs 2>&1) || default_exit=$?
printf '%s\n' "$default_output" | tail -n 8
echo "default_exit=$default_exit"

if (( default_exit != 3 )); then
  echo "CONTROL_FAILED: expected a sandbox refusal (exit 3), got exit $default_exit" >&2
  exit 13
fi
if (( unit_exit != 0 )); then
  echo "UNIT_FAILED: exit $unit_exit" >&2
  exit 11
fi
if (( narrow_exit != 0 )); then
  echo "NARROW_FAILED: expected readiness (exit 0), got exit $narrow_exit" >&2
  exit 12
fi

echo "=== done $(date -Is)"
