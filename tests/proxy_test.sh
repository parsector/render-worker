#!/bin/bash
# Run on the Docker host with sudo -n. All resources belong to this unique project.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
unset WORKER_IMAGE PROXY_IMAGE
tools/pin_images.sh
scratch="${TMPDIR:-/tmp}"
mkdir -p "$scratch"
run=$(mktemp -d "$scratch/render-t13.$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX")
export WORKER_RUN_DIR=$run WORKER_TOKENS=probe=test-token SOCK=$run/worker.sock
project=$(basename "$run" | tr '[:upper:].' '[:lower:]-')
compose=(docker compose --project-name "$project" --env-file pins.env -f compose.yaml -f ../tests/compose.probe.yaml)
cleanup() {
  local status=$?
  (cd "$root/deploy" && "${compose[@]}" down) || status=1
  echo "probe artifacts retained in $run"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
chown 1000:1000 "$run"

(cd deploy && "${compose[@]}" config --format json) | python3 tests/host_probe.py --config-only
start=0
(cd deploy && "${compose[@]}" up --detach --wait --wait-timeout 125) || start=$?
if [[ -f $run/checks.log ]]; then cat "$run/checks.log"; fi
echo "compose exit=$start reason=$([[ $start == 0 ]] && echo ready || echo startup_failed)"
(( start == 0 )) || exit "$start"
failed=0
[[ -f $run/checks.passed ]] || failed=1

# Only the two project files are passed to Compose. Neither may publish a port.
if grep -Eq '^[[:space:]]*(ports|network_mode):' deploy/compose.yaml tests/compose.probe.yaml; then
  echo 'published_ports exit=1 reason=unexpected_mapping'
  failed=1
else
  echo 'published_ports exit=0 reason=no_mappings'
fi
(cd deploy && "${compose[@]}" config --format json) | python3 tests/host_probe.py || failed=1
bash socket_test.sh --running || failed=1
exit "$failed"
