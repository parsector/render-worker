import test from 'node:test';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSignals, verdict, inspectDocument, observeAPIs } from '../src/signals.mjs';

// Minimal fixture DOM for the element/attribute surface the collector reads.
function fixture(html) {
  const elements = [];
  let form;
  for (const [,tag,attrs] of html.matchAll(/<(\/?[\w-]+)([^>]*)>/g)) {
    if (tag === '/form') form = undefined;
    if (tag.startsWith('/')) continue;
    const attributes = Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(m=>[m[1],m[2]]));
    const element = {localName:tag,form,getAttribute:key=>attributes[key]??null,
      textContent:tag==='script'?html.split('<script'+attrs+'>')[1].split('</script>')[0]:''};
    if (tag==='form') form=element;
    elements.push(element);
  }
  return {URL:'https://news.example.co.uk/', baseURI:'https://news.example.co.uk/',querySelectorAll:()=>elements};
}

const csp = '<meta http-equiv="Content-Security-Policy" content="default-src https:">';
const cases = {
  cross_origin_form:['high','<form action="https://other.test"><input type="password"></form>'],
  password_field:['warn','<input type="password">'],
  auth_wall:['info','<div id="paywall"></div>'],
  consent_overlay:['info','<div class="cookie-consent"></div>'],
  eval_heavy:['warn','<script>eval(a);eval(b);Function(c)</script>'],
  many_external_scripts:['info',Array.from({length:21},(_,i)=>`<script src="https://${i}.test/a.js"></script>`).join('')],
  iframe_mixed:['info','<iframe src="//a.test/secret"></iframe>'],
  no_csp:['info',''],
  meta_refresh:['warn','<meta http-equiv="refresh" content="5; url=/other">'],
  hidden_form_action:['high','<form action="//a.test/secret"></form>'],
};
for (const [code,[severity,html]] of Object.entries(cases)) test('document observation '+code,()=>{
  const results = inspectDocument(fixture(html+'secret'),false);
  assert.ok(results.includes(code));
  const signals = createSignals();
  results.forEach(signals.observe);
  const match = signals.result().signals.find(s=>s.code===code);
  assert.equal(match.severity,severity);
  assert.doesNotMatch(match.detail,/secret|https/);
  const clean = fixture(csp+'<form action="/local"><input type="text"></form><iframe src="/local"></iframe>');
  assert.ok(!inspectDocument(clean,false).includes(code));
});
test('CSP headers, distinct script origins, obfuscation and broken DOM',()=>{
  assert.deepEqual(inspectDocument(fixture(''),true),[]);
  assert.deepEqual(inspectDocument(fixture(csp+'<script src="//other.test"></script>'.repeat(22)),false),[]);
  assert.ok(inspectDocument(fixture('<script>'+ 'x'.repeat(12000)+'</script>'),true).includes('eval_heavy'));
  assert.doesNotThrow(()=>inspectDocument({},false));
});

test('events, API use, blocked requests and redirects emit only closed, text-free codes', async()=>{
  const page = new EventEmitter(), context = new EventEmitter();
  context.addInitScript=async()=>{};
  context.exposeBinding=async(_,fn)=>{context.emitCode=code=>fn({},code)};
  const signals = createSignals();
  await signals.attach(page,context);
  const win = {navigator:{clipboard:{writeText:async()=>{},readText:async()=>'secret'},
    geolocation:{getCurrentPosition(){}}},open(){}};
  observeAPIs(win,context.emitCode);
  assert.deepEqual(signals.result().signals,[]);
  for (const [event,code,severity] of [['dialog','dialog_prompt','warn'],['download','download_triggered','high'],
    ['websocket','websocket_open','info'],['serviceworker','service_worker','info'],['popup','popup_blocked','warn']]) {
    (event==='serviceworker'?context:page).emit(event,{});
    assert.ok(signals.result().signals.some(s=>s.code===code && s.severity===severity));
  }
  await win.navigator.clipboard.writeText('secret');
  await win.navigator.clipboard.readText();
  win.navigator.geolocation.getCurrentPosition();
  win.open();
  signals.observe('blocked_address');
  signals.observe('secret');
  signals.redirect({from:'https://a.example.co.uk',to:'https://b.example.co.uk',status:302});
  assert.ok(!signals.result().signals.some(s=>s.code==='redirect_chain'));
  signals.redirect({from:'https://example.co.uk',to:'https://other.co.uk',status:302});
  const result = signals.result();
  for (const [code,severity] of [['blocked_address','high'],['redirect_chain','info'],['permission_request','warn'],
    ['clipboard_write','high'],['clipboard_read','high']]) assert.ok(result.signals.some(s=>s.code===code && s.severity===severity),code);
  assert.equal(result.signals.length,10);
  assert.doesNotMatch(JSON.stringify(result),/secret/);
  assert.equal(result.verdict,'suspicious');
});

