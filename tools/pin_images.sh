#!/bin/bash
# Keep locally built image IDs usable without a registry, push or tag lookup at startup.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/check_images.mjs

build() {
  local id
  id=$(docker build -q -f "$1" .)
  id=$(docker image inspect --format '{{.Id}}' "$id")
  [[ "$id" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo "Invalid image ID for $1" >&2; return 1; }
  printf '%s' "$id"
}

worker=$(build Dockerfile)
proxy=$(build deploy/Dockerfile.proxy)
printf 'WORKER_IMAGE=%s\nPROXY_IMAGE=%s\n' "$worker" "$proxy" > deploy/pins.env
printf 'worker=%s\nproxy=%s\n' "$worker" "$proxy"
