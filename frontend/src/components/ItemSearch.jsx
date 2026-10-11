import { useEffect, useRef, useState } from "react";
import { api } from "../api/client.js";

/** Type to find an item on the Item master (code or name); onPick(item). */
export default function ItemSearch({ onPick, placeholder = "Find item by code or name…", params = {}, autoFocus }) {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState([]);
  const [open, setOpen] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    if (q.trim().length < 2) { setRows([]); return undefined; }
    const my = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const res = await api.get("/masters/items", { params: { q, limit: 20, isActive: true, ...params } });
        const body = res.data;
        const list = Array.isArray(body) ? body : body?.data ?? [];
        if (my === seq.current) { setRows(list); setOpen(true); }
      } catch { if (my === seq.current) setRows([]); }
    }, 200);
    return () => clearTimeout(t);
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div style={{ position: "relative" }}>
      <input className="input" value={q} autoFocus={autoFocus} placeholder={placeholder} onChange={(e) => setQ(e.target.value)} onFocus={() => rows.length && setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)} />
      {open && rows.length > 0 && (
        <div className="cl-pop" style={{ width: "100%", maxHeight: 260, overflow: "auto" }}>
          {rows.map((i) => (
            <button key={i._id} type="button" className="cl-offer" onMouseDown={() => { onPick(i); setQ(""); setRows([]); setOpen(false); }}>
              <span className="mono-xs">{i.sku}</span> — {i.name} <span className="muted">{i.uom?.code || ""}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
