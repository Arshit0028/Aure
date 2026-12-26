import { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Send,
  Sparkles,
  TriangleAlert,
  Boxes,
  Wallet,
  UserSearch,
  Users,
  FileBarChart,
  CalendarClock,
  Database,
  Lightbulb,
  Copy,
  Check,
  RotateCcw,
  Bot,
  Activity,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { get, post } from '../api/client.js';
import { Banner, useToast } from '../components/ui.jsx';

const LOOKUP_LABEL = {
  person_activity: 'DPR',
  team_activity: 'Team activity',
  find_people: 'People',
  run_report: 'Report',
  list_reports: 'Report list',
  find_document: 'Document',
  business_snapshot: 'Plant snapshot',
  query_database: 'Database query',
  po_payment_terms: 'PO payment terms',
  party_ledger_summary: 'Party ledger',
  inventory_lookup: 'Inventory stock',
  database_overview: 'Database overview',
  operational_health_audit: 'Operational health audit',
};

const PROVIDER_LABEL = {
  anthropic: 'Claude',
  groq: 'Groq AI',
  openai: 'OpenAI',
};

const ADVISOR_CARDS = [
  {
    icon: Lightbulb,
    tag: 'AI Advisor',
    title: 'Audit my plant & suggest improvements',
    text: 'Run a live operational health audit of our plant and give me the top 5 practical improvements we should act on this week.',
  },
  {
    icon: CalendarClock,
    tag: 'Cashflow & POs',
    title: 'PO payment terms & cashflow strategy',
    text: 'Check all PO payment terms due or overdue right now, and recommend how we should prioritise supplier payments and improve cashflow.',
  },
  {
    icon: Boxes,
    tag: 'Store & Stock',
    title: 'Inventory & Store optimization ideas',
    text: 'Inspect our live stock health, zero/low stock items, and open gate entries — then suggest concrete ways to improve store accuracy and avoid shortages.',
  },
  {
    icon: Wallet,
    tag: 'Finance',
    title: 'Payables, receivables & collection plan',
    text: 'Summarise our overdue payables and receivables from live records and give me a step-by-step collection & vendor settlement plan.',
  },
];

const QUICK_CHIPS = [
  { icon: Database, text: 'Give me a live database overview of open POs, sales orders, projects, and pending bills.' },
  { icon: TriangleAlert, text: 'What is putting our released work orders at risk this week, and how do we unblock them?' },
];

const PEOPLE_CHIPS = [
  { icon: UserSearch, text: 'What did <name> do today? Show their DPR.' },
  { icon: Users, text: 'Team activity yesterday — who recorded nothing, and how can we improve daily ERP adoption?' },
  { icon: FileBarChart, text: 'Sales register this month — totals and key insights.' },
];

const FOLLOW_UPS = [
  'Give me a concrete step-by-step action plan for this',
  'What quick wins can we automate or streamline here?',
  'Which supplier, customer, or department needs attention first?',
];

/* Lightweight, safe Markdown renderer (headings, bold, inline code, lists, tables). */
function renderInline(text) {
  const parts = String(text || '').split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="mono"
          style={{
            fontSize: '0.88em',
            padding: '1px 5px',
            borderRadius: 5,
            background: 'var(--surface-3)',
            border: '1px solid var(--line)',
            color: 'var(--text-1)',
          }}
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return part;
  });
}

