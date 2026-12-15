import { lookup as resolve } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { failure } from './protocol.mjs';

const deny = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '168.63.129.16/32', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]) {
  const [base, prefix] = range.split('/');
  deny.addSubnet(base, Number(prefix), isIP(base) === 6 ? 'ipv6' : 'ipv4');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isBlocked(ip) {
  if (isIP(ip) === 4) return deny.check(ip);
  // Only global unicast. This also excludes mapped, translated and scoped addresses.
  return isIP(ip) !== 6 || ip.includes('%') || !globalV6.check(ip, 'ipv6') || deny.check(ip, 'ipv6');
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

// Never delegate redirect following to a client that could resolve the host again.
export async function loadResource(pin, {
  send, lookup, onRedirect, onDestination, document = false, signal,
}) {
  for (let hop = 0; hop <= 20; hop++) {
    signal?.throwIfAborted();
    onDestination?.(pin.url, false);
    const response = await send(pin, hop);
    const {status, headers: {location}} = response;
    if (![301, 302, 303, 307, 308].includes(status) || !location) return response;
    const next = parseUrl(location, pin.url);
    onRedirect?.({from: pin.url.href, to: next.href, status});
    try {
      pin = await validateUrl(next.href, lookup);
    } catch (error) {
      onDestination?.(next, true);
      throw error;
    }
    // A document must commit at its actual origin. The browser will issue a
    // fresh intercepted navigation there, using the validated pin.
    if (document) return {redirect: pin};
  }
  throw failure('navigation_failed');
}
