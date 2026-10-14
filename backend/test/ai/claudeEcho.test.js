import test from 'node:test';
import assert from 'node:assert/strict';
import { echoable } from '../../src/services/claudeAI.js';

test('a reply without a fallback is echoed unchanged (thinking blocks included)', () => {
  const content = [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'a' }, { type: 'tool_use', id: 't1', name: 'x', input: {} }];
  assert.deepEqual(echoable(content), content);
});

test('after a mid-output fallback only text before the marker is kept; tool calls before it never ran', () => {
  const content = [
    { type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'partial' }, { type: 'tool_use', id: 'old', name: 'x', input: {} },
    { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } },
    { type: 'text', text: 'continued' }, { type: 'tool_use', id: 'new', name: 'y', input: {} },
  ];
  const out = echoable(content);
  assert.deepEqual(out.map((b) => b.type), ['text', 'text', 'tool_use']);
  assert.equal(out.find((b) => b.type === 'tool_use').id, 'new');
});
