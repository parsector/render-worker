#!/usr/bin/env node
import { workerConfig } from '../src/startup.mjs';
import { readinessGate, probeBrowser } from '../src/readiness.mjs';
import { operationHandler } from '../src/render.mjs';
import { listen } from '../src/server.mjs';
import { workerProxy } from '../src/worker-proxy.mjs';
import { errorBody } from '../src/protocol.mjs';

function refuse(reason, details = {}) {
  console.log(JSON.stringify({ready: false, reasons: [reason], ...details}));
  process.exitCode = 3;
}

const proxyUrl = process.env.RENDER_PROXY_URL;
const proxy = proxyUrl === undefined ? {} : await workerProxy(proxyUrl).catch(error => {
  refuse('proxy_unavailable', errorBody(error));
});

if (proxy) await serve(proxy);

async function serve(proxy) {
  const {path, identify, refusal} = workerConfig(process.env);
  delete process.env.WORKER_TOKENS;
  delete process.env.WORKER_TOKEN_FILE;
  if (refusal) return refuse(refusal);
  const ready = readinessGate({
    imageDigest: process.env.WORKER_IMAGE_DIGEST,
    probe: signal => probeBrowser({signal}),
  });
  const handle = operationHandler({
    ready, ...proxy, proxySocket: process.env.WORKER_PROXY_SOCKET ?? '/run/render-worker/proxy.sock',
  });
  const server = await listen({path, identify, handle}).catch(() => refuse('socket_bind_failed'));
  if (!server) return;

  for (const name of ['SIGINT', 'SIGTERM']) {
    process.once(name, () => server.shutdown());
  }
}
