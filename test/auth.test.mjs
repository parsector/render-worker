import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { authenticator } from '../src/auth.mjs';

test('auth checks every configured caller with fixed-length timing-safe comparisons', t => {
  const compare = t.mock.method(crypto, 'timingSafeEqual');
  const identify = authenticator('search=short,hermes=longer==');
  for (const [value, expected] of [['short','search'], ['longer==','hermes'], ['bad',null], ['',null], [undefined,null], [123,null]]) {
    assert.equal(identify(value), expected);
  }
  assert.equal(compare.mock.callCount(), 12);
  for (const call of compare.mock.calls) {
    assert.deepEqual(call.arguments.map(b => b.length), [32,32]);
  }
});

test('empty configuration denies all and ambiguous configuration fails closed', () => {
  assert.equal(authenticator('')('x'), null);
  for (const bad of ['a','a=', '=x','a=x,b=x','a=x,a=y']) assert.throws(() => authenticator(bad));
});
