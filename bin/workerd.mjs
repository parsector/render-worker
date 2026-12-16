#!/usr/bin/env node
import { workerConfig } from '../src/startup.mjs';
import { lstatSync } from 'node:fs';
import { withBrowser } from '../src/browser.mjs';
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
  let server, stopping = false;
  function drain(failed) {
    if (stopping) return;
    stopping = true;
    if (failed) process.exitCode = 1;
    void server.shutdown();
  }
  function browserLost(reason = 'browser_disconnected') {
    if (stopping) return;
    if (process.send) process.send({reason});
    else console.log(JSON.stringify({ready: false, reasons: [reason]}));
    drain(true);
  }
  let reasons;
  const ready = readinessGate({
    imageDigest: process.env.WORKER_IMAGE_DIGEST,
    probe: async signal => {
      const evidence = await probeBrowser({signal});
      reasons = evidence.reasons;
      if (server && !evidence.ready && !signal.aborted) browserLost('sandbox_probe_failed');
      return evidence;
    },
  });
  // The container must pass a cold sandbox probe before publishing its socket.
  if (process.send) {
    try {
      await ready(AbortSignal.timeout(25000));
    } catch {
      return refuse(reasons?.[0] ?? 'sandbox_probe_failed');
    }
  }
  const handle = operationHandler({
    ready, ...proxy, proxySocket: process.env.WORKER_PROXY_SOCKET ?? '/run/render-worker/proxy.sock',
    browser: (options, job) => withBrowser({...options, onDisconnect: () => browserLost()}, job),
  });
  server = await listen({path, identify, handle}).catch(() => refuse('socket_bind_failed'));
  if (!server) return;
  if (process.send) {
    const {dev, ino} = lstatSync(path, {bigint: true});
    process.send({bound: true, dev: String(dev), ino: String(ino)});
  }

  for (const name of ['SIGINT', 'SIGTERM']) {
    process.once(name, () => drain(false));
  }
}
