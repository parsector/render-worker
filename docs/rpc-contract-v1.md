# Worker RPC contract — v1

The v1 contract is **frozen for implementation** (T1.1), with the v1 additions described in §9.
Transport: Unix domain socket on a shared volume. No TCP, no CDP, no HTTP listener.

## 1. Framing

One request per connection, newline-delimited JSON, UTF-8, no compression.

- Client MUST close the connection after reading one response.
- Worker MUST respond within `timeoutMs + 500ms` or close with `timeout`.
- Maximum request size: 64 KiB. Larger → `422 request_too_large`, connection closed.
- The response limit is 8 MiB including the final newline. The worker can shorten supported payloads and set `truncated: true`. HTML must fit in full or return `413 too_large`.

## 2. Authentication

- Every request carries `auth` in the envelope: a bearer token string.
- The worker compares in constant time against its configured token set.
- One token per caller. Tokens are never shared between mcp-search and the Hermes adapter.
- Missing or wrong token → `401 unauthenticated`. No partial processing, no readiness disclosure beyond `unauthenticated`.

## 3. Request envelope

```json
{
  "apiVersion": "1",
  "auth": "<token>",
  "requestId": "<client-generated, 1-64 chars>",
  "operation": "screenshot | extract | readPage | screen | readiness",
  "url": "https://example.com/page",
  "timeoutMs": 15000,
  "options": {}
}
```

- `apiVersion` must match the worker's contract **major exactly**. Mismatch → `406 version_mismatch`, and the response names both versions.
- `requestId` is echoed unchanged. Duplicate `requestId` within 60s MAY be rejected as `429 duplicate_request`.
- `url` is required for `screenshot`, `extract`, `readPage` and `screen`. It is forbidden for `readiness`.
- `timeoutMs`: 1 000–30 000, default 15 000. Values outside the range → `422 invalid_timeout`.
- `options` is operation-specific (§5). Unknown option keys → `422 unknown_option` (fail closed, never ignored).

## 4. URL policy — enforced by the worker, not the caller

The worker checks the initial URL before starting a browser. It rejects the following inputs.

- any scheme other than `http`/`https` → `422 unsupported_scheme`
- embedded credentials (`user:pass@`) → `422 url_credentials`
- unresolvable hosts → `422 unresolvable_host`
- a resolved address that is private, loopback, link-local, CGNAT, multicast, reserved, or a cloud metadata address → `422 blocked_address`

The worker repeats these checks on **every redirect hop** and every subresource request, including relative and same-host redirects. It follows at most ten main-document HTTP redirects (301, 302, 303, 307 or 308 with a Location). A further redirect returns `502 too_many_redirects` before connecting to that target. A blocked main-document target returns `422 blocked_address` even for `screen`.

The request `url` identifies the starting point. On success, `finalUrl` identifies the final document. Both `screen` and `readPage` also return the final URL as `url` and include `requestedUrl` only when the normalized starting URL differs from it.

## 5. Operations

### 5.1 `readiness` (no `url`)
```json
{ "ready": true, "sandboxVerified": true,
  "instanceId": "<uuid>", "apiVersion": "1",
  "supportedOperations": ["screenshot","extract","readPage","screen"],
  "browser": { "sandboxLayer": "namespace", "pidNamespaces": true, "networkNamespaces": true,
               "seccompBpf": true, "tsyNC": true, "yamaPtraceProtection": false },
  "versions": { "chromium": "160.0.8195.19", "playwright": "1.66.0", "imageDigest": "sha256:…" },
  "profileSha256": "819d5ca4…" }
```
`ready` is true only when a probe render has succeeded in the last 60 s **and** the sandbox self-report matches. Callers register browser-backed tools only on `ready && sandboxVerified`.

### 5.2 `screenshot`
Options: `viewport` `{width: 320-1920, height: 240-1200}`, `capture` `"viewport" | "content" | "fullPage"`, `format` `"png" | "jpeg"`, `quality` `40-90` (jpeg only).
Response: `{ "contentType": "image/png", "data": "<base64, ≤1.5 MiB decoded>", "finalUrl": "...", "truncated": false, "untrusted": true }`

