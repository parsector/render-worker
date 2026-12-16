#!/usr/bin/env python3
"""Run as sudo -n python3 tests/lifecycle.py. Only signal this fresh project's worker."""
import concurrent.futures
import datetime
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT / "deploy")
token = uuid.uuid4().hex
project = "rw-life-" + uuid.uuid4().hex[:12]
worker = project + "-worker-1"
proxy = project + "-proxy-1"
compose = ["docker", "compose", "--project-name", project, "--env-file", "pins.env", "-f", "compose.yaml"]
run_dir = Path(tempfile.mkdtemp(prefix=project + "-", dir="/tmp"))
os.chown(run_dir, 1000, 1000)
os.environ.update(WORKER_RUN_DIR=str(run_dir), WORKER_TOKENS="probe=" + token)
for variable in ("WORKER_IMAGE", "PROXY_IMAGE"):
    os.environ.pop(variable, None)


def check(ok, detail):
    if not ok:
        raise RuntimeError(detail)


def inspect(container, template):
    return subprocess.check_output(["docker", "container", "inspect", "-f", template, container],
                                   text=True, timeout=6).strip()


def health(container):
    return inspect(container, "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}")


def up():
    subprocess.run([*compose, "up", "--detach", "--wait", "--wait-timeout", "65"], check=True)
    for container in (worker, proxy):
        check(health(container) == "running healthy", container + " not healthy")


def rpc(operation="readiness"):
    request = dict(auth=token, apiVersion="1", requestId=uuid.uuid4().hex,
                   operation=operation, timeoutMs=30000)
    if operation != "readiness":
        request["url"] = "https://example.com/"
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(32)
        client.connect(str(run_dir / "worker.sock"))
        client.sendall(json.dumps(request).encode() + b"\n")
        client.shutdown(socket.SHUT_WR)
        with client.makefile("rb") as stream:
            wire = stream.read(8388609)
    check(wire.endswith(b"\n") and wire.count(b"\n") == 1, "truncated RPC frame")
    result = json.loads(wire)
    check(result.get("requestId") == request["requestId"], "incorrect requestId")
    return result


def ready():
    result = rpc()
    check(result.get("ready") is True and result.get("sandboxVerified") is True,
          "readiness refused: " + str(result.get("error", {}).get("code")))
    return result["instanceId"]


# Verify the process list in this container immediately before signalling a PID.
# During normal service there is no resident browser. Wait for a real render.
process_probe = r"""
const {execFileSync} = require('node:child_process');
const action = process.argv[1];
const until = Date.now() + 7000;
function find() {
  const processes = execFileSync('ps', ['-eo', 'pid=,ppid=,comm=,args='], {encoding:'utf8'})
    .trim().split('\n').map(line => line.trim().split(/\s+/));
  const daemon = processes.find(p => p[2] === 'node' && p[4] === '/app/bin/workerd.mjs');
  if (!daemon) throw Error('worker PID missing');
  const root = processes.find(p => p[2] === 'chrome' && p[1] === daemon[0] &&
    p.some(arg => arg.startsWith('--user-data-dir=/tmp/render-worker-')) &&
    !p.some(arg => arg.startsWith('--type=')));
  const target = action === 'worker' ? daemon : root;
  if (!target || (root && !processes.some(p => p[2] === 'chrome' && p.includes('--type=renderer')))) {
    if (Date.now() > until) throw Error('no active render');
    return setTimeout(find, 30);
  }
  if (action !== 'term') process.kill(Number(target[0]), 'SIGKILL');
  console.log(target[0]);
}
find();
"""


def signal_case(action):
    before = ready()
    restarts = int(inspect(worker, "{{.RestartCount}}"))
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        render = None if action == "worker" else pool.submit(rpc, "screen")
        pid = subprocess.check_output(["docker", "exec", worker, "node", "-e", process_probe, action],
                                      text=True, timeout=12).strip()
        start = time.monotonic()
        if action == "term":
            check(not render.done(), "render finished before SIGTERM")
            subprocess.run(["docker", "kill", "--signal=SIGTERM", worker], check=True,
                           stdout=subprocess.DEVNULL)
        if render:
            result = render.result(timeout=32)
            code = result.get("error", {}).get("code")
            check(code in ("timeout", "navigation_failed", "internal_error", "sandbox_probe_failed")
                  or (not code and result.get("content")), "unexpected render reply")
            print(f"{action}_render exit=0 reason={code or 'drained'} frame=complete pid={pid}", flush=True)

    if action == "term":
        while time.monotonic() - start < 40:
            if health(worker).startswith("exited"):
                break
            time.sleep(.25)
        check(inspect(worker, "{{.State.ExitCode}} {{.State.Running}}") == "0 false", "unclean stop")
        up()
        check(ready() != before and rpc("screen").get("content"), "slot not released on restart")
        print("sigterm exit=0 reason=clean_stop next_render=ok", flush=True)
        return

    unhealthy = None
    while time.monotonic() - start < 145:
        state = health(worker)
        if state == "running unhealthy" and unhealthy is None:
            unhealthy = time.monotonic() - start
            print(f"{action}_health exit=0 reason=unhealthy seconds={unhealthy:.2f}", flush=True)
        if state == "running healthy" and int(inspect(worker, "{{.RestartCount}}")) > restarts:
            check(unhealthy is not None, "restart without observed unhealthy state")
            check(ready() != before, "worker instance unchanged")
            print(f"{action}_restart exit=0 reason=ready seconds={time.monotonic()-start:.2f}", flush=True)
            return
        time.sleep(1)
    raise RuntimeError(action + " recovery exceeded 145s")


def no_profile():
    image = inspect(worker, "{{.Image}}")
    result = subprocess.run(["docker", "run", "--rm", "--network", "none", "--init",
        "--cap-drop=ALL", "--security-opt", "no-new-privileges", "--read-only",
        "--tmpfs", "/tmp:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700",
        "--tmpfs", "/run/render-worker:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700",
        "--memory", "1g", "--memory-swap", "1g", "--cpus", "2", "--pids-limit", "512",
        "--shm-size", "512m", "-e", "WORKER_TOKENS", image],
        capture_output=True, timeout=35, text=True)
    check(result.returncode == 3 and json.loads(result.stdout) == {"ready": False, "reasons": ["launch_failed"]},
          f"default profile failed control: exit={result.returncode} result={result.stdout[:200]}")
    print("default_seccomp exit=0 reason=launch_failed worker_exit=3", flush=True)


def main():
    subprocess.run(["../tools/pin_images.sh"], check=True)
    start = time.monotonic()
    try:
        up()
        ready()
        started = inspect(worker, "{{.State.StartedAt}}")
        first = json.loads(inspect(worker, "{{json .State.Health.Log}}"))
        passed = next(record for record in first if record["ExitCode"] == 0)
        cold = datetime.datetime.fromisoformat(passed["End"]) - datetime.datetime.fromisoformat(started)
        print(f"compose_up exit=0 proxy=healthy worker=healthy cold_seconds={cold.total_seconds():.3f} "
              f"project_seconds={time.monotonic()-start:.3f}", flush=True)
        no_profile()
        for action in ("browser", "worker", "term"):
            signal_case(action)
        check(health(proxy) == "running healthy" and inspect(proxy, "{{.RestartCount}}") == "0",
              "proxy interrupted")
        print("proxy_health exit=0 reason=healthy restarts=0", flush=True)
    finally:
        subprocess.run([*compose, "down"], check=True)


if __name__ == "__main__":
    main()
