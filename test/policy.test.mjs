import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlocked, validateUrl, loadResource } from '../src/policy.mjs';

const blocked = [
  '0.1.2.3','10.1.2.3','100.64.0.0','100.100.100.200','100.127.255.255','127.2.3.4','169.254.169.254',
  '172.16.0.1','172.31.255.255','192.0.0.8','192.0.2.4','192.88.99.1','192.168.50.1','198.18.1.1',
  '198.19.1.1','198.51.100.2','203.0.113.1','224.1.1.1','239.255.255.255','240.0.0.1','255.255.255.255',
  '168.63.129.16','::','::1','::127.0.0.1','::ffff:7f00:1','::ffff:169.254.169.254','64:ff9b::a00:1',
  '64:ff9b:1::1','100::1','2001::1','2001:2::1','2001:20::1','2001:db8::1','2002::1','3fff::1',
  '5f00::1','fc00::1','fd00:ec2::254','fe80::1','fec0::1','ff02::1',
];
test('non-public destinations are denied for literals and any mixed answer', async () => {
  for (const ip of blocked) {
    assert.ok(isBlocked(ip), ip);
    await assert.rejects(validateUrl(`https://${ip.includes(':')?'['+ip+']':ip}/`),{code:'blocked_address'},ip);
    await assert.rejects(validateUrl('https://x.test', async()=>[{address:'8.8.8.8'},{address:ip}]),{code:'blocked_address'});
  }
  for (const ip of ['8.8.8.8','100.63.255.255','172.32.0.1','2606:4700:4700::1111']) assert.ok(!isBlocked(ip),ip);
  for (const ip of ['127.1','0x7f000001','2130706433']) await assert.rejects(validateUrl('http://'+ip),{code:'blocked_address'});
});

test('scheme, credentials and failed resolution', async () => {
  for (const url of ['javascript:x','data:,x','file:///x','blob:https://x','ftp://x','/etc/passwd','chrome://sandbox'])
    await assert.rejects(validateUrl(url),{code:'unsupported_scheme'});
  for (const url of ['https://user@x','http://:pw@x','https://@x','https://a%40b@x'])
    await assert.rejects(validateUrl(url),{code:'url_credentials'});
  for (const lookup of [async()=>[],async()=>{throw Error()}]) await assert.rejects(validateUrl('https://x.test',lookup),{code:'unresolvable_host'});
});

test('pin first answer and resolve every redirect including same-host hops', async () => {
  const lookups = [], sent = [], redirects = [];
  const lookup = async host => {
    lookups.push(host);
    return [{address:['8.8.8.8','1.1.1.1','127.0.0.1'][lookups.length-1]}];
  };
  const initial = await validateUrl('https://a.test',lookup);
  await assert.rejects(loadResource(initial, {lookup, onRedirect:r=>redirects.push(r),
    send:async pin=>{
      sent.push(pin.address);
      return {status:302, headers:{location:sent.length===1?'/two':'https://b.test'}};
    }}),{code:'blocked_address'});
  assert.deepEqual(lookups,['a.test','a.test','b.test']);
  assert.deepEqual(sent,['8.8.8.8','1.1.1.1']);
  assert.equal(redirects.length,2);
});

test('proxy tunnel uses numeric authority, HTTP keeps original host, never re-resolves', async () => {
  const {requestPinned} = await import('../src/transport.mjs');
  const {Duplex} = await import('node:stream');
  const pin = await validateUrl('http://a.test:8080/path?q=1',async()=>[{address:'1.1.1.1'}]);
  let wire = '';
  const tunnel = async (socketPath, authority) => {
    assert.equal(authority, '1.1.1.1:8080');
    return new Duplex({
      read() {},
      write(chunk, enc, done) {
        wire += chunk;
        this.push('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
        this.push(null);
        done();
      },
    });
  };
  const response = await requestPinned(pin,{tunnel,headers:{host:'wrong',authorization:'secret',cookie:'secret'}});
  assert.equal(response.body.toString(),'ok');
  assert.match(wire,/^GET \/path\?q=1 HTTP\/1.1/);
  assert.match(wire,/host: a.test:8080/i);
  assert.doesNotMatch(wire,/wrong|secret/);
});

test('cancel after response headers destroys the outstanding tunnel without a process error', async()=>{
  const {requestPinned}=await import('../src/transport.mjs');
  const {Duplex}=await import('node:stream');
  const pin=await validateUrl('http://[2606:4700:4700::1111]/');
  const controller=new AbortController();
  const stream=new Duplex({
    read(){},
    write(chunk,encoding,done){
      this.push('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial');
      setImmediate(()=>controller.abort());
      done();
    },
  });
  const result=requestPinned(pin,{signal:controller.signal,tunnel:async(_,authority)=>{
    assert.equal(authority,'[2606:4700:4700::1111]:80');
    return stream;
  }});
  await assert.rejects(result);
  assert.ok(stream.destroyed);
});