### 5.3 `extract`
Options: `maxLength` (1 000–200 000, default 20 000), `selector` (optional CSS).
Response: `{ "contentType": "text/markdown", "data": "...", "finalUrl": "...", "truncated": false, "untrusted": true }`

### 5.4 `readPage`

The optional `options.format` accepts exactly two string values. Other values and types return `422 unknown_option`.

| Format | `data` | `contentType` | Limit |
|---|---|---|---|
| `"text"` (default when absent) | Visible body text, trimmed as before | `text/plain` | `maxLength` as in §5.3, with `truncated: true` if shortened |
| `"html"` | Serialized main document including the doctype when present | `text/html` | 4 MiB (4,194,304 UTF-8 bytes), inclusive |

Both formats use the same sandbox readiness check and capture the page at the same point after load. HTML includes DOM changes visible at capture time. There is no second navigation, extra wait or text cleanup. Treat the markup as untrusted input for the caller's extractor.

For HTML, `maxLength` is still validated when supplied but only limits text. If the HTML exceeds the byte limit or JSON escaping and metadata push the complete response past 8 MiB, the worker returns `413 too_large` without any partial data. Successful HTML always has `truncated: false`.

For example, `"options": {"format": "html"}` can return

```json
{ "requestId": "page-1", "data": "<!DOCTYPE html><html><head></head><body><main>Hello</main></body></html>",
  "contentType": "text/html", "url": "https://example.com/", "finalUrl": "https://example.com/", "truncated": false, "untrusted": true }
```

Older v1 workers reject an explicit `format` with `unknown_option`, including `"text"`. For an otherwise valid request, callers must treat that refusal as an unsupported capability. The transport succeeded. Omit the field for legacy text compatibility. A caller that needs HTML must not silently substitute text.

### 5.5 `screen` — the triage operation (owner decision, 2026-12-15)

Purpose: give the caller enough evidence to decide **whether to explore a page at all** with a full
agentic browser. It renders once, in isolation, and reports what it saw. It never claims a page is
safe; it reports signals and leaves the judgement to the caller.

Options: `maxLength` (as `extract`), `includeSignals` (default true), `includeContent` (default true).

Response:
```json
{ "verdict": "clean | notable | suspicious",
  "signals": [ { "code": "<signal>", "severity": "info|warn|high", "detail": "<short, no page text>" } ],
  "requestedUrl": "http://example.com/start",
  "redirects": [ { "from": "http://example.com/start", "to": "https://example.com/landing", "status": 302 } ],
  "destinations": [ { "host": "cdn.example.com", "kind": "script|image|xhr|frame|document", "blocked": false } ],
  "destinationsTruncated": false,
  "content": "…",
  "url": "https://example.com/landing", "finalUrl": "https://example.com/landing", "truncated": false, "untrusted": true }
```

`redirects` lists the main document's HTTP redirects in order, with absolute URLs. It is empty for a direct load. A blocked subresource is aborted and recorded in `destinations` and signals. Its redirects do not enter the document chain. An attachment returns a suspicious verdict with a `download_triggered` signal, the attachment URL and empty content. Setting `includeContent` or `includeSignals` to false omits the corresponding field.

`verdict` is derived, not authoritative: `suspicious` if any `high` signal; `notable` if any `warn`;
`clean` otherwise. Callers MUST treat a `clean` verdict as "nothing observed", never as "safe".

Signal codes (closed set, additions only):

