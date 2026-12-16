# Render worker egress policy v1

The proxy accepts one HTTP/1.0 or HTTP/1.1 CONNECT per TCP connection. The target must be an ASCII DNS name, IPv4 literal or bracketed IPv6 literal followed by an explicit `:80` or `:443`. A validated request receives `HTTP/1.1 200 Connection Established` with a `Proxy-Address` response header containing the chosen literal. Everything after the header terminator is opaque tunnel data. The proxy consumes the entire request header, including any Host, cookies and authorization fields. It never writes those fields upstream.

## Decisions and wire format

A refusal has `Content-Type: application/json`, a byte length and `Connection: close`. The client receives one body, then EOF. A typical refusal is

```json
{"error":{"code":"blocked_address","message":"Destination address is blocked.","addressClass":"rfc1918"}}
```

| Code | When | Wire status |
| --- | --- | --- |
| `method_not_allowed` | HTTP method other than CONNECT, including an absolute-URI GET | 403 |
| `authority_invalid` | Missing host, invalid request line or headers, credentials, malformed port text, brackets or non-HTTP input | 400 |
| `port_not_allowed` | Valid host with no port, an empty port or a numeric port other than the exact strings 80 and 443 | 403 |
| `blocked_address` | Literal or any answer fails the shared address policy. Includes `error.addressClass` | 403 |
| `dns_failure` | Lookup failed | 403 |
| `no_addresses` | Lookup returned an empty set | 403 |
| `header_too_large` | More than 8,192 bytes through the final CRLF pair | 400 |
| `client_timeout` | Header incomplete 5 seconds after accept | 400 |
| `upstream_timeout` | DNS plus TCP setup exceeded 10 seconds or the TCP connect timed out | 403 |
| `upstream_error` | Upstream connection failed before a tunnel was established | 403 |
| `capacity_exceeded` | All 32 connection slots are occupied, including pending handshakes | 403 |
| `connected` | All answers passed and the pinned TCP connection succeeded | 200 |

Deadlines for headers and connection setup are absolute. No second HTTP response is sent after the 200. An idle tunnel closes after 60 seconds. TCP FIN propagates independently in each direction so the upstream can finish a reply after the client half-closes.

Each decision writes one JSON line to stdout with `timestamp`, `requestId`, `host`, `port`, `addresses`, `chosenAddress`, `decision` (allow or deny), `code` and the applicable `addressClass`. Unavailable fields are null or an empty list. The request ID is a proxy-generated UUID. Raw requests, headers, payloads, resolver exceptions and credentials stay out of logs.

## Resolution and address classes

For a name, the proxy calls `node:dns/promises.lookup(host, {all: true, verbatim: true})` once. Literals skip lookup. Every answer goes through `isBlocked` in [the shared policy](../src/policy.mjs). One blocked answer rejects the entire set, even if a public answer comes first. The first blocked address determines the class. Only after all answers pass does the proxy dial the first address literal. There is no retry or second name lookup. A late DNS result cannot start a connection after timeout.

| Class | Meaning and examples |
| --- | --- |
| `rfc1918` | Private IPv4 in 10/8, 172.16/12 or 192.168/16 |
| `loopback` | 127/8 or ::1 |
| `link_local` | IPv4 or IPv6 link-local, excluding specific metadata endpoints |
| `metadata` | 169.254.169.254, 168.63.129.16 and fd00:ec2::254 |
| `cgnat` | Shared IPv4 space 100.64/10 |
| `reserved` | Special-use and documentation ranges, non-global IPv6 without a more specific class, invalid or scoped resolver output |
| `multicast` | 224/4 and ff00::/8 |
| `translated` | IPv4-compatible, mapped or translated IPv6, NAT64 prefixes and 6to4 |
| `unspecified` | 0.0.0.0 or :: |

The class names describe the existing deny policy. IPv6 must also be in 2000::/3. The classification and boolean decision share a single range definition.

## Worker and network topology

```text
RPC client
    | bind-mounted Unix socket, mode 0600
    v
worker (Node + sandboxed Chromium)
    | internal bridge only, isolated IPv4 gateway mode
    | HTTP CONNECT to proxy:3128
    v
proxy (0.0.0.0:3128 in its network namespace)
    | outbound bridge
    +----> DNS lookup
    +----> validated public IP on TCP 80 or 443
```

