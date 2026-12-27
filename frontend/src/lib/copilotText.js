// Preserve Markdown structure and literal values. Only break long, unformatted
// prose at sentence boundaries, never inside a document number or decimal.
export function readableText(text, question = '') {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (/\b(paragraph|verbatim|plain text|one line|single line|json|csv|email|letter)\b/i.test(question)) return raw;
  const body = raw.replace(/^```(?:markdown|md)\n([\s\S]*?)\n```$/i, '$1');
  let fenced = false;
  return body.split('\n').map(line => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced || line.length < 235 || /[|`*]|^\s*(?:#|>|[-•]|\d+[.)]\s)/.test(line)) return line;
    const sentences = line.split(/(?<=[.!?।])\s+(?=[A-Z0-9₹\u0900-\u097f])/u);
    if (sentences.length < 3) return line;
    return sentences.reduce((s, part, i) => s + (i === 0 ? '' : i % 2 ? ' ' : '\n\n') + part, '');
  }).join('\n');
}

export function conversationHistory(messages) {
  const turns = [];
  for (let i = 1; i < messages.length; i++) {
    const reply = messages[i], prompt = messages[i - 1];
    if (prompt.role === 'user' && reply.role === 'assistant' && !reply.error && !reply.incomplete) {
      turns.push({ role: 'user', text: prompt.text }, { role: 'assistant', text: reply.text });
    }
  }
  return turns.slice(-6);
}
