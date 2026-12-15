// Prove the sandbox inside a container: launch a real Chromium under the shipped
// profile, collect the self-report, and exit non-zero when it is not adequate.
import { probeBrowser } from '../src/readiness.mjs';

const {ready, reasons, ...report} = await probeBrowser();
console.log(JSON.stringify({ready, reasons, report}, null, 1));
process.exitCode = ready ? 0 : 3;
