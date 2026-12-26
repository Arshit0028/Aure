import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { motion } from "framer-motion";
import { Search, X } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { Kbd, springSnappy } from "../ui.jsx";

/**
 * Lazy-loaded Command Palette (⌘K / Ctrl+K).
 * Mounted only while open so normal navigation pays zero overlay, listener,
 * or search-filtering overhead.
 */
export default function CommandPalette({ onClose, items }) {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef(null);

  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return items.slice(0, 12);
    return items
      .filter((i) => `${i.label} ${i.module}`.toLowerCase().includes(needle))
      .slice(0, 14);
  }, [q, items]);

  useEffect(() => {
    setActive(0);
  }, [q]);

  useEffect(() => {
    const btn = listRef.current?.querySelector(`[data-idx="${active}"]`);
    btn?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((a) => Math.min(a + 1, Math.max(0, results.length - 1)));
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => Math.max(a - 1, 0));
      }
      if (e.key === "Enter" && results[active]) {
        navigate(results[active].to, { state: { module: results[active].moduleId } });
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [results, active, navigate, onClose]);

  return (
    <>
      <motion.div
        onClick={onClose}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.14 }}
        className="fixed inset-0 z-60 bg-ink-950/45 backdrop-blur-[3px]"
      />
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-label="Jump to screen"
        initial={{ opacity: 0, scale: 0.98, y: -6, x: "-50%" }}
        animate={{ opacity: 1, scale: 1, y: 0, x: "-50%" }}
        exit={{ opacity: 0, scale: 0.99, y: -4, x: "-50%" }}
        transition={springSnappy}
        className="fixed left-1/2 top-[13vh] z-61 w-[min(640px,92vw)] overflow-hidden rounded-2xl border border-line surface shadow-lg"
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4">
          <Search className="size-4 shrink-0 text-tertiary" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Jump to a screen or module…"
            className="h-13 w-full bg-transparent text-[15px] text-primary placeholder:text-tertiary focus:outline-none"
          />
          {q && (
            <button
              type="button"
              onClick={() => setQ("")}
              aria-label="Clear search"
              className="grid size-6 shrink-0 place-items-center rounded-full text-tertiary transition-colors hover:bg-ink-100 hover:text-primary"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <div ref={listRef} className="max-h-[48vh] overflow-y-auto p-1.5">
          {results.length === 0 && (
            <div className="px-3.5 py-8 text-center text-[13px] text-secondary">
              Nothing matches “{q}”.
            </div>
          )}
          {results.map((r, i) => {
            const Icon = r.icon;
            return (
              <button
                key={`${r.moduleId}:${r.to}`}
                data-idx={i}
                type="button"
                onMouseEnter={() => setActive(i)}
                onClick={() => {
                  navigate(r.to, { state: { module: r.moduleId } });
                  onClose();
                }}
                className={cn(
                  "flex h-10 w-full items-center gap-2.5 rounded-lg px-3 text-left text-[13px] transition-colors",
                  i === active
                    ? "bg-iris-50 font-medium text-iris-700"
                    : "text-primary",
                )}
              >
                <Icon className="size-4 shrink-0 opacity-70" />
                <span className="truncate">{r.label}</span>
                <span className="ml-auto shrink-0 font-mono text-[10.5px] uppercase tracking-wide text-tertiary">
                  {r.module}
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-[var(--surface-2)] px-4 py-2 text-[11px] text-tertiary">
          <span className="flex items-center gap-1.5">
            <Kbd>↑</Kbd><Kbd>↓</Kbd> Navigate
            <span className="mx-1">·</span>
            <Kbd>↵</Kbd> Open
          </span>
          <span className="flex items-center gap-1.5">
            <Kbd>Esc</Kbd> Close
          </span>
        </div>
      </motion.div>
    </>
  );
}
