import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { withBrowser } from '../src/browser.mjs';
import { loadResource } from '../src/policy.mjs';
import { createProxy } from '../src/proxy.mjs';
import { workerProxy } from '../src/worker-proxy.mjs';

async function local(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('configured but unreachable proxy refuses startup before RPC bind', async t => {
  const server = net.createServer();
  const port = await local(t, server);
  await new Promise(resolve => server.close(resolve));
  const result = spawnSync(process.execPath, ['bin/workerd.mjs'], {
    env: {...process.env, RENDER_PROXY_URL: 'http://127.0.0.1:' + port, WORKER_SOCKET: 'invalid'},
    timeout: 8000, encoding: 'utf8',
  });
  assert.equal(result.status, 3, result.stderr);
  const refusal = JSON.parse(result.stdout);
  assert.equal(refusal.ready, false);
  assert.deepEqual(refusal.reasons, ['proxy_unavailable']);
  assert.equal(refusal.error.code, 'sandbox_probe_failed');
});

test('startup requires the policy refusal, even when a TCP listener exists', async t => {
  const port = await local(t, net.createServer(socket => socket.end('HTTP/1.1 200 OK\r\n\r\n')));
  await assert.rejects(workerProxy('http://127.0.0.1:' + port), {code: 'sandbox_probe_failed'});
  await assert.rejects(workerProxy(''), {code: 'sandbox_probe_failed'});
});

test('browser launch uses exactly one proxy with QUIC and implicit loopback bypass disabled', async t => {
  const old = process.env.RENDER_PROXY_URL;
  t.after(() => {
    if (old === undefined) delete process.env.RENDER_PROXY_URL;
    else process.env.RENDER_PROXY_URL = old;
  });
  for (const proxy of [undefined, 'http://proxy:3128']) {
    if (proxy) process.env.RENDER_PROXY_URL = proxy;
    else delete process.env.RENDER_PROXY_URL;
    await withBrowser({launch: async (_, {args}) => {
      assert.deepEqual(args.filter(arg => arg.startsWith('--proxy-server=')),
        ['--proxy-server=' + (proxy ?? 'http://unreachable.invalid:80')]);
      assert.ok(args.includes('--disable-quic'));
      assert.ok(args.includes('--proxy-bypass-list=<-loopback>'));
      assert.ok(args.includes('--host-resolver-rules=MAP * ~NOTFOUND' + (proxy ? ', EXCLUDE proxy' : '')));
      return {close() {}};
    }}, async () => {});
  }
});

test('worker reuses validated tunnels across HTTP requests and resolves each redirect only at proxy', async t => {
  const hosts = [], queries = [], dials = [];
  const port = await local(t, http.createServer((req, res) => {
    hosts.push(req.headers.host);
    if (req.url === '/') res.writeHead(302, {location: 'http://next.test/landing'});
    res.end('render-ok');
  }));
  const proxyPort = await local(t, createProxy({
    log() {},
    lookup: async host => {
      queries.push(host);
      if (host === 'bad.test') return [{address: '10.0.0.1'}];
      if (host === 'none.test') return [];
      return [{address: '8.8.8.8'}];
    },
    connect: opts => {
      dials.push(opts.host);
      return net.connect({...opts, host: '127.0.0.1', port});
    },
  }));
  const {validate, send} = await workerProxy('http://127.0.0.1:' + proxyPort);
  const signal = AbortSignal.timeout(3000);
  const check = input => validate(input, signal);
  const pin = await check('http://first.test/');
  const result = await loadResource(pin, {validate: check, send: destination => send(destination, {signal})});
  assert.equal(result.body.toString(), 'render-ok');
  assert.deepEqual(hosts, ['first.test', 'next.test']);
  assert.deepEqual(queries, hosts);
  await assert.rejects(check('http://bad.test/'), {code: 'blocked_address'});
  await assert.rejects(check('http://none.test/'), {code: 'unresolvable_host'});
  await assert.rejects(check('http://127.0.0.1/'), {code: 'blocked_address'});
  await assert.rejects(check('http://first.test:8080/'), {code: 'transport_failed'});
  assert.deepEqual(dials, ['8.8.8.8', '8.8.8.8']);
});

test('CONNECT framing, invalid pins and proxy disconnects are distinct from origin failures', async t => {
  let reply;
  const denial = (code, padding = 0) => {
    const body = ' '.repeat(padding) + JSON.stringify({error:{code}});
    return 'HTTP/1.1 403 Forbidden\r\nContent-Length: ' + body.length + '\r\n\r\n' + body;
  };
  const port = await local(t, http.createServer().on('connect', (req, socket) => {
    if (req.url === '127.0.0.1:443') socket.end(denial('blocked_address'));
    else socket.end(reply);
  }));
  const proxy = await workerProxy('http://127.0.0.1:' + port);
  const check = () => proxy.validate('https://first.test/', AbortSignal.timeout(2000));
  for (reply of [
    'HTTP/1.1 200 OK\r\nProxy-Address: 10.1.1.1\r\n\r\n',
    'HTTP/1.1 200 OK\r\nProxy-Address: 8.8.8.8\r\n\r\nunexpected',
    'HTTP/1.1 403 Forbidden\r\n\r\nbad json',
    denial('blocked_address', 8193),
    denial('blocked_address') + ' ',
    '',
  ]) await assert.rejects(check(), {code:'transport_failed', status:502});
  for (const code of ['upstream_error', 'upstream_timeout']) {
    reply = denial(code);
    await assert.rejects(check(), {code:'navigation_failed', status:502});
  }
});

test('after CONNECT, TLS and connection resets are navigation faults, bad HTTP framing is transport', async t => {
  const port = await local(t, net.createServer(socket => {
    socket.once('data', data => {
      if (data.toString().startsWith('GET /reset ')) socket.destroy();
      else socket.end('invalid response\r\n\r\n');
    });
  }));
  const proxyPort = await local(t, createProxy({
    log() {},
    connect: opts => net.connect({...opts, host:'127.0.0.1', port}),
  }));
  const proxy = await workerProxy('http://127.0.0.1:' + proxyPort);
  for (const [url, code] of [
    ['https://8.8.8.8/', 'navigation_failed'],
    ['http://8.8.8.8/reset', 'navigation_failed'],
    ['http://8.8.8.8/bad', 'transport_failed'],
  ]) {
    const signal = AbortSignal.timeout(3000);
    const pin = await proxy.validate(url, signal);
    await assert.rejects(proxy.send(pin, {signal}), {code, status:502});
  }
});

test('aborting before browser launch closes the unused validated tunnel', async t => {
  const port = await local(t, net.createServer(socket => socket.resume()));
  const proxyPort = await local(t, createProxy({
    log() {},
    connect: opts => net.connect({...opts, host: '127.0.0.1', port}),
  }));
  const {validate} = await workerProxy('http://127.0.0.1:' + proxyPort);
  const controller = new AbortController();
  const pin = await validate('https://8.8.8.8/', controller.signal);
  const closed = once(pin.socket, 'close', {signal: AbortSignal.timeout(2000)});
  controller.abort();
  await closed;
  assert.ok(pin.socket.destroyed);
});
