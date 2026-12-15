import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assess, readinessGate, census } from '../src/readiness.mjs';

const report = `Sandbox Status
Layer 1 Sandbox	Namespace
PID namespaces	Yes
Network namespaces	Yes
Seccomp-BPF sandbox	Yes
Seccomp-BPF sandbox supports TSYNC	Yes
Ptrace Protection with Yama LSM (Broker)	No
Ptrace Protection with Yama LSM (Non-broker)	No`;
const browser = {type:'browser',filters:1,seccomp:2};
const renderer = {type:'renderer',filters:2,seccomp:2};
const good = {report, processes:[browser, renderer], renderedAt:100, chromium:'160'};

test('probe requires positive evidence and fresh render', () => {
  const result = assess(good, 60099);
  assert.ok(result.ready && result.sandboxVerified);
  assert.equal(result.browser.tsyNC,true);
  for (const renderedAt of [null,undefined,101, -59900]) assert.equal(assess({...good,renderedAt},100).ready,false);
  for (const line of report.split('\n').slice(1,6)) {
    for (const replacement of ['',line.replace(/Yes|Namespace/,'No')]) {
      const bad = assess({...good,report:report.replace(line,replacement)},100);
      assert.ok(!bad.ready && !bad.sandboxVerified, line);
    }
  }
  for (const processes of [[],[browser],[renderer],[browser,browser,renderer],
    [browser,{...renderer,type:'gpu-process'}],[browser,{...renderer,filters:1}],
    [browser,renderer,{...renderer,filters:null}],[{...browser,filters:undefined},renderer],
    [browser,{...renderer,seccomp:0}]]) assert.equal(assess({...good,processes},100).sandboxVerified,false);
});

test('probe census is scoped to the browser with the unique profile and its descendants', async () => {
  const rows = {
    2:[1,'chrome\0--user-data-dir=/tmp/profile',1],3:[2,'chrome\0--type=zygote',1],
    4:[3,'chrome\0--type=renderer',2],5:[1,'chrome\0--type=renderer',1],
  };
  const fs = {readdir:async()=>Object.keys(rows),readFile:async path=>{
    const [, ,pid,name] = path.split('/');
    const [parent,cmd,filters] = rows[pid];
    return name==='cmdline'?cmd:`PPid: ${parent}\nSeccomp: 2\nSeccomp_filters: ${filters}\n`;
  }};
  assert.deepEqual(await census('/tmp/profile',fs),good.processes);
});

test('gate shares a fresh probe, expires it and never returns a failed readiness payload', async () => {
  let now=100, calls=0;
  const gate = readinessGate({clock:()=>now,probe:async()=>{calls++;return good}});
  const [a,b] = await Promise.all([gate(),gate()]);
  assert.equal(a.instanceId,b.instanceId);
  assert.equal(calls,1);
  assert.ok(a.supportedOperations.includes('screen'));
  assert.match(a.profileSha256,/^[a-f0-9]{64}$/);
  now += 60000;
  await assert.rejects(gate(),{status:503,code:'sandbox_probe_failed'});
  assert.equal(calls,2);
  for (const probe of [async()=>{throw Error('launch')}, async()=>({...good,report:''})]) {
    await assert.rejects(readinessGate({probe,clock:()=>100})(), {code:'sandbox_probe_failed'});
  }
});
