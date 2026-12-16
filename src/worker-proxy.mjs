import http from 'node:http';
import { addAbortListener, once } from 'node:events';
import { isIP } from 'node:net';
import { parseUrl, isBlocked } from './policy.mjs';
import { failure } from './protocol.mjs';
import { requestPinned } from './transport.mjs';

async function open(proxy, authority, signal) {
  const request = http.request(proxy, {
    method: 'CONNECT', path: authority, agent: false, signal, headers: {host: authority},
  });
  const result = once(request, 'connect');
  request.end();
  const [response, socket, head] = await result;
  // A validated navigation may wait for the sandbox probe or a browser launch.
  // Tie even unused pins to the RPC lifetime.
  socket.on('error', () => socket.destroy());
  const cleanup = addAbortListener(signal, () => socket.destroy());
  socket.once('close', () => cleanup[Symbol.dispose]());
  if (response.statusCode === 200) {
    const address = response.headers['proxy-address'];
    if (!head.length && isIP(address) && !isBlocked(address)) return {address, socket};
    socket.destroy();
    throw failure('navigation_failed');
  }
  try {
    let body = head;
    for await (const chunk of socket) {
      if (body.length + chunk.length > 8192) throw failure('navigation_failed');
      body = Buffer.concat([body, chunk]);
    }
    return {code: JSON.parse(body).error.code, status: response.statusCode};
  } finally {
    socket.destroy();
  }
}

export async function workerProxy(value) {
  let proxy;
  try {
    proxy = new URL(value);
    if (proxy.protocol !== 'http:' || proxy.origin !== value.replace(/\/$/, '')) throw Error();
    // Require a policy response before binding the RPC socket. No external DNS or dial.
    const probe = await open(proxy, '127.0.0.1:443', AbortSignal.timeout(5000));
    probe.socket?.destroy();
    if (probe.status !== 403 || probe.code !== 'blocked_address') throw Error();
  } catch {
    throw failure('sandbox_probe_failed');
  }

  return {
    async validate(input, signal) {
      const url = parseUrl(input);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host) && isBlocked(host)) throw failure('blocked_address');
      const port = url.port || (url.protocol === 'https:' ? 443 : 80);
      let result;
      try {
        result = await open(proxy, url.hostname + ':' + port, signal);
      } catch {
        throw failure('navigation_failed');
      }
      if (result.code === 'blocked_address') throw failure('blocked_address');
      if (['dns_failure', 'no_addresses'].includes(result.code)) throw failure('unresolvable_host');
      if (!result.socket) throw failure('navigation_failed');
      return {url, host, ...result};
    },
    send(pin, options) {
      return requestPinned(pin, {...options, tunnel: async () => pin.socket});
    },
  };
}
