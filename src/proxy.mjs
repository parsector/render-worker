import { randomUUID } from 'node:crypto';
import { lookup as resolve } from 'node:dns/promises';
import { connect as dial, createServer, isIP } from 'node:net';
import { addressClass, isBlocked } from './policy.mjs';

const MAX_HEADER = 8192;
const reasons = {
  method_not_allowed: [403, 'Only CONNECT is allowed.'],
  authority_invalid: [400, 'Invalid CONNECT request.'],
  port_not_allowed: [403, 'An explicit port of 80 or 443 is required.'],
  blocked_address: [403, 'Destination address is blocked.'],
  dns_failure: [403, 'Address lookup failed.'],
  no_addresses: [403, 'Address lookup returned no addresses.'],
  header_too_large: [400, 'Header exceeds 8192 bytes.'],
  client_timeout: [400, 'Header deadline exceeded.'],
  upstream_timeout: [403, 'Upstream deadline exceeded.'],
  upstream_error: [403, 'Upstream connection failed.'],
  capacity_exceeded: [403, 'Tunnel limit reached.'],
};

function parseHeader(header, record) {
  const [line, ...fields] = header.split('\r\n');
  const match = /^([!#$%&'*+.^_|~0-9A-Za-z-]+) ([^ ]+) HTTP\/1\.[01]$/.exec(line);
  if (!match) return 'authority_invalid';
  if (match[1] !== 'CONNECT') return 'method_not_allowed';
  if (fields.some(field => !/^[!#$%&'*+.^_|~0-9A-Za-z-]+:[\t -~]*$/.test(field) ||
      /^(content-length|transfer-encoding):/i.test(field))) return 'authority_invalid';

  const parts = /^(?:\[([a-fA-F0-9:.]+)\]|([a-zA-Z0-9.-]+))(?::([0-9]*))?$/.exec(match[2]);
  if (!parts) return 'authority_invalid';
  const [, v6, name, port] = parts;
  if (v6) {
    if (isIP(v6) !== 6) return 'authority_invalid';
  } else {
    const dns = name.replace(/\.$/, '');
    if (dns.length > 253 || dns.split('.').some(label =>
      !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))) return 'authority_invalid';
  }
  record.host = v6 ?? name;
  record.port = port && port.length <= 5 ? Number(port) : null;
  if (port !== '80' && port !== '443') return 'port_not_allowed';
}

export function createProxy({
  lookup = resolve, connect = dial, log = console.log,
  headerMs = 5000, connectMs = 10000, idleMs = 60000,
} = {}) {
  let active = 0;
  return createServer({allowHalfOpen: true}, client => {
    const record = {requestId: randomUUID(), host: null, port: null, addresses: [], chosenAddress: null};
    let phase = 'header', upstream;
    let header = Buffer.alloc(MAX_HEADER);
    let used = 0;
    let timer = setTimeout(() => reject('client_timeout'), headerMs);

    function report(decision, code) {
      log(JSON.stringify({timestamp: new Date().toISOString(), ...record, decision, code}));
    }

    function reject(code) {
      if (phase === 'done') return;
      phase = 'done';
      clearTimeout(timer);
      client.off('data', read);
      upstream?.destroy();
      report('deny', code);
      const [status, message] = reasons[code];
      const body = JSON.stringify({error: {code, message, addressClass: record.addressClass}});
      const statusText = status === 400 ? '400 Bad Request' : '403 Forbidden';
      client.end('HTTP/1.1 ' + statusText + '\r\nConnection: close\r\nContent-Type: application/json\r\n' +
        'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body, () => client.destroy());
    }

    client.on('error', () => client.destroy());
    client.once('end', () => {
      if (phase === 'header') reject('authority_invalid');
    });
    client.once('close', () => {
      clearTimeout(timer);
      if (phase === 'header' || phase === 'connecting') report('deny', 'authority_invalid');
      phase = 'done';
      upstream?.destroy();
    });
    if (active >= 32) return reject('capacity_exceeded');
    active++;
    client.once('close', () => active--);
    client.on('data', read);

    function read(chunk) {
      const previous = used;
      used += chunk.copy(header, previous);
      const end = header.subarray(0, used).indexOf('\r\n\r\n', Math.max(0, previous - 3));
      if (end < 0 && previous + chunk.length > MAX_HEADER) return reject('header_too_large');
      if (header[0] < 0x21 || header[0] > 0x7e) return reject('authority_invalid');
      if (end < 0) return;
      client.pause();
      client.off('data', read);
      const error = parseHeader(header.toString('latin1', 0, end), record);
      if (error) return reject(error);
      header = null;
      // Preserve coalesced tunnel bytes, including bytes beyond the header cap.
      if (end + 4 < previous + chunk.length) client.unshift(chunk.subarray(end + 4 - previous));
      phase = 'connecting';
      clearTimeout(timer);
      timer = setTimeout(() => reject('upstream_timeout'), connectMs);
      open().catch(() => reject('upstream_error'));
    }

    async function open() {
      const {host, port} = record;
      try {
        const answers = isIP(host) ? [{address: host}] : await lookup(host, {all: true, verbatim: true});
        if (phase !== 'connecting') return;
        record.addresses = answers.map(answer => answer.address);
      } catch {
        return reject('dns_failure');
      }
      if (!record.addresses.length) return reject('no_addresses');
      for (const address of record.addresses) {
        if (isBlocked(address)) {
          record.addressClass = addressClass(address);
          return reject('blocked_address');
        }
      }
      record.chosenAddress = record.addresses[0];
      upstream = connect({host: record.chosenAddress, port, allowHalfOpen: true});
      upstream.on('error', error => {
        if (phase === 'connecting') reject(error.code === 'ETIMEDOUT' ? 'upstream_timeout' : 'upstream_error');
        else client.destroy();
      });
      upstream.once('connect', () => {
        if (phase !== 'connecting') return;
        phase = 'tunnel';
        clearTimeout(timer);
        report('allow', 'connected');
        client.write('HTTP/1.1 200 Connection Established\r\nProxy-Address: ' + record.chosenAddress + '\r\n\r\n');
        client.setTimeout(idleMs, () => client.destroy());
        client.pipe(upstream);
        upstream.pipe(client);
      });
    }
  });
}
