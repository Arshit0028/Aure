import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { CheckCircle2, ChevronDown, ChevronRight, CircleAlert, FileSpreadsheet, Search, Upload } from "lucide-react";
import { api, UPLOAD_TIMEOUT_MS } from "../../api/client.js";
import { fetchReference } from "../../api/salesApi.js";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, Field, fmtNum } from "../../components/primitives.jsx";
import "../../styles/panel-orders.css";

/**
 * A sales order from an HT / LT panel BOQ (round 114). The customer's BOQ workbook — a sheet per
 * panel and a panel schedule — becomes one order line per panel, the quantity from the schedule,
 * each line carrying its panel BOM (feeders and components) exactly as the BOQ writes it. The order
 * is punched as a DRAFT like any other: rates can be given here or on the order, and Sales confirms
 * it the usual way. Production then makes the BOMs from these lines — nobody types them again.
 */
const msg = (e) => e?.response?.data?.error?.message || e?.message || "Something went wrong.";

export default function PanelOrderFromBoq() {
  const navigate = useNavigate();
  const toast = useToast();
  const [file, setFile] = useState(null);
  const [pv, setPv] = useState(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState(null);
  const [customers, setCustomers] = useState(null);
  const [head, setHead] = useState({ customer: "", customerPoNumber: "", customerPoDate: "", deliveryDate: "", remarks: "" });
  const [products, setProducts] = useState({});
  const [lines, setLines] = useState({});
  const [open, setOpen] = useState(null);
  const [q, setQ] = useState("");

  useEffect(() => { fetchReference("customers", "?limit=500").then(setCustomers).catch(() => setCustomers([])); }, []);

  const read = async (f) => {
    setFile(f); setPv(null); setErr(null); setBusy("read");
    try {
      const fd = new FormData(); fd.append("file", f);
      const res = await api.post("/panel-orders/boq/preview", fd, { headers: { "Content-Type": "multipart/form-data" }, timeout: UPLOAD_TIMEOUT_MS });
      const out = res.data?.data ?? res.data;
      setPv(out);
      const pre = {};
      for (const t of out.summary.types) { const s = out.products.suggest?.[t]; if (s?.length === 1) pre[t] = String(s[0]._id); }
      setProducts(pre);
      setLines(Object.fromEntries(out.panels.map((p) => [p.sheet, { include: true, quantity: p.quantity, rate: "" }])));
    } catch (e) { setErr(msg(e)); }
    finally { setBusy(""); }
  };

  const panels = pv?.panels || [];
  const shown = useMemo(() => { const t = q.trim().toLowerCase(); return panels.filter((p) => !t || `${p.sheet} ${p.name} ${p.type}`.toLowerCase().includes(t)); }, [panels, q]);
  const included = panels.filter((p) => lines[p.sheet]?.include !== false);
  const units = included.reduce((t, p) => t + (Number(lines[p.sheet]?.quantity) || 0), 0);
  const typeStats = useMemo(() => {
    const m = new Map();
    for (const p of panels) { const s = m.get(p.type) || { type: p.type, lines: 0, units: 0 }; s.lines += 1; s.units += Number(p.quantity) || 0; m.set(p.type, s); }
    return [...m.values()];
  }, [panels]);
  const missingType = (pv?.summary.types || []).filter((t) => included.some((p) => p.type === t) && !products[t]);
  const amount = included.reduce((t, p) => t + (Number(lines[p.sheet]?.rate) || 0) * (Number(lines[p.sheet]?.quantity) || 0), 0);
  const setLine = (sheet, k, v) => setLines((l) => ({ ...l, [sheet]: { ...l[sheet], [k]: v } }));

  const create = async () => {
    if (!head.customer) { toast.error("Choose the customer."); return; }
    if (missingType.length) { toast.error(`Choose the product for: ${missingType.join(", ")}.`); return; }
    setBusy("create"); setErr(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("data", JSON.stringify({
        ...head, products,
        lines: panels.map((p) => ({ sheet: p.sheet, include: lines[p.sheet]?.include !== false, quantity: Number(lines[p.sheet]?.quantity) || p.quantity, rate: lines[p.sheet]?.rate === "" ? 0 : Number(lines[p.sheet]?.rate) })),
      }));
      const res = await api.post("/panel-orders/boq/order", fd, { headers: { "Content-Type": "multipart/form-data" }, timeout: UPLOAD_TIMEOUT_MS });
      const out = res.data?.data ?? res.data;
      toast.success(`Sales order ${out.number} punched with ${out.lines} panel line(s), each with its BOM — confirm it from the sales order`);
      navigate(`/production/panel-orders/${out._id}`);
    } catch (e) { setErr(msg(e)); toast.error(msg(e)); }
    finally { setBusy(""); }
  };

  return (
    <>
      <PageHeader
        eyebrow={<Link to="/sales/orders" className="pnl-back">Sales orders</Link>}
        title="New order from a panel BOQ"
        subtitle="One order line per panel, the quantity from the panel schedule, each line with its panel BOM — the BOM is never typed again."
      />
      <Panel title={<span className="pnl-h"><FileSpreadsheet size={15} /> The BOQ workbook</span>}>
        <label className="pnl-drop">
          <Upload size={22} aria-hidden="true" />
          <b>{file ? file.name : "Choose the BOQ workbook (.xlsx)"}</b>
          <span className="pnl-muted">A sheet per panel (Sr. No. · Description · Make · Cat no · Qty · Unit, feeders A, B, D1-D3 …) and a panel schedule with the quantities.</span>
          <input type="file" accept=".xlsx,.xls,.xlsm" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) read(f); }} aria-label="BOQ workbook" />
        </label>
        {busy === "read" && <div style={{ marginTop: 10 }}><Skeleton height={60} /></div>}
        {err && <div className="dsk-error" role="alert" style={{ marginTop: 10 }}><CircleAlert size={14} /> {err}</div>}
      </Panel>

      {pv && (
        <>
          <div className="pnl-tiles" style={{ marginTop: 14 }}>
            <div className="pnl-tile"><span>Panel sheets</span><b>{pv.summary.panels}</b><small>{pv.summary.sheets} sheets in the workbook</small></div>
            <div className="pnl-tile"><span>Panels</span><b>{fmtNum(units, 0)}</b><small>{pv.schedule ? `from the "${pv.schedule.sheet}" schedule` : "no schedule — from the sheets"}</small></div>
            <div className="pnl-tile"><span>Component lines</span><b>{fmtNum(pv.summary.lines, 0)}</b></div>
            <div className="pnl-tile"><span>Distinct materials</span><b>{pv.summary.materials}</b><small>{pv.summary.materialsKnown} already on the Store Master</small></div>
          </div>
          {pv.summary.check && <TotalsCheck c={pv.summary.check} panels={pv.summary.panels} />}
          {pv.warnings.length > 0 && <div className="banner warn pnl-note"><CircleAlert size={14} /><div><b>Check:</b><ul>{pv.warnings.map((w, i) => <li key={i}>{w.message}</li>)}</ul></div></div>}

          <Panel title="The order">
            <div className="pnl-form">
              <Field label="Customer">
                <select className="select" value={head.customer} onChange={(e) => setHead({ ...head, customer: e.target.value })} aria-label="Customer">
                  <option value="">{customers ? "Choose the customer…" : "Loading…"}</option>
                  {(customers || []).map((c) => <option key={c._id} value={c._id}>{c.name}{c.code ? ` (${c.code})` : ""}</option>)}
                </select>
              </Field>
              <Field label="Customer PO no."><input className="input" value={head.customerPoNumber} onChange={(e) => setHead({ ...head, customerPoNumber: e.target.value })} aria-label="Customer PO number" /></Field>
              <Field label="PO date"><input className="input" type="date" value={head.customerPoDate} onChange={(e) => setHead({ ...head, customerPoDate: e.target.value })} aria-label="PO date" /></Field>
              <Field label="Delivery date"><input className="input" type="date" value={head.deliveryDate} onChange={(e) => setHead({ ...head, deliveryDate: e.target.value })} aria-label="Delivery date" /></Field>
            </div>
          </Panel>

          <Panel title="Product for each kind of panel">
            <p className="pnl-muted" style={{ marginTop: 0 }}>Each panel line is ordered as a Product Master product. Panels of one kind share the product; each keeps its own BOM, so the product shows every customer's panels and their BOMs.</p>
            <div className="pnl-types">
              {typeStats.map((s) => {
                const sug = pv.products.suggest?.[s.type] || [];
                const rest = pv.products.options.filter((o) => !sug.some((x) => String(x._id) === String(o._id)));
                return (
                  <div key={s.type} className="pnl-type">
                    <span><b>{s.type}</b><small>{s.lines} sheet(s), {fmtNum(s.units, 0)} panel(s)</small></span>
                    <select className="select" value={products[s.type] || ""} onChange={(e) => setProducts({ ...products, [s.type]: e.target.value })} aria-label={`Product for ${s.type}`}>
                      <option value="">Choose the product…</option>
                      {sug.length > 0 && <optgroup label="Suggested">{sug.map((o) => <option key={o._id} value={o._id}>{o.sku} — {o.name}</option>)}</optgroup>}
                      <optgroup label="HT / LT panel products">{rest.map((o) => <option key={o._id} value={o._id}>{o.sku} — {o.name}{o.group ? ` · ${o.group}` : ""}</option>)}</optgroup>
                    </select>
                  </div>
                );
              })}
            </div>
            {!pv.products.options.length && <p className="banner warn pnl-note"><CircleAlert size={14} /> No HT / LT panel product on the Product Master yet — add one (Masters › Product Master, group C or D), then read the file again.</p>}
          </Panel>

          <Panel title={`Panels — ${included.length} line(s), ${fmtNum(units, 0)} panel(s)`} padded={false}>
            <div className="pnl-filters"><label className="pnl-search" style={{ marginLeft: 0 }}><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a panel" aria-label="Find a panel" /></label></div>
            <div style={{ overflowX: "auto" }}>
              <table className="table pnl-table">
                <thead><tr><th style={{ width: 28 }}>On</th><th>#</th><th>Panel</th><th>Kind</th><th className="right">Qty</th><th className="right">Feeders</th><th className="right">Components</th><th className="right" title="All component quantities of one panel, added up">Qty, one panel</th><th className="right">Rate (₹)</th><th>BOM</th></tr></thead>
                <tbody>
                  {shown.map((p) => (
                    <PreviewRow key={p.sheet} p={p} line={lines[p.sheet] || {}} setLine={setLine} open={open === p.sheet} onOpen={() => setOpen(open === p.sheet ? null : p.sheet)} />
                  ))}
                </tbody>
              </table>
            </div>
            <div className="pnl-bulk">
              <span className="pnl-bulk__count">{included.length} line(s) · {fmtNum(units, 0)} panel(s){amount ? ` · ₹${fmtNum(amount, 0)}` : " · rates on the order"}</span>
              <span className="pnl-muted" style={{ fontSize: 12.5 }}>Punched as a draft order; Sales confirms it the usual way.</span>
              <button type="button" className="btn btn-signal" style={{ marginLeft: "auto" }} disabled={!!busy || !included.length} onClick={create}>{busy === "create" ? "Creating…" : "Create the sales order"}</button>
            </div>
          </Panel>
        </>
      )}
    </>
  );
}

