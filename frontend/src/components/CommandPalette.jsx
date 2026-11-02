import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useNavigate } from 'react-router-dom';
import { CornerDownLeft } from 'lucide-react';
import { flatNav } from '../config/navigation.js';
import { useAuth } from '../context/AuthContext.jsx';

export function CommandPalette({ open, onClose }) {
  const [term, setTerm] = useState('');
  const [cursor, setCursor] = useState(0);
  const navigate = useNavigate();
  const { can } = useAuth();

  const options = useMemo(() => {
    const all = flatNav().filter((i) => !i.perm || can(i.perm));
    if (!term) return all.slice(0, 12);
    const t = term.toLowerCase();
    return all.filter((i) => `${i.label} ${i.group}`.toLowerCase().includes(t)).slice(0, 12);
  }, [term, can]);

  useEffect(() => { setCursor(0); }, [term]);
  useEffect(() => { if (open) setTerm(''); }, [open]);

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setCursor((c) => Math.min(c + 1, options.length - 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setCursor((c) => Math.max(c - 1, 0)); }
    if (e.key === 'Enter' && options[cursor]) { navigate(options[cursor].to, { state: { module: options[cursor].moduleId } }); onClose(); }
    if (e.key === 'Escape') onClose();
  };

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div className="scrim" style={{ zIndex: 70 }} onClick={onClose}
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
          <div className="palette-wrap">
            <motion.div
              className="palette"
              initial={{ opacity: 0, y: -12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -8, scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 420, damping: 30 }}
            >
              <input
                autoFocus
                value={term}
                onChange={(e) => setTerm(e.target.value)}
                onKeyDown={onKeyDown}
                placeholder="Jump to a screen…"
              />
              <div className="palette-list">
                {options.length === 0 && <div className="empty" style={{ padding: 24 }}>No screen matches that.</div>}
                {options.map((o, i) => {
                  const Icon = o.icon;
                  return (
                    <div
                      key={o.to}
                      className={`palette-item ${i === cursor ? 'active' : ''}`}
                      onMouseEnter={() => setCursor(i)}
                      onClick={() => { navigate(o.to, { state: { module: o.moduleId } }); onClose(); }}
                    >
                      <Icon size={15} className="muted" />
                      <span>{o.label}</span>
                      <span className="where">{o.group}</span>
                      {i === cursor && <CornerDownLeft size={13} className="muted" />}
                    </div>
                  );
                })}
              </div>
            </motion.div>
          </div>
        </>
      )}
    </AnimatePresence>
  );
}
