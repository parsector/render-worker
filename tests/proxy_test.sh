#!/bin/bash
# Run on the Docker host with sudo -n. All resources belong to this unique project.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
unset WORKER_IMAGE PROXY_IMAGE
tools/pin_images.sh
mkdir -p /tmp
run=$(mktemp -d /tmp/render-t13.XXXXXXXX)
export WORKER_RUN_DIR=$run WORKER_TOKENS=probe=test-token SOCK=$run/worker.sock
project=$(basename "$run" | tr '[:upper:].' '[:lower:]-')
compose=(docker compose --project-name "$project" --env-file pins.env -f compose.yaml -f ../tests/compose.probe.yaml)
cleanup() {
  local status=$?
  (cd "$root/deploy" && "${compose[@]}" down --timeout 5) || status=1
  rm -rf -- "$run"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
chown 1000:1000 "$run"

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
python3 -c '
import errno, socket, sys
failed = False
for host in ("127.0.0.1", "192.168.50.10", "::1"):
    try:
        with socket.create_connection((host, 3128), timeout=3):
            result = "reachable"
    except OSError as e:
        result = errno.errorcode.get(e.errno, "unknown")
    ok = result == "ECONNREFUSED" or (host == "::1" and result in ("EAFNOSUPPORT", "ENETUNREACH"))
    print(f"host_{host} exit={int(not ok)} reason={result}")
    failed |= not ok
sys.exit(int(failed))
' || failed=1
bash socket_test.sh --running || failed=1
exit "$failed"
