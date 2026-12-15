import test from 'node:test';
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { withBrowser } from '../src/browser.mjs';
import { probeBrowser, assess } from '../src/readiness.mjs';

test('unique profiles are removed and browsers closed on all exits', async () => {
  const paths = new Set();
  for (const mode of ['ok','launch failure','job failure','abort','abort during launch']) {
    const controller = new AbortController();
    let closed = 0, path;
    const launch = async (directory, options) => {
      path = directory;
      assert.ok((await stat(path)).isDirectory());
      assert.equal(options.chromiumSandbox,true);
      assert.ok(!('WORKER_TOKENS' in options.env));
      if (mode === 'launch failure') throw Error(mode);
      if (mode === 'abort during launch') controller.abort();
      return {close:async()=>{closed++}};
    };
    const job = withBrowser({signal:controller.signal,launch}, async()=>{
      if (mode === 'job failure') throw Error(mode);
      if (mode === 'abort') {
        controller.abort();
        return new Promise(()=>{});
      }
      return 123;
    });
    if (mode === 'ok') assert.equal(await job,123);
    else await assert.rejects(job);
    assert.equal(closed, mode === 'launch failure'?0:1);
    await assert.rejects(stat(path),{code:'ENOENT'});
    paths.add(path);
  }
  assert.equal(paths.size,5);
});

test('real sandbox probe', {skip: process.env.WORKER_BROWSER_TESTS !== '1'}, async()=>{
  const result = await withBrowser({},probeBrowser);
  assert.ok(assess(result).ready);
});