test('verdict, same-domain chain, destinations cap and optional signals',()=>{
  assert.equal(verdict([]),'clean');
  assert.equal(verdict([{severity:'info'}]),'clean');
  assert.equal(verdict([{severity:'warn'}]),'notable');
  assert.equal(verdict([{severity:'warn'},{severity:'high'}]),'suspicious');
  const signals=createSignals();
  for (let i=0;i<3;i++) signals.redirect({from:'https://a.test',to:'https://a.test/b',status:301});
  assert.equal(signals.result().signals[0].code,'redirect_chain');
  for(let i=0;i<200;i++) signals.destination(new URL('https://'+i+'.test'),'image',false);
  assert.equal(signals.result().destinationsTruncated,false);
  signals.destination(new URL('https://other.test'),'image',false);
  assert.ok(signals.result().destinationsTruncated);
  assert.equal(signals.result().destinations.length,200);
  signals.observe('password_field');
  assert.equal(signals.result(false).verdict,'notable');
  assert.ok(!('signals' in signals.result(false)));
});

// Exercise the actual serialized init script against fixed, local fixture
// documents. Browser APIs emit the same events as the Playwright boundary.
async function loadFixture(html) {
  const page = new EventEmitter(), context = new EventEmitter();
  const document = fixture(html);
  const win = {
    document, URL,
    alert: () => page.emit('dialog', {dismiss: async () => {}}),
    WebSocket: class { constructor() { page.emit('websocket', {}); } },
    navigator: {
      serviceWorker: {register: async () => ({scope: document.URL})},
      geolocation: {getCurrentPosition() {}},
      clipboard: {writeText: async () => {}, readText: async () => 'secret'},
    },
  };
  win.window = win;
  const run = script => runInNewContext(script, win, {timeout: 1000});
  context.exposeBinding = async (name, callback) => { win[name] = code => callback({}, code); };
  context.addInitScript = async script => run(script);
  page.evaluate = async script => run(script);
  const signals = createSignals();
  await signals.attach(page, context);
  for (const element of document.querySelectorAll()) {
    if (element.localName === 'script') await run(element.textContent);
    if (element.getAttribute('content') === '0;url=/file.zip') page.emit('download', {});
  }
  await signals.inspect(page, false);
  return signals.result().signals;
}

for (const [code, html] of Object.entries({
  dialog_prompt: '<script>alert("secret")</script>',
  popup_blocked: '<script>window.open("/new")</script>',
  websocket_open: '<script>new WebSocket("wss://host.test")</script>',
  service_worker: '<script>navigator.serviceWorker.register("/sw.js")</script>',
  download_triggered: '<meta http-equiv="refresh" content="0;url=/file.zip">',
  permission_request: '<script>navigator.geolocation.getCurrentPosition()</script>',
  clipboard_read: '<script>navigator.clipboard.readText()</script>',
  clipboard_write: '<script>navigator.clipboard.writeText("secret")</script>',
})) {
  test('load observation ' + code, async () => {
    const clean = await loadFixture(csp + '<p>ordinary</p>');
    assert.deepEqual(clean, []);
    const seen = await loadFixture(csp + html);
    assert.ok(seen.some(s => s.code === code));
    assert.doesNotMatch(JSON.stringify(seen), /secret|host.test/);
  });
}

test('denied clipboard calls report a request only, failing hooks degrade gracefully',async()=>{
  const results = [];
  const win = {navigator:{clipboard:{writeText:async()=>{throw Error('denied')}}}};
  observeAPIs(win,code=>results.push(code));
  await assert.rejects(win.navigator.clipboard.writeText('secret'));
  assert.deepEqual(results,['permission_request']);
  const signals = createSignals();
  await signals.inspect({evaluate:async()=>{throw Error('gone')}});
  assert.deepEqual(signals.result().signals,[]);
});

test('a blocked or unsuccessful service worker registration is not a registration',async()=>{
  for (const result of [undefined, null, {scope:'https://test/'}]) {
    const win={navigator:{serviceWorker:{register:async()=>result}}};
    const signals=createSignals();
    observeAPIs(win,signals.observe);
    await win.navigator.serviceWorker.register('/sw.js');
    assert.deepEqual(signals.result().signals.map(s=>s.code),result?['service_worker']:[]);
  }
});
