import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authenticator } from '../src/auth.mjs';
import { failure } from '../src/protocol.mjs';
import { listen } from '../src/server.mjs';
import { readPage } from '../src/ops/readPage.mjs';

const request = {auth:'a', apiVersion:'1',requestId:'r',operation:'readiness'};
const line = obj => JSON.stringify({...request,...obj})+'\n';

async function setup(t,handle,clock) {
  const directory = await mkdtemp(join(tmpdir(),'rpc-'));
  const path = join(directory,'worker.sock');
  const server = await listen({path,identify:authenticator('one=a,two=b'),handle,clock});
  t.after(async()=>{
    await server.shutdown();
    await rm(directory,{force:true,recursive:true});
  });
  assert.equal((await stat(path)).mode & 0o777,0o600);
  async function exchange(chunks, halfClose) {
    const client = net.createConnection(path);
    await once(client,'connect');
    for (const chunk of chunks) client.write(chunk);
    if (halfClose) client.end();
    let response='';
    client.setEncoding('utf8').on('data', data => response+=data);
    await once(client,'close');
    assert.ok(client.readableEnded);
    assert.notEqual(response,'','server closed without a response');
    assert.equal(response.split('\n').length,2);
    return JSON.parse(response);
  }
  const send = (...chunks) => exchange(chunks,false);
  const halfClose = payload => exchange([payload],true);
  return {path,server,send,halfClose};
}

test('half-close after a complete line preserves the pending reply and frees the slot', {timeout:3000}, async t=>{
  const eof = Promise.withResolvers();
  const {server,send,halfClose} = await setup(t,async()=>{
    await eof.promise;
    await setImmediate();
    return {ready:true};
  });
  server.once('connection', socket => socket.once('end',eof.resolve));
  assert.deepEqual(await halfClose(line({})),{ready:true,requestId:'r'});
  assert.deepEqual(await send(line({requestId:'next'})),{ready:true,requestId:'next'});
});

test('half-close before LF returns a validation error without taking the slot', {timeout:3000}, async t=>{
  let calls=0;
  const {send,halfClose}=await setup(t,async()=>{calls++;return {ready:true}});
  for (const payload of ['',line({}).slice(0,20),line({}).slice(0,-1)]) {
    assert.deepEqual(await halfClose(payload),{
      error:{code:'unknown_option',message:'Incomplete request line.'},
    });
  }
  assert.equal(calls,0);
  assert.deepEqual(await send(line({})),{ready:true,requestId:'r'});
});

test('real socket rejects unauthorized, invalid and oversized frames before dispatch',async t=>{
  let calls=0;
  const {send} = await setup(t,async()=>{calls++;return {ready:true}});
  for(const payload of ['bad\n',line({auth:undefined}),line({auth:'wrong',apiVersion:2})]) {
    assert.deepEqual(await send(payload),{error:{code:'unauthenticated',message:'Authentication failed.'}});
  }
  assert.equal((await send('x'.repeat(65536),'x\n')).error.code,'request_too_large');
  assert.equal((await send(line({apiVersion:'2'}))).error.code,'version_mismatch');
  assert.equal((await send(line({options:{unknown:true}}))).error.code,'unknown_option');
  assert.equal(calls,0);
  assert.deepEqual(await send(line({}).slice(0,20),line({}).slice(20)+line({requestId:'other'})),{ready:true,requestId:'r'});
  assert.equal(calls,1);
});

test('readPage uses the same text bytes by default and returns complete HTML on request', async t => {
  const url = 'https://fixture.test/';
  const markup = '<!DOCTYPE html><html><body><main id="story">Café 🐈</main></body></html>';
  const page = {url: () => url, evaluate: async () => '  Café 🐈\n', content: async () => markup};
  const {send} = await setup(t, job => readPage(page, job.options));
  const read = (requestId, options) => send(line({operation: 'readPage', url, requestId, options}));
  const implicit = await read('implicit');
  const explicit = await read('explicit', {format: 'text'});
  assert.deepEqual(implicit, {requestId: 'implicit', data: 'Café 🐈', contentType: 'text/plain',
    finalUrl: url, untrusted: true, truncated: false});
  assert.deepEqual(Buffer.from(explicit.data), Buffer.from(implicit.data));
  assert.deepEqual(explicit, {...implicit, requestId: 'explicit'});
  assert.deepEqual(await read('html', {format: 'html'}), {...implicit, requestId: 'html',
    contentType: 'text/html', data: markup});
});

