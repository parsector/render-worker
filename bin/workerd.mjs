#!/usr/bin/env node
import { authenticator } from '../src/auth.mjs';
import { withBrowser } from '../src/browser.mjs';
import { readinessGate, probeBrowser } from '../src/readiness.mjs';
import { operationHandler } from '../src/render.mjs';
import { listen } from '../src/server.mjs';

const identify = authenticator();
delete process.env.WORKER_TOKENS;
const ready = readinessGate({
  imageDigest: process.env.WORKER_IMAGE_DIGEST,
  probe: signal => withBrowser({signal}, probeBrowser),
});
const handle = operationHandler({
  ready, proxySocket: process.env.WORKER_PROXY_SOCKET ?? '/run/render-worker/proxy.sock',
});
const server = await listen({
  path: process.env.WORKER_SOCKET ?? '/run/render-worker/worker.sock',
  identify, handle,
});

for (const name of ['SIGINT', 'SIGTERM']) {
  process.once(name, () => server.shutdown());
}
