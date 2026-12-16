import http from 'node:http';
import tls from 'node:tls';
import { isIP } from 'node:net';
import { once } from 'node:events';
import { failure, RpcError } from './protocol.mjs';

async function connectProxy(socketPath, authority, signal) {
  if (!socketPath?.startsWith('/') || socketPath.includes('\0') || Buffer.byteLength(socketPath) > 107) {
    throw failure('transport_failed');
  }
  const req = http.request({
    socketPath, method: 'CONNECT', path: authority, agent: false, signal,
    headers: {host: authority},
  });
  const connected = once(req, 'connect');
  req.end();
  const [res, socket, head] = await connected;
  if (res.statusCode !== 200 || head.length) {
    socket.destroy();
    throw failure('transport_failed');
  }
  return socket;
}

// No direct fallback, automatic redirects, socket pool or second DNS lookup.
export async function requestPinned({url, host, address}, {
  proxySocket, signal, tunnel = connectProxy, method = 'GET', headers = {}, body,
}) {
  const secure = url.protocol === 'https:';
  const port = url.port || (secure ? 443 : 80);
  const authority = (isIP(address) === 6 ? `[${address}]` : address) + ':' + port;
  let socket;
  try {
    socket = await tunnel(proxySocket, authority, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RpcError) throw error;
    throw failure('transport_failed');
  }
  try {
    signal?.throwIfAborted();
    if (secure) {
      socket = tls.connect({
        socket, host, servername: isIP(host) ? undefined : host, rejectUnauthorized: true,
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
      });
      try {
        await once(socket, 'secureConnect', {signal});
      } catch {
        signal?.throwIfAborted();
        throw failure('navigation_failed');
      }
    }
    const outgoing = {host: url.host, 'accept-encoding': 'identity', connection: 'close'};
    for (const key of ['accept', 'accept-language', 'user-agent', 'content-type', 'origin', 'range', 'referer']) {
      if (headers[key]) outgoing[key] = headers[key];
    }
    if (body) outgoing['content-length'] = body.length;
    const req = http.request({
      createConnection: () => socket, method, headers: outgoing, signal,
      path: url.pathname + url.search,
    });
    const incoming = once(req, 'response');
    req.end(body);
    const [res] = await incoming;
    const chunks = [];
    let length = 0;
    for await (const chunk of res) {
      length += chunk.length;
      if (length > 16 * 1024 * 1024) throw failure('too_large');
      chunks.push(chunk);
    }
    const responseHeaders = {...res.headers};
    for (const name of ['connection', 'transfer-encoding', 'keep-alive', 'set-cookie', 'alt-svc', 'upgrade']) {
      delete responseHeaders[name];
    }
    return {status: res.statusCode, headers: responseHeaders, body: Buffer.concat(chunks, length)};
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RpcError) throw error;
    if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(error.code)) throw failure('navigation_failed');
    throw failure('transport_failed');
  } finally {
    socket.destroy();
  }
}
