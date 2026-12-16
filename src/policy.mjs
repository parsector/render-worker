import { lookup as resolve } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { failure } from './protocol.mjs';

// Keep families separate. BlockList also matches IPv4 against mapped IPv6.
// Specific classifications precede their enclosing ranges.
const classes = {4: new Map(), 6: new Map()};
for (const [name, ranges] of Object.entries({
  unspecified: ['0.0.0.0/32', '::/128'],
  loopback: ['127.0.0.0/8', '::1/128'],
  metadata: ['169.254.169.254/32', '168.63.129.16/32', 'fd00:ec2::254/128'],
  link_local: ['169.254.0.0/16', 'fe80::/10'],
  rfc1918: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
  cgnat: ['100.64.0.0/10'],
  multicast: ['224.0.0.0/4', 'ff00::/8'],
  translated: ['::/96', '::ffff:0:0/96', '::ffff:0:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '2002::/16'],
  reserved: ['0.0.0.0/8', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24',
    '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '240.0.0.0/4',
    '2001::/23', '2001:db8::/32', '3fff::/20'],
})) {
  for (const range of ranges) {
    const [base, prefix] = range.split('/');
    const family = isIP(base);
    const list = classes[family].get(name) ?? new BlockList();
    list.addSubnet(base, Number(prefix), family === 6 ? 'ipv6' : 'ipv4');
    classes[family].set(name, list);
  }
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function addressClass(ip) {
  const family = isIP(ip);
  if (!family || ip.includes('%')) return 'reserved';
  for (const [name, list] of classes[family]) {
    if (list.check(ip, family === 6 ? 'ipv6' : 'ipv4')) return name;
  }
  if (family === 6 && !globalV6.check(ip, 'ipv6')) return 'reserved';
  return null;
}

export function isBlocked(ip) {
  return addressClass(ip) !== null;
}

export function parseUrl(input, base) {
  let url;
  try {
    url = new URL(input, base);
  } catch {
    throw failure(/^https?:/i.test(input) ? 'unresolvable_host' : 'unsupported_scheme');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw failure('unsupported_scheme');
  const authority = input.trim().replace(/[\t\r\n]/g, '').replaceAll('\\', '/')
    .match(/^(?:https?:\/*|\/{2,})([^/?#]*)/i)?.[1];
  if (url.username || url.password || authority?.includes('@')) throw failure('url_credentials');
  return url;
}

export async function validateUrl(input, lookup = resolve) {
  const url = parseUrl(input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let answers;
  try {
    answers = isIP(host) ? [{address: host}] : await lookup(host, {all: true, verbatim: true});
  } catch {
    throw failure('unresolvable_host');
  }
  if (!answers?.length) throw failure('unresolvable_host');
  if (answers.some(({address}) => isBlocked(address))) throw failure('blocked_address');
  return {url, host, address: answers[0].address};
}

const MAX_REDIRECTS = 10;

// Never delegate redirect following to a client that could resolve the host again.
export async function loadResource(pin, {
  send, lookup, validate = validateUrl, onRedirect, onDestination, document = false, signal,
  redirectsFollowed = 0,
}) {
  for (let hop = 0; ; hop++) {
    signal?.throwIfAborted();
    onDestination?.(pin.url, false);
    const response = await send(pin, hop);
    const {status, headers: {location}} = response;
    if (![301, 302, 303, 307, 308].includes(status) || !location) return response;
    // Validation can open a CONNECT tunnel. Check the limit before dialing.
    if (redirectsFollowed + hop >= MAX_REDIRECTS) throw failure('too_many_redirects');
    const next = parseUrl(location, pin.url);
    onRedirect?.({from: pin.url.href, to: next.href, status});
    try {
      pin = await validate(next.href, lookup);
    } catch (error) {
      onDestination?.(next, true);
      throw error;
    }
    // A document must commit at its actual origin. The browser will issue a
    // fresh intercepted navigation there, using the validated pin.
    if (document) return {redirect: pin};
  }
}