function PreviewRow({ p, line, setLine, open, onOpen }) {
  const groups = useMemo(() => {
    if (!open) return [];
    const m = new Map();
    for (const [sec, desc, make, cat, qty, uom] of p.lines) { if (!m.has(sec)) m.set(sec, []); m.get(sec).push({ desc, make, cat, qty, uom }); }
    return [...m.entries()].map(([code, ls]) => ({ code, title: p.feeders.find((f) => f.code === code)?.title || "General", sets: p.feeders.find((f) => f.code === code)?.sets, ls }));
  }, [open, p]);
  return (
    <>
      <tr>
        <td><input type="checkbox" checked={line.include !== false} onChange={(e) => setLine(p.sheet, "include", e.target.checked)} aria-label={`Order ${p.name}`} /></td>
        <td className="pnl-muted">{p.no}</td>
        <td><span className="pnl-name"><b>{p.name}</b><small>sheet {p.sheet}{p.scheduleName ? ` · schedule “${p.scheduleName}”` : ""}</small></span></td>
        <td>{p.type}</td>
        <td className="right"><input className="input pnl-qty" type="number" min="1" step="1" value={line.quantity ?? p.quantity} onChange={(e) => setLine(p.sheet, "quantity", e.target.value)} aria-label={`Quantity of ${p.name}`} /></td>
        <td className="right pnl-mini" title="Feeders with components">{new Set(p.lines.map((l) => l[0])).size}</td>
        <td className="right pnl-mini">{p.components}</td>
        <td className="right pnl-mini">{fmtNum(p.units, 0)}</td>
        <td className="right"><input className="input pnl-rate" type="number" min="0" step="1" placeholder="on the order" value={line.rate ?? ""} onChange={(e) => setLine(p.sheet, "rate", e.target.value)} aria-label={`Rate of ${p.name}`} /></td>
        <td><button type="button" className="btn btn-ghost btn-sm" onClick={onOpen} aria-expanded={open}>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />} View</button></td>
      </tr>
      {open && (
        <tr><td colSpan={10}>
          <div className="pnl-bom">
            {groups.map((g) => (
              <div key={g.code || "general"}>
                <h5>{g.code} {g.title}{g.sets ? ` — ${g.sets} set(s)` : ""}</h5>
                <table className="table"><tbody>{g.ls.map((l, i) => <tr key={i}><td>{l.desc}</td><td className="pnl-muted">{l.make}{l.cat ? ` · ${l.cat}` : ""}</td><td className="right pnl-mini">{fmtNum(l.qty, 2)} {l.uom}</td></tr>)}</tbody></table>
              </div>
            ))}
          </div>
        </td></tr>
      )}
    </>
  );
}

