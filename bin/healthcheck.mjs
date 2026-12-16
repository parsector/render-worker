import { checkWorker } from '../src/healthcheck.mjs';

// Health output is stored by Docker. Never echo configuration or responses.
process.exitCode = await checkWorker(process.env).catch(() => false) ? 0 : 1;