| code | severity | observed as |
|---|---|---|
| `blocked_address` | high | a subresource or its redirect resolved to a blocked address |
| `redirect_chain` | info | more than two hops, or a hop that crosses registrable domains |
| `cross_origin_form` | high | a password field inside a form posting to another origin |
| `password_field` | warn | any password input on the page |
| `download_triggered` | high | navigation or click path produced a file download instead of a document |
| `dialog_prompt` | warn | a `beforeunload`, `alert`, `confirm` or `prompt` dialog fired on load |
| `popup_blocked` | warn | the page attempted `window.open` during load |
| `permission_request` | warn | camera, microphone, geolocation, notifications or clipboard access requested |
| `clipboard_write` | high | the page wrote to the clipboard |
| `clipboard_read` | high | the page read from the clipboard |
| `auth_wall` | info | login or paywall markers detected |
| `consent_overlay` | info | a consent banner was present (reported, never clicked) |
| `eval_heavy` | warn | large obfuscated inline script or repeated `eval`/`Function` construction |
| `many_external_scripts` | info | more than 20 third-party script origins |
| `iframe_mixed` | info | cross-origin frames present |
| `no_csp` | info | the document declares no Content-Security-Policy |
| `service_worker` | info | a service worker registered |
| `websocket_open` | info | the page opened a WebSocket |
| `meta_refresh` | warn | the document redirects itself via `meta refresh` |
| `hidden_form_action` | high | a form action pointing at a host that is not the document's origin |

`detail` is a short machine-friendly string, never page content, never a URL with credentials.
`destinations` is capped at 200 entries and sets `destinationsTruncated`.

### 5.6 Which operations the triage flow uses

`screen` first when the caller intends to explore a page interactively; `extract`/`readPage` when it
only needs the text; `screenshot` when text is insufficient. Nothing in the contract lets a caller
act on a page; that remains the caller's own browser, outside the worker.


## 6. Never accepted

`javascript:`, `data:`, `file:`, `blob:` URLs · launch arguments · `--no-sandbox` · cookies in the request · browser handles · session identifiers · local file paths · proxy configuration · arbitrary JavaScript · screenshots of `chrome://` pages.

## 7. Errors

```json
{ "error": { "code": "<code>", "message": "<one sentence>", "retryAfterMs": 0 } }
```
Codes: `unauthenticated` 401 · `version_mismatch` 406 · `unsupported_scheme` 422 · `url_credentials` 422 · `unresolvable_host` 422 · `blocked_address` 422 · `invalid_timeout` 422 · `unknown_option` 422 · `request_too_large` 422 · `duplicate_request` 429 · `busy` 429 · `timeout` 504 · `navigation_failed` 502 · `transport_failed` 502 · `too_many_redirects` 502 · `download_triggered` 422 · `extraction_empty` 200-with-warning · `too_large` 413 · `sandbox_probe_failed` 503 · `internal_error` 500.

| Code | Meaning |
|---|---|
| `navigation_failed` | Origin connection failure or upstream timeout, TLS handshake failure, or reset while fetching the document. DNS refusals retain `unresolvable_host` and the job deadline retains `timeout`. |
| `transport_failed` | Missing or invalid proxy socket, failed CONNECT exchange, malformed or oversized proxy reply, invalid pin, proxy refusal such as port or capacity, or malformed HTTP framing. RPC request and response size errors retain their own codes. |
| `too_many_redirects` | Following the next Location would exceed ten hops. |
| `download_triggered` | A main-document attachment prevents `readPage`, `extract` or `screenshot` from rendering. See §5.5 for `screen`. |
| `internal_error` | Unexpected worker or browser errors, including unclassified route handler exceptions. |

Rules:
- **Never a success envelope when readiness fails.** `503 sandbox_probe_failed` is the only answer in that state.
- `retryAfterMs` only when the worker knows a real wait. Never a guessed backoff.
- `message` is human text and MUST NOT be parsed by callers.

## 8. Isolation guarantees the worker owes its callers

- One fresh browser process and one fresh temporary profile per job; both destroyed on completion and on cancel.
- No persistent storage; rootfs read-only; the only writable paths are tmpfs.
- No outbound network except through the proxy; no default route.
- The worker holds exactly one credential (its own caller tokens), never third-party secrets.

## 9. Versioning

The contract major is carried in `apiVersion`. Changes to error text or option bounds do not bump it. New operations or options normally require a major bump. The optional `readPage` format in §5.4 is an additive exception in `apiVersion: "1"` because omission preserves existing behavior and the response shape is unchanged. Worker image digest and contract major are recorded together in the release notes.

The redirect correction keeps v1 and the existing `finalUrl` field. The URL aliases in §4 and the error codes in §7 are additive. Callers should handle blocked main-document redirects as errors even if older workers returned a suspicious verdict.
