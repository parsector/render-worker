import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkImages } from '../tools/check_images.mjs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const compose = read('deploy/compose.yaml');

test('builds require both recorded immutable FROM references', () => {
  checkImages();
  for (const file of ['Dockerfile', 'deploy/Dockerfile.proxy']) {
    for (const replacement of ['', '@sha256:' + '0'.repeat(64)]) {
      assert.throws(() => checkImages(path => path === file
        ? read(path).replace(/@sha256:[0-9a-f]{64}/, replacement) : read(path)), /base_pin_mismatch/);
    }
    assert.match(read(file), /RUN .*node \/pins\/tools\/check_images.mjs/);
  }
});

test('both Compose images require pins with no tags or fallbacks', () => {
  assert.doesNotMatch(compose, /:latest\b/);
  const images = [...compose.matchAll(/^\s*image:\s*([^\n]+)/gm)].map(match => match[1]);
  assert.equal(images.length, 2);
  assert.match(images[0], /^\$\{PROXY_IMAGE:\?[^}]+\}$/);
  assert.match(images[1], /^\$\{WORKER_IMAGE:\?[^}]+\}$/);
  assert.match(compose, /pull_policy: never/);
  assert.match(read('deploy/Dockerfile.proxy'), /^FROM node:22-bookworm-slim@sha256:[a-f0-9]{64}\n/);
});

test('both services restart, and the worker waits for the proxy and drains past the RPC deadline', () => {
  const [defaults, services] = compose.split('\nservices:\n');
  assert.match(defaults, /restart: unless-stopped/);
  assert.match(defaults, /pull_policy: never/);
  assert.equal(services.match(/<<: \*limits/g).length, 2);
  const worker = services.split('\n  worker:\n')[1];
  assert.match(worker, /condition: service_healthy/);
  assert.match(worker, /test: \["CMD", "node", "bin\/healthcheck\.mjs"\]/);
  assert.match(worker, /interval: 30s\n      timeout: 10s\n      retries: 3\n      start_period: 30s/);
  assert.ok(Number(worker.match(/stop_grace_period: (\d+)s/)[1]) >= 31);
});

test('only proxy is multihomed, neither service publishes ports, and worker uses narrow seccomp', () => {
  const [services, networks] = compose.split('\nnetworks:\n');
  const [proxy, worker] = services.split('\n  worker:\n');
  const addresses = service => [...service.matchAll(/^      (\w+):\n        ipv4_address: (\S+)$/gm)]
    .map(([, network, address]) => [network, address]);
  assert.deepEqual(addresses(proxy), [['internal', '10.203.13.2'], ['outbound', '10.203.13.10']]);
  assert.deepEqual(addresses(worker), [['internal', '10.203.13.3']]);
  assert.doesNotMatch(worker, /outbound:/);
  assert.match(worker, /RENDER_PROXY_URL: http:\/\/proxy:3128/);
  assert.match(worker, /seccomp=.*docker-29\.10\.1-narrow\.json/);
  assert.doesNotMatch(services, /^\s*(ports|network_mode|privileged):/m);
  assert.match(networks, /internal: true/);
  assert.match(networks, /com\.docker\.network\.bridge\.gateway_mode_ipv4: isolated/);
});

test('fixed firewall subnets keep the internal bridge gateway-free', () => {
  const [, networks] = compose.split('\nnetworks:\n');
  const [internal, outbound] = networks.split('\n  outbound:\n');
  assert.match(internal, /ipam:\n      config:\n        - subnet: 10\.203\.13\.0\/29$/);
  assert.doesNotMatch(internal, /gateway:/);
  assert.match(outbound, /ipam:\n      config:\n        - subnet: 10\.203\.13\.8\/29\n          gateway: 10\.203\.13\.9\n/);
});
