import { createServer } from 'node:net';
import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { finished } from 'node:stream/promises';
import { failure, parseRequest, readFrame, responseFrame } from './protocol.mjs';

export async function listen({path, identify, handle, clock = Date.now}) {
  if (!isAbsolute(path) || path.includes('\0') || Buffer.byteLength(path) > 107) {
    throw new Error('Expected an absolute Unix socket path of at most 107 bytes.');
  }
  const recent = new Map(), jobs = new Set();
  let draining = false;
  function admit({caller, requestId}) {
    if (draining) throw failure('busy');
    const now = clock();
    for (const [key, expires] of recent) {
      if (expires > now) break;
      recent.delete(key);
    }
    const key = JSON.stringify([caller, requestId]);
    if (recent.has(key)) throw failure('duplicate_request', undefined, recent.get(key) - now);
    if (jobs.size) throw failure('busy');
    recent.set(key, now + 60000);
  }

  async function serve(socket) {
    const controller = new AbortController();
    const {signal} = controller;
    const cancel = () => controller.abort(failure('timeout'));
    socket.on('error', () => socket.destroy());
    // EOF can be a client half-close. Keep the job alive to send its reply.
    socket.once('close', cancel);
    let timer = setTimeout(() => socket.destroy(), 30000);
    let requestId, result;
    try {
      const frame = await readFrame(socket);
      const request = parseRequest(frame, identify);
      requestId = request.requestId;
      signal.throwIfAborted();
      admit(request);
      clearTimeout(timer);
      timer = setTimeout(cancel, request.timeoutMs);
      const deadline = new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
      });
      const job = Promise.resolve().then(() => handle(request, signal));
      jobs.add(job);
      // Hold the slot through both handler cleanup and the response write.
      const written = finished(socket, {readable: false, cleanup: true});
      Promise.allSettled([job, written]).then(() => jobs.delete(job));
      result = await Promise.race([job, deadline]);
    } catch (error) {
      requestId ??= error?.requestId;
      result = error instanceof Error ? error : failure('internal_error');
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    if (socket.destroyed) return;
    let response;
    try { response = responseFrame(result, requestId); }
    catch { response = responseFrame(failure('internal_error'), requestId); }
    const flush = setTimeout(() => socket.destroy(), 500);
    socket.once('close', () => clearTimeout(flush));
    socket.end(response, () => socket.destroy());
  }

  const server = createServer({allowHalfOpen: true}, socket => {
    serve(socket).catch(() => socket.destroy());
  });
  // Restrict access from bind time, before the explicit chmod.
  const previous = process.umask(0o177);
  try {
    server.listen({path});
  } finally {
    process.umask(previous);
  }
  await once(server, 'listening');
  try {
    // Finish startup before yielding to the first RPC. The daemon installs
    // its signal handlers as soon as listen resolves.
    chmodSync(path, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  server.shutdown = async () => {
    draining = true;
    const stopped = new Promise(resolve => server.close(resolve));
    // Existing requests retain their deadline and response flush window.
    await Promise.allSettled([...jobs, stopped]);
  };
  return server;
}
