import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { API_VERSION, readFrame } from './protocol.mjs';
import { workerTokens } from './startup.mjs';

export async function checkWorker(env, timeoutMs = 9000) {
  const {tokens} = workerTokens(env);
  const first = tokens?.split(',', 1)[0];
  const split = first?.indexOf('=');
  if (!first || split < 1 || !first.slice(split + 1).trim()) return false;
  const requestId = randomUUID();
  const socket = createConnection(env.WORKER_SOCKET ?? '/run/render-worker/worker.sock');
  const deadline = setTimeout(() => socket.destroy(), timeoutMs);
  try {
    const response = readFrame(socket);
    socket.end(JSON.stringify({apiVersion: API_VERSION, auth: first.slice(split + 1),
      operation: 'readiness', requestId, timeoutMs}) + '\n');
    const result = JSON.parse(await response);
    return result.requestId === requestId && !Object.hasOwn(result, 'error') &&
      result.ready === true && result.sandboxVerified === true;
  } catch {
    return false;
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
}
