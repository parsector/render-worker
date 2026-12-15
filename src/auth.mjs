import crypto from 'node:crypto';

const digest = value => crypto.createHash('sha256').update(value, 'utf16le').digest();

export function authenticator(config = process.env.WORKER_TOKENS ?? '') {
  const tokens = new Map();
  const unique = new Set();
  for (const pair of config ? config.split(',') : []) {
    const split = pair.indexOf('=');
    const name = pair.slice(0, split).trim();
    const token = pair.slice(split + 1);
    if (split < 1 || !name || !token.trim() || tokens.has(name) || unique.has(token)) {
      throw new Error('Invalid WORKER_TOKENS configuration');
    }
    unique.add(token);
    tokens.set(name, digest(token));
  }
  return value => {
    const candidate = digest(typeof value === 'string' ? value : '');
    let caller = null;
    for (const [name, token] of tokens) {
      if (crypto.timingSafeEqual(candidate, token)) caller = name;
    }
    return caller;
  };
}