test('readPage HTML fits exactly 4 MiB UTF-8 or fails without any partial socket payload', async t => {
  const url = 'https://fixture.test/';
  const cap = 4 * 1024 * 1024;
  const exact = '<p>' + 'é'.repeat((cap - 8) / 2) + '!</p>';
  assert.equal(Buffer.byteLength(exact), cap);
  const fixtures = {
    exact, oversized: exact + '\n',
    escaped: '<pre>' + '\u0001'.repeat(1500000) + '</pre>',
  };
  const {send} = await setup(t, job => readPage({
    url: () => url, content: async () => fixtures[job.requestId],
  }, job.options));
  const read = requestId => send(line({operation: 'readPage', url, requestId,
    options: {format: 'html', maxLength: 1000}}));
  const success = await read('exact');
  assert.equal(success.truncated, false);
  assert.ok(success.data === exact);
  for (const requestId of ['oversized', 'escaped']) {
    const reply = await read(requestId);
    assert.ok(!('data' in reply) && !('content' in reply));
    assert.deepEqual(reply, {requestId, error: {code: 'too_large', message: 'Result exceeds the size limit.'}});
  }
});

test('duplicate window is per caller with a real remaining wait',async t=>{
  let now=100;
  const {send}=await setup(t,async req=>({caller:req.caller}),()=>now);
  assert.equal((await send(line({}))).caller,'one');
  now+=20000;
  const duplicate=await send(line({}));
  assert.equal(duplicate.error.code,'duplicate_request');
  assert.equal(duplicate.error.retryAfterMs,40000);
  assert.equal((await send(line({auth:'b'}))).caller,'two');
  now+=40000;
  assert.equal((await send(line({}))).caller,'one');
});

test('deadline aborts a hung handler, bounds response time, and rejects concurrent work',async t=>{
  const started=Promise.withResolvers();
  let signal;
  const {send}=await setup(t,async(_,s)=>{
    signal=s;
    started.resolve();
    await once(s,'abort');
  });
  const start=Date.now();
  const response=send(line({timeoutMs:1000}));
  await started.promise;
  assert.equal((await send(line({requestId:'other'}))).error.code,'busy');
  const result=await response;
  assert.equal(result.error.code,'timeout');
  assert.equal(result.requestId,'r');
  assert.ok(signal.aborted);
  assert.ok(Date.now()-start < 1500);
});

test('socket close cancels in-flight work, readiness failure has no success fields or private errors', {timeout:3000}, async t=>{
  const started=Promise.withResolvers(), stopped=Promise.withResolvers();
  const {send,path,server}=await setup(t,async(req,signal)=>{
    if(req.requestId==='failed') throw failure('sandbox_probe_failed');
    if(req.requestId==='private') throw Error('secret');
    started.resolve();
    await once(signal,'abort');
    stopped.resolve();
  });
  const connection=once(server,'connection');
  const client=net.createConnection(path);
  client.write(line({}));
  const [socket]=await connection;
  await started.promise;
  // Destroy the accepted socket. A client-side close can look like a half-close.
  socket.destroy();
  await stopped.promise;
  const failed=await send(line({requestId:'failed'}));
  assert.equal(failed.error.code,'sandbox_probe_failed');
  assert.ok(!('ready' in failed));
  const result=await send(line({requestId:'private'}));
  assert.equal(result.error.code,'internal_error');
  assert.doesNotMatch(JSON.stringify(result),/secret/);
});

test('daemon uses configured socket and tokens, rejects local URLs before Chromium, and removes socket',async t=>{
  const {spawn}=await import('node:child_process');
  const {setTimeout:delay}=await import('node:timers/promises');
  const directory=await mkdtemp(join(tmpdir(),'daemon-'));
  const path=join(directory,'worker.sock');
  const child=spawn(process.execPath,['bin/workerd.mjs'],{
    env:{...process.env,WORKER_SOCKET:path,WORKER_TOKENS:'search=a'},
    stdio:['ignore','ignore','inherit'],
  });
  const done=once(child,'exit');
  t.after(async()=>{
    if(child.exitCode===null) child.kill();
    await done;
    await rm(directory,{force:true,recursive:true});
  });
  for(let i=0;i<200 && !(await stat(path).catch(()=>false));i++) await delay(20);
  assert.equal((await stat(path)).mode & 0o777,0o600);
  const client=net.createConnection(path);
  client.write(line({operation:'screen',url:'http://127.0.0.1/'}));
  let response='';
  for await (const data of client) response+=data.toString();
  assert.equal(JSON.parse(response).error.code,'blocked_address');
  child.kill('SIGTERM');
  assert.equal((await done)[0],0);
  await assert.rejects(stat(path),{code:'ENOENT'});
});
