// Host-only tooling tests. The worker image contains Node and no Python.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const upstream = 'seccomp/upstream-default.json';
const narrow = 'seccomp/docker-29.10.1-narrow.json';
const generate = (...args) => spawnSync('python3', ['-B', 'tools/make_profile.py', ...args], {encoding: 'utf8'});
const fixture = (code, ...args) => spawnSync('python3', ['-I', '-B', '-c',
  'import sys; sys.path.insert(0, "tools"); import make_profile as m\n' + code, ...args], {encoding: 'utf8'});

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'profile-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return join(dir, 'profile.json');
}

test('regeneration yields exactly the committed bytes', t => {
  const file = scratch(t);
  const result = generate('--output', file);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(file), readFileSync(narrow));
});

test('patch by name preserves nonmembers and never restores a missing group member', () => {
  const result = fixture(`
import json
source = json.loads(m.SRC.read_bytes())
group = next(r for r in source["syscalls"] if "unshare" in r["names"])
group["names"].remove("fanotify_init")
source["syscalls"].append({"names": ["clone", "clone3", "unshare", "keep_me"],
                           "action": "SCMP_ACT_ERRNO", "errnoRet": 13, "comment": "fixture"})
print(json.dumps(m.apply_patch(source)))
`);
  assert.equal(result.status, 0, result.stderr);
  const actual = JSON.parse(result.stdout);
  const expected = JSON.parse(readFileSync(narrow));
  const group = expected.syscalls.find(rule => rule.names.includes('fanotify_init'));
  group.names.splice(group.names.indexOf('fanotify_init'), 1);
  const extra = actual.syscalls.findIndex(rule => rule.names.includes('keep_me'));
  assert.ok(extra >= 0);
  assert.deepEqual(actual.syscalls.splice(extra, 1), [{
    names: ['keep_me'], action: 'SCMP_ACT_ERRNO', errnoRet: 13, comment: 'fixture',
  }]);
  assert.deepEqual(actual, expected);
});

test('upstream byte drift is refused before parsing or writing', t => {
  const file = scratch(t);
  writeFileSync(file, Buffer.concat([readFileSync(upstream), Buffer.from('\n')]));
  const result = generate('--upstream', file, '--output', file + '.out');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /upstream_hash_mismatch: expected .*Restore the pinned source/);
  assert.equal(existsSync(file + '.out'), false);
});

test('changing the recorded upstream pin refuses an otherwise identical copy', t => {
  const file = scratch(t);
  writeFileSync(file, readFileSync(upstream));
  const result = fixture(`
m.PINS["upstream"] = "0" * 64
try:
    sys.exit(m.main())
except ValueError as error:
    sys.exit(str(error))
`, '--upstream', file, '--output', file + '.out');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /upstream_hash_mismatch: expected 0{64}, got [0-9a-f]{64}/);
  assert.equal(existsSync(file + '.out'), false);
});

test('an additional syscall in the patch produces a failing unified diff and no output', t => {
  const file = scratch(t);
  const result = fixture(`
m.PATCH["include"].append({"names": ["fixture_extra"], "action": "SCMP_ACT_ALLOW"})
sys.exit(m.main())
`, '--output', file);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /generated_hash_mismatch/);
  assert.match(result.stderr, /^\+.*"fixture_extra"/m);
  assert.equal(existsSync(file), false);
});