function MarkdownBody({ text }) {
  const blocks = useMemo(() => {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }
      /* Markdown table */
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const splitRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const headers = splitRow(line);
        i += 2;
        const body = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          body.push(splitRow(lines[i]));
          i += 1;
        }
        out.push({ type: 'table', headers, body });
        continue;
      }
      /* Headings */
      const hm = line.match(/^(#{1,3})\s+(.+)$/);
      if (hm) {
        out.push({ type: 'heading', level: hm[1].length, text: hm[2].trim() });
        i += 1;
        continue;
      }
      /* Bullet list */
      if (/^\s*[-*•]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*•]\s+/, '').trim());
          i += 1;
        }
        out.push({ type: 'ul', items });
        continue;
      }
      /* Numbered list */
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '').trim());
          i += 1;
        }
        out.push({ type: 'ol', items });
        continue;
      }
      /* Paragraph */
      const para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,3})\s+/.test(lines[i]) &&
        !/^\s*[-*•]\s+/.test(lines[i]) &&
        !/^\s*\d+[.)]\s+/.test(lines[i]) &&
        !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))
      ) {
        para.push(lines[i]);
        i += 1;
      }
      out.push({ type: 'p', text: para.join('\n') });
    }
    return out;
  }, [text]);

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {blocks.map((b, idx) => {
        if (b.type === 'heading') {
          const size = b.level === 1 ? 15.5 : b.level === 2 ? 14.5 : 13.5;
          return (
            <div key={idx} style={{ fontWeight: 700, fontSize: size, color: 'var(--text-1)', marginTop: idx ? 4 : 0 }}>
              {renderInline(b.text)}
            </div>
          );
        }
        if (b.type === 'ul') {
          return (
            <ul key={idx} style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4 }}>
              {b.items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}
            </ul>
          );
        }
        if (b.type === 'ol') {
          return (
            <ol key={idx} style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              {b.items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}
            </ol>
          );
        }
        if (b.type === 'table') {
          return (
            <div key={idx} className="table-wrap" style={{ border: '1px solid var(--line)', borderRadius: 10, background: 'var(--surface)' }}>
              <table className="grid-table compact" style={{ fontSize: 12.5 }}>
                <thead>
                  <tr>{b.headers.map((h, j) => <th key={j}>{renderInline(h)}</th>)}</tr>
                </thead>
                <tbody>
                  {b.body.map((r, ri) => (
                    <tr key={ri}>{b.headers.map((_, ci) => <td key={ci}>{renderInline(r[ci] || '')}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={idx} style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
            {renderInline(b.text)}
          </p>
        );
      })}
    </div>
  );
}

export default function Copilot() {
  const [status, setStatus] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState(null);
  const listRef = useRef();
  const inputRef = useRef();
  const toast = useToast();
  const { user, can } = useAuth();
  const extraChips = can('admin.read', 'hr.read') ? [...PEOPLE_CHIPS, ...QUICK_CHIPS] : QUICK_CHIPS;

  useEffect(() => { get('/ai/status').then((r) => setStatus(r.data)).catch(() => {}); }, []);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages, busy]);

  async function ask(question) {
    const q = (question ?? input).trim();
    if (!q || busy) return;
    setInput('');
    setMessages((m) => [...m, { role: 'user', text: q, at: new Date() }]);
    setBusy(true);
    try {
      const history = messages.filter((m) => !m.error).slice(-8).map(({ role, text }) => ({ role, text }));
      const r = await post('/ai/ask', { question: q, history }, { silent: true });
      const tools = r.data?.tools || r.meta?.tools || [];
      setMessages((m) => [
        ...m,
        {
          role: 'assistant',
          text: r.data.answer,
          tools,
          note: r.data.note,
          mode: r.data.offline ? 'offline' : 'live',
          model: r.data.model,
          at: new Date(),
        },
      ]);
    } catch (e) {
      toast.error(e);
      setMessages((m) => [...m, { role: 'assistant', text: `I could not answer that: ${e.message}`, error: true, at: new Date() }]);
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  }

  const copyAnswer = async (text, idx) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx(null), 1600);
    } catch {
      toast.error('Copy failed');
    }
  };

  const firstName = String(user?.name || '').split(/\s+/)[0];

  return (
    <>
      <div className="page-head" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h1 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={20} color="var(--accent)" /> ERP AI Copilot
          </h1>
          <p>
            Your conversational AI operations advisor — ask naturally in English, Hindi or Hinglish for ideas, workflow strategy, operational audits, or live database answers. Read-only under your permissions.
            {status?.enabled && status.model && (
              <span className="pill ok" style={{ marginLeft: 8, fontSize: 11, verticalAlign: 'middle' }}>
                <span className="pill-dot" /> {PROVIDER_LABEL[status.provider] || status.provider} · {status.model}
              </span>
            )}
          </p>
        </div>
        {messages.length > 0 && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => { setMessages([]); inputRef.current?.focus(); }}
          >
            <RotateCcw size={13} /> New chat
          </button>
        )}
      </div>

      {status && !status.enabled && (
        <div style={{ marginBottom: 14 }}>
          <Banner tone="warn">
            <strong>Offline mode.</strong> No <span className="mono">GROQ_API_KEY</span> (or <span className="mono">ANTHROPIC_API_KEY</span>) is active on the server yet, so Copilot is running local database analysers without natural-language AI reasoning. Set <span className="mono">GROQ_API_KEY</span> on your backend service to unlock full conversational AI advisor mode.
          </Banner>
        </div>
      )}

      <div className="card" style={{ display: 'flex', flexDirection: 'column', height: 'calc(100dvh - 210px)', minHeight: 500, borderRadius: 18, overflow: 'hidden' }}>
        <div ref={listRef} style={{ flex: 1, overflowY: 'auto', padding: '20px 22px' }}>
          {messages.length === 0 && (
            <div style={{ maxWidth: 860, margin: '12px auto' }}>
              <div style={{ textAlign: 'center', marginBottom: 22 }}>
                <div
                  style={{
                    width: 46,
                    height: 46,
                    borderRadius: 14,
                    display: 'inline-grid',
                    placeItems: 'center',
                    background: 'var(--color-iris-50, #eef2ff)',
                    color: 'var(--accent)',
                    marginBottom: 10,
                  }}
                >
                  <Bot size={22} />
                </div>
                <h3 style={{ margin: '0 0 6px', fontSize: 18, letterSpacing: '-0.02em' }}>
                  {firstName ? `Hi ${firstName}, how can I help improve operations today?` : 'How can I help improve operations today?'}
                </h3>
                <p style={{ color: 'var(--text-2)', fontSize: 13.5, margin: 0 }}>
                  Brainstorm process improvements, run a live bottleneck audit, check PO payment terms &amp; cashflow, or ask anything about your plant.
                </p>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 10, marginBottom: 16 }}>
                {ADVISOR_CARDS.map((card) => (
                  <button
                    key={card.title}
                    type="button"
                    className="card"
                    style={{
                      textAlign: 'left',
                      padding: '13px 14px',
                      cursor: 'pointer',
                      borderRadius: 14,
                      border: '1px solid var(--line)',
                      background: 'var(--surface)',
                      display: 'grid',
                      gap: 5,
                      transition: 'border-color .15s, transform .15s',
                    }}
                    onClick={() => ask(card.text)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, color: 'var(--accent)' }}>
                      <card.icon size={14} /> {card.tag}
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-1)' }}>{card.title}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.45 }}>{card.text}</div>
                  </button>
                ))}
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center' }}>
                {extraChips.map((p) => (
                  <button
                    key={p.text}
                    type="button"
                    className="btn btn-sm"
                    style={{ height: 'auto', padding: '7px 11px', fontSize: 12.5, borderRadius: 999 }}
                    onClick={() => (p.text.includes('<name>') ? (setInput(p.text.replace('<name>', '')), inputRef.current?.focus()) : ask(p.text))}
                  >
                    <p.icon size={13} color="var(--text-2)" /> {p.text}
                  </button>
                ))}
              </div>
            </div>
          )}

          <AnimatePresence initial={false}>
            {messages.map((m, i) => {
              const isLastAssistant = m.role === 'assistant' && !m.error && i === messages.length - 1 && !busy;
              return (
                <motion.div
                  key={i}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: m.role === 'user' ? 'flex-end' : 'flex-start',
                    marginBottom: 16,
                  }}
                >
                  <div
                    style={{
                      maxWidth: m.role === 'user' ? '74%' : '86%',
                      padding: m.role === 'user' ? '10px 14px' : '14px 16px',
                      borderRadius: m.role === 'user' ? '16px 16px 4px 16px' : '16px 16px 16px 4px',
                      fontSize: 13.5,
                      lineHeight: 1.6,
                      background: m.role === 'user' ? 'var(--color-iris-600)' : m.error ? 'var(--alert-soft)' : 'var(--surface-2)',
                      color: m.role === 'user' ? '#fff' : m.error ? 'var(--color-rose-700)' : 'var(--text-1)',
                      border: m.role === 'user' ? 'none' : m.error ? '1px solid var(--color-rose-200)' : '1px solid var(--line)',
                    }}
                  >
                    {m.role === 'assistant' && !m.error ? (
                      <MarkdownBody text={m.text} />
                    ) : (
                      <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
                    )}

                    {m.role === 'assistant' && !m.error && (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--line)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {m.tools?.length > 0 ? (
                            m.tools.map((t, ti) => (
                              <span
                                key={ti}
                                className="mono"
                                style={{
                                  fontSize: 10.5,
                                  padding: '2px 7px',
                                  borderRadius: 999,
                                  background: t.ok ? 'var(--surface)' : 'var(--color-rose-50, #fff1f2)',
                                  border: '1px solid var(--line)',
                                  color: t.ok ? 'var(--text-2)' : 'var(--color-rose-600, #e11d48)',
                                }}
                              >
                                {LOOKUP_LABEL[t.tool] || t.tool}
                                {Object.values(t.args || {}).filter(Boolean).length ? ` · ${Object.values(t.args).filter(Boolean).slice(0, 2).join(', ')}` : ''}
                                {!t.ok ? (/matches \d+ people/i.test(String(t.error || '')) ? ' (clarify)' : ' (refused)') : ''}
                              </span>
                            ))
                          ) : (
                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-3)' }}>
                              {m.mode === 'offline' ? 'offline local analyser' : 'conversational advisor'}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                          onClick={() => copyAnswer(m.text, i)}
                        >
                          {copiedIdx === i ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
                        </button>
                      </div>
                    )}
                  </div>

                  {isLastAssistant && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                      {FOLLOW_UPS.map((f) => (
                        <button
                          key={f}
                          type="button"
                          className="btn btn-sm"
                          style={{ fontSize: 12, borderRadius: 999, padding: '4px 10px', height: 'auto' }}
                          onClick={() => ask(f)}
                        >
                          {f}
                        </button>
                      ))}
                    </div>
                  )}
                </motion.div>
              );
            })}
          </AnimatePresence>

          {busy && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                padding: '9px 14px',
                borderRadius: 12,
                background: 'var(--surface-2)',
                border: '1px solid var(--line)',
                fontSize: 12.5,
                color: 'var(--text-2)',
              }}
            >
              <Activity size={14} className="muted" /> Analysing live records &amp; preparing recommendations…
            </motion.div>
          )}
        </div>

        <div style={{ borderTop: '1px solid var(--line)', padding: 12, display: 'flex', gap: 8, alignItems: 'flex-end', background: 'var(--surface)' }}>
          <textarea
            ref={inputRef}
            rows={1}
            className="input"
            style={{
              flex: 1,
              minHeight: 40,
              maxHeight: 120,
              resize: 'none',
              padding: '9px 12px',
              lineHeight: 1.45,
            }}
            placeholder="Ask anything — e.g. 'Audit my plant and give improvement ideas', 'How do we reduce overdue payables?', 'Status of PO/2026/00024'…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                ask();
              }
            }}
          />
          <button className="btn btn--primary" style={{ height: 40, paddingInline: 16 }} disabled={busy || !input.trim()} onClick={() => ask()}>
            <Send size={14} /> Ask
          </button>
        </div>
      </div>

      <p className="mono" style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 8 }}>
        Copilot is read-only and respects your plant &amp; role permissions. Live ERP data comes straight from MongoDB; recommendations are clearly separated for human confirmation.
      </p>
    </>
  );
}
