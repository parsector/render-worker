import { fork } from 'node:child_process';
import { supervise } from '../src/supervisor.mjs';

const path = process.env.WORKER_SOCKET ?? '/run/render-worker/worker.sock';
const worker = fork(new URL('./workerd.mjs', import.meta.url), [], {stdio: 'inherit'});
delete process.env.WORKER_TOKENS;
supervise(worker, path);
