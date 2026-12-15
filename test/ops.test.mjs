import test from 'node:test';
import assert from 'node:assert/strict';
import { readPage } from '../src/ops/readPage.mjs';
import { extract, markdown } from '../src/ops/extract.mjs';
import { screenshot } from '../src/ops/screenshot.mjs';
import { screen } from '../src/ops/screen.mjs';
import { createSignals } from '../src/signals.mjs';

const url = ()=>'https://final.test/';
test('text operations preserve code points, selector and warning on empty extraction',async()=>{
  const text = await readPage({url,evaluate:async()=> '🐈'.repeat(1001)}, {maxLength:1000});
  assert.equal(text.data,'🐈'.repeat(1000));
  assert.ok(text.truncated && text.untrusted);
  assert.equal(text.finalUrl,url());
  assert.equal(text.contentType,'text/plain');
  const page = {url,evaluate:async(fn,selector)=>selector==='#ok'?'# Heading':''};
  assert.equal((await extract(page,{selector:'#ok',maxLength:1000})).data,'# Heading');
  const empty = await extract(page,{selector:'#missing',maxLength:1000});
  assert.equal(empty.warning.code,'extraction_empty');
  assert.equal(empty.contentType,'text/markdown');
});
test('markdown selects main, filters invisible content and adds heading and list markers',()=>{
  const node = (localName,innerText,childNodes=[])=>({nodeType:1,localName,innerText,childNodes,checkVisibility:()=>true});
  const main = node('main','',[node('h1','Title'),node('li','Item'),{...node('p','Hidden'),checkVisibility:()=>false}]);
  const doc = {querySelector:s=>s.includes('main')?main:null};
  assert.equal(markdown(undefined,doc),'# Title\n\n- Item');
});
test('screen can omit both optional fields and still derive the verdict',async()=>{
  const signals = createSignals();
  signals.observe('blocked_address');
  const page = {url,evaluate:async fn=>typeof fn==='string'?[]:'text'};
  const small = await screen(page,{includeSignals:false,includeContent:false},signals);
  assert.ok(!('content' in small) && !('signals' in small));
  assert.equal(small.verdict,'suspicious');
  assert.ok(small.untrusted && !small.truncated);
  const large = await screen(page,{maxLength:3,includeContent:true,includeSignals:true},signals);
  assert.equal(large.content,'tex');
  assert.ok(large.truncated && large.signals.length===1);
});
test('screenshots recapture smaller whole images instead of slicing compressed bytes',async()=>{
  const viewport = {width:1280,height:720};
  const calls = [];
  const page = {url,evaluate:async()=>({x:0,y:0,...viewport}),screenshot:async options=>{
    calls.push(options);
    return options.clip?Buffer.from('whole'):Buffer.alloc(1572865);
  }};
  const result = await screenshot(page,{viewport,format:'jpeg',capture:'viewport',quality:80});
  assert.ok(result.truncated && result.untrusted);
  assert.equal(result.contentType,'image/jpeg');
  assert.equal(Buffer.from(result.data,'base64').toString(),'whole');
  assert.equal(calls[0].quality,80);
  assert.ok(calls[1].clip.height<viewport.height);
  for(const capture of ['content','fullPage']) {
    const png=await screenshot({...page,screenshot:async()=>Buffer.alloc(1572864)},{viewport,format:'png',capture});
    assert.equal(png.truncated,false);
    assert.equal(png.contentType,'image/png');
  }
});
