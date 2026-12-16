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

const ready = async () => ({ready:true, sandboxVerified:true});

test('screen distinguishes a bad or missing proxy socket from a navigation fault', async () => {
  for (const proxySocket of ['relative.sock', '/missing/worker-test.sock']) {
    const handle = operationHandler({...fakeBrowser(), ready, lookup, proxySocket});
    await assert.rejects(handle(request, signal()), {code:'transport_failed', status:502});
  }
});

test('an unexpected handler exception is not a navigation failure', async () => {
  const handle = operationHandler({...fakeBrowser(), ready, lookup, send: async () => { throw Error('bug'); }});
  await assert.rejects(handle(request, signal()), {code:'internal_error'});
});

async function checkUpgrade(browser) {
  const from = 'http://example.com/start', to = 'https://example.com/landing';
  const sent = [];
  const handle = operationHandler({browser, ready, lookup, send: async pin => {
    sent.push(pin.url.href);
    if (pin.url.href === from) return {status:302, headers:{location:to}};
    return {status:200, headers:{'content-type':'text/html'}, body:Buffer.from('<main>Rendered</main>')};
  }});
  const result = await handle({...request, url:from, timeoutMs:15000}, signal());
  assert.deepEqual(sent, [from, to]);
  assert.equal(result.content, 'Rendered');
  assert.equal(result.url, to);
  assert.equal(result.finalUrl, to);
  assert.equal(result.requestedUrl, from);
  assert.deepEqual(result.redirects, [{from, to, status:302}]);
}

test('screen follows a public HTTP to HTTPS 302', () => checkUpgrade(fakeBrowser().browser));

test('screen and readPage report requestedUrl only when the URL changes', async () => {
  for (const operation of ['screen', 'readPage']) {
    const handle = operationHandler({...fakeBrowser(), ready, lookup, send: async pin =>
      pin.url.pathname === '/start' ? {status:302, headers:{location:'/'}} :
        {status:200, headers:{}, body:Buffer.from('Rendered')}});
    const direct = await handle({...request, operation}, signal());
    assert.equal(direct.url, request.url);
    assert.ok(!('requestedUrl' in direct));
    const redirected = await handle({...request, operation, url:request.url+'start'}, signal());
    assert.equal(redirected.url, request.url);
    assert.equal(redirected.requestedUrl, request.url+'start');
  }
});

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
  assert.deepEqual(result.redirects,[{from:request.url,to:'https://next.test/',status:301}]);
  assert.deepEqual(result.destinations.at(-1),{host:'10.0.0.1',kind:'script',blocked:true});
  assert.ok(result.signals.some(s=>s.code==='blocked_address'));
  assert.ok(result.signals.some(s=>s.code==='redirect_chain'));
  assert.equal(result.destinations.filter(d=>d.blocked).length,2);
  assert.deepEqual(fake.aborted,['https://first.test/','http://127.0.0.1/a','https://third.test/a']);
  assert.deepEqual(sent,['https://first.test/','https://next.test/','https://third.test/a']);
});

async function checkBlockedRedirect(browser, location, operation = 'screen') {
  const sent = [];
  const handle = operationHandler({browser, ready, lookup, send: async pin => {
    sent.push(pin.url.href);
    if (sent.length === 1) return {status:302, headers:{location:'/second'}};
    if (sent.length === 2) return {status:307, headers:{location}};
    return {status:200, headers:{}, body:Buffer.from('Unexpected')};
  }});
  await assert.rejects(handle({...request, operation, timeoutMs:15000}, signal()),
    {code:'blocked_address', status:422});
  assert.deepEqual(sent, [request.url, request.url+'second']);
}

test('main redirects to blocked addresses fail before sending to the target', async () => {
  for (const host of ['127.0.0.1','10.0.0.1','169.254.1.1','169.254.169.254','192.168.50.10']) {
    await checkBlockedRedirect(fakeBrowser().browser, 'http://'+host+'/');
  }
  await checkBlockedRedirect(fakeBrowser().browser, 'http://169.254.169.254/', 'readPage');
});

test('screen rechecks even a relative redirect when the same host changes address', async () => {
  const answers = ['8.8.8.8', '1.1.1.1', '192.168.50.10'];
  const sent = [];
  const handle = operationHandler({...fakeBrowser(), ready, lookup: async () => [{address:answers.shift()}],
    send: async pin => {
      sent.push(pin.address);
      return {status:302, headers:{location:'/again'}};
    }});
  await assert.rejects(handle(request, signal()), {code:'blocked_address'});
  assert.deepEqual(sent, ['8.8.8.8', '1.1.1.1']);
  assert.deepEqual(answers, []);
});

async function checkLoop(browser, loop) {
  const sent = [];
  let lookups = 0;
  const handle = operationHandler({browser, ready, lookup: async () => {
    lookups++;
    return lookup();
  }, send: async pin => {
    sent.push(pin.url.href);
    assert.ok(sent.length <= 11, 'followed an eleventh redirect');
    if (!loop && sent.length === 11) {
      return {status:200, headers:{'content-type':'text/html'}, body:Buffer.from('Rendered')};
    }
    return {status:302, headers:{location:loop ? (sent.length % 2 ? '/other' : '/') : '/'+sent.length}};
  }});
  const job = handle({...request, timeoutMs:15000}, signal());
  if (loop) {
    await assert.rejects(job, {code:'too_many_redirects', status:502});
  } else {
    const result = await job;
    assert.equal(result.url, request.url+'10');
    assert.equal(result.redirects.length, 10);
  }
  assert.equal(sent.length, 11);
  assert.equal(lookups, 11);
}

test('screen accepts ten hops and stops before validating or following an eleventh', async () => {
  await checkLoop(fakeBrowser().browser, false);
  await checkLoop(fakeBrowser().browser, true);
});

test('attachment produces evidence only for screen', async () => {
  const handle = operationHandler({...fakeBrowser(), lookup, ready, send: async () =>
    ({status:200,headers:{'content-disposition':'attachment; filename=test'}})});
  const result = await handle(request,signal());
  assert.equal(result.verdict,'suspicious');
  assert.ok(result.signals.some(s=>s.code==='download_triggered'));
  assert.equal(result.content,'');
  await assert.rejects(handle({...request,operation:'readPage'},signal()),{code:'download_triggered'});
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
  test('Chromium stops a loop after ten redirects', () => checkLoop(withBrowser, true));
  test('Chromium rejects a blocked second redirect', () =>
    checkBlockedRedirect(withBrowser, 'http://169.254.169.254/'));
  test('Chromium follows a public HTTP to HTTPS 302', () => checkUpgrade(withBrowser));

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
