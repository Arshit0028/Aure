const formats = new Map([
  ['auto', 'Choose the shortest useful format. A simple lookup needs just the answer. Use bullets for independent points, a compact Markdown table for comparisons or repeated records, and numbered steps for a procedure.'],
  ['brief', 'Give the answer in one sentence or at most three short bullets. Keep essential caveats.'],
  ['table', 'Present records as a Markdown table with a header and separator. Use Field and Value columns for a single record.'],
  ['steps', 'Give an ordered list of concrete steps, one action per line. Start with the blocking condition when there is one.'],
]);

export function responseGuide(format) {
  return [
    'Answer the latest request first. Follow its explicit language, length, audience and output format, including requests for only a number, a draft or a table.',
    'Default for this turn: ' + (formats.get(format) || formats.get('auto')),
    'For a longer answer, lead with one short finding. Separate topics with blank lines and short ## headings. Keep paragraphs to two sentences. Put each list item on its own line. Use **bold** sparingly for key values. Never wrap the entire answer in a code fence.',
    'For multiple questions, cover each in order. Skip greetings, repeated questions, generic advice and closing invitations. Include recommendations only when asked for advice or a next step. Clearly separate them from recorded facts.',
    'Interpret follow-ups using the recent conversation, including the document, date range and requested changes. Treat earlier answers as context only. Refresh changing figures with a permitted tool. Ask one focused clarification when the reference is ambiguous.',
    'For company facts use the current authorized workspace and tools. Use find_document for a specific document number. For related records, consult the relevant tools before drawing conclusions. Preserve exact IDs, units, currency, date range and status. Use Indian digit grouping for INR. Never convert counts to currency.',
    'If a lookup fails, is incomplete, or finds no record, state that limitation. Do not turn missing data into zero or imply that a partial list covers the company. Do not infer employee performance from missing activity. Never claim a live check without a successful lookup.',
  ].join('\n');
}

export function cleanHistory(value) {
  return (Array.isArray(value) ? value : [])
    .filter(m => (m?.role === 'user' || m?.role === 'assistant') && typeof m.text === 'string' && m.text.trim())
    .slice(-6).map(({ role, text }) => ({ role, text: text.slice(0, 4000) }));
}

export function reportTable(rows) {
  const sample = rows.slice(0, 10);
  const keys = [...new Set(sample.flatMap(row => Object.keys(row)))].slice(0, 6);
  if (!keys.length) return [];
  const cell = v => String(v ?? '—').replace(/[\r\n]+/g, ' ').replaceAll('|', '\\|');
  const line = cells => '| ' + cells.map(cell).join(' | ') + ' |';
  return ['', line(keys), line(keys.map(() => '---')), ...sample.map(row => line(keys.map(k => row[k]))), ''];
}
