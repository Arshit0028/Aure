import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowLeftRight, SlidersHorizontal, ClipboardCheck, Plus, Trash2, ArrowLeft } from "lucide-react";
import { get, post } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Field, fmtNum, fmtMoney } from "../../components/primitives.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import "../../styles/stock.css";

/**
 * Store › Transfer / adjust / count — the three corrections a store makes outside a document flow.
 *
 *   Transfer      move stock between stores; it leaves FIFO (or from the batch chosen) and arrives
 *                 in the same batches at the same cost
 *   Adjustment    add or write off stock with a reason (kept on the ledger); a write-off never
 *                 takes a store below zero
 *   Physical count  enter what was counted; the difference to the system figure is posted as an
 *                 adjustment referencing the count
 *
 * "Post now" creates and posts in one server transaction (POST /inventory/movements/post-new,
 * /inventory/cycle-counts/apply-new): if the ledger refuses — not enough stock, no reason — nothing
 * is left behind.
 */
const TYPES = [
  { key: "TRANSFER", label: "Transfer", icon: ArrowLeftRight, help: "Move stock from one store to another. Batches and cost travel with it." },
  { key: "ADJUSTMENT", label: "Adjustment", icon: SlidersHorizontal, help: "Add stock found or write off stock damaged, lost or expired — always with a reason." },
  { key: "COUNT", label: "Physical count", icon: ClipboardCheck, help: "Enter what you counted. The ERP posts the difference to its own figure as an adjustment." },
];
const blank = () => ({ key: Math.random().toString(36).slice(2), item: null, batchNo: "", quantity: "", dir: "OUT", unitCost: "", counted: "" });
const num = (v) => (v === "" || v == null ? NaN : Number(v));

function useStoreStock(itemId, warehouse) {
  const [s, setS] = useState(null);
  useEffect(() => {
    let live = true;
    if (!itemId || !warehouse) { setS(null); return undefined; }
    get(`/inventory/stock-on-hand/${itemId}`, { warehouse }).then((r) => live && setS(r.data)).catch(() => live && setS(null));
    return () => { live = false; };
  }, [itemId, warehouse]);
  return s;
}

function Line({ line, type, store, onChange, onRemove, exclude }) {
  const st = useStoreStock(line.item?._id, store);
  const onHand = st ? st.onHand : null;
  const batches = st?.batches || [];
  const batchQty = line.batchNo ? (batches.find((b) => b.batchNo === line.batchNo)?.quantity ?? 0) : onHand;
  const q = num(line.quantity);
  const takes = type === "TRANSFER" || (type === "ADJUSTMENT" && line.dir === "OUT");
  let msg = null;
  if (line.item && store && st) {
    if (type === "COUNT") {
      const c = num(line.counted);
      if (!Number.isNaN(c)) { const v = Math.round((c - onHand) * 10000) / 10000; msg = { ok: true, text: v === 0 ? "Matches the system — nothing will post" : `Difference ${v > 0 ? "+" : ""}${fmtNum(v, 3)} will post as an adjustment` }; }
    } else if (takes && q > 0 && batchQty != null && q > batchQty + 1e-9) msg = { ok: false, text: `Only ${fmtNum(batchQty, 3)} in ${line.batchNo ? "that batch" : "this store"}` };
  }
  return (
    <tr>
      <td data-label="Item" style={{ minWidth: 260 }}>
        <ItemPicker value={line.item} onChange={(it) => onChange({ ...line, item: it, batchNo: "" })} exclude={exclude} />
        {line.item && store && <div className="smf-msg muted">In this store: {st ? `${fmtNum(st.onHand, 3)} ${st.item?.uom || ""} · avg ${fmtMoney(st.avgCost)}${st.reserved ? ` · ${fmtNum(st.reserved, 3)} reserved` : ""}` : "…"}</div>}
        {msg && <div className={`smf-msg ${msg.ok ? "is-ok" : "is-bad"}`}>{msg.text}</div>}
      </td>
      {type !== "COUNT" && type !== "ADJUSTMENT" && (
        <td data-label="Batch">
          <select className="select" value={line.batchNo} onChange={(e) => onChange({ ...line, batchNo: e.target.value })} disabled={!line.item}>
            <option value="">Any (FIFO, oldest first)</option>
            {batches.filter((b) => b.quantity > 0).map((b) => <option key={b.batchNo || "-"} value={b.batchNo}>{b.batchNo || "unbatched"} — {fmtNum(b.quantity, 3)}</option>)}
          </select>
        </td>
      )}
      {type === "ADJUSTMENT" && (
        <td data-label="Add / remove">
          <div className="smf-dir" role="group" aria-label="Add or remove">
            <button type="button" className={line.dir === "IN" ? "is-on" : ""} onClick={() => onChange({ ...line, dir: "IN" })}>Add</button>
            <button type="button" className={line.dir === "OUT" ? "is-on" : ""} onClick={() => onChange({ ...line, dir: "OUT" })}>Remove</button>
          </div>
        </td>
      )}
      {type === "COUNT" ? (
        <>
          <td data-label="System" className="num">{st ? fmtNum(st.onHand, 3) : "—"}</td>
          <td data-label="Counted"><input className="input smf-qty" inputMode="decimal" value={line.counted} onChange={(e) => onChange({ ...line, counted: e.target.value })} aria-label="Counted quantity" /></td>
        </>
      ) : (
        <td data-label="Quantity"><input className="input smf-qty" inputMode="decimal" value={line.quantity} onChange={(e) => onChange({ ...line, quantity: e.target.value })} aria-label="Quantity" /></td>
      )}
      {type === "ADJUSTMENT" && (
        <td data-label="Unit cost">
          {line.dir === "IN" ? <input className="input smf-qty" inputMode="decimal" placeholder={st ? String(st.avgCost || "") : "avg"} value={line.unitCost} onChange={(e) => onChange({ ...line, unitCost: e.target.value })} aria-label="Unit cost" /> : <span className="muted">at batch cost</span>}
        </td>
      )}
      <td data-label=""><button type="button" className="btn btn--ghost btn--sm" onClick={onRemove} aria-label="Remove line"><Trash2 size={14} /></button></td>
    </tr>
  );
}

