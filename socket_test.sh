#!/bin/bash
# Always exercise RPC with the same isolated topology as the proxy proof.
set -euo pipefail
cd "$(dirname "$0")"
if [[ ${1:-} != --running ]]; then exec bash tests/proxy_test.sh; fi
: "${SOCK:?worker socket required}"
failed=0

probe() {
  local name=$1 expected=$2 result=0
  EXPECT=$expected python3 tools/rpc_probe.py "$3" || result=$?
  if (( result )); then failed=1; fi
  echo "$name exit=$result reason=$([[ $result == 0 ]] && echo "$expected" || echo rpc_check_failed)"
}

probe readiness ready '{"operation":"readiness"}'
probe screen content '{"operation":"screen","url":"https://example.com/","timeoutMs":25000}'
probe blocked blocked_address '{"operation":"screen","url":"http://127.0.0.1:8080/"}'
TOKEN=wrong probe auth unauthenticated '{"operation":"readiness"}'
probe version version_mismatch '{"operation":"readiness","apiVersion":"2"}'
HALFCLOSE=1 probe halfclose ready '{"operation":"readiness"}'
probe after_halfclose ready '{"operation":"readiness"}'
exit "$failed"
