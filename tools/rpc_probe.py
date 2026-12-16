#!/usr/bin/env python3
"""Send one worker RPC over the Unix socket and print a compact verdict."""
import itertools
import json
import os
import socket
import sys

path = os.environ.get("SOCK", "/run/render-worker/worker.sock")
token = os.environ.get("TOKEN", "test-token")
COUNTER = itertools.count(1)

payload = json.loads(sys.argv[1])
payload.setdefault("apiVersion", "1")
payload.setdefault("requestId", "probe-%d-%d" % (os.getpid(), next(COUNTER)))
if payload.get("auth", token) is not None:
    payload.setdefault("auth", token)
if payload.get("url", None) is None:
    payload.pop("url", None)

s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(90)
s.connect(path)
s.sendall(json.dumps(payload).encode() + b"\n")
if os.environ.get("HALFCLOSE") == "1":
    s.shutdown(socket.SHUT_WR)
buf = b""
while True:
    chunk = s.recv(65536)
    if not chunk:
        break
    buf += chunk
s.close()

if not buf:
    print("EMPTY_RESPONSE (server closed without a reply)")
    sys.exit(2)
try:
    out = json.loads(buf.decode())
except Exception:
    print("RAW", buf[:400])
    sys.exit(1)

expected = os.environ.get("EXPECT")
if expected:
    actual = out.get("error", {}).get("code")
    if not actual and out.get("ready") and out.get("sandboxVerified"):
        actual = "ready"
    if not actual and out.get("content") and out.get("finalUrl") == "https://example.com/":
        actual = "content"
    if actual != expected:
        print("unexpected RPC result", actual)
        sys.exit(1)

if "error" in out:
    print(json.dumps(out))
    sys.exit(0)

summary = {k: v for k, v in out.items() if k not in ("content", "data", "report")}
for k in ("content", "data"):
    if k in out:
        summary[k + "_len"] = len(out[k])
if "signals" in out:
    summary["codes"] = sorted({s["code"] for s in out["signals"]})
print(json.dumps(summary, indent=1)[:2500])
