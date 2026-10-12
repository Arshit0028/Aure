import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Search, X, PackageSearch } from "lucide-react";
import { get } from "../api/client.js";
import { fmtMoney } from "./primitives.jsx";

/**
 * Searchable item picker over the ITEM MASTER (raw materials and stock items,
 * `isProduct: false`) — never the Product Master.
 *
 *   type to search SKU or description (debounced, server-side, 20 at a time)
 *   ↑ / ↓ to move, Enter to pick, Esc to close, × to clear
 *   shows SKU, description, UOM, average cost and type
 *   `exclude` hides items already on other lines
 *
 * The list is drawn in a portal at the input's position, so it is never cut
 * off by a modal's or table's scrolling edge.
 *
 * onChange receives the full item ({ _id, sku, name, uom, movingAverageCost, … })
 * or null when cleared.
 */
export default function ItemPicker({ value, onChange, exclude = [], placeholder = "Search item master by SKU or name…", autoFocus = false, invalid = false }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const reqId = useRef(0);
  const listId = useId();

  const label = value ? `${value.sku} — ${value.name}` : "";

  const search = useCallback(async (text) => {
    const id = ++reqId.current;
    setBusy(true);
    try {
      const { data } = await get("/masters/items", { q: text || undefined, isProduct: "false", isActive: "true", limit: 20, sort: "sku" }, { silent: true });
      if (id === reqId.current) { setRows(Array.isArray(data) ? data : []); setActive(0); }
    } catch {
      if (id === reqId.current) setRows([]);
    } finally {
      if (id === reqId.current) setBusy(false);
    }
  }, []);

  /* Debounced search while open. */
  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(() => search(q.trim()), 220);
    return () => clearTimeout(t);
  }, [q, open, search]);

  const place = useCallback(() => {
    const r = inputRef.current?.getBoundingClientRect();
    if (r) setRect({ left: r.left, top: r.bottom + 4, width: Math.max(r.width, 340), up: window.innerHeight - r.bottom < 280 ? r.top : null });
  }, []);
  useLayoutEffect(() => {
    if (!open) return undefined;
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open, place]);

  /* Close on outside click. */
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => {
      if (inputRef.current?.parentElement?.contains(e.target) || listRef.current?.contains(e.target)) return;
      setOpen(false); setQ("");
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  const shown = rows.filter((r) => !exclude.includes(String(r._id)) || String(r._id) === String(value?._id));

  const pick = (item) => {
    onChange?.(item);
    setOpen(false);
    setQ("");
    inputRef.current?.blur();
  };

  const onKey = (e) => {
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) { setOpen(true); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, shown.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); if (shown[active]) pick(shown[active]); }
    else if (e.key === "Escape") { setOpen(false); setQ(""); }
  };

  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <div className={`ip${invalid ? " is-invalid" : ""}`}>
      <Search size={14} className="ip__icon" aria-hidden="true" />
      <input
        ref={inputRef}
        className="input ip__input"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoFocus={autoFocus}
        placeholder={value ? label : placeholder}
        value={open ? q : label}
        onFocus={() => { setOpen(true); setQ(""); }}
        onChange={(e) => { setQ(e.target.value); if (!open) setOpen(true); }}
        onKeyDown={onKey}
        title={label || undefined}
      />
      {value && !open && (
        <button type="button" className="ip__clear" aria-label="Clear item" onClick={() => onChange?.(null)}><X size={13} /></button>
      )}
      {open && rect && createPortal(
        <div ref={listRef} id={listId} role="listbox" className="ip__list"
          style={{ left: rect.left, width: rect.width, ...(rect.up != null ? { bottom: window.innerHeight - rect.up + 4 } : { top: rect.top }) }}>
          <div className="ip__hint">{busy ? "Searching the item master…" : `${shown.length ? `${shown.length} item${shown.length === 1 ? "" : "s"}` : "No match"} · Item master only`}</div>
          {shown.map((r, i) => (
            <button type="button" key={r._id} data-i={i} role="option" aria-selected={i === active}
              className={`ip__opt${i === active ? " is-active" : ""}`}
              onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(r)}>
              <span className="ip__sku">{r.sku}</span>
              <span className="ip__name">{r.name}</span>
              <span className="ip__meta">{r.uom?.code || ""}{r.movingAverageCost ? ` · ${fmtMoney(r.movingAverageCost)}` : ""}{r.type ? ` · ${String(r.type).toLowerCase()}` : ""}</span>
            </button>
          ))}
          {!busy && !shown.length && (
            <div className="ip__empty"><PackageSearch size={16} /> Nothing on the item master matches “{q}”. Add it under Store › Item master first.</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
