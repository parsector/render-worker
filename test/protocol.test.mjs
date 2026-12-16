import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRequest, responseFrame, failure, readFrame, MAX_REQUEST, MAX_RESPONSE } from '../src/protocol.mjs';
import { Readable } from 'node:stream';

const base = { apiVersion: '1', auth: 'token', requestId: ' Id 🐈 ', operation: 'screen', url: 'https://example.org' };
const parse = changes => parseRequest(Buffer.from(JSON.stringify({ ...base, ...changes })), t => t === 'token' && 'search');

test('strict envelope, authentication before validation, opaque request IDs and defaults', () => {
  const request = parse({});
  assert.equal(request.requestId, base.requestId);
  assert.equal(request.caller, 'search');
  assert.equal(request.auth, undefined);
  assert.equal(request.timeoutMs, 15000);
  assert.deepEqual(request.options, { includeSignals: true, includeContent: true, maxLength: 20000 });
  for (const auth of [undefined, '', false, 'wrong']) {
    assert.throws(() => parse({ auth, apiVersion: '2', cookies: [] }), {code:'unauthenticated',status:401});
  }
  for (const apiVersion of [undefined, 1, '1.0','2']) {
    assert.throws(() => parse({apiVersion}), {code:'version_mismatch',status:406,message:/1.*(missing|1|2)/});
  }
  for (const changes of [{requestId:''},{requestId:123},{requestId:'a'.repeat(65)},{operation:'toString'},
    {operation:'readiness'},{url:undefined},{url:22},{options:null},{options:[]},{proxy:{}},{auth:'token',cookies:[]}
  ]) assert.throws(() => parse(changes), {status:422});
  assert.equal(parse({operation:'readiness',url:undefined,requestId:'🐈'.repeat(64)}).operation,'readiness');
  for (const timeoutMs of [999, 30001, '1000', 1000.5, null]) assert.throws(() => parse({timeoutMs}), {code:'invalid_timeout'});
  for (const timeoutMs of [1000,30000]) assert.equal(parse({timeoutMs}).timeoutMs,timeoutMs);
});

test('accept closed option sets at both bounds and reject invalid values', () => {
  const opts = (operation,options) => parse({operation,url:operation==='readiness'?undefined:base.url,options}).options;
  for (const op of ['readiness','screen','screenshot','extract','readPage']) {
    assert.throws(() => opts(op,{args:[]}), {status:422,code:'unknown_option'});
  }
  for (const op of ['extract','readPage','screen']) {
    for (const maxLength of [1000,200000]) assert.equal(opts(op,{maxLength}).maxLength,maxLength);
    for (const maxLength of [999,200001,null,1000.1,'1000']) assert.throws(() => opts(op,{maxLength}));
  }
  for (const [op,bad] of Object.entries({
    extract:[{selector:''},{selector:4},{includeContent:true}],readPage:[{selector:'div'}],
    screen:[{includeSignals:1},{includeContent:null}], screenshot:[{capture:'all'},{format:'gif'},{quality:80},
    {format:'jpeg',quality:39},{format:'jpeg',quality:91},{viewport:null},{viewport:{}},
    ...[{width:319},{width:1921},{height:239},{height:1201},{scale:2}].map(v=>({viewport:{width:500,height:400,...v}}))]
  })) for (const options of bad) assert.throws(() => opts(op,options), {code:'unknown_option'});
  assert.equal(opts('extract',{selector:'#a'}).selector,'#a');
  assert.equal(opts('screen',{includeSignals:false}).includeSignals,false);
  assert.equal(opts('screenshot',{}).capture,'viewport');
  for (const [width,height,quality,capture] of [[320,240,40,'content'],[1920,1200,90,'fullPage']]) {
    const options = {viewport:{width,height},quality,capture,format:'jpeg'};
    assert.deepEqual(opts('screenshot',options),options);
  }
});

test('readPage format is strict and invalid values never appear in the refusal', () => {
  const operation = 'readPage';
  const url = 'https://private.test/path?query=secret';
  const values = ['xml', 7, null, false, ['html'], {}, 'HTML', 'token /app/bin/workerd.mjs ' + url];
  for (const format of values) {
    assert.throws(() => parse({operation, url, options: {format}}), error => {
      assert.equal(error.status, 422);
      const reply = JSON.parse(responseFrame(error, error.requestId));
      assert.deepEqual(reply, {requestId: base.requestId, error: {
        code: 'unknown_option', message: 'readPage format must be "text" or "html".',
      }});
      assert.doesNotMatch(JSON.stringify(reply), /token|private\.test|secret|\/app\/|workerd/);
      return true;
    });
  }
  for (const other of ['screen', 'extract', 'screenshot']) {
    assert.throws(() => parse({operation: other, options: {format: 'html'}}), {code: 'unknown_option'});
  }
});

test('one frame counted in bytes excluding LF, strict UTF-8 and JSON', async () => {
  const frame = (...chunks) => readFrame(Readable.from(chunks.map(x=>Buffer.from(x))));
  assert.equal((await frame('a','é\nsecond\n')).toString(),'aé');
  assert.equal((await frame('é'.repeat(32768),'\n')).length,MAX_REQUEST);
  await assert.rejects(frame('é'.repeat(32768),'x'), {code:'request_too_large'});
  await assert.rejects(frame('{}'), {code:'unknown_option',status:422});
  for (const data of ['null','{',Buffer.from([255])]) assert.throws(() => parseRequest(Buffer.from(data),()=>null),{code:'unauthenticated'});
  assert.throws(() => parseRequest(Buffer.alloc(65537),()=>null),{code:'request_too_large'});
});

test('wire cap includes newline, preserves JSON and whole characters', () => {
  const body = {data:'🐈'.repeat(MAX_RESPONSE/4), truncated:false, untrusted:true};
  const frame = responseFrame(body,'id');
  assert.ok(frame.length <= MAX_RESPONSE);
  assert.equal(frame.at(-1),10);
  const result = JSON.parse(frame);
  assert.ok(result.truncated && result.data.length && result.data.isWellFormed());
  assert.equal(result.requestId,'id');
  assert.ok(JSON.parse(responseFrame({redirects:[{from:'a'.repeat(MAX_RESPONSE)}]})).truncated);
  assert.deepEqual(JSON.parse(responseFrame(failure('duplicate_request', undefined, 50),'id')),
    {requestId:'id',error:{code:'duplicate_request',message:'Request ID already used.',retryAfterMs:50}});
  assert.equal(JSON.parse(responseFrame(new Error('secret'))).error.code,'internal_error');
});

test('truncation keeps complete redirect records and a valid short content field when possible',()=>{
  const redirects=Array.from({length:140},(_,i)=>({from:'https://test/'+i,to:'https://test/'+'a'.repeat(64000),status:301}));
  const output=responseFrame({redirects,content:'kept',destinations:[],truncated:false});
  assert.ok(output.length<=MAX_RESPONSE);
  const result=JSON.parse(output);
  assert.equal(result.content,'kept');
  assert.ok(result.truncated && result.redirects.length>0 && result.redirects.length<140);
  assert.deepEqual(result.redirects.at(-1),redirects[result.redirects.length-1]);
});
