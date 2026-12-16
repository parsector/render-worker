# Image pins

On 2026-12-16 on the build host (Linux aarch64), `sudo -n docker buildx imagetools inspect` returned these OCI index digests and platform manifests. Each FROM uses the immutable index with its original tag. The host selects the ARM64 child.

| Build file | Base reference | Platform | Child manifest |
| --- | --- | --- | --- |
| Dockerfile | mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe | linux/arm64 | sha256:c1fb3770019231be1c20b1c336c79af0ab611759a45e30923f9cbaeb50d73d1c |
| deploy/Dockerfile.proxy | node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 | linux/arm64/v8 | sha256:f4e1c2b3f87c1fb0b5f1799f6b59dab1a847c6ad300d9476b2ccf2b7ae3b4313 |

To refresh, inspect each tagged reference on the target architecture, review the index and child manifests, then update the table and Dockerfiles together. Run `node tools/check_images.mjs`, the [seccomp freeze checks](seccomp-profile-v1.md) and both container proofs before accepting a change. The proxy already carried the matching index. The build also checks these references from the build context. `tools/pin_images.sh` separately records the local image IDs for Compose after building.

## Readiness and recovery

The worker image starts a supervisor under Docker's init. The daemon checks proxy policy, credentials, socket permissions and a cold sandbox launch before it binds the RPC socket. An unsuccessful sandbox launch exits 3 with `launch_failed`. Each healthcheck sends a new authenticated `readiness` request to that socket using the first configured token. Only a matching reply with both `ready` and `sandboxVerified` true passes. The deadline is 9 seconds inside Docker's 10-second limit. A busy reply counts as one failed check. The existing 60-second evidence cache remains in effect.

On 192.168.50.10 the cold interval from Docker's worker `StartedAt` to the first successful healthcheck's `End` was 4.695 seconds. The whole project reached healthy in 7.577 seconds including the proxy dependency. The 30-second start period covers the 25-second startup sandbox deadline and a 2-second startup polling interval. The egress test override allows 110 seconds for its additional pre-start browser checks and inherits the actual readiness command.

Chromium runs per job. An unexpected browser disconnect closes admission and drains the worker. Intentional disposal after a job leaves it running. On a worker crash the supervisor can remove only the private socket inode reported by that child. A different or pre-existing socket is left alone. [Health status](https://docs.docker.com/reference/dockerfile/#healthcheck) and [restart policy](https://docs.docker.com/engine/containers/start-containers-automatically/) are separate in standalone Docker. After a bound worker exits unexpectedly the supervisor waits 100 seconds for the three 30-second health polls plus margin, then exits nonzero. This is a fixed outage window. Docker restarts the container through `unless-stopped`. The supervisor does not poll Docker or require a Docker socket. Health failures alone on a still-running daemon do not force a restart.

SIGTERM bypasses that delay and closes admission immediately. Admitted requests keep their deadline and reply flush window. The 40-second stop grace period covers the maximum 30-second job plus cleanup. Both services use `pull_policy: never`. Run `sudo -n python3 tests/lifecycle.py` on the Docker host with the pinned subnets free. It uses a fresh project, verifies both health states and a new instance after each crash, then checks drain and restart with a second real render. Run `sudo -n bash tests/proxy_test.sh` separately to verify the rendered limits, routes and destination policy.
