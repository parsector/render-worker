#!/usr/bin/env node
import { authenticator } from '../src/auth.mjs';
import { readinessGate, probeBrowser } from '../src/readiness.mjs';
import { operationHandler } from '../src/render.mjs';
import { listen } from '../src/server.mjs';
import { workerProxy } from '../src/worker-proxy.mjs';
import { errorBody } from '../src/protocol.mjs';

const identify = authenticator();
delete process.env.WORKER_TOKENS;
const proxyUrl = process.env.RENDER_PROXY_URL;
const proxy = proxyUrl === undefined ? {} : await workerProxy(proxyUrl).catch(error => {
  console.log(JSON.stringify({ready: false, reasons: ['proxy_unavailable'], ...errorBody(error)}));
  process.exitCode = 3;
});

if (proxy) await serve(proxy);

async function serve(proxy) {
  const ready = readinessGate({
    imageDigest: process.env.WORKER_IMAGE_DIGEST,
    probe: signal => probeBrowser({signal}),
  });
  const handle = operationHandler({
    ready, ...proxy, proxySocket: process.env.WORKER_PROXY_SOCKET ?? '/run/render-worker/proxy.sock',
  });
  const server = await listen({
    path: process.env.WORKER_SOCKET ?? '/run/render-worker/worker.sock',
    identify, handle,
  });

  for (const name of ['SIGINT', 'SIGTERM']) {
    process.once(name, () => server.shutdown());
  }
}
