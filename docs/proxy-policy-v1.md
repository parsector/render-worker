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

### Redirects and worker errors

The worker handles main-document Location responses itself. It allows up to ten hops and checks the limit before opening another tunnel. Each permitted hop, even to the same host, needs fresh validation. The worker cancels the intercepted request and starts a new Chromium navigation using the validated target and its socket. Chromium never receives the upstream Location to follow independently. The CONNECT protocol and proxy address policy are unchanged.

The worker maps a main-document `blocked_address` refusal to RPC `blocked_address`, DNS refusals to `unresolvable_host`, and `upstream_error` or `upstream_timeout` to `navigation_failed`. Other CONNECT failures, invalid pins and malformed refusal bodies (including a length mismatch or more than 8,192 bytes) return `transport_failed`. See [RPC errors](rpc-contract-v1.md#7-errors).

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

### Host firewall rules (draft, unapplied)

**Finding on the build host, 2026-12-16 at 16:41 UTC.** The host's existing UFW configuration leaves new TCP connections to both ports subject to the IPv4 filter `OUTPUT` default policy of `DROP`. Host connects from `10.203.13.9` to `10.203.13.10` timed out after 3.003 seconds each on TCP 3128 and the unused TCP 3129. The kernel logged two `[UFW BLOCK]` SYNs per port with the exact source ports (40622 and 32826 respectively), and the `OUTPUT` policy counter rose from 53 to 57 packets, a 240-byte increase. The proxy namespace showed Node listening on `0.0.0.0:3128`, no listener on 3129, and the worker connected from `10.203.13.3` to `10.203.13.2:3128`. The host drops the SYNs before they reach the listener. Docker's forwarding rules do not process these locally generated connections. **No additional host deny is needed for the observed outbound address under the current UFW policy.** An explicit TCP reset would change the observed failure to a refusal.

#### What the host enforces

Captured `iptables -S`, `iptables -t nat -S`, `iptables -S DOCKER-USER` and `nft list ruleset` before, during and after the disposable project. The host uses iptables 1.8.10 with the nf_tables backend. The two views describe the same IPv4 rules. The project-specific rules disappeared on teardown. The outbound bridge was `br-d4f9b96c1be6` and the internal bridge was `br-b98363087695` for this run only. The slim image lacks `ss`, so the host ran `ss -ltnp` in the proxy's network namespace.

| Path | Observed behavior |
| --- | --- |
| Host `filter/OUTPUT` | `ufw-before-output` permits loopback and related/established traffic. `ufw-user-output` has selected allows, including a different bridge's TCP 2375, and none matching either probe. The remaining UFW output chains log and return. The base policy drops unmatched traffic. No blanket bridge-specific deny or port-specific 3128 deny was present. |
| `raw/PREROUTING` | Docker drops traffic to `10.203.13.10` arriving outside its outbound bridge. This ingress hook cannot explain local output. |
| `filter/FORWARD` | Policy DROP. Empty `DOCKER-USER` runs before `DOCKER-FORWARD`. `DOCKER-CT` accepts established/related traffic towards outbound. `DOCKER-INTERNAL` drops traffic entering internal from outside `10.203.13.0/29` and leaving internal for outside that subnet. |
| `DOCKER-BRIDGE` and `DOCKER` | Drop unmatched forwarded ingress to outbound from other interfaces. `DOCKER-FORWARD` accepts outbound-originated forwarding after its checks and allows internal-to-internal traffic. |
| `nat/POSTROUTING` | Masquerades `10.203.13.8/29` leaving outbound. No project port mapping, DNAT or internal masquerade. |
| Same-bridge IPv4 | No native bridge filter was present. `br_netfilter` was unloaded, the bridge iptables sysctl was absent, and the same-bridge IP accept counter stayed at zero despite successful worker connects. The kernel offers bridge nftables and bridge conntrack as modules. |

[Docker's forwarding path](https://docs.docker.com/engine/network/firewall-iptables/#docker-and-iptables-chains) covers routed traffic. [Linux bridge filtering](https://docs.kernel.org/networking/bridge.html#netfilter) explains why a `DOCKER-USER` rule alone cannot enforce the worker port restriction here. The proxy namespace reported IPv4 forwarding enabled. Keep application relay and IP routing separate. The proxy terminates a worker connection on `10.203.13.2` and opens its own outbound connection from `10.203.13.10`. No forwarded subnet-to-subnet exception is required for that operation.

#### Decision by rule

Only H was tested directly by the host port comparison. Other judgments use the active rule inventory, worker probe and namespace observations. The worker had no default route and only IPv4 on its external interface. The draft covers the two pinned IPv4 networks. It leaves local loopback, Docker service discovery and ARP intact.

| ID | Evidence and recommendation |
| --- | --- |
| H | **Redundant with existing UFW.** Optional explicit host rejection for a deterministic reset or protection against a later wider allow. |
| R | **Redundant with Docker's default isolation.** Optional explicit routed deny from outbound to internal. Includes the proxy's outbound IP. Proxy replies use its internal IP. |
| W | **Redundant with Docker's default isolation.** Optional routed deny for worker traffic leaving the internal subnet. |
| I | **Unproven.** No internal gateway or observed worker route to host services. Optional input guard if a host path is introduced. |
| B1 | **Needed with B3/B4.** Preserve the demonstrated worker-to-proxy TCP 3128 path. |
| B2 | **Needed with B4.** Preserve established proxy replies to the worker. |
| B3 | **Needed for explicit port confinement.** The internal bridge has no per-port allowlist. Deny all other bridged IPv4 sent by the worker. |
| B4 | **Needed for an explicit internal receive allowlist.** Deny other bridged IPv4 destined for the dedicated internal subnet, including transit delivered via the dual-homed container. Actual transit was unproven by the host probes. |

#### Commands for a separate, authorized change window

These commands are a draft. None was executed. Recheck the live assignments, UFW policy and Docker chains first. Keep both /29s dedicated to this project while rules exist. Stop on any error or failed health check. Run the following one-line check before the first change and immediately after **each** rule and rollback. The owner must set `HERMES_CONTAINER` to the verified running Hermes container name or ID. This checks DNS, a direct TLS connection, certificate validation, HTTP status and a nonempty response from that container. It was not run during the investigation.

```bash
sudo -n docker exec "${HERMES_CONTAINER:?set the verified Hermes container name or ID}" python3 -c 'import http.client,sys; c=http.client.HTTPSConnection("example.com",timeout=10); c.request("GET","/"); r=c.getresponse(); ok=r.status==200 and bool(r.read(1)); print("hermes_https",r.status,"ok" if ok else "failed"); sys.exit(0 if ok else 1)'
```

H, R, W and I are independent and optional. Insert only the ones selected for the host. The comments identify the exact rollback targets.

```bash
sudo -n iptables -w 5 -I OUTPUT 1 -d 10.203.13.10/32 -p tcp --dport 3128 -m comment --comment rw-H -j REJECT --reject-with tcp-reset
sudo -n iptables -w 5 -I DOCKER-USER 1 -s 10.203.13.8/29 -d 10.203.13.0/29 -m comment --comment rw-R -j DROP
sudo -n iptables -w 5 -I DOCKER-USER 1 -s 10.203.13.3/32 ! -d 10.203.13.0/29 -m comment --comment rw-W -j DROP
sudo -n iptables -w 5 -I INPUT 1 -s 10.203.13.3/32 -m comment --comment rw-I -j DROP
```

For B1–B4 use a dedicated native bridge table. Create it once, abort if it already exists and install both exceptions before either drop. The chain policy leaves unrelated bridges alone. Verify a fresh worker CONNECT and public HTTPS fetch after B3 and B4. Check the per-rule counters with `sudo -n nft -a list chain bridge render_worker_v1 transit`. With H installed, require `ECONNREFUSED` from the host. Without H, the measured UFW baseline is a timeout.

```bash
sudo -n nft create table bridge render_worker_v1
sudo -n nft 'create chain bridge render_worker_v1 transit { type filter hook forward priority 0; policy accept; }'
sudo -n nft 'add rule bridge render_worker_v1 transit ip saddr 10.203.13.3 ip daddr 10.203.13.2 tcp dport 3128 ct state { new, established } counter accept comment "rw-B1"'
sudo -n nft 'add rule bridge render_worker_v1 transit ip saddr 10.203.13.2 ip daddr 10.203.13.3 tcp sport 3128 ct state established ct direction reply counter accept comment "rw-B2"'
sudo -n nft 'add rule bridge render_worker_v1 transit ip saddr 10.203.13.3 counter drop comment "rw-B3"'
sudo -n nft 'add rule bridge render_worker_v1 transit ip daddr 10.203.13.0/29 counter drop comment "rw-B4"'
```

#### Rule-by-rule rollback

Reverse only installed rules. Remove drops before exceptions. [nftables deletes individual rules by handle](https://netfilter.org/projects/nftables/manpage.html). The helper requires one unique numeric handle for the named comment. Stop on a missing or ambiguous match. Remove the empty chain and table only if this change created them and they contain no other objects.

```bash
remove_render_bridge_rule() {
  local handle
  handle=$(sudo -n nft -a list chain bridge render_worker_v1 transit |
    awk -v tag="\"$1\"" 'index($0, "comment " tag) && $(NF-1) == "handle" { print $NF }') || return 1
  [[ $handle =~ ^[0-9]+$ ]] || return 1
  sudo -n nft delete rule bridge render_worker_v1 transit handle "$handle"
}
remove_render_bridge_rule rw-B4
remove_render_bridge_rule rw-B3
remove_render_bridge_rule rw-B2
remove_render_bridge_rule rw-B1
sudo -n nft delete chain bridge render_worker_v1 transit
sudo -n nft delete table bridge render_worker_v1
sudo -n iptables -w 5 -D INPUT -s 10.203.13.3/32 -m comment --comment rw-I -j DROP
sudo -n iptables -w 5 -D DOCKER-USER -s 10.203.13.3/32 ! -d 10.203.13.0/29 -m comment --comment rw-W -j DROP
sudo -n iptables -w 5 -D DOCKER-USER -s 10.203.13.8/29 -d 10.203.13.0/29 -m comment --comment rw-R -j DROP
sudo -n iptables -w 5 -D OUTPUT -d 10.203.13.10/32 -p tcp --dport 3128 -m comment --comment rw-H -j REJECT --reject-with tcp-reset
```

### Host probe interpretation

`tests/proxy_test.sh` compares the live endpoints of the two project containers with the rendered Compose configuration. Missing or extra networks, address, prefix or gateway mismatches fail the suite. Loopback and LAN listeners still fail the host checks.

`host_proxy_outbound` measures TCP access from the host to `10.203.13.10:3128` separately. Its exit field is 0 for reachable, 1 for refused, 2 for timeout and 3 for another error. The default observation mode records the first three outcomes without asserting a firewall state. Other errors fail the run.

A timeout alone cannot identify a drop point. The UFW logs and counters above explain the observed 3- and 10-second timeouts on this host. A refusal can also come from a firewall reset. The two strict modes (`EXPECT_PROXY_OUTBOUND=reachable` and `EXPECT_PROXY_OUTBOUND=ECONNREFUSED`) both fail on the current drop policy. Only if rule H is selected, check for the changed response with `sudo -n EXPECT_PROXY_OUTBOUND=ECONNREFUSED bash tests/proxy_test.sh` during the authorized change window.

## Images and proof

The proxy uses `node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070` (Docker Hub multi-platform index). It runs `node bin/proxyd.mjs` as 1000:1000. Both services run with init, a read-only root, no capabilities, no new privileges, 1 GiB memory and swap total, two CPUs and a 512 PID limit. The worker also uses the shipped narrow seccomp profile, private tmpfs and 512 MiB shared memory.

On the build host, `sudo -n bash tools/pin_images.sh` builds both images and records the local SHA-256 image IDs from Docker image inspection in `deploy/pins.env`. Empty pins prevent startup. Compose uses `pull_policy: never`. Regenerate the pins on each daemon after code changes. To use the deployment, supply `WORKER_TOKENS` and an absolute `WORKER_RUN_DIR` writable by uid 1000. Run Compose from `deploy/` with `--env-file pins.env` and leave shell overrides for the image variables unset.

Run `node --test` locally. On the Docker host run `sudo -n bash verify.sh` for the sandbox control, then `sudo -n bash tests/proxy_test.sh` for the two-service proof. The latter builds and pins both images, uses a unique project, runs worker network and Chromium checks, exercises socket RPC and tears down the project on exit. The test override runs before the worker daemon in the same container. It checks the kernel route table and prints `ip route` when available. It also checks a normal Chromium HTTPS navigation, a page WebTransport attempt and a separate direct-only browser control against the previously reachable address. That control exists only in the probe.

## Deliberate limits

- No forward HTTP requests, SOCKS, CONNECT-UDP, UDP relay or generic DNS service.
- No TLS interception, SNI inspection, payload filtering, protocol detection inside a tunnel or automatic redirect following. CONNECT on port 80 can carry plaintext. Destination and port alone cannot guarantee an application protocol.
- No proxy authentication, request-body processing, connection pooling or fallback to a direct connection.
- No published ports, host firewall edits or changes to the sandbox profile. Access to the outbound bridge and Docker host remains a separate trust boundary.
