import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'startup-'));
  const socket = join(dir, 'worker.sock');
  const file = join(dir, 'tokens');
  const env = {PATH: process.env.PATH, WORKER_SOCKET: socket};
  t.after(() => rm(dir, {recursive: true, force: true}));
  return {dir, socket, file, env};
}

function refused(env, reason) {
  const child = spawnSync(process.execPath, ['bin/workerd.mjs'], {env, timeout: 5000, encoding: 'utf8'});
  assert.equal(child.status, 3, child.stderr);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), {ready: false, reasons: [reason]});
}

test('daemon refuses a group- or world-accessible socket directory before binding', async t => {
  const {dir, env} = await setup(t);
  for (const mode of [0o710, 0o701]) {
    await chmod(dir, mode);
    refused(env, 'socket_directory_permissions');
    assert.deepEqual(await readdir(dir), []);
  }
});

test('daemon refuses an exposed socket without removing or chmodding it', async t => {
  const {socket, env} = await setup(t);
  const existing = createServer().listen(socket);
  await once(existing, 'listening');
  try {
    for (const mode of [0o660, 0o606]) {
      await chmod(socket, mode);
      refused(env, 'socket_permissions');
      assert.equal((await stat(socket)).mode & 0o777, mode);
    }
    await chmod(socket, 0o600);
    refused(env, 'socket_path_in_use');
  } finally {
    await new Promise(resolve => existing.close(resolve));
  }
});

test('configured token file must be private, present and a regular file', async t => {
  const {dir, file, socket, env} = await setup(t);
  env.WORKER_TOKEN_FILE = file;
  refused(env, 'token_file_unavailable');
  await writeFile(file, 'probe=test-only', {mode: 0o600});
  for (const mode of [0o640, 0o604]) {
    await chmod(file, mode);
    refused(env, 'token_file_permissions');
  }
  await chmod(file, 0o600);
  await symlink(file, join(dir, 'link'));
  refused({...env, WORKER_TOKEN_FILE: join(dir, 'link')}, 'token_file_unavailable');
  refused({...env, WORKER_TOKENS: 'probe=other'}, 'token_configuration_conflict');
  await writeFile(file, '');
  refused(env, 'token_file_invalid');
  await assert.rejects(stat(socket), {code: 'ENOENT'});
});

test('daemon refuses an accessible token directory independently of the socket directory', async t => {
  const {dir, env} = await setup(t);
  const parent = join(dir, 'config');
  await mkdir(parent);
  env.WORKER_TOKEN_FILE = join(parent, 'tokens');
  await writeFile(env.WORKER_TOKEN_FILE, 'probe=test-only', {mode: 0o400});
  for (const mode of [0o750, 0o705]) {
    await chmod(parent, mode);
    refused(env, 'token_directory_permissions');
  }
});

test('private token file authenticates on one 0600 socket', {timeout: 8000}, async t => {
  const {dir, socket, file, env} = await setup(t);
  await writeFile(file, 'probe=test-only\n', {mode: 0o400});
  const child = spawn(process.execPath, ['bin/workerd.mjs'], {
    env: {...env, WORKER_TOKEN_FILE: file}, stdio: ['ignore', 'ignore', 'inherit'],
  });
  const done = once(child, 'exit');
  try {
    for (let i = 0; i < 200 && !(await stat(socket).catch(() => false)); i++) await delay(20);
    const info = await stat(socket);
    assert.ok(info.isSocket());
    assert.equal(info.mode & 0o777, 0o600);
    assert.deepEqual((await readdir(dir)).sort(), ['tokens', 'worker.sock']);
    const client = connect(socket);
    client.end(JSON.stringify({apiVersion: '1', requestId: 'test', auth: 'test-only',
      operation: 'screen', url: 'http://127.0.0.1/'}) + '\n');
    let body = '';
    for await (const chunk of client) body += chunk;
    assert.equal(JSON.parse(body).error.code, 'blocked_address');
  } finally {
    child.kill('SIGTERM');
    await done;
  }
  assert.equal(child.exitCode, 0);
});
