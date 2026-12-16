import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const compose = read('deploy/compose.yaml');

test('both Compose images require pins with no tags or fallbacks', () => {
  assert.doesNotMatch(compose, /:latest\b/);
  const images = [...compose.matchAll(/^\s*image:\s*([^\n]+)/gm)].map(match => match[1]);
  assert.equal(images.length, 2);
  assert.match(images[0], /^\$\{PROXY_IMAGE:\?[^}]+\}$/);
  assert.match(images[1], /^\$\{WORKER_IMAGE:\?[^}]+\}$/);
  assert.match(compose, /pull_policy: never/);
  assert.match(read('deploy/Dockerfile.proxy'), /^FROM node:22-bookworm-slim@sha256:[a-f0-9]{64}\n/);
});

test('only proxy is multihomed, neither service publishes ports, and worker uses narrow seccomp', () => {
  const [services, networks] = compose.split('\nnetworks:\n');
  const [proxy, worker] = services.split('\n  worker:\n');
  assert.match(proxy, /networks: \[internal, outbound\]/);
  assert.match(worker, /networks: \[internal\]/);
  assert.match(worker, /RENDER_PROXY_URL: http:\/\/proxy:3128/);
  assert.match(worker, /seccomp=.*docker-29\.10\.1-narrow\.json/);
  assert.doesNotMatch(services, /^\s*(ports|network_mode|privileged):/m);
  assert.match(networks, /internal: true/);
  assert.match(networks, /com\.docker\.network\.bridge\.gateway_mode_ipv4: isolated/);
});
