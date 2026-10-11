import { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Send, Sparkles, TriangleAlert, FileSearch, Boxes, Wallet } from 'lucide-react';
import { get, post } from '../api/client.js';
import { Banner, useToast, fmt } from '../components/ui.jsx';

const PROMPTS = [
  { icon: Boxes, text: 'Which items are below reorder level and who supplies them?' },
  { icon: TriangleAlert, text: 'What is putting my released work orders at risk this week?' },
  { icon: Wallet, text: 'Summarise receivables older than 60 days.' },
  { icon: FileSearch, text: 'Compare our open purchase orders by supplier value.' }
];

export default function Copilot() {
  const [status, setStatus] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const endRef = useRef();
  const toast = useToast();

  useEffect(() => { get('/ai/status').then((r) => setStatus(r.data)).catch(() => {}); }, []);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, busy]);

  async function ask(question) {
    const q = (question ?? input).trim();
    if (!q || busy) return;
    setInput('');
    setMessages((m) => [...m, { role: 'user', text: q, at: new Date() }]);
    setBusy(true);
    try {
      const r = await post('/ai/ask', { question: q });
      setMessages((m) => [...m, { role: 'assistant', text: r.data.answer, sources: r.data.sources, mode: r.data.mode, at: new Date() }]);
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
          <p>Answers are grounded in records you already have permission to see. It never writes to the database.</p>
        </div>
      </div>

      {status && !status.configured && (
        <div style={{ marginBottom: 14 }}>
          <Banner tone="warn">
            <strong>Offline mode.</strong> No <span className="mono">OPENAI_API_KEY</span> is set, so answers are assembled
            from your live plant data by deterministic local summarisers rather than a language model. Set the key in
            <span className="mono"> server/.env</span> to switch on the model-backed path.
          </Banner>
        </div>
      )}

      <div className="card" style={{ display: 'flex', flexDirection: 'column', height: '66vh' }}>
        <div style={{ flex: 1, overflowY: 'auto', padding: 18 }}>
          {messages.length === 0 && (
            <div style={{ maxWidth: 620, margin: '30px auto', textAlign: 'center' }}>
              <Sparkles size={24} color="var(--accent)" />
              <h3 style={{ margin: '10px 0 4px', fontSize: 16 }}>Ask about your plant</h3>
              <p style={{ color: 'var(--text-2)', fontSize: 13, margin: '0 0 18px' }}>
                Stock positions, work-order risk, supplier spend, receivables — it reads the same records the screens do.
              </p>
              <div style={{ display: 'grid', gap: 8 }}>
                {PROMPTS.map((p) => (
                  <button key={p.text} className="btn" style={{ height: 'auto', padding: '10px 12px', justifyContent: 'flex-start', textAlign: 'left' }}
                    onClick={() => ask(p.text)}>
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
                  {m.sources?.length > 0 && (
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 8, borderTop: '1px solid var(--line)', paddingTop: 6 }}>
                      Read from: {m.sources.join(', ')}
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
          <input className="input" placeholder="Ask about stock, orders, production or money" value={input}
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
