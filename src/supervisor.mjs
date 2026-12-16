import { lstatSync, unlinkSync } from 'node:fs';
import { constants } from 'node:os';

// The supervisor triggers recovery by exiting. Docker health is informational.
export const CRASH_HOLD_MS = 15_000;

function removeStaleSocket(path, bound) {
  // SIGKILL can leave a pathname on the mount. Only unlink this child's private socket.
  const file = lstatSync(path, {bigint: true, throwIfNoEntry: false});
  if (file?.isSocket() && String(file.dev) === bound.dev && String(file.ino) === bound.ino &&
      file.uid === BigInt(process.geteuid()) && (file.mode & 0o777n) === 0o600n) {
    unlinkSync(path);
  }
}

export function supervise(worker, path, {parent = process, log = console.log} = {}) {
  let bound, reason, restart, stopping = false;
  worker.on('message', message => {
    if (message.bound) bound = message;
    if (message.reason) reason = message.reason;
  });
  for (const name of ['SIGINT', 'SIGTERM']) {
    parent.on(name, () => {
      stopping = true;
      clearTimeout(restart);
      if (worker.exitCode === null && worker.signalCode === null) worker.kill(name);
    });
  }
  worker.once('exit', (code, signal) => {
    if (bound) removeStaleSocket(path, bound);
    if (stopping || !bound) {
      parent.exitCode = code ?? 1;
      return;
    }
    log(JSON.stringify({
      ready: false, reason: reason ?? (signal ? 'worker_signaled' : 'worker_exited'),
      role: reason === 'browser_disconnected' ? 'browser' : 'worker',
      workerPid: worker.pid, workerExitCode: code ?? 128 + constants.signals[signal],
      signal, holdMs: CRASH_HOLD_MS, supervisorExitCode: 1,
    }));
    restart = setTimeout(() => { parent.exitCode = 1; }, CRASH_HOLD_MS);
  });
}
