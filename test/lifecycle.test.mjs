import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkWorker } from '../src/healthcheck.mjs';
import { withBrowser } from '../src/browser.mjs';
import { readFrame } from '../src/protocol.mjs';
import { listen } from '../src/server.mjs';
import { CRASH_HOLD_MS, supervise } from '../src/supervisor.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'health-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return {WORKER_SOCKET: join(dir, 'worker.sock'), WORKER_TOKENS: 'probe=test=token'};
}

test('a bound worker crash logs once and the supervisor exits nonzero after 15 seconds', async t => {
  const {WORKER_SOCKET: path} = await fixture(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  assert.equal(CRASH_HOLD_MS, 15_000);
  for (const browser of [false, true]) {
    const worker = new EventEmitter(), parent = new EventEmitter(), lines = [];
    worker.pid = 42;
    supervise(worker, path, {parent, log: line => lines.push(JSON.parse(line))});
    worker.emit('message', {bound: true});
    if (browser) worker.emit('message', {reason: 'browser_disconnected'});
    worker.emit('exit', browser ? 1 : null, browser ? null : 'SIGKILL');
    assert.deepEqual(lines, [{
      ready: false, reason: browser ? 'browser_disconnected' : 'worker_signaled',
      role: browser ? 'browser' : 'worker', workerPid: 42, workerExitCode: browser ? 1 : 137,
      signal: browser ? null : 'SIGKILL', holdMs: 15_000, supervisorExitCode: 1,
    }]);
    t.mock.timers.tick(CRASH_HOLD_MS - 1);
    assert.equal(parent.exitCode, undefined);
    t.mock.timers.tick(1);
    assert.equal(parent.exitCode, 1);
  }
});

test('startup refusal and intentional SIGTERM bypass the crash hold', () => {
  for (const startup of [true, false]) {
    const worker = new EventEmitter(), parent = new EventEmitter();
    supervise(worker, '/missing/worker.sock', {parent, log: assert.fail});
    if (!startup) {
      worker.emit('message', {bound: true});
      worker.exitCode = worker.signalCode = null;
      worker.kill = name => { assert.equal(name, 'SIGTERM'); worker.emit('exit', 0, null); };
      parent.emit('SIGTERM');
    } else {
      worker.emit('exit', 3, null);
    }
    assert.equal(parent.exitCode, startup ? 3 : 0);
  }
});

test('health CLI sends authenticated readiness and requires both attestations', async t => {
  const env = await fixture(t);
  let reply = {ready: true, sandboxVerified: true};
  const requests = [];
  const server = createServer({allowHalfOpen: true}, async socket => {
    const request = JSON.parse(await readFrame(socket));
    requests.push(request);
    socket.end(JSON.stringify({requestId: request.requestId, ...reply}) + '\n');
  });
  server.listen(env.WORKER_SOCKET);
  await once(server, 'listening');
  t.after(() => server.close());
  async function run() {
    const child = spawn(process.execPath, ['bin/healthcheck.mjs'], {env, timeout: 5000});
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    const [exit] = await once(child, 'close');
    assert.equal(output, '');
    return exit;
  }
  assert.equal(await run(), 0);
  assert.equal(requests[0].auth, 'test=token');
  assert.equal(requests[0].operation, 'readiness');
  assert.equal(requests[0].apiVersion, '1');
  assert.ok(requests[0].timeoutMs < 10000);
  reply = {error: {code: 'sandbox_probe_failed'}};
  assert.equal(await run(), 1);
  for (reply of [
    {ready: true}, {sandboxVerified: true}, {ready: 'true', sandboxVerified: true},
    {ready: true, sandboxVerified: false}, {ready: true, sandboxVerified: true, requestId: 'stale'},
    {ready: true, sandboxVerified: true, error: {code: 'busy'}},
  ]) assert.equal(await checkWorker(env), false);
  assert.equal(new Set(requests.map(r => r.requestId)).size, requests.length);
  const file = env.WORKER_SOCKET + '.tokens';
  await writeFile(file, 'probe=file-token\n', {mode: 0o400});
  reply = {ready: true, sandboxVerified: true};
  assert.equal(await checkWorker({WORKER_SOCKET: env.WORKER_SOCKET, WORKER_TOKEN_FILE: file}), true);
  assert.equal(requests.at(-1).auth, 'file-token');
});

test('health fails closed on a missing socket, missing credentials, bad frame and timeout', async t => {
  const env = await fixture(t);
  assert.equal(await checkWorker(env), false);
  assert.equal(await checkWorker({WORKER_SOCKET: env.WORKER_SOCKET}), false);
  let silent = false;
  const server = createServer({allowHalfOpen: true}, socket => {
    socket.resume();
    if (silent) t.after(() => socket.destroy());
    else socket.end('invalid\n');
  });
  server.listen(env.WORKER_SOCKET);
  await once(server, 'listening');
  t.after(() => server.close());
  assert.equal(await checkWorker(env), false);
  silent = true;
  assert.equal(await checkWorker(env, 60), false);
});

test('shutdown stops admission and preserves the full in-flight half-closed reply', async t => {
  const {WORKER_SOCKET: path} = await fixture(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const server = await listen({path, identify: () => 'probe', handle: async () => {
    started.resolve();
    await release.promise;
    return {ready: true};
  }});
  const socket = connect(path);
  const response = readFrame(socket);
  socket.end(JSON.stringify({operation: 'readiness', requestId: 'in-flight', apiVersion: '1'}) + '\n');
  await started.promise;
  const stopped = server.shutdown();
  assert.equal(server.listening, false);
  release.resolve();
  assert.deepEqual(JSON.parse(await response), {ready: true, requestId: 'in-flight'});
  await stopped;
});

test('normal browser disposal is distinct from unexpected disconnect or failed launch', async () => {
  let losses = 0;
  const browser = new EventEmitter();
  browser.isConnected = () => true;
  const launch = async () => ({browser: () => browser, close: () => browser.emit('disconnected')});
  const onDisconnect = () => losses++;
  await withBrowser({launch, onDisconnect}, async () => {});
  assert.equal(losses, 0);
  await withBrowser({launch, onDisconnect}, async () => browser.emit('disconnected'));
  assert.equal(losses, 1);
  assert.equal(browser.listenerCount('disconnected'), 0);
  await assert.rejects(withBrowser({launch: async () => { throw Error('launch'); }, onDisconnect}, async () => {}));
  assert.equal(losses, 2);
});
