#!/usr/bin/env python3
"""Send one worker RPC over the Unix socket and print a compact verdict."""
import json
import os
import socket
import sys

path = os.environ.get("SOCK", "/run/render-worker/worker.sock")
token = os.environ.get("TOKEN", "test-token")
payload = json.loads(sys.argv[1])
payload.setdefault("apiVersion", "1")
payload.setdefault("requestId", "probe-1")
if payload.get("auth", token) is not None:
    payload.setdefault("auth", token)

s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(60)
s.connect(path)
s.sendall(json.dumps(payload).encode() + b"\n")
s.shutdown(socket.SHUT_WR)
buf = b""
while True:
    chunk = s.recv(65536)
    if not chunk:
        break
    buf += chunk
s.close()

try:
    out = json.loads(buf.decode())
except Exception:
    print("RAW", buf[:400])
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
