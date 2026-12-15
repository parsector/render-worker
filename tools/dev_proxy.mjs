// DEV ONLY. A Unix-socket CONNECT proxy so the worker can be exercised before the
// hardened proxy (T1.3/T2.3) exists. It validates nothing and must never ship.
import net from 'node:net';
import fs from 'node:fs';

const path = process.env.DEV_PROXY_SOCKET ?? '/run/render-worker/proxy.sock';
if (fs.existsSync(path)) fs.unlinkSync(path);

const server = net.createServer(client => {
  let head = Buffer.alloc(0);
  const onData = chunk => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end === -1) {
      if (head.length > 8192) client.destroy();
      return;
    }
    client.off('data', onData);
    const line = head.subarray(0, head.indexOf('\r\n')).toString();
    const rest = head.subarray(end + 4);
    const [, authority] = line.split(' ');
    const idx = authority.lastIndexOf(':');
    const host = authority.slice(0, idx).replace(/^\[|\]$/g, '');
    const port = Number(authority.slice(idx + 1));
    const upstream = net.connect({host, port}, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (rest.length) upstream.write(rest);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  };
  client.on('data', onData);
  client.on('error', () => {});
});

server.listen(path, () => {
  fs.chmodSync(path, 0o666);
  console.log('dev proxy listening on', path);
});
