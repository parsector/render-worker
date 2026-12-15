import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { withBrowser } from './browser.mjs';
import { API_VERSION, OPERATIONS, failure } from './protocol.mjs';

const profile = new URL('../seccomp/docker-29.10.1-narrow.json', import.meta.url);
const profileSha256 = createHash('sha256').update(readFileSync(profile)).digest('hex');

export async function census(directory, proc = fs) {
  const processes = [];
  for (const id of await proc.readdir('/proc')) {
    if (!/^\d+$/.test(id)) continue;
    try {
      const args = (await proc.readFile(`/proc/${id}/cmdline`, 'utf8')).split('\0');
      // A child may have a rewritten process title instead of NUL-separated argv.
      // Keep intermediate processes (including /proc/self/exe zygotes) for ancestry.
      const [executable, ...titleArgs] = args[0].split(/\s+/);
      const chrome = /^(chrome|chromium)$/.test(executable.split('/').pop());
      const status = await proc.readFile(`/proc/${id}/status`, 'utf8');
      const number = key => Number(status.match(new RegExp('^' + key + ':[ \\t]*(\\d+)$', 'm'))?.[1]);
      const type = [...titleArgs, ...args.slice(1)].find(arg => arg.startsWith('--type='))?.slice(7);
      processes.push({
        pid: Number(id), parent: number('PPid'),
        root: chrome && !type && args.includes('--user-data-dir=' + directory),
        renderer: (chrome || executable === '/proc/self/exe') && type === 'renderer',
        seccomp: number('Seccomp'), filters: number('Seccomp_filters'),
      });
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  const family = new Set(processes.filter(p => p.root).map(p => p.pid));
  let size;
  do {
    size = family.size;
    for (const p of processes) if (family.has(p.parent)) family.add(p.pid);
  } while (size !== family.size);
  return processes.filter(p => p.root || (p.renderer && family.has(p.pid)))
    .map(({root, filters, seccomp}) => ({type: root ? 'browser' : 'renderer', filters, seccomp}));
}

export function assess({report = '', processes = [], renderedAt, screenshotBytes} = {}, now = Date.now()) {
  const rows = new Map(report.trim().split(/\r?\n/).map(line => {
    const [, label, value] = line.trim().match(/^(.+?)\s+(\S+)$/) ?? [];
    return [label, value];
  }));
  const yes = label => rows.get(label) === 'Yes';
  const browser = {
    sandboxLayer: rows.get('Layer 1 Sandbox')?.toLowerCase(),
    pidNamespaces: yes('PID namespaces'),
    networkNamespaces: yes('Network namespaces'),
    seccompBpf: yes('Seccomp-BPF sandbox'),
    seccompTsync: yes('Seccomp-BPF sandbox supports TSYNC'),
    yamaPtraceProtection: yes('Ptrace Protection with Yama LSM (Broker)') &&
      yes('Ptrace Protection with Yama LSM (Non-broker)'),
  };
  const roots = processes.filter(p => p.type === 'browser');
  const renderers = processes.filter(p => p.type === 'renderer');
  const reasons = [];
  if (browser.sandboxLayer !== 'namespace') reasons.push('namespace_sandbox_missing');
  if (!browser.pidNamespaces) reasons.push('pid_namespaces_missing');
  if (!browser.networkNamespaces) reasons.push('network_namespaces_missing');
  if (!browser.seccompBpf) reasons.push('seccomp_bpf_missing');
  if (!browser.seccompTsync) reasons.push('tsync_missing');

  const filtered = (p, min) => p.seccomp === 2 && Number.isInteger(p.filters) && p.filters >= min;
  if (roots.length !== 1) reasons.push('invalid_browser_count');
  else if (!filtered(roots[0], 1)) reasons.push('browser_seccomp_failed');
  if (!renderers.length) reasons.push('no_renderer_process');
  else if (renderers.some(p => !filtered(p, 2) || p.filters <= roots[0]?.filters)) {
    reasons.push('renderer_seccomp_failed');
  }
  const sandboxVerified = reasons.length === 0;
  if (!Number.isInteger(screenshotBytes) || screenshotBytes <= 0) reasons.push('empty_screenshot');
  const recent = Number.isFinite(renderedAt) && renderedAt <= now && now - renderedAt < 60000;
  if (!recent) reasons.push('stale_render');
  return {ready: reasons.length === 0, reasons, sandboxVerified, browser};
}

export async function probeBrowser({signal, launch, readProcesses = census} = {}) {
  let reason = 'launch_failed';
  try {
    const evidence = await withBrowser({signal, launch}, async (context, directory) => {
      reason = 'render_failed';
      const page = await context.newPage();
      await page.goto('data:text/html,' + encodeURIComponent('<h1 id="probe">render-ok</h1>'));
      if (await page.textContent('#probe') !== 'render-ok') throw failure('sandbox_probe_failed');
      const screenshotBytes = (await page.screenshot()).length;
      const renderedAt = Date.now();

      reason = 'sandbox_report_failed';
      const sandbox = await context.newPage();
      await sandbox.goto('chrome://sandbox/');
      await sandbox.waitForFunction(() => document.body.innerText.includes('supports TSYNC'));
      const report = await sandbox.evaluate(() => document.body.innerText);
      const chromium = context.browser().version();

      // Keep both pages alive until we have sampled their renderer processes.
      reason = 'census_failed';
      const processes = await readProcesses(directory);
      reason = 'cleanup_failed';
      return {report, processes, renderedAt, screenshotBytes, chromium};
    });
    reason = 'assessment_failed';
    const {ready, reasons} = assess(evidence);
    return {...evidence, ready, reasons};
  } catch {
    return {ready: false, reasons: [signal?.aborted ? 'probe_aborted' : reason]};
  }
}

export function readinessGate({probe, clock = Date.now, imageDigest = 'unknown'}) {
  const instanceId = randomUUID();
  let cached, pending;
  return async signal => {
    try {
      if (!cached || !assess(cached, clock()).ready) {
        pending ??= Promise.resolve().then(() => probe(signal)).finally(() => { pending = undefined; });
        cached = await pending;
      }
      const result = assess(cached, clock());
      if (!result.ready) throw failure('sandbox_probe_failed');
      return {
        ready: result.ready, sandboxVerified: result.sandboxVerified, browser: result.browser,
        instanceId, apiVersion: API_VERSION, supportedOperations: OPERATIONS,
        versions: {
          chromium: cached.chromium,
          playwright: createRequire(import.meta.url)('playwright/package.json').version,
          imageDigest,
        },
        profileSha256,
      };
    } catch {
      cached = undefined;
      throw failure('sandbox_probe_failed');
    }
  };
}