/* The totals, before anything is created: what the schedule says against what was read. */
function TotalsCheck({ c, panels }) {
  const okPanels = c.scheduledPanels == null || c.scheduledPanels === c.panelsRead;
  const Row = ({ ok, children }) => <li className={ok ? "ok" : "warn"}>{ok ? <CheckCircle2 size={15} /> : <CircleAlert size={15} />}<span>{children}</span></li>;
  return (
    <Panel title="Totals check">
      <ul className="pnl-check">
        <Row ok={okPanels}>{c.scheduledPanels == null ? `No panel schedule: ${c.panelsRead} panel(s) from ${panels} sheet(s).` : `Panel schedule ${c.scheduledPanels} = ${c.panelsRead} panel(s) read from ${panels} sheet(s)${c.scheduleNotPanels.length ? ` (not panels: ${c.scheduleNotPanels.join(", ")})` : ""}.`}</Row>
        <Row ok={c.skippedRows === 0}>{c.componentRows.toLocaleString("en-IN")} component row(s) read{c.skippedRows ? ` — ${c.skippedRows} row(s) set aside (listed with each panel)` : ", none set aside"}. Each order line carries them all; its BOM is checked against them.</Row>
        <Row ok={c.feederHeadings === 0}>{c.feederHeadings ? `${c.feederHeadings} feeder heading(s) disagree with their own set count — the components are taken as written; see Check below.` : "Every feeder heading agrees with its set count."}</Row>
      </ul>
    </Panel>
  );
}
