import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { API_VERSION, OPERATIONS, failure } from './protocol.mjs';

const profile = new URL('../seccomp/docker-29.10.1-narrow.json', import.meta.url);
const profileSha256 = createHash('sha256').update(readFileSync(profile)).digest('hex');

export async function census(directory, proc = fs) {
  const processes = [];
  for (const id of await proc.readdir('/proc')) {
    if (!/^\d+$/.test(id)) continue;
    try {
      const args = (await proc.readFile(`/proc/${id}/cmdline`, 'utf8')).split('\0');
      if (!/^(chrome|chromium)$/.test(args[0].split('/').pop())) continue;
      const status = await proc.readFile(`/proc/${id}/status`, 'utf8');
      const number = key => Number(status.match(new RegExp('^' + key + ':[ \\t]*(\\d+)$', 'm'))?.[1]);
      const type = args.find(arg => arg.startsWith('--type='))?.slice(7);
      processes.push({
        pid: Number(id), parent: number('PPid'), type,
        root: !type && args.includes('--user-data-dir=' + directory),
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
  return processes.filter(p => p.root || (p.type === 'renderer' && family.has(p.pid)))
    .map(({type, filters, seccomp}) => ({type: type ?? 'browser', filters, seccomp}));
}

export function assess({report = '', processes = [], renderedAt} = {}, now = Date.now()) {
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
    tsyNC: yes('Seccomp-BPF sandbox supports TSYNC'),
    yamаPtraceProtection: yes('Ptrace Protection with Yama LSM (Broker)') &&
      yes('Ptrace Protection with Yama LSM (Non-broker)'),
  };
  const roots = processes.filter(p => p.type === 'browser');
  const renderers = processes.filter(p => p.type === 'renderer');
  const filtered = p => p.seccomp === 2 && Number.isInteger(p.filters) && p.filters > 0;
  const sandboxVerified = browser.sandboxLayer === 'namespace' && browser.pidNamespaces &&
    browser.networkNamespaces && browser.seccompBpf && browser.tsyNC &&
    roots.length === 1 && filtered(roots[0]) && renderers.length > 0 &&
    renderers.every(p => filtered(p) && p.filters > roots[0].filters);
  const recent = Number.isFinite(renderedAt) && renderedAt <= now && now - renderedAt < 60000;
  return {ready: recent && sandboxVerified, sandboxVerified, browser};
}

export async function probeBrowser(context, directory) {
  const [page] = context.pages();
  await page.setContent('<h1 id="probe">render-ok</h1>');
  if (await page.textContent('#probe') !== 'render-ok' || !(await page.screenshot()).length) {
    throw failure('sandbox_probe_failed');
  }
  const renderedAt = Date.now();
  const processes = await census(directory);
  const sandbox = await context.newPage();
  await sandbox.goto('chrome://sandbox/');
  await sandbox.waitForFunction(() => document.body.innerText.includes('supports TSYNC'));
  const report = await sandbox.evaluate(() => document.body.innerText);
  return {report, processes, renderedAt, chromium: context.browser().version()};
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
        ...result, instanceId, apiVersion: API_VERSION, supportedOperations: OPERATIONS,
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
