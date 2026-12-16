# Image pins

On 2026-12-16 on the build host (Linux aarch64), `sudo -n docker buildx imagetools inspect` returned these OCI index digests and platform manifests. Each FROM uses the immutable index with its original tag. The host selects the ARM64 child.

| Build file | Base reference | Platform | Child manifest |
| --- | --- | --- | --- |
| Dockerfile | mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe | linux/arm64 | sha256:c1fb3770019231be1c20b1c336c79af0ab611759a45e30923f9cbaeb50d73d1c |
| deploy/Dockerfile.proxy | node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 | linux/arm64/v8 | sha256:f4e1c2b3f87c1fb0b5f1799f6b59dab1a847c6ad300d9476b2ccf2b7ae3b4313 |

To refresh, inspect each tagged reference on the target architecture, review the index and child manifests, then update the table and Dockerfiles together. Run `node tools/check_images.mjs`, the [seccomp freeze checks](seccomp-profile-v1.md) and both container proofs before accepting a change. The proxy already carried the matching index. The build also checks these references from the build context. `tools/pin_images.sh` separately records the local image IDs for Compose after building.