The worker has no outbound bridge. The [isolated Docker bridge mode](https://docs.docker.com/engine/network/port-publishing/#gateway-modes) leaves the internal bridge without a host gateway address. Docker resolves the service name locally. Worker DNS forwarding points at its own loopback. Neither service publishes a host port. Host-port tests cover loopback and the host LAN address. A host process with a route to the proxy's **outbound container IP** may still reach its wildcard listener directly. Host-level filtering is outside this deployment.

With `RENDER_PROXY_URL=http://proxy:3128`, the worker first requires a 403 `blocked_address` for a loopback CONNECT. Failure prints a typed `sandbox_probe_failed` refusal with reason `proxy_unavailable` and exits 3 before RPC bind. Chromium has one fixed proxy, no implicit loopback bypass, QUIC disabled and a resolver exception only for the proxy. The sandbox gate remains in effect.

The worker still validates URL syntax, credentials and literals locally. For intercepted HTTP(S) requests it opens CONNECT during validation, rechecks the returned IP and hands the **same socket** to the existing transport. This allows pre-browser policy decisions without a public DNS path in the worker. The original host remains the HTTP and TLS identity. Each redirect and subresource gets a fresh decision. Cancellation closes unused tunnels. With the variable absent, the existing Unix-socket transport and blocked Chromium network configuration remain in effect.

### Fixed IPv4 assignments

| Network | Subnet | Gateway | Service address |
| --- | --- | --- | --- |
| `internal` | `10.203.13.0/29` | None (isolated) | Proxy `10.203.13.2:3128`, worker `10.203.13.3` |
| `outbound` | `10.203.13.8/29` | `10.203.13.9` | Proxy `10.203.13.10:3128` |

On 2026-12-16, before choosing these adjacent, disjoint /29s, we listed every Docker network on `192.168.50.10`, inspected IPAM and checked all IPv4 and IPv6 routing tables. The addresses below were excluded.

| Range | Existing use on the host |
| --- | --- |
| `172.17.0.0/16` | Docker's default `bridge`, gateway `172.17.0.1`, reserved even with the link down |
| `172.18.0.0/16` | `beszel_default`, gateway `172.18.0.1` |
| `172.19.0.0/16` | `hermes_hermes_net`, gateway `172.19.0.1` |
| `192.168.50.0/24` | LAN on `eth0`, host `192.168.50.10`, default next hop `192.168.50.1` |
| `127.0.0.0/8` | Host loopback |

Docker's `host` and `none` networks had no IPAM subnets. The default route is a fallback. All specific local and broadcast IPv4 entries were within the ranges above. IPv6 entries were loopback, link-local and multicast only. The fixed pools can be in use by only one project at a time on this daemon.

### Host firewall handoff

These are proposed rules for the separately authorized host step. Keep the worker exception first. [Docker processes forwarded traffic through DOCKER-USER](https://docs.docker.com/engine/network/firewall-iptables/#docker-and-iptables-chains). [Locally generated traffic uses OUTPUT](https://man7.org/linux/man-pages/man8/iptables.8.html).

| Chain | Match and action for new connections |
| --- | --- |
| `DOCKER-USER` | Permit worker `10.203.13.3` to internal proxy `10.203.13.2` on TCP 3128. |
| `DOCKER-USER` | Reject other forwarded sources to `10.203.13.2` on TCP 3128. |
| `DOCKER-USER` | Reject forwarded access to `10.203.13.10` on TCP 3128, including traffic from other bridges. |
| `OUTPUT` | Reject host connections to `10.203.13.10` on TCP 3128 with a TCP reset. |
| `OUTPUT` | Reject host connections to `10.203.13.2` on TCP 3128 with a TCP reset if a route ever exists. |

Keep the proxy's own DNS and public TCP 80/443 egress and established replies intact. No host rules are installed by this project.

### Host probe interpretation

`tests/proxy_test.sh` compares the live endpoints of the two project containers with the rendered Compose configuration. Missing or extra networks, address, prefix or gateway mismatches fail the suite. Loopback and LAN listeners still fail the host checks.

`host_proxy_outbound` measures TCP access from the host to `10.203.13.10:3128` separately. Its exit field is 0 for reachable, 1 for refused, 2 for timeout and 3 for another error. The default observation mode records the first three outcomes without asserting a firewall state. Other errors fail the run. A timeout is inconclusive. To require the pre-firewall exposure, run `sudo -n EXPECT_PROXY_OUTBOUND=reachable bash tests/proxy_test.sh`. To require an explicit refusal after the host change, run `sudo -n EXPECT_PROXY_OUTBOUND=ECONNREFUSED bash tests/proxy_test.sh`. Both strict modes fail on timeout.

On 2026-12-16 the host selected the outbound bridge with source `10.203.13.9`, but connections to `10.203.13.10:3128` timed out at both 3 and 10 seconds. The expected pre-firewall reachability remains unconfirmed. Compare subsequent measurements against this observed baseline.

## Images and proof

The proxy uses `node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070` (Docker Hub multi-platform index). It runs `node bin/proxyd.mjs` as 1000:1000. Both services run with init, a read-only root, no capabilities, no new privileges, 1 GiB memory and swap total, two CPUs and a 512 PID limit. The worker also uses the shipped narrow seccomp profile, private tmpfs and 512 MiB shared memory.

On the build host, `sudo -n bash tools/pin_images.sh` builds both images and records the local SHA-256 image IDs from Docker image inspection in `deploy/pins.env`. Empty pins prevent startup. Compose uses `pull_policy: never`. Regenerate the pins on each daemon after code changes. To use the deployment, supply `WORKER_TOKENS` and an absolute `WORKER_RUN_DIR` writable by uid 1000. Run Compose from `deploy/` with `--env-file pins.env` and leave shell overrides for the image variables unset.

Run `node --test` locally. On the Docker host run `sudo -n bash verify.sh` for the sandbox control, then `sudo -n bash tests/proxy_test.sh` for the two-service proof. The latter builds and pins both images, uses a unique project, runs worker network and Chromium checks, exercises socket RPC and tears down the project on exit. The test override runs before the worker daemon in the same container. It checks the kernel route table and prints `ip route` when available. It also checks a normal Chromium HTTPS navigation, a page WebTransport attempt and a separate direct-only browser control against the previously reachable address. That control exists only in the probe.

## Deliberate limits

- No forward HTTP requests, SOCKS, CONNECT-UDP, UDP relay or generic DNS service.
- No TLS interception, SNI inspection, payload filtering, protocol detection inside a tunnel or automatic redirect following. CONNECT on port 80 can carry plaintext. Destination and port alone cannot guarantee an application protocol.
- No proxy authentication, request-body processing, connection pooling or fallback to a direct connection.
- No published ports, host firewall edits or changes to the sandbox profile. Access to the outbound bridge and Docker host remains a separate trust boundary.
