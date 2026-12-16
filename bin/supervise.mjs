// Standalone Docker restarts exited containers. An unhealthy status alone
// never triggers the restart policy. Keep a failed socket observable through
// three 30s health intervals plus a 10s margin, then exit for Docker to restart.
import { fork } from 'node:child_process';
import { lstatSync, unlinkSync } from 'node:fs';

const path = process.env.WORKER_SOCKET ?? '/run/render-worker/worker.sock';
const worker = fork(new URL('./workerd.mjs', import.meta.url), [], {stdio: 'inherit'});
delete process.env.WORKER_TOKENS;
let bound, stopping = false, restart;
worker.once('message', message => {
  if (message.bound) bound = message;
});
for (const name of ['SIGINT', 'SIGTERM']) {
  process.on(name, () => {
    stopping = true;
    clearTimeout(restart);
    if (worker.exitCode === null && worker.signalCode === null) worker.kill(name);
  });
}
worker.once('exit', (code, signal) => {
  // SIGKILL leaves a stale pathname on the shared mount. Only clean up
  // the exact private socket whose identity this child reported after bind.
  if (bound) {
    const file = lstatSync(path, {bigint: true, throwIfNoEntry: false});
    if (file?.isSocket() && String(file.dev) === bound.dev && String(file.ino) === bound.ino &&
        file.uid === BigInt(process.geteuid()) && (file.mode & 0o777n) === 0o600n) {
      unlinkSync(path);
    }
  }
  if (stopping || !bound) {
    process.exitCode = code ?? 1;
    return;
  }
  console.log(JSON.stringify({ready: false, reasons: ['worker_exited'], code, signal}));
  restart = setTimeout(() => { process.exitCode = 1; }, 100000);
});