export default function StockMovementForm() {
  const { can } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [type, setType] = useState(["TRANSFER", "ADJUSTMENT", "COUNT"].includes(params.get("type")) ? params.get("type") : "TRANSFER");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [reason, setReason] = useState("");
  const [lines, setLines] = useState([blank()]);
  const [busy, setBusy] = useState(false);
  const { data: warehouses } = useResource("/masters/warehouses", { limit: 50 });
  const store = from;
  const mayPost = can("inventory.post");

  const filled = lines.filter((l) => l.item);
  const problems = useMemo(() => {
    const p = [];
    if (!store) p.push(type === "TRANSFER" ? "Choose the store it leaves." : "Choose the store.");
    if (type === "TRANSFER" && !to) p.push("Choose the store it goes to.");
    if (type === "TRANSFER" && to && to === from) p.push("The two stores must differ.");
    if (type === "ADJUSTMENT" && reason.trim().length < 5) p.push("Give the reason (at least 5 characters).");
    if (!filled.length) p.push("Add at least one item.");
    for (const l of filled) {
      if (type === "COUNT" ? !(num(l.counted) >= 0) : !(num(l.quantity) > 0)) { p.push(`${l.item.sku}: enter a ${type === "COUNT" ? "counted quantity (0 or more)" : "quantity above 0"}.`); break; }
    }
    return p;
  }, [store, to, from, type, reason, filled]);

  const submit = async (andPost) => {
    if (problems.length) { toast.error(problems[0]); return; }
    setBusy(true);
    try {
      if (type === "COUNT") {
        const body = { warehouse: store, lines: filled.map((l) => ({ item: l.item._id, countedQty: num(l.counted), remarks: reason || undefined })) };
        if (andPost) {
          /* Counted and applied in one transaction on the server. */
          const out = (await post("/inventory/cycle-counts/apply-new", body)).data;
          const n = out.adjustment?.lines?.length || 0;
          toast.success(n ? `Count ${out.cycleCount.number} applied — ${n} difference(s) posted as ${out.adjustment.number}` : `Count ${out.cycleCount.number} applied — everything matched`);
        } else toast.success(`Count ${(await post("/inventory/cycle-counts", body)).data.number} saved as a draft`);
      } else {
        const body = {
          type, reason: reason.trim() || undefined,
          fromWarehouse: type === "TRANSFER" ? from : undefined,
          toWarehouse: type === "TRANSFER" ? to : store,
          lines: filled.map((l) => ({
            item: l.item._id, batchNo: type === "TRANSFER" ? l.batchNo || undefined : undefined,
            quantity: type === "ADJUSTMENT" && l.dir === "OUT" ? -num(l.quantity) : num(l.quantity),
            unitCost: type === "ADJUSTMENT" && l.dir === "IN" && l.unitCost !== "" ? num(l.unitCost) : undefined,
          })),
        };
        /* Created and posted in one transaction: a movement the ledger refuses is not left as a draft. */
        if (andPost) toast.success(`${(await post("/inventory/movements/post-new", body)).data.number} posted`);
        else toast.success(`${(await post("/inventory/movements", body)).data.number} saved as a draft`);
      }
      navigate(type === "COUNT" ? "/inventory/balances" : "/inventory/movements");
    } catch (e) {
      toast.error(e?.response?.data?.error?.message || e?.message || "That did not post.");
    } finally { setBusy(false); }
  };

  const set = (i, l) => setLines((ls) => ls.map((x, j) => (j === i ? l : x)));
  const t = TYPES.find((x) => x.key === type);
  return (
    <div className="smf">
      <Link to="/inventory/balances" className="muted" style={{ fontSize: 12.5, textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 4, width: "max-content" }}><ArrowLeft size={13} /> Stock on hand</Link>
      <PageHeader eyebrow="Store" title="Transfer, adjust or count" subtitle="Every change is a posted movement on the stock ledger, with who did it and why." />
      <div className="smf-types" role="tablist" aria-label="What are you doing?">
        {TYPES.map((x) => { const Icon = x.icon; return (
          <button key={x.key} type="button" role="tab" aria-selected={type === x.key} className={`smf-type${type === x.key ? " is-on" : ""}`} onClick={() => setType(x.key)}>
            <strong><Icon size={15} aria-hidden="true" /> {x.label}</strong><span>{x.help}</span>
          </button>
        ); })}
      </div>
      <section className="panel" style={{ padding: 16, display: "grid", gap: 14 }}>
        <div className="smf-head">
          <Field label={type === "TRANSFER" ? "From store" : "Store"}>
            <select className="select" value={from} onChange={(e) => setFrom(e.target.value)}>
              <option value="">Choose…</option>
              {(warehouses || []).map((w) => <option key={w._id} value={w._id}>{w.code} — {w.name}</option>)}
            </select>
          </Field>
          {type === "TRANSFER" && (
            <Field label="To store">
              <select className="select" value={to} onChange={(e) => setTo(e.target.value)}>
                <option value="">Choose…</option>
                {(warehouses || []).filter((w) => w._id !== from).map((w) => <option key={w._id} value={w._id}>{w.code} — {w.name}</option>)}
              </select>
            </Field>
          )}
          <Field label={type === "ADJUSTMENT" ? "Reason (required)" : type === "COUNT" ? "Remarks" : "Reason"} hint={type === "ADJUSTMENT" ? "Kept on the ledger with the adjustment: damaged, expired, found in count…" : undefined}>
            <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={type === "ADJUSTMENT" ? "e.g. 2 sheets damaged in handling" : type === "COUNT" ? "e.g. Monthly count, rack B" : "e.g. Moved to quarantine for re-inspection"} />
          </Field>
        </div>
        <div className="table-wrap">
          <table className="smf-lines">
            <thead><tr>
              <th>Item</th>
              {type === "TRANSFER" && <th>Batch</th>}
              {type === "ADJUSTMENT" && <th>Add / remove</th>}
              {type === "COUNT" ? <><th className="num">System</th><th>Counted</th></> : <th>Quantity</th>}
              {type === "ADJUSTMENT" && <th>Unit cost</th>}
              <th />
            </tr></thead>
            <tbody>
              {lines.map((l, i) => <Line key={l.key} line={l} type={type} store={store} exclude={lines.filter((x, j) => j !== i && x.item).map((x) => x.item._id)} onChange={(n) => set(i, n)} onRemove={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, j) => j !== i) : [blank()]))} />)}
            </tbody>
          </table>
        </div>
        <div><button type="button" className="btn btn--sm" onClick={() => setLines((ls) => [...ls, blank()])}><Plus size={14} /> Add item</button></div>
      </section>
      <div className="smf-bar">
        <div>
          <strong>{t.label}</strong> · {filled.length} item{filled.length === 1 ? "" : "s"}
          {problems.length ? <div className="smf-msg is-bad">{problems[0]}</div> : <div className="smf-msg muted">{type === "COUNT" ? "Applying posts only the differences." : "Posting writes the stock ledger immediately."}</div>}
        </div>
        <div className="btns">
          <button type="button" className="btn" disabled={busy || problems.length > 0} onClick={() => submit(false)}>Save as draft</button>
          {mayPost && <button type="button" className="btn btn--primary" disabled={busy || problems.length > 0} onClick={() => submit(true)}>{busy ? "Posting…" : type === "COUNT" ? "Apply count" : "Post now"}</button>}
        </div>
      </div>
    </div>
  );
}
