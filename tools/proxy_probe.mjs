// Runs in the isolated worker container before the socket harness starts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lookup, Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { chromium } from 'playwright';
import { withBrowser } from '../src/browser.mjs';
import { workerProxy } from '../src/worker-proxy.mjs';

const url = 'https://example.com/';
const proxy = new URL(process.env.RENDER_PROXY_URL);
let publicAddress;

async function check(name, run) {
  try {
    console.log(name + ' exit=0 reason=' + await run());
  } catch (error) {
    console.error(name + ' exit=1 reason=' + (error.code ?? error.name), error.message);
    process.exitCode = 1;
  }
}

async function refused(line, code, addressClass) {
  const socket = net.connect({host: proxy.hostname, port: Number(proxy.port), signal: AbortSignal.timeout(6000)});
  socket.end(line + ' HTTP/1.1\r\nHost: example.com\r\n\r\n');
  let wire = '';
  for await (const chunk of socket) wire += chunk;
  assert.match(wire, /^HTTP\/1\.1 403 /);
  const {error} = JSON.parse(wire.split('\r\n\r\n')[1]);
  assert.equal(error.code, code);
  assert.equal(error.addressClass, addressClass);
  return code + (addressClass ? ' addressClass=' + addressClass : '');
}

await check('https', async () => {
  const {validate, send} = await workerProxy(proxy.origin);
  const signal = AbortSignal.timeout(15000);
  const pin = await validate(url, signal);
  publicAddress = pin.address;
  const response = await send(pin, {signal});
  assert.equal(response.status, 200);
  assert.ok(response.body.length);
  return 'connected status=200 bytes=' + response.body.length;
});
await check('private', () => refused('CONNECT 192.168.50.10:443', 'blocked_address', 'rfc1918'));
await check('metadata', () => refused('CONNECT 169.254.169.254:80', 'blocked_address', 'metadata'));
await check('port', () => refused('CONNECT example.com:22', 'port_not_allowed'));
await check('forward', () => refused('GET http://example.com/', 'method_not_allowed'));

await check('routes', async () => {
  // Minimal images may lack iproute2. Check the kernel table in either case.
  try {
    console.log(execFileSync('ip', ['route'], {encoding: 'utf8'}).trim());
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const table = await readFile('/proc/net/route', 'utf8');
  const rows = table.trim().split('\n').slice(1);
  assert.equal(rows.length, 1, table);
  const [device, destination, gateway, , , , , mask] = rows[0].split(/\s+/);
  const {address} = await lookup(proxy.hostname, {family: 4});
  const ip = Buffer.from(address.split('.').map(Number)).readUInt32LE();
  const network = Number.parseInt(destination, 16);
  assert.ok(network && Number.parseInt(mask, 16));
  assert.equal(gateway, '00000000');
  assert.equal((ip & Number.parseInt(mask, 16)) >>> 0, network);
  const ipv6 = await readFile('/proc/net/ipv6_route', 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  assert.doesNotMatch(ipv6, /^0{32} 00 .* (?!lo$)\S+$/m);
  return 'internal_only ' + device + ' ' + Buffer.from(destination, 'hex').reverse().join('.') +
    ' mask=' + Buffer.from(mask, 'hex').reverse().join('.');
});

async function unavailable(run, codes) {
  try {
    await run();
  } catch (error) {
    if (codes.includes(error.code)) return error.code;
    throw error;
  }
  throw Error('unexpected direct access');
}

await check('worker_dns', () => unavailable(() => lookup('example.com'), ['ENOTFOUND', 'EAI_AGAIN']));
await check('direct_dns', () => {
  const resolver = new Resolver({timeout: 2000, tries: 1});
  resolver.setServers(['8.8.8.8']);
  return unavailable(() => resolver.resolve4('example.com'),
    ['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ETIMEOUT']);
});
await check('direct_tcp', async () => {
  assert.ok(net.isIPv4(publicAddress));
  const socket = net.connect({host: publicAddress, port: 443, signal: AbortSignal.timeout(4000)});
  try {
    return await unavailable(() => once(socket, 'connect'), ['ENETUNREACH', 'EHOSTUNREACH']);
  } finally {
    socket.destroy();
  }
});

await check('chrome_https', () => withBrowser({}, async context => {
  const [page] = context.pages();
  const response = await page.goto(url, {timeout: 15000});
  assert.equal(response.status(), 200);
  assert.ok((await response.body()).length);
  return 'connected status=200';
}));

await check('chrome_quic', () => withBrowser({}, async context => {
  const [page] = context.pages();
  await page.goto(url, {timeout: 15000});
  const version = await context.newPage();
  await version.goto('chrome://version/');
  const flags = await version.locator('#command_line').innerText();
  assert.match(flags, /--disable-quic\b/);
  assert.ok(flags.includes('--proxy-server=' + proxy.origin));
  const result = await page.evaluate(async () => {
    const session = new WebTransport('https://example.com/');
    session.closed.catch(() => {});
    try {
      return await Promise.race([
        session.ready.then(() => 'connected', () => 'quic_refused'),
        new Promise(resolve => setTimeout(() => resolve('timeout'), 5000)),
      ]);
    } finally {
      session.close();
    }
  });
  assert.equal(result, 'quic_refused');
  return result;
}));

// Test-only negative control: same network namespace, same known-good address.
// Remove the proxy and DNS dependency from this browser launch alone.
await check('chrome_direct', async () => {
  assert.ok(net.isIPv4(publicAddress));
  const launch = (dir, options) => chromium.launchPersistentContext(dir, {
    ...options,
    args: [...options.args.filter(arg => !/^--(proxy-|host-resolver-rules)/.test(arg)),
      '--no-proxy-server', '--host-resolver-rules=MAP example.com ' + publicAddress],
  });
  return withBrowser({launch}, async context => {
    const [page] = context.pages();
    await assert.rejects(page.goto(url, {timeout: 8000}), /net::ERR_(ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED)/);
    return 'direct_unreachable';
  });
});
