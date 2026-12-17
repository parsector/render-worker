# Render worker

A small service that opens web pages in a real Chrome browser and returns the result: a screenshot, the page text, the rendered HTML, or a quick safety check. Other programs talk to it through a file on the same machine (a Unix socket). It never opens a network port.

## Why it exists

Chrome's own sandbox does not work inside many locked-down containers. When a program needs to render a page there, the usual shortcut is to launch Chrome with `--no-sandbox`. That puts a full browser, running untrusted pages all day, next to your SSH keys and your home folder.

This project does the opposite. Chrome runs with its sandbox **on**, inside a container that has nothing worth stealing: no home folder, no keys, no access to your local network, a read-only filesystem, and no extra privileges. The only way out is a small proxy that allows public web addresses on ports 80 and 443.

If the sandbox cannot be proven at startup, the worker refuses to serve. It does not fall back to running without one.

## What it can do

- `screenshot` — a PNG or JPEG of the page
- `extract` — the readable text of the page
- `readPage` — the rendered HTML, or just the text
- `screen` — a cheap first look: how does this page behave, which hosts does it contact
- `readiness` — am I healthy, and is the sandbox really on

## What you need

- Linux with Docker
- User namespaces allowed. Check with `unshare -U true` — silence and exit code 0 means yes. This is the default on most distributions.
- Node.js 22 or newer, only if you want to run the test suite locally

Tested on ARM64 only. The images and the syscall profile are architecture-portable, but x86_64 has not been run.

## Run it

1. Build the two images:

   ```bash
   bash tools/pin_images.sh
   ```

   This builds the worker and the proxy, and writes their image IDs into `deploy/pins.env`. Nothing is pushed to a registry.

2. Make a folder for the socket, owned by user 1000:

   ```bash
   sudo install -d -o 1000 -g 1000 /run/render-worker
   ```

   Any absolute path works; the worker refuses to start if the folder is readable by other users.

3. Choose a token. The format is `name=token`, and you can list several callers separated by commas:

   ```bash
   export WORKER_TOKENS="myapp=$(openssl rand -hex 32)"
   ```

4. Start the containers:

   ```bash
   cd deploy
   WORKER_RUN_DIR=/run/render-worker WORKER_TOKENS="$WORKER_TOKENS" \
     docker compose --env-file pins.env up -d --wait
   ```

   The worker only reports healthy after a real page has rendered and Chrome has confirmed a working sandbox. If that check fails, it stays unhealthy on purpose.

5. Stop it:

   ```bash
   cd deploy && docker compose down
   ```

## Send a request

One JSON line per connection. The repo includes a probe script:

```bash
SOCK=/run/render-worker/worker.sock TOKEN=<your token> \
  python3 tools/rpc_probe.py '{"operation":"screenshot","url":"https://example.com/"}'
```

A request looks like this:

```json
{
  "apiVersion": "1",
  "auth": "<your token>",
  "requestId": "abc-1",
  "operation": "readPage",
  "url": "https://example.com/",
  "timeoutMs": 15000,
  "options": { "format": "html", "maxLength": 200000 }
}
```

And an answer looks like this:

```json
{
  "requestId": "abc-1",
  "contentType": "text/html",
  "data": "<!DOCTYPE html>…",
  "finalUrl": "https://example.com/",
  "truncated": false,
  "untrusted": true
}
```

The full contract — every option, every error code, every limit — is in [`docs/rpc-contract-v1.md`](docs/rpc-contract-v1.md).

## What it refuses

- anything that is not `http` or `https`
- a URL with a username and password inside it
- private, loopback, link-local and cloud-metadata addresses — on the first URL, on every redirect, and on every image, script or fetch the page makes
- more than ten redirects in a row
- unknown options, oversized requests, and requests while another one is running

Each refusal is a named error with a status code, never a silent failure.

## Run the tests

Locally, without Docker:

```bash
node --test
```

On a Docker host, the full proof:

```bash
sudo bash verify.sh
```

That builds the image, runs the suite inside it, renders a real page with the shipped seccomp profile, and requires Chrome to report a working sandbox. Then it runs the same image with Docker's default profile and requires a clean refusal. Every container it starts is removed.

## Limits of v1

- One request at a time, serialised. A second caller gets `busy`.
- A fresh browser and a temporary profile for every job. No cookies carry over.
- No cookie-banner dismissal, no image resizing, no retry on a blank frame. The caller decides what to do with those.
- HTML must fit in 4 MiB, the whole response in 8 MiB, a screenshot in 1.5 MiB decoded.
- It does not protect you from prompt injection. Page text can still try to talk your agent into things. That is a problem for the caller.

## More detail

- [`docs/rpc-contract-v1.md`](docs/rpc-contract-v1.md) — the protocol
- [`docs/seccomp-profile-v1.md`](docs/seccomp-profile-v1.md) — the syscall profile and how it was generated
- [`docs/proxy-policy-v1.md`](docs/proxy-policy-v1.md) — the network rules
- [`docs/image-pins.md`](docs/image-pins.md) — the pinned base images
- [`docs/capability-matrix.md`](docs/capability-matrix.md) — what runs where, and why the worker is stateless
