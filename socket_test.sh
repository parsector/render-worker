#!/bin/bash
# Socket-level end-to-end proof for the worker. Runs on the build host via sudo.
# The worker joins the DEFAULT bridge here ONLY to reach one public fixture page
# (example.com). Egress hardening is a later stage and this container is removed after.
set -u
set -o pipefail
cd "$(dirname "$0")"
LOG=socket-$(date +%Y%m%dT%H%M%S).log
exec > >(tee -a "$LOG") 2>&1
echo "=== socket test start $(date -Is)"

RUN=$(mktemp -d /tmp/rpc.XXXXXX)
chmod 0777 "$RUN"
PROFILE="$(pwd)/seccomp/docker-29.10.1-narrow.json"

echo "=== rebuild image so the container matches this tree"
docker build -q -t render-worker:dev . || { echo BUILD_FAILED; exit 10; }

docker run -d --name rpc-test \
  --user 1000:1000 --cap-drop=ALL --security-opt no-new-privileges \
  --security-opt seccomp="$PROFILE" --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700 \
  --memory 1g --memory-swap 1g --cpus 2 --pids-limit 512 --shm-size 512m --init \
  --network bridge \
  -e WORKER_SOCKET=/run/render-worker/worker.sock \
  -e WORKER_TOKENS=probe=test-token \
  -e WORKER_IMAGE_DIGEST=sha256:local-dev \
  -v "$RUN":/run/render-worker:rw \
  --entrypoint sh render-worker:dev -c 'node /app/tools/dev_proxy.mjs & exec node /app/bin/workerd.mjs' >/dev/null \
  || { echo RUN_FAILED; exit 10; }

for i in $(seq 1 40); do
  [ -S "$RUN/worker.sock" ] && break
  sleep 0.5
done
ls -l "$RUN" || true
sleep 2
echo "--- container status"; docker ps --filter name=rpc-test --format '{{.Status}}'
echo "--- worker log head"; docker logs rpc-test 2>&1 | head -10

export SOCK="$RUN/worker.sock"

echo "=== 1. readiness"
docker exec -i rpc-test true 2>/dev/null || true
python3 tools/rpc_probe.py '{"operation":"readiness","url":null}'
echo "readiness_exit=$?"

echo "=== 2. screen a public page"
python3 tools/rpc_probe.py '{"operation":"screen","url":"https://example.com/","timeoutMs":25000}'
echo "screen_exit=$?"

echo "=== 3. blocked address (loopback) must be 422"
python3 tools/rpc_probe.py '{"operation":"screen","url":"http://127.0.0.1:8080/"}'
echo "blocked_exit=$?"

echo "=== 4. wrong token must be 401"
TOKEN=wrong python3 tools/rpc_probe.py '{"operation":"readiness","url":null}'
echo "auth_exit=$?"

echo "=== 5. version mismatch must be 406"
python3 tools/rpc_probe.py '{"operation":"readiness","url":null,"apiVersion":"2"}'
echo "version_exit=$?"

echo "=== 6. half-close after a complete request must still be answered"
HALFCLOSE=1 python3 tools/rpc_probe.py '{"operation":"readiness"}'
echo "halfclose_exit=$?"

echo "=== 7. the slot must be free right after the half-close reply"
python3 tools/rpc_probe.py '{"operation":"readiness"}'
echo "after_halfclose_exit=$?"

echo "=== cleanup"
docker rm -f rpc-test >/dev/null 2>&1
sudo -n rm -rf "$RUN" 2>/dev/null || rm -rf "$RUN"
echo "=== done $(date -Is)"
