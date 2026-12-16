import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { createProxy } from '../src/proxy.mjs';

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return {host: '127.0.0.1', port: server.address().port};
}

const request = target => 'CONNECT ' + target + ' HTTP/1.1\r\n\r\n';
async function fixture(t, options = {}, upstream = socket => socket.pipe(socket)) {
  const logs = [], calls = [];
  const local = await listen(t, net.createServer({allowHalfOpen: true}, upstream));
  const address = await listen(t, createProxy({
    lookup: async () => [{address: '8.8.8.8'}],
    connect: opts => {
      calls.push(opts);
      return net.connect({...opts, ...local});
    },
    log: line => logs.push(JSON.parse(line)), ...options,
  }));
  function open() {
    const client = net.connect(address);
    client.setTimeout(3000, () => client.destroy(Error('test deadline')));
    return client;
  }
  async function exchange(data) {
    const client = open();
    if (data !== undefined) client.end(data);
    let response = '';
    for await (const chunk of client) response += chunk.toString('latin1');
    return response;
  }
  async function refused(data, code, status = 403, addressClass) {
    const before = logs.length;
    const response = await exchange(data);
    const [head, body] = response.split('\r\n\r\n');
    assert.ok(head.startsWith('HTTP/1.1 ' + status + ' '), response);
    assert.match(head, /Connection: close/i);
    assert.match(head, /Content-Type: application\/json/i);
    const {error} = JSON.parse(body);
    assert.equal(error.code, code);
    assert.ok(error.message);
    assert.equal(error.addressClass, addressClass);
    assert.equal(logs.length, before + 1);
    const log = logs.at(-1);
    assert.equal(log.decision, 'deny');
    assert.equal(log.code, code);
    assert.equal(log.addressClass, addressClass);
    assert.ok(log.requestId && Date.parse(log.timestamp));
  }
  return {open, logs, calls, exchange, refused};
}

test('permitted public literal destinations tunnel on 80 and 443 without DNS', async t => {
  const proxy = await fixture(t, {lookup: () => { throw Error('unexpected lookup'); }});
  for (const authority of ['8.8.8.8:80', '[2606:4700:4700::1111]:443']) {
    assert.match(await proxy.exchange(request(authority)), /^HTTP\/1.1 200 Connection Established/);
  }
  assert.deepEqual(proxy.calls.map(({host, port}) => [host, port]), [['8.8.8.8', 80], ['2606:4700:4700::1111', 443]]);
});

test('prohibited destinations carry the class of the blocked address', async t => {
  const proxy = await fixture(t);
  for (const [ip, kind] of [
    ['192.168.50.10', 'rfc1918'], ['127.0.0.1', 'loopback'], ['[::1]', 'loopback'],
    ['169.254.1.1', 'link_local'], ['169.254.169.254', 'metadata'], ['100.64.0.1', 'cgnat'],
    ['192.0.2.1', 'reserved'], ['[fc00::1]', 'reserved'], ['224.1.1.1', 'multicast'],
    ['[::ffff:8.8.8.8]', 'translated'], ['[64:ff9b::808:808]', 'translated'],
    ['0.0.0.0', 'unspecified'], ['[::]', 'unspecified'],
  ]) await proxy.refused(request(ip + ':443'), 'blocked_address', 403, kind);
  assert.deepEqual(proxy.calls, []);
});

test('rebinding cannot replace the first pinned answer', async t => {
  const lookups = [];
  const proxy = await fixture(t, {lookup: async (...args) => {
    lookups.push(args);
    return [{address: lookups.length === 1 ? '8.8.8.8' : '192.168.50.10'}];
  }});
  assert.match(await proxy.exchange(request('example.com:443')), /^HTTP\/1.1 200 /);
  assert.deepEqual(lookups, [['example.com', {all: true, verbatim: true}]]);
  assert.deepEqual(proxy.calls, [{host: '8.8.8.8', port: 443, allowHalfOpen: true}]);
  assert.equal(proxy.logs.length, 1);
  const [log] = proxy.logs;
  assert.deepEqual([log.host, log.port, log.addresses, log.chosenAddress, log.decision, log.code],
    ['example.com', 443, ['8.8.8.8'], '8.8.8.8', 'allow', 'connected']);
});

test('a mixed first answer refuses before any connect', async t => {
  const proxy = await fixture(t, {lookup: async () => [{address: '8.8.8.8'}, {address: '192.168.50.10'}]});
  await proxy.refused(request('mixed.test:80'), 'blocked_address', 403, 'rfc1918');
  assert.deepEqual(proxy.logs[0].addresses, ['8.8.8.8', '192.168.50.10']);
  assert.equal(proxy.logs[0].chosenAddress, null);
  assert.deepEqual(proxy.calls, []);
});

test('empty and failed DNS are distinct refusals', async t => {
  const proxy = await fixture(t, {lookup: async host => {
    if (host === 'empty.test') return [];
    throw Error('resolver detail');
  }});
  await proxy.refused(request('empty.test:80'), 'no_addresses');
  await proxy.refused(request('failed.test:80'), 'dns_failure');
  assert.deepEqual(proxy.calls, []);
});

