# Worker seccomp profile v1

Docker Engine 29.10.1 | Playwright 1.66.0 | Chromium 160.0.8195.19

Proven on Linux aarch64 with Chromium build 1259, uid 1000, `--cap-drop=ALL`, no new privileges and the sandbox enabled. The [Moby source](https://github.com/moby/moby/blob/9d58f27ab0a9f63de127e6ab0f6ccc249ef22ec3/vendor/github.com/moby/profiles/seccomp/default.json) is vendored verbatim. These are SHA-256 digests of the exact files including whitespace and final newlines.

```text
6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6  seccomp/upstream-default.json
ddffcfdf939f4346d0b407c1a4fa2a062dd75a57dbe279a48af60b72c760e400  seccomp/docker-29.10.1-narrow.json
```

## Complete delta

Upstream has 60 rules. The shipped profile has 61. Indices below are zero-based. The architecture map and default `SCMP_ACT_ERRNO` with errno 1 (EPERM) are unchanged. The generator strips four names by membership, retains nonempty groups in order and appends the five entries at indices 56–60. No other fields change.

| Upstream → shipped | Exact change | Reason |
| --- | --- | --- |
| 44 → 44 | Remove `clone`, `clone3` and `unshare` from the 26-name `CAP_SYS_ADMIN` ALLOW group. Keep all other 23 names and the gate. | The worker drops this capability. Dedicated entries below define the entire worker policy for these calls. |
| 45 → 56 | Move the generic ALLOW `clone` unchanged. Argument 0 masked by `0x7e020000` must equal zero. Preserve the `CAP_SYS_ADMIN`, s390 and s390x exclusions. | Ordinary Node and Chromium threads need this path. Removing it caused a libuv thread-creation failure in the spike. |
| 46 → removed | Remove the separate s390/s390x argument-1 ALLOW `clone` rule. | The proven aarch64 target uses argument 0. This freeze makes no s390 compatibility claim. |
| 49 → 57 | Replace `CAP_SYS_CHROOT`-gated `chroot` ALLOW with an unconditional seccomp ALLOW. | Chromium needs chroot during namespace sandbox setup. The container receives no new capability. [Kernel privilege checks](https://man7.org/linux/man-pages/man2/chroot.2.html) still apply in the calling user namespace. |
| New 58, alternative 1 | ALLOW `clone`, argument 0 masked by `0x7e020000` equals `0x10000000` (USER). | Create the user namespace for unprivileged sandbox setup. |
| New 58, alternative 2 | Same mask, value `0x70000000` (USER + PID + NET). | Create the sandbox's combined user, process and network namespaces. |
| New 58, alternative 3 | Same mask, value `0x20000000` (PID). | Allow PID isolation from an existing user namespace. |
| New 59 | ALLOW `unshare` only when argument 0 equals `0x10000000` (USER), without masking. | Permit the user namespace setup step without additional unshare flags. |
| 47 → 60 | Replace the `clone3` ERRNO rule excluding `CAP_SYS_ADMIN` with unconditional `SCMP_ACT_ERRNO`, `errnoRet: 38` (ENOSYS). | Preserve glibc's fallback to flag-filtered `clone`. The no-capability worker still receives ENOSYS. |

## Invariants

- Keep the generic `clone` entry and all three masked alternatives in the single namespace entry. The mask compares namespace flags. Other flag bits do not have to be zero.
- Patch grouped rules **by name membership**, regardless of action. Preserve unrelated names, their order, arguments, errno and gates. In this exact upstream the group is ALLOW. The sole explicit ERRNO entry is the singleton `clone3`. A separate grouped ERRNO fixture verifies the same preservation rule.
- Keep unconditional seccomp permission for `chroot`, exact USER-only `unshare`, and `clone3` ENOSYS. Preserve the [default deny policy](https://docs.docker.com/engine/security/seccomp/) and all capability drops.
- `io_uring_setup`, `io_uring_enter`, `io_uring_register` and `userfaultfd` have no allow entries. `bpf` and `perf_event_open` retain upstream ALLOW gates for `CAP_SYS_ADMIN` or their respective `CAP_BPF` and `CAP_PERFMON` capabilities. With all capabilities dropped, the default denies all six.
- Require a sandboxed browser with one filter and renderer processes with at least two filters and more than the browser. The default-profile control must refuse launch. Static validation alone cannot establish runtime isolation.

## Frozen sandbox evidence

On 2026-12-16, `sudo -n bash verify.sh` on the build host returned 0 for the versions above. The browser reported seccomp mode 2 with one filter. All five renderers reported mode 2 with two filters each. Chromium reported namespace isolation, PID and network namespaces, seccomp-BPF and TSYNC. Both Yama ptrace checks reported No. The screenshot contained 6,766 bytes. With Docker's default profile the same image returned `ready: false`, `launch_failed` and exit 3.

## Regeneration and verification

Run from the repository root with Node 22, Python 3 and Bash. No downloads or Docker are required for these checks.

```bash
bash tools/check_profile.sh
python3 -B tools/make_profile.py --check
node --test
```

The CI command regenerates into temporary storage, compares bytes and verifies the documented digests, pinned dependency versions and rule invariants. The generator verifies both digests against `tools/profile-pins.json`. To inspect a separate copy, use `python3 -B tools/make_profile.py --output /path/to/new-file.json` with a fresh scratch path. With no arguments the tool checks the shipped file or recreates it if missing. It never replaces an existing profile. A generated hash mismatch prints the proposed diff and exits nonzero before writing.

The generator tests in `tests/profile-generator.test.mjs` run on the host. The worker image has no Python dependency. The image runs the independent profile tests in `test/profile.test.mjs`. On the Docker host, `sudo -n bash verify.sh` checks the Engine version, runs the CI check and verifies the actual Playwright and Chromium versions during the sandbox proof.

## Accepting an upstream or browser change

1. In a review branch, obtain the exact Moby default for the intended Engine revision. Record its provenance, inspect the upstream diff and independently verify the new SHA-256. Update the source file, Engine and upstream pins together. For a browser change, update the Playwright package, lock, image and installer together.
2. Keep the existing narrow digest while reviewing the declarative patch. Run the generator with `--check`. Inspect the reported candidate digest and full diff, including all group survivors, capabilities, masks, architectures and errno values. Stop if any additional permission lacks an explicit decision.
3. Only after review, pin the accepted candidate digest and browser pair. Generate to a new scratch path, compare it with the previous profile and promote the reviewed bytes under the matching Engine filename. Update every consumer, the invariant tests, the provenance, the digest block and the delta table. A changed policy requires a new spec version.
4. Run both local checks and repeat the real sandbox proof and default-profile control on the target architecture. Record versions and filter counts here before accepting the change. Never derive the expected digest automatically from an unreviewed output.

## Worker startup permissions

The daemon binds one `WORKER_SOCKET` (default `/run/render-worker/worker.sock`) with mode 0600 from creation. Use a worker-owned 0700 parent. An exposed parent or pre-existing exposed path produces `socket_directory_permissions` or `socket_permissions`. The worker never removes or takes over an existing socket.

For file-backed credentials set `WORKER_TOKEN_FILE` instead of `WORKER_TOKENS`. Use the same one-line token configuration as the environment variable, optionally ending in a newline. Both settings together produce `token_configuration_conflict`. The regular file and its immediate parent must belong to the worker with no group or other permission bits. Suggested modes are 0400 and 0700 respectively. The worker rejects exposed directories (`token_directory_permissions`), exposed files (`token_file_permissions`), missing files and symlinks. Startup refusals emit a reason on stdout and exit 3 before serving RPC. The RPC envelope is unchanged.
