import test from 'node:test';
import assert from 'node:assert/strict';
import { readableText, conversationHistory } from '../src/lib/copilotText.js';
test('breaks up dense replies without changing values, explicit prose or code',()=>{
  const s='Order SO/2026/00010 has six jobs. Design needs to check the 11 kV specification. The amount is ₹1,23,456.78. The order has seven panels across multiple feeders. The pending approvals and material checks are listed in the daily work desk.';
  assert.ok(readableText(s).includes('\n\n'));
  assert.equal(readableText(s).replaceAll('\n\n',' '),s);
  assert.equal(readableText(s,'one paragraph'),s);
  const code='```js\n'+s+'\n```';
  assert.equal(readableText(code),code);
});
test('follow-ups omit both sides of failed questions',()=>{
  const pair=[{role:'user',text:'status'},{role:'assistant',text:'pending'}];
  assert.deepEqual(conversationHistory([...pair,{role:'user',text:'retry'},{role:'assistant',error:true}]),pair);
});
