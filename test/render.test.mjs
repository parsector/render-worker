import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { operationHandler } from '../src/render.mjs';
import { withBrowser } from '../src/browser.mjs';

const request = {operation:'screen', url:'https://first.test/',timeoutMs:1000,
  options:{maxLength:1000,includeContent:true,includeSignals:true}};
const lookup = async()=>[{address:'8.8.8.8'}];
const signal = () => new AbortController().signal;

test('policy rejection precedes even a cold probe, failed probe precedes launch', async()=>{
  const events=[];
  const handle = operationHandler({lookup,ready:async()=>{events.push('probe');throw Error('failed')},
    browser:()=>events.push('launch')});
  await assert.rejects(handle({...request,url:'https://127.1'},signal()),{code:'blocked_address'});
  assert.deepEqual(events,[]);
  await assert.rejects(handle(request,signal()),{code:'sandbox_probe_failed'});
  assert.deepEqual(events,['probe']);
});

function fakeBrowser() {
  const page = new EventEmitter(), context = new EventEmitter();
  let route, current;
  context.pages=()=>[page];
  context.route=async(_,fn)=>{route=fn};
  context.routeWebSocket=async()=>{};
  context.addInitScript=async()=>{};
  context.exposeBinding=async()=>{};
  page.url=()=>current;
  page.mainFrame=()=>page;
  page.evaluate=async fn=>typeof fn==='string'?[]:'Rendered';
  const aborted=[];
  async function visit(url,type) {
    let failed=false, response;
    const req = {url:()=>url,method:()=>'GET',headers:()=>({}),postDataBuffer:()=>null,
      frame:()=>page,resourceType:()=>type,isNavigationRequest:()=>type==='document'};
    await route({request:()=>req,abort:async()=>{failed=true;aborted.push(url)},fulfill:async value=>{response=value}});
    if (failed && type==='document') throw Error('aborted');
    return response;
  }
  page.goto=async url=>{
    const response = await visit(url,'document');
    current=url;
    const html = response.body.toString();
    for (const [, tag, src] of html.matchAll(/<(img|script) src="([^"]+)"/g)) {
      await visit(new URL(src, current).href, tag === 'img' ? 'image' : tag);
    }
  };
  return {aborted,browser:async(_,run)=>run(context)};
}

test('document hops commit at final origin and a blocked image or redirected script does not end the job',async()=>{
  const fake = fakeBrowser();
  const sent=[];
  const handle=operationHandler({...fake,ready:async()=>({ready:true,sandboxVerified:true}),lookup,
    send:async pin=>{
      sent.push(pin.url.href);
      if(pin.host==='first.test') return {status:301,headers:{location:'https://next.test/'}};
      if(pin.host==='third.test') return {status:302,headers:{location:'http://10.0.0.1/'}};
      return {status:200,headers:{},body:Buffer.from('<img src="http://127.0.0.1/a"><script src="https://third.test/a"></script>')};
    }});
  const result = await handle(request,signal());
  assert.equal(result.finalUrl,'https://next.test/');
  assert.equal(result.content,'Rendered');
  assert.equal(result.verdict,'suspicious');
  assert.equal(result.redirects.length,2);
  assert.ok(result.signals.some(s=>s.code==='blocked_address'));
  assert.ok(result.signals.some(s=>s.code==='redirect_chain'));
  assert.equal(result.destinations.filter(d=>d.blocked).length,2);
  assert.deepEqual(fake.aborted,['https://first.test/','http://127.0.0.1/a','https://third.test/a']);
  assert.deepEqual(sent,['https://first.test/','https://next.test/','https://third.test/a']);
});

test('blocked main redirect and attachment produce evidence only for screen',async()=>{
  for (const [response,code,error] of [
    [{status:302,headers:{location:'http://169.254.169.254/'}},'blocked_address','blocked_address'],
    [{status:200,headers:{'content-disposition':'attachment; filename=test'}},'download_triggered','navigation_failed'],
  ]) {
    const handle = operationHandler({...fakeBrowser(),lookup,ready:async()=>({ready:true,sandboxVerified:true}),send:async()=>response});
    const result = await handle(request,signal());
    assert.equal(result.verdict,'suspicious');
    assert.ok(result.signals.some(s=>s.code===code));
    assert.equal(result.content,'');
    await assert.rejects(handle({...request,operation:'readPage'},signal()),{code:error});
  }
});

test('browser integration with in-memory responses and a real sandbox', {skip:process.env.WORKER_BROWSER_TESTS!=='1'},async()=>{
  const handle = operationHandler({lookup,ready:async()=>({ready:true,sandboxVerified:true}),send:async pin=>{
    if(pin.host==='first.test') return {status:302,headers:{location:'https://next.test/'}};
    return {status:200,headers:{'content-type':'text/html'},body:Buffer.from('<main>Rendered<input type="password"><img src="http://127.0.0.1/"></main>')};
  }});
  const result = await handle({...request,timeoutMs:15000},signal());
  assert.equal(result.finalUrl,'https://next.test/');
  assert.ok(result.signals.some(s=>s.code==='blocked_address'));
  assert.ok(result.signals.some(s=>s.code==='password_field'));
});

if (process.env.WORKER_BROWSER_TESTS === '1') {
  test('readPage HTML reparses with the same visible text and the DOM created on load', async () => {
    const fixture = `<!doctype html><html><body><main>Loading</main><aside hidden>Hidden</aside>
      <script>
        window.addEventListener('load', () => {
          document.querySelector('main').innerHTML = '<h1 id="story">Caf&eacute; &amp; tea</h1>';
        });
        document.currentScript.remove();
      </script></body></html>`;
    let loads = 0;
    const read = operationHandler({lookup, ready: async () => ({ready: true, sandboxVerified: true}),
      send: async () => {
        loads++;
        return {status: 200, headers: {'content-type': 'text/html'}, body: Buffer.from(fixture)};
      }});
    const run = options => read({...request, operation: 'readPage', timeoutMs: 15000,
      options: {maxLength: 20000, ...options}}, signal());
    const implicit = await run({});
    const explicit = await run({format: 'text'});
    const html = await run({format: 'html'});
    assert.equal(loads, 3);
    assert.deepEqual(Buffer.from(implicit.data), Buffer.from(explicit.data));
    assert.equal(implicit.data, 'Café & tea');
    assert.doesNotMatch(implicit.data, /story/);
    assert.match(html.data, /^<!DOCTYPE html>/i);
    assert.doesNotMatch(html.data, /<script/);
    await withBrowser({}, async context => {
      const [page] = context.pages();
      await page.setContent(html.data);
      assert.equal(await page.locator('main > h1#story').count(), 1);
      assert.equal(await page.locator('body').innerText(), implicit.data);
    });
  });
}

test('ordinary image and same-site redirect do not trigger either network signal', async () => {
  const handle = operationHandler({
    ...fakeBrowser(), lookup, ready: async () => ({ready:true, sandboxVerified:true}),
    send: async pin => {
      if (pin.host === 'first.test') return {status:302, headers:{location:'https://www.first.test/'}};
      const html = pin.url.pathname === '/' ? '<img src="/image.png">' : '';
      return {status:200, headers:{}, body:Buffer.from(html)};
    },
  });
  const result = await handle(request, signal());
  assert.deepEqual(result.signals, []);
  assert.equal(result.destinations.at(-1).kind, 'image');
});