test('port check requires explicit 80 or 443 before resolution', async t => {
  let queries = 0;
  const proxy = await fixture(t, {lookup: () => { queries++; return []; }});
  for (const suffix of [':22', ':25', ':8080', ':8443', '', ':', ':080']) {
    await proxy.refused(request('example.com' + suffix), 'port_not_allowed');
  }
  assert.equal(queries, 0);
  assert.deepEqual(proxy.calls, []);
});

test('forward HTTP methods are refused and never logged verbatim', async t => {
  const proxy = await fixture(t);
  for (const line of ['GET http://example.com/', 'POST /secret']) {
    await proxy.refused(line + ' HTTP/1.1\r\nAuthorization: secret\r\n\r\n', 'method_not_allowed');
  }
  assert.doesNotMatch(JSON.stringify(proxy.logs), /secret/);
  assert.deepEqual(proxy.calls, []);
});

test('invalid authorities, non-HTTP bytes and malformed headers never dial', async t => {
  const proxy = await fixture(t);
  for (const target of ['', ':443', 'secret@x:80', 'x:bad', 'x:80/path', '[x]:80', '[::1:80',
    '::1:80', 'a..b:80', 'x:80\r\nInjected: secret']) {
    await proxy.refused(request(target), 'authority_invalid', 400);
  }
  await proxy.refused('\x05\x01\x00', 'authority_invalid', 400);
  await proxy.refused('CONNECT x:80 HTTP/1.1\r\nHost: x\r\n bad\r\n\r\n', 'authority_invalid', 400);
  assert.doesNotMatch(JSON.stringify(proxy.logs), /secret/);
  assert.deepEqual(proxy.calls, []);
});

test('8192 byte cap includes the terminator but excludes tunneled bytes', async t => {
  const proxy = await fixture(t);
  const head = 'CONNECT example.com:80 HTTP/1.1\r\nX: '.padEnd(8188);
  assert.match(await proxy.exchange(head + '\r\n\r\nok'), /\r\n\r\nok$/);
  const fragmented = proxy.open();
  fragmented.write(head + '\r\n\r');
  await new Promise(resolve => setTimeout(resolve, 10));
  fragmented.end('\nok');
  let response = '';
  for await (const chunk of fragmented) response += chunk;
  assert.match(response, /\r\n\r\nok$/);
  await proxy.refused(head + 'x\r\n\r\n', 'header_too_large', 400);
  await proxy.refused('x'.repeat(8193), 'header_too_large', 400);
});

test('silent clients get a bounded JSON refusal', async t => {
  const proxy = await fixture(t, {headerMs: 40});
  await proxy.refused(undefined, 'client_timeout', 400);
});

test('one upstream deadline includes DNS and ignores late answers', async t => {
  let release;
  const proxy = await fixture(t, {connectMs: 40, lookup: () => new Promise(resolve => { release = resolve; })});
  await proxy.refused(request('slow.test:443'), 'upstream_timeout');
  release([{address: '8.8.8.8'}]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(proxy.calls, []);
  assert.equal(proxy.logs.length, 1);
});

test('connect timeout and upstream errors fail closed', async t => {
  const slow = await fixture(t, {connectMs: 40, connect: () => new net.Socket()});
  await slow.refused(request('example.com:443'), 'upstream_timeout');
  const failed = await fixture(t, {connect: () => new net.Socket().destroy(Error('failure'))});
  await failed.refused(request('example.com:443'), 'upstream_error');
});

test('bidirectional tunnel strips headers and preserves a reply after client FIN', async t => {
  let received = '';
  const proxy = await fixture(t, {}, socket => {
    socket.write('hello');
    socket.on('data', chunk => { received += chunk; });
    socket.on('end', () => setTimeout(() => socket.end('reply:' + received), 20));
  });
  const client = proxy.open();
  client.write('CONNECT example.com:80 HTTP/1.1\r\nHost: secret\r\n\r');
  client.write('\nfirst');
  let reply = '';
  for await (const chunk of client) {
    reply += chunk;
    if (reply.endsWith('hello')) client.end('second');
  }
  assert.match(reply, /\r\n\r\nhelloreply:firstsecond$/);
  assert.equal(received, 'firstsecond');
  assert.doesNotMatch(JSON.stringify(proxy.logs), /secret/);
});

test('idle tunnels close even if neither side has sent FIN', async t => {
  const proxy = await fixture(t, {idleMs: 60});
  const client = proxy.open();
  client.write(request('example.com:443'));
  let response = '';
  for await (const chunk of client) response += chunk;
  assert.match(response, /^HTTP\/1.1 200 /);
});

test('32 simultaneous tunnels exhaust capacity and closed tunnels free it', async t => {
  const proxy = await fixture(t);
  const clients = [];
  for (let i = 0; i < 32; i++) {
    const client = proxy.open();
    clients.push(client);
    client.write(request('example.com:443'));
    const [data] = await once(client, 'data');
    assert.match(data.toString(), /^HTTP\/1.1 200 /);
  }
  await proxy.refused(request('example.com:443'), 'capacity_exceeded');
  await Promise.all(clients.map(client => {
    client.end();
    return once(client, 'close');
  }));
  assert.match(await proxy.exchange(request('example.com:443')), /^HTTP\/1.1 200 /);
});
