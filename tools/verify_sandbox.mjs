// Prove the sandbox inside a container: launch a real Chromium under the shipped
// profile, collect the self-report, and exit non-zero when it is not adequate.
import { probeBrowser } from '../src/readiness.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pins = require('./profile-pins.json');
const playwright = require('playwright/package.json').version;

const {ready, reasons, ...report} = await probeBrowser();
if (ready && (report.chromium !== pins.chromium || playwright !== pins.playwright)) {
  reasons.push('browser_version_mismatch');
}
if (ready && report.processes.find(process => process.type === 'browser')?.filters !== 1) {
  reasons.push('browser_filter_count_mismatch');
}
const verified = ready && reasons.length === 0;
console.log(JSON.stringify({ready: verified, reasons, report: {...report, playwright}}, null, 1));
process.exitCode = verified ? 0 : 3;
