# PHASE 0 — FEASIBILITY SPIKE RESULTS
Run 2026-12-15 on the build host. Docker 29.10.1, aarch64. Image `render-worker:spike-1`.

## Verdict
- **T0.4 minimal image — PASS.** Builds; runs as uid 1000; no setuid binary inside the browser tree.
- **T0.1 narrow profile — PASS.** Chromium starts with its sandbox, renders, and the gate reads as adequately sandboxed.
- **T0.2 `chrome://sandbox` fixture — PASS.** Exact strings captured; the negative (default profile) fails to launch.
- **T0.3 Hermes remote attach — ANSWERS THE QUESTION, WITH A SCOPE CHANGE.** Hermes supports attaching via `browser.cdp_url` / `BROWSER_CDP_URL`, but this Chromium will not serve DevTools beyond loopback, and Playwright exposes no TCP endpoint at all. The narrow-RPC-for-both-callers plan survives; the CDP alternative does not.

## T0.1 / T0.2 evidence (narrow profile, sandbox ON)
Container flags: `--user 1000:1000 --cap-drop=ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --tmpfs /home/worker --memory 1g --cpus 2 --pids-limit 512 --shm-size 512m --network none`, plus `--security-opt seccomp=seccomp-narrow.json`.

```
[self] uid=1000 seccomp=2 filters=1
render text=render-ok screenshot_bytes=6766
--- chrome processes ---
111 chrome seccomp=2 filters=2
119 chrome seccomp=2 filters=2
123 chrome seccomp=2 filters=2
18  chrome seccomp=2 filters=1
20  chrome_crashpad seccomp=2 filters=1
...
66  chrome seccomp=2 filters=2
--- chrome://sandbox ---
Sandbox Status
Layer 1 Sandbox	Namespace
PID namespaces	Yes
Network namespaces	Yes
Seccomp-BPF sandbox	Yes
Seccomp-BPF sandbox supports TSYNC	Yes
Ptrace Protection with Yama LSM (Broker)	No
Ptrace Protection with Yama LSM (Non-broker)	No

You are adequately sandboxed.
SPIKE_OK
```

Notes that matter:
- The renderer/GPU processes carry **2** seccomp filters against the browser process's **1** — astra's "one more filter on the child" check holds exactly.
- `Ptrace Protection with Yama LSM` reports **No** on this host. Upstream's gate does not require it, but it is a real gap worth recording.
- Negative control, same image and flags but **default** seccomp: `LAUNCH_FAILED Error: browserType.launch: Target page, context or browser has been closed` — the sandbox cannot start, which is the failure the gate exists to catch.

## Profile construction (what actually had to change)
Source: `moby/moby` `vendor/github.com/moby/profiles/seccomp/default.json`, commit `9d58f27ab0a9f63de127e6ab0f6ccc249ef22ec3`, sha256 `6416b477…3053f6`. 61 rules after the delta, `defaultAction: SCMP_ACT_ERRNO`.

Three corrections found by doing it rather than describing it:
1. The [frozen profile comparison](seccomp-profile-v1.md) confirms the default groups `clone`, `clone3` and `unshare` in a **CAP_SYS_ADMIN-gated ALLOW rule**. Remove only those names by membership so the other 23 survive. The explicit ERRNO rule covers `clone3` alone.
2. **The default's generic `clone` rule (mask `0x7E020000`, valueTwo 0) must be preserved.** Deleting it and adding only namespace rules blocks thread creation: node aborts at startup with `uv_thread_create` assertion. The shipped profile therefore has two `clone` rules — generic + namespace.
3. The default already returns errno 38 for `clone3` without `CAP_SYS_ADMIN`. The shipped profile makes that ENOSYS result unconditional.

## T0.4 image notes
- Base `mcr.microsoft.com/playwright:v1.66.0-noble`, Playwright and Chromium pinned to **1.66.0**; browsers at `/opt/pw-browsers` (`chromium-1259`, Chrome for Testing 160.0.8195.19).
- Base image already ships **uid 1000** — creating another fails the build (`useradd` exit 4). Reuse it.
- Ubuntu's standard setuid binaries (`su`, `passwd`, `mount`, `chfn`, `newgrp`, `ssh-keysign`, …) are present. That is normal and harmless under `no-new-privileges`; the requirement is **no setuid binary inside the browser tree**, which holds.
- ESM does not honour `NODE_PATH`: the probe needs a real `node_modules`, so `/app` carries its own Playwright install.

## T0.3 findings (decides the Hermes side)
- Hermes **has a supported attach path**: `browser.cdp_url` in config, or `BROWSER_CDP_URL` in env, consumed by `tools/browser_cdp_tool.py` and `tools/browser_use_cli.py`, documented in the CLI as accepting "WebSocket, HTTP, or host:port".
- But **Chromium 160 will not serve DevTools off-box**: launched with `--remote-debugging-address=0.0.0.0 --remote-debugging-port=9222`, `/proc/net/tcp` shows it bound to `127.0.0.1:9222` only, and a published port cannot reach it.
- **Playwright exposes no TCP endpoint at all**: it drives Chromium over `--remote-debugging-pipe`, so a Playwright-owned browser can never be attached to by another process.
- Consequence: "worker owns the browser and Hermes attaches over CDP" needs either a loopback bridge inside the worker's network namespace or a policy override — and it contradicts the consensus rule of no CDP on any network. **Keep the narrow RPC for both callers; Hermes needs a small RPC client.** T2.7's scope is now known rather than assumed.
- Also confirmed: standalone Chrome with the default seccomp profile dies with the explicit message "No usable sandbox!", naming unprivileged user namespaces — exactly the diagnosis the narrow profile fixes.
