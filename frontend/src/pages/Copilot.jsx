import { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Send, Sparkles, TriangleAlert, FileSearch, Boxes, Wallet, UserSearch, Users, FileBarChart, CalendarClock, Database } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { get, post } from '../api/client.js';
import { Banner, useToast } from '../components/ui.jsx';

/* For admins and HR: people and reports. Everyone else sees the plant prompts. */
const PEOPLE_PROMPTS = [
  { icon: UserSearch, text: 'What did <name> do today? Show their DPR.' },
  { icon: Users, text: 'Team activity yesterday — who recorded nothing?' },
  { icon: FileBarChart, text: 'Sales register this month — totals only.' },
];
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
};

const PROMPTS = [
  { icon: CalendarClock, text: 'Which POs have payment terms due or overdue right now, with exact amounts?' },
  { icon: Wallet, text: 'Show our top unpaid vendor bills and total payables by supplier.' },
  { icon: Database, text: 'Give me a live database overview of open POs, sales orders, projects, and pending bills.' },
  { icon: Boxes, text: 'Which items are below reorder level in stock right now?' },
  { icon: TriangleAlert, text: 'What is putting my released work orders at risk this week?' },
  { icon: FileSearch, text: 'Compare our open purchase orders by supplier value.' },
];

const PROVIDER_LABEL = {
  anthropic: 'Claude',
  groq: 'Groq AI',
  openai: 'OpenAI',
};

export default function Copilot() {
  const [status, setStatus] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const endRef = useRef();
  const toast = useToast();
  const { can } = useAuth();
  const prompts = can('admin.read', 'hr.read') ? [...PEOPLE_PROMPTS, ...PROMPTS.slice(0, 3)] : PROMPTS;

  useEffect(() => { get('/ai/status').then((r) => setStatus(r.data)).catch(() => {}); }, []);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, busy]);

  async function ask(question) {
    const q = (question ?? input).trim();
    if (!q || busy) return;
    setInput('');
    setMessages((m) => [...m, { role: 'user', text: q, at: new Date() }]);
    setBusy(true);
    try {
      /* The last few turns go along, so "and yesterday?" follows on from the previous answer. */
      const history = messages.filter((m) => !m.error).slice(-6).map(({ role, text }) => ({ role, text }));
      const r = await post('/ai/ask', { question: q, history }, { silent: true });
      const tools = r.data?.tools || r.meta?.tools || [];
      setMessages((m) => [...m, { role: 'assistant', text: r.data.answer, tools, note: r.data.note, mode: r.data.offline ? 'offline' : 'live', at: new Date() }]);
    } catch (e) {
      toast.error(e);
      setMessages((m) => [...m, { role: 'assistant', text: `I could not answer that: ${e.message}`, error: true, at: new Date() }]);
    } finally { setBusy(false); }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Copilot</h1>
          <p>
            Connected live to your ERP MongoDB database under your permissions and plant scope. Read-only — it never writes to the database.
            {status?.enabled && status.model && (
              <span className="mono" style={{ fontSize: 11, color: 'var(--text-3)' }}>
                {' '}· {PROVIDER_LABEL[status.provider] || status.provider} · {status.model}
              </span>
            )}
          </p>
        </div>
      </div>

      {status && !status.enabled && (
        <div style={{ marginBottom: 14 }}>
          <Banner tone="warn">
            <strong>Offline mode.</strong> No <span className="mono">GROQ_API_KEY</span> (or <span className="mono">ANTHROPIC_API_KEY</span>) is set on the server, so answers are assembled
            from your live plant database by local summarisers rather than a language model. Set <span className="mono">GROQ_API_KEY</span> in the
            server&apos;s environment to switch on Groq AI Copilot. People, DPR, PO payment terms, report and document questions still answer from live data.
          </Banner>
        </div>
      )}

      <div className="card" style={{ display: 'flex', flexDirection: 'column', height: '66vh' }}>
        <div style={{ flex: 1, overflowY: 'auto', padding: 18 }}>
          {messages.length === 0 && (
            <div style={{ maxWidth: 620, margin: '30px auto', textAlign: 'center' }}>
              <Sparkles size={24} color="var(--accent)" />
              <h3 style={{ margin: '10px 0 4px', fontSize: 16 }}>Ask your live ERP database</h3>
              <p style={{ color: 'var(--text-2)', fontSize: 13, margin: '0 0 18px' }}>
                Query Purchase Orders, PO payment terms, Vendor Bills, Supplier/Customer ledgers, Stock, Sales Orders, Work Orders, Projects, and DPRs directly from MongoDB.
              </p>
              <div style={{ display: 'grid', gap: 8 }}>
                {prompts.map((p) => (
                  <button key={p.text} className="btn" style={{ height: 'auto', padding: '10px 12px', justifyContent: 'flex-start', textAlign: 'left' }}
                    onClick={() => (p.text.includes('<name>') ? setInput(p.text.replace('<name>', '')) : ask(p.text))}>
                    <p.icon size={15} color="var(--text-2)" /> {p.text}
                  </button>
                ))}
              </div>
            </div>
          )}

          <AnimatePresence initial={false}>
            {messages.map((m, i) => (
              <motion.div key={i}
                initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
                style={{ display: 'flex', justifyContent: m.role === 'user' ? 'flex-end' : 'flex-start', marginBottom: 14 }}>
                <div style={{
                  maxWidth: '76%', padding: '10px 13px', borderRadius: 10, fontSize: 13.5, lineHeight: 1.6,
                  background: m.role === 'user' ? 'var(--ink)' : m.error ? 'var(--alert-soft)' : 'var(--surface-2)',
                  color: m.role === 'user' ? '#fff' : m.error ? '#7d1a12' : 'var(--text)',
                  border: m.role === 'user' ? 'none' : '1px solid var(--line)',
                  whiteSpace: 'pre-wrap'
                }}>
                  {m.text}
                  {m.tools?.length > 0 && (
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 8, borderTop: '1px solid var(--line)', paddingTop: 6 }}>
                      Looked up: {m.tools.map((t) => `${LOOKUP_LABEL[t.tool] || t.tool}${Object.values(t.args || {}).length ? ` (${Object.values(t.args).join(', ')})` : ''}${t.ok ? '' : ' — refused'}`).join(' · ')}
                    </div>
                  )}
                  {m.mode === 'offline' && (
                    <div className="mono" style={{ fontSize: 10, color: 'var(--text-3)', marginTop: 4 }}>offline summariser</div>
                  )}
                </div>
              </motion.div>
            ))}
          </AnimatePresence>

          {busy && (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="mono" style={{ fontSize: 12, color: 'var(--text-3)' }}>
              reading your records…
            </motion.div>
          )}
          <div ref={endRef} />
        </div>

        <div style={{ borderTop: '1px solid var(--line)', padding: 12, display: 'flex', gap: 8 }}>
          <input className="input" placeholder="e.g. Ramesh ne aaj kya kaam kiya? · Sales register this month · Status of SO/2026/00015" value={input}
            onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && ask()} />
          <button className="btn btn--primary" disabled={busy || !input.trim()} onClick={() => ask()}>
            <Send size={14} /> Ask
          </button>
        </div>
      </div>

      <p className="mono" style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 10 }}>
        Copilot is read-only. Documents it references still follow the normal approval and posting rules.
      </p>
    </>
  );
}
