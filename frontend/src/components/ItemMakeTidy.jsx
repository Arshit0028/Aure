import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, Tags, X } from "lucide-react";
import { api } from "../api/client.js";
import { useToast } from "../context/ToastContext.jsx";
import "../styles/voltage-tidy.css";

/**
 * Makes out of item names (round 115, services/itemMakeTidy.js).
 *
 * An item is named by what it is — "6A, 10kA 1P MCB - Control" — not by who may supply it; the makes
 * (SIEMENS/SCHNEIDER, ELEMX/CONNECTWELL …) are listed on the item and on each BOM line. Items named
 * "description (make)" before are tidied in one reviewed step: each rename; the duplicates that
 * differ only by the make and are on no document, merged into the item kept (made inactive, never
 * deleted); the ones in use, left as they are and listed with where they are used. Codes, units,
 * stock and history never change. Ticked groups are applied, nothing else.
 *
 *   <ItemMakeTidy onDone={reload} />   (Item Master header — for whoever may edit items)
 */
export default function ItemMakeTidy({ onDone }) {
  const toast = useToast();
  const [count, setCount] = useState(0);
  const [plan, setPlan] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const [loadingPlan, setLoadingPlan] = useState(false);

  const check = () => api.get("/masters/items/make-tidy", { params: { count: 1 } }).then((r) => setCount((r.data?.data ?? r.data)?.itemsWithMake || 0)).catch(() => setCount(0));
  useEffect(() => { check(); }, []);

  const review = async () => {
    setOpen(true);
    setLoadingPlan(true);
    try {
      const r = await api.get("/masters/items/make-tidy");
      const p = r.data?.data ?? r.data;
      setPlan(p);
      setPicked(new Set(p.groups.map((g) => g.key)));
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not read the Item Master");
      setOpen(false);
    } finally {
      setLoadingPlan(false);
    }
  };

  const chosen = useMemo(() => (plan?.groups || []).filter((g) => picked.has(g.key)), [plan, picked]);
  const tot = useMemo(() => ({
    renamed: chosen.filter((g) => g.keep.rename).length,
    merged: chosen.reduce((t, g) => t + g.merge.length, 0),
    left: chosen.reduce((t, g) => t + g.left.length, 0),
  }), [chosen]);

  if (!count && !open) return null;

  const toggle = (k) => setPicked((cur) => { const n = new Set(cur); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const all = plan && picked.size === plan.groups.length;

  const apply = async () => {
    setBusy(true);
    try {
      const r = await api.post("/masters/items/make-tidy", { planId: plan.planId, groups: all ? undefined : [...picked] });
      const d = r.data?.data ?? r.data;
      toast.success(`Makes taken out of item names: ${d.renamed} renamed, ${d.merged} duplicate(s) merged${d.aliasesMoved ? `, ${d.aliasesMoved} remembered BOQ match(es) moved` : ""}${d.left ? `, ${d.left} in use left as they are` : ""}.`);
      setOpen(false);
      setPlan(null);
      check();
      onDone?.();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not apply it");
      if (err.response?.status === 409) review();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className="btn btn-sm" onClick={review} title="Items named with their make — 6A MCB (SIEMENS/SCHNEIDER). Review and take the make out of the name.">
        <Tags size={14} aria-hidden="true" /> Makes in names ({count})
      </button>
      {open && createPortal(
        <div className="vt-backdrop" role="dialog" aria-modal="true" aria-label="Take the makes out of item names">
          <div className="vt">
            <header className="vt__head">
              <div>
                <span className="vt__eyebrow">Item Master · makes</span>
                <h2>Take the make out of item names</h2>
                <p>An item is named by what it is; its makes are listed on it and on each BOM line. Nothing changes until you apply it. Codes, units, stock and history stay as they are, and nothing is deleted.</p>
              </div>
              <button type="button" className="li__icon" onClick={() => setOpen(false)} aria-label="Close"><X size={18} /></button>
            </header>
            <div className="vt__body">
              {loadingPlan || !plan ? <p className="vt__note">Reading the Item Master and where each item is used…</p> : plan.groups.length === 0 ? <p className="vt__note">No item carries a make in its name.</p> : (
                <section>
                  <p className="vt__note">
                    <b>{plan.summary.itemsWithMake}</b> item(s) carry a make in the name → <b>{plan.groups.length}</b> material(s).
                    A duplicate that differs only by its make and is on no document is merged into the item kept: made inactive, with a note naming it. One in use is left as it is.
                  </p>
                  <table className="vt__table">
                    <thead>
                      <tr>
                        <th style={{ width: 28 }}><input type="checkbox" aria-label="Every material" checked={all} onChange={(e) => setPicked(new Set(e.target.checked ? plan.groups.map((g) => g.key) : []))} /></th>
                        <th>Kept — name now</th><th aria-hidden="true" /><th>Name after · makes listed</th><th>Merged into it</th><th>Left as it is (in use)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.groups.map((g) => (
                        <tr key={g.key}>
                          <td><input type="checkbox" checked={picked.has(g.key)} onChange={() => toggle(g.key)} aria-label={`Tidy ${g.name}`} /></td>
                          <td><span className="mono">{g.keep.sku}</span> {g.keep.from}{g.keep.usedOn?.length ? <div className="vt__muted">in use: {g.keep.usedOn.join(", ")}</div> : null}</td>
                          <td aria-hidden="true"><ArrowRight size={13} /></td>
                          <td><b>{g.keep.to}</b><div className="vt__muted">{g.keep.makesTo || "—"}</div></td>
                          <td>{g.merge.length ? g.merge.map((m) => <div key={m.sku}><span className="mono">{m.sku}</span> <span className="vt__muted">· {m.make}</span></div>) : <span className="vt__muted">—</span>}</td>
                          <td>{g.left.length ? g.left.map((m) => <div key={m.sku}><span className="mono">{m.sku}</span> <span className="vt__muted">· {m.make} · {m.usedOn.join(", ")}</span></div>) : <span className="vt__muted">—</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
            </div>
            <footer className="vt__foot">
              <span>{plan ? `${tot.renamed} renamed · ${tot.merged} merged · ${tot.left} in use left as they are · ${chosen.length} of ${plan.groups.length} ticked · ${plan.scanned} items checked` : ""}</span>
              <button type="button" className="btn btn--ghost" onClick={() => setOpen(false)}>Not now</button>
              <button type="button" className="btn btn--primary" disabled={busy || !plan || !chosen.length} onClick={apply}>{busy ? "Applying…" : `Apply (${chosen.length})`}</button>
            </footer>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
