import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { authenticator } from './auth.mjs';

function privateToWorker(stat) {
  return stat.uid === process.geteuid() && (stat.mode & 0o077) === 0;
}

function privateParent(path) {
  try {
    const parent = lstatSync(dirname(path));
    return parent.isDirectory() && privateToWorker(parent);
  } catch {
    return false;
  }
}

// Check and read the same descriptor. Never follow a final symlink or block
// waiting for a writer if the configured file turns out to be a FIFO.
function fileTokens(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || !privateToWorker(file)) return;
    return readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
  } finally {
    closeSync(fd);
  }
}

export function workerConfig(env) {
  const path = env.WORKER_SOCKET ?? '/run/render-worker/worker.sock';
  if (!isAbsolute(path) || path.includes('\0') || Buffer.byteLength(path) > 107) {
    return {refusal: 'socket_path_invalid'};
  }
  if (!privateParent(path)) return {refusal: 'socket_directory_permissions'};
  try {
    const existing = lstatSync(path, {throwIfNoEntry: false});
    if (existing) {
      if (!privateToWorker(existing)) return {refusal: 'socket_permissions'};
      return {refusal: 'socket_path_in_use'};
    }
  } catch {
    return {refusal: 'socket_path_invalid'};
  }

  const {tokens, refusal} = workerTokens(env);
  if (refusal) return {refusal};
  try {
    return {path, identify: authenticator(tokens ?? '')};
  } catch {
    return {refusal: 'token_configuration_invalid'};
  }
}

export function workerTokens(env) {
  let tokens = env.WORKER_TOKENS;
  const file = env.WORKER_TOKEN_FILE;
  if (file !== undefined) {
    if (tokens !== undefined) return {refusal: 'token_configuration_conflict'};
    if (!privateParent(file)) return {refusal: 'token_directory_permissions'};
    try {
      tokens = fileTokens(file);
    } catch {
      return {refusal: 'token_file_unavailable'};
    }
    if (tokens === undefined) return {refusal: 'token_file_permissions'};
    if (!tokens || /[\r\n]/.test(tokens)) return {refusal: 'token_file_invalid'};
  }
  return {tokens};
}
