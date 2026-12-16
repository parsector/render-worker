import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../' + file, import.meta.url));
const pins = JSON.parse(read('tools/profile-pins.json'));
const narrow = 'seccomp/docker-' + pins.engine + '-narrow.json';
const profile = JSON.parse(read(narrow));
const rules = name => profile.syscalls.filter(rule => rule.names.includes(name));
const allow = 'SCMP_ACT_ALLOW';

test('documented file hashes match the frozen pins and the exact profile bytes', () => {
  const spec = read('docs/seccomp-profile-v1.md').toString().split('\n');
  for (const [file, pin] of [['seccomp/upstream-default.json', pins.upstream], [narrow, pins.narrow]]) {
    const actual = createHash('sha256').update(read(file)).digest('hex');
    assert.equal(actual, pin, file);
    assert.deepEqual(spec.filter(line => line.endsWith('  ' + file)), [actual + '  ' + file]);
  }
  assert.ok(spec.includes('Docker Engine ' + pins.engine + ' | Playwright ' + pins.playwright +
    ' | Chromium ' + pins.chromium));
  assert.equal(JSON.parse(read('package.json')).dependencies.playwright, pins.playwright);
  const packages = JSON.parse(read('package-lock.json')).packages;
  for (const name of ['playwright', 'playwright-core']) {
    assert.equal(packages['node_modules/' + name].version, pins.playwright);
  }
});

test('generic clone and exactly three masked namespace alternatives survive', () => {
  const [generic, namespaces] = rules('clone');
  assert.equal(rules('clone').length, 2);
  const mask = {index: 0, op: 'SCMP_CMP_MASKED_EQ', value: 0x7e020000};
  assert.deepEqual(generic, {names: ['clone'], action: allow, args: [mask],
    excludes: {caps: ['CAP_SYS_ADMIN'], arches: ['s390', 's390x']}});
  assert.equal(namespaces.action, allow);
  assert.deepEqual(namespaces.args,
    [0x10000000, 0x70000000, 0x20000000].map(valueTwo => ({...mask, valueTwo})));
  assert.equal(namespaces.includes, undefined);
  assert.equal(namespaces.excludes, undefined);
});

test('chroot is unconditional, unshare is USER-only and clone3 returns ENOSYS', () => {
  function withoutComments(name) {
    return rules(name).map(({comment, ...rule}) => rule);
  }
  assert.deepEqual(withoutComments('chroot'), [{names: ['chroot'], action: allow}]);
  assert.deepEqual(withoutComments('unshare'), [{names: ['unshare'], action: allow,
    args: [{index: 0, value: 0x10000000, op: 'SCMP_CMP_EQ'}]}]);
  assert.deepEqual(withoutComments('clone3'), [{names: ['clone3'], action: 'SCMP_ACT_ERRNO', errnoRet: 38}]);
});

test('default EPERM and cap-drop ALL leave sensitive syscalls denied', () => {
  assert.equal(profile.defaultAction, 'SCMP_ACT_ERRNO');
  assert.equal(profile.defaultErrnoRet, 1);
  for (const name of ['io_uring_setup', 'io_uring_enter', 'io_uring_register', 'userfaultfd',
    'bpf', 'perf_event_open']) {
    for (const rule of rules(name)) {
      assert.ok(rule.includes?.caps?.length || rule.action === 'SCMP_ACT_ERRNO', name);
    }
  }
  for (const name of ['mount', 'umount2', 'setns', 'ptrace']) {
    for (const rule of rules(name).filter(rule => rule.action === allow)) {
      assert.ok(rule.includes || rule.args?.length, name);
    }
  }
});
