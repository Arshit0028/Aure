import { useEffect, useMemo, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, FileSpreadsheet, IndianRupee, Info, Search, Upload, X } from "lucide-react";
import { api, UPLOAD_TIMEOUT_MS, getWorkingPlant } from "../../api/client.js";
import { usePlantAccess } from "../../components/PlantSwitcher.jsx";
import { boqPlantMode } from "../../lib/boqPlantMode.js";
import { fetchReference } from "../../api/salesApi.js";
import { useToast } from "../../context/ToastContext.jsx";
import { Modal, Skeleton, fmtNum } from "../../components/primitives.jsx";
import { initialLines, rateState, orderTotals, createBlockers, createBody, discountInput, qtySource, inr } from "../../lib/boqOrderPricing.js";
import "../../styles/panel-orders.css";
import "../../styles/apple-panel-orders.css";

/**
 * A sales order from an HT / LT panel BOQ (round 114), priced from the customer's price list
 * (round 118). The customer's BOQ workbook — a sheet per panel, maybe a panel schedule — becomes one
 * order line per panel, each carrying its panel BOM exactly as the BOQ writes it. The customer's
 * price schedule (a file of its own, or a sheet in the BOQ) prices the lines: each rate says where
 * it came from, the PO's discount is applied the way its printed amount reproduces, and everything
 * the price list does not agree with is named before the order exists. A DRAFT order, confirmed by
 * Sales the usual way; Production makes the BOMs from these lines — nobody types them again.
 */
const msg = (e) => e?.response?.data?.error?.message || e?.message || "Something went wrong.";
const FILTERS = [["all", "All"], ["priced", "Priced"], ["unpriced", "No rate"], ["check", "To check"], ["off", "Not ordered"]];

export default function PanelOrderFromBoq() {
  const mode = boqPlantMode(usePlantAccess(), getWorkingPlant());
  if (mode === 'civil') return <Navigate to="/sales/orders/from-civil-boq" replace />;
  if (mode === 'loading') return <div className="apl"><p role="status">Checking working plant…</p></div>;
  if (mode === 'select') return <div className="apl"><Link to="/sales/orders">Sales orders</Link><h1>Select a working plant</h1><p>Choose the plant in the top bar before importing a BOQ.</p></div>;
  return <PanelOrderImport />;
}

function PanelOrderImport() {
  const navigate = useNavigate();
  const toast = useToast();
  const [file, setFile] = useState(null);
  const [priceFile, setPriceFile] = useState(null);
  const [pv, setPv] = useState(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState(null);
  const [customers, setCustomers] = useState(null);
  const [head, setHead] = useState({ customer: "", customerPoNumber: "", customerPoDate: "", deliveryDate: "", remarks: "" });
  const [products, setProducts] = useState({});
  const [lines, setLines] = useState({});
  const [discount, setDiscount] = useState("");
  const [open, setOpen] = useState(null);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all");
  const [review, setReview] = useState(false);

  useEffect(() => { fetchReference("customers", "?limit=500").then(setCustomers).catch(() => setCustomers([])); }, []);

  const read = async (boq, prices) => {
    if (!boq) return;
    setPv(null); setErr(null); setBusy("read");
    try {
      const fd = new FormData();
      fd.append("file", boq);
      if (prices) fd.append("prices", prices);
      const res = await api.post("/panel-orders/boq/preview", fd, { headers: { "Content-Type": "multipart/form-data" }, timeout: UPLOAD_TIMEOUT_MS });
      const out = res.data?.data ?? res.data;
      setPv(out);
      const pre = {};
      for (const t of out.summary.types) { const s = out.products.suggest?.[t]; if (s?.length === 1) pre[t] = String(s[0]._id); }
      setProducts((cur) => ({ ...pre, ...Object.fromEntries(Object.entries(cur).filter(([t]) => out.summary.types.includes(t))) }));
      setLines(initialLines(out.panels));
      const d = out.pricing?.discount?.percent;
      setDiscount(d != null ? String(d) : "");
    } catch (e) { setErr(msg(e)); }
    finally { setBusy(""); }
  };
  const chooseBoq = (f) => { setFile(f); read(f, priceFile); };
  const choosePrices = (f) => { setPriceFile(f); if (file) read(file, f); };
  const dropPrices = () => { setPriceFile(null); if (file) read(file, null); };

  const panels = pv?.panels || [];
  const disc = discountInput(discount);
  const setLine = (sheet, k, v) => setLines((l) => ({ ...l, [sheet]: { ...l[sheet], [k]: v } }));

  /* Every panel with what the screen will send for it: quantity, rate, where the rate came from. */
  const rows = useMemo(() => panels.map((p) => {
    const l = lines[p.sheet] || {};
    const state = rateState(l, p.price);
    const qty = Number(l.quantity);
    return { p, l, state, include: l.include !== false, name: p.name, quantity: Number.isFinite(qty) ? qty : 0, rate: state.rate };
  }), [panels, lines]);
  const included = rows.filter((r) => r.include);
  const totals = orderTotals(included, Number.isFinite(disc) ? disc || 0 : 0);
  const missingType = (pv?.summary.types || []).filter((t) => included.some((r) => r.p.type === t) && !products[t]);
  const badQty = included.filter((r) => !(r.quantity > 0)).map((r) => r.name);
  const blockers = pv ? [...createBlockers({ customer: head.customer, missingTypes: missingType, rows: included, badQty }), ...(Number.isNaN(disc) ? ["The discount is a percentage from 0 to 100."] : [])] : [];
  const counts = {
    all: rows.length, priced: rows.filter((r) => r.include && r.state.key !== "NONE").length, unpriced: rows.filter((r) => r.include && r.state.key === "NONE").length,
    check: rows.filter((r) => r.include && (r.state.key === "CLOSE" || r.p.quantitySource === "DEFAULT")).length, off: rows.filter((r) => !r.include).length,
  };
  const shown = rows.filter((r) => {
    const t = q.trim().toLowerCase();
    if (t && !`${r.p.sheet} ${r.p.name} ${r.p.type}`.toLowerCase().includes(t)) return false;
    if (filter === "priced") return r.include && r.state.key !== "NONE";
    if (filter === "unpriced") return r.include && r.state.key === "NONE";
    if (filter === "check") return r.include && (r.state.key === "CLOSE" || r.p.quantitySource === "DEFAULT");
    if (filter === "off") return !r.include;
    return true;
  });
  const typeStats = useMemo(() => {
    const m = new Map();
    for (const p of panels) { const s = m.get(p.type) || { type: p.type, lines: 0, units: 0 }; s.lines += 1; s.units += Number(lines[p.sheet]?.quantity ?? p.quantity) || 0; m.set(p.type, s); }
    return [...m.values()];
  }, [panels, lines]);

  const step = !pv ? 0 : !head.customer ? 1 : missingType.length ? 2 : blockers.length ? 3 : 4;
  const steps = ["Workbook", "Order", "Products", "Panels & prices", "Create"];

  const create = async () => {
    if (blockers.length) { toast.error(blockers[0]); return; }
    setBusy("create"); setErr(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      if (priceFile) fd.append("prices", priceFile);
      fd.append("data", JSON.stringify(createBody({ head, products, panels, lines, discountPercent: discount })));
      const res = await api.post("/panel-orders/boq/order", fd, { headers: { "Content-Type": "multipart/form-data" }, timeout: UPLOAD_TIMEOUT_MS });
      const out = res.data?.data ?? res.data;
      toast.success(`Sales order ${out.number} punched: ${out.lines} panel line(s)${out.grandTotal ? `, ${inr(out.grandTotal)} with GST` : ""}${out.boms?.reused ? ` · ${out.boms.reused} line(s) took their approved BOM` : ""} — confirm it from the sales order`);
      navigate(`/production/panel-orders/${out._id}`);
    } catch (e) { setErr(msg(e)); toast.error(msg(e)); setReview(false); }
    finally { setBusy(""); }
  };

  const pr = pv?.pricing;
  return (
    <div className="apl">
      <header className="apl-hero">
        <div className="apl-hero__text">
          <Link to="/sales/orders" className="apl-back"><ChevronLeft size={18} aria-hidden="true" />Sales orders</Link>
          <h1>New order from a panel BOQ</h1>
          <p>One line per panel with its BOM, priced from the customer&apos;s price list. Nothing is typed twice, and every difference is named before the order exists.</p>
        </div>
      </header>

      <ol className="apl-steps" aria-label="Progress">
        {steps.map((s, i) => (
          <li key={s} className={`apl-step${i < step ? " apl-step--done" : ""}${i === step ? " apl-step--now" : ""}`} aria-current={i === step ? "step" : undefined}>
            <span className="apl-step__dot">{i < step ? <Check size={13} strokeWidth={3} /> : i + 1}</span>{s}
          </li>
        ))}
      </ol>

      <section className="apl-card" aria-labelledby="apl-files">
        <div className="apl-card__head"><h2 id="apl-files">Files</h2><p className="apl-caption">The BOQ is required. The price list can be its own workbook (the customer&apos;s price schedule) or a sheet inside the BOQ.</p></div>
        <div className="apl-card__body apl-grid-2">
          <DropTile label="BOQ workbook" required file={file} onFile={chooseBoq}
            detail={pv ? `${pv.summary.panels} panel sheets · ${fmtNum(pv.summary.units, 0)} panels · ${fmtNum(pv.summary.lines, 0)} component rows` : "A sheet per panel: Sr. No · Description · Make · Cat no · Qty · Unit"} />
          <DropTile label="Customer price list" file={priceFile} onFile={choosePrices} onRemove={priceFile ? dropPrices : null} disabled={!file}
            detail={pr ? (pr.fromSheets && !priceFile ? `Not needed — the panel sheets carry their prices (${pr.matched} of ${panels.length})` : `Sheet "${pr.sheet}" · ${pr.entries} lines · ${pr.matched} of ${panels.length} panels priced`) : file ? "Optional — Description · Rate each · Qty · Amount" : "Choose the BOQ first"} />
        </div>
        {busy === "read" && <div className="apl-card__body"><Skeleton height={64} /></div>}
        {err && <div className="apl-card__body"><div className="apl-banner apl-banner--bad" role="alert"><CircleAlert size={16} /><div>{err}</div></div></div>}
      </section>

      {pv && (
        <>
          <Checks pv={pv} />

          <section className="apl-card" aria-labelledby="apl-order">
            <div className="apl-card__head"><h2 id="apl-order">Order</h2></div>
            <div className="apl-card__body apl-grid-form">
              <label className="apl-field"><span>Customer</span>
                <select className="select" value={head.customer} onChange={(e) => setHead({ ...head, customer: e.target.value })}>
                  <option value="">{customers ? "Choose the customer…" : "Loading…"}</option>
                  {(customers || []).map((c) => <option key={c._id} value={c._id}>{c.name}{c.code ? ` (${c.code})` : ""}</option>)}
                </select>
              </label>
              <label className="apl-field"><span>Customer PO no.</span><input className="input" value={head.customerPoNumber} onChange={(e) => setHead({ ...head, customerPoNumber: e.target.value })} /></label>
              <label className="apl-field"><span>PO date</span><input className="input" type="date" value={head.customerPoDate} onChange={(e) => setHead({ ...head, customerPoDate: e.target.value })} /></label>
              <label className="apl-field"><span>Delivery date</span><input className="input" type="date" value={head.deliveryDate} onChange={(e) => setHead({ ...head, deliveryDate: e.target.value })} /></label>
              <label className="apl-field"><span>Discount on every line (%)</span>
                <input className="input apl-input--num" inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} placeholder="None" aria-invalid={Number.isNaN(disc) || undefined} />
                {pr?.discount && <small>{pr.fromSheets ? "Panel sheets" : "Price list"}: {pr.discount.printedPercent != null ? `printed ${pr.discount.printedPercent}%, ` : ""}{pr.discount.amount != null ? `amount ${inr(pr.discount.amount)} = ${Number(pr.discount.percent).toFixed(4)}%` : `${Number(pr.discount.percent).toFixed(4)}%`}
                  {pr.discount.printedPercent != null && Math.abs(pr.discount.printedPercent - pr.discount.percent) > 0.005 && <> · <button type="button" className="apl-btn apl-btn--plain apl-btn--sm" style={{ height: 22, padding: "0 4px" }} onClick={() => setDiscount(String(pr.discount.printedPercent))}>use {pr.discount.printedPercent}%</button></>}</small>}
              </label>
              <label className="apl-field" style={{ gridColumn: "1 / -1" }}><span>Remarks</span><input className="input" value={head.remarks} onChange={(e) => setHead({ ...head, remarks: e.target.value })} placeholder="Optional" /></label>
            </div>
          </section>

          <section className="apl-card" aria-labelledby="apl-products">
            <div className="apl-card__head"><h2 id="apl-products">Product for each kind of panel</h2><p className="apl-caption">Each panel line is ordered as a Product Master product. Panels of one kind share the product; each keeps its own BOM.</p></div>
            <div className="apl-card__body">
              <ul className="apl-list">
                {typeStats.map((s) => {
                  const sug = pv.products.suggest?.[s.type] || [];
                  const rest = pv.products.options.filter((o) => !sug.some((x) => String(x._id) === String(o._id)));
                  return (
                    <li key={s.type} style={{ alignItems: "center", flexWrap: "wrap" }}>
                      <span style={{ flex: "1 1 200px", display: "grid" }}><b>{s.type}</b><small className="apl-muted">{s.lines} sheet(s) · {fmtNum(s.units, 0)} panel(s)</small></span>
                      <select className="select" style={{ flex: "2 1 320px" }} value={products[s.type] || ""} onChange={(e) => setProducts({ ...products, [s.type]: e.target.value })} aria-label={`Product for ${s.type}`}>
                        <option value="">Choose the product…</option>
                        {sug.length > 0 && <optgroup label="Suggested">{sug.map((o) => <option key={o._id} value={o._id}>{o.sku} — {o.name}</option>)}</optgroup>}
                        <optgroup label="HT / LT panel products">{rest.map((o) => <option key={o._id} value={o._id}>{o.sku} — {o.name}{o.group ? ` · ${o.group}` : ""}</option>)}</optgroup>
                      </select>
                      {products[s.type] ? <CheckCircle2 size={18} style={{ color: "var(--apl-green)" }} aria-label="Chosen" /> : <span className="apl-badge apl-badge--warn">Choose</span>}
                    </li>
                  );
                })}
              </ul>
              {!pv.products.options.length && <div className="apl-banner apl-banner--warn" style={{ marginTop: 10 }}><CircleAlert size={16} /><div>No HT / LT panel product on the Product Master yet — add one (Masters › Product Master, group C or D), then read the file again.</div></div>}
            </div>
          </section>

          <section className="apl-card" aria-labelledby="apl-panels">
            <div className="apl-card__head">
              <h2 id="apl-panels">Panels &amp; prices</h2>
              <div className="apl-card__tools">
                <div className="apl-seg" role="group" aria-label="Show">
                  {FILTERS.map(([k, label]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{label}<b>{counts[k]}</b></button>)}
                </div>
                <label className="apl-search"><Search size={15} aria-hidden="true" /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a panel" aria-label="Find a panel" /></label>
              </div>
            </div>
            <div className="apl-card__body apl-card__body--flush">
              <div className="apl-table-wrap">
                <table className="apl-table">
                  <thead><tr>
                    <th className="center" style={{ width: 40 }}><span className="sr-only">Order it</span></th>
                    <th>Panel</th><th>Kind</th><th className="right">Qty</th><th className="right">Rate each (₹)</th><th className="right">Amount (₹)</th><th className="right">Components</th><th style={{ width: 40 }}><span className="sr-only">BOM</span></th>
                  </tr></thead>
                  <tbody>
                    {shown.map((r) => <PanelRow key={r.p.sheet} r={r} setLine={setLine} open={open === r.p.sheet} onOpen={() => setOpen(open === r.p.sheet ? null : r.p.sheet)} />)}
                    {!shown.length && <tr><td colSpan={8} className="center apl-muted" style={{ padding: 28 }}>No panel matches.</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          <div className="apl-dock" role="region" aria-label="Order summary">
            <div className="apl-dock__fig"><span>Panels</span><b>{fmtNum(totals.units, 0)} <small className="apl-muted" style={{ fontSize: 13, fontWeight: 400 }}>in {totals.lines} line(s)</small></b></div>
            <div className="apl-dock__fig"><span>Gross</span><b>{inr(totals.gross)}</b></div>
            {totals.discount > 0 && <div className="apl-dock__fig"><span>Discount</span><b>−{inr(totals.discount)}</b></div>}
            <div className="apl-dock__fig apl-dock__fig--net"><span>Net before GST</span><b>{inr(totals.net)}</b></div>
            {totals.unpriced > 0 && <span className="apl-badge apl-badge--warn">{totals.unpriced} without a rate</span>}
            <div className="apl-dock__go">
              <button type="button" className="apl-btn apl-btn--primary apl-btn--lg" disabled={!!busy || !included.length} onClick={() => (blockers.length ? toast.error(blockers[0]) : setReview(true))}>Review order</button>
            </div>
          </div>

          <Modal open={review} onClose={() => setReview(false)} title="Create the sales order?" width={560}
            footer={<>
              <button type="button" className="apl-btn apl-btn--gray" onClick={() => setReview(false)}>Back</button>
              <button type="button" className="apl-btn apl-btn--primary" disabled={!!busy} onClick={create}>{busy === "create" ? "Creating…" : "Create draft order"}</button>
            </>}>
            <div>
              <ul className="apl-list">
                <li className="info"><Info size={16} /><span><b>{(customers || []).find((c) => String(c._id) === String(head.customer))?.name || "Customer"}</b>{head.customerPoNumber ? ` · PO ${head.customerPoNumber}` : ""}</span></li>
                <li className="ok"><CheckCircle2 size={16} /><span>{totals.lines} panel line(s), {fmtNum(totals.units, 0)} panel(s), each with its BOM from the BOQ.</span></li>
                <li className={totals.unpriced ? "warn" : "ok"}>{totals.unpriced ? <CircleAlert size={16} /> : <CheckCircle2 size={16} />}<span>{totals.unpriced ? `${totals.unpriced} line(s) have no rate — they can be priced on the order before it is confirmed.` : "Every line has a rate."}</span></li>
                <li className="info"><IndianRupee size={16} /><span>Gross {inr(totals.gross)}{totals.discount ? ` − discount ${inr(totals.discount)}` : ""} = <b>{inr(totals.net)}</b> before GST. GST is added on the order from each product&apos;s tax.</span></li>
                {counts.off > 0 && <li className="info"><Info size={16} /><span>{counts.off} panel(s) left off the order.</span></li>}
              </ul>
              <p className="apl-muted" style={{ fontSize: 13, margin: "10px 0 0" }}>The order is created as a draft. Sales confirms it the usual way; nothing is released until then.</p>
            </div>
          </Modal>
        </>
      )}
    </div>
  );
}

function DropTile({ label, required, file, onFile, onRemove, detail, disabled }) {
  const [over, setOver] = useState(false);
  const pick = (f) => { if (f && !disabled) onFile(f); };
  return (
    <label className={`apl-drop${file ? " apl-drop--filled" : ""}${over ? " apl-drop--over" : ""}`} aria-disabled={disabled || undefined} style={disabled ? { opacity: 0.55, cursor: "default" } : undefined}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files?.[0]); }}>
      <span className="apl-drop__icon">{file ? <FileSpreadsheet size={22} /> : <Upload size={22} />}</span>
      <span className="apl-drop__text">
        <span className="apl-tag">{label}{required ? "" : " · optional"}</span>
        <b>{file ? file.name : `Choose or drop the ${label.toLowerCase()}`}</b>
        <span>{detail}</span>
      </span>
      {file && onRemove && <span className="apl-drop__side"><button type="button" className="apl-btn apl-btn--gray apl-btn--sm" onClick={(e) => { e.preventDefault(); onRemove(); }} aria-label={`Remove the ${label.toLowerCase()}`}><X size={14} /> Remove</button></span>}
      <input type="file" accept=".xlsx,.xls,.xlsm" hidden disabled={disabled} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; pick(f); }} aria-label={label} />
    </label>
  );
}

/* What was read, and every disagreement — before anything is created. */
function Checks({ pv }) {
  const c = pv.summary.check;
  const pr = pv.pricing;
  const okPanels = c.scheduledPanels == null || c.scheduledPanels === c.panelsRead;
  const Row = ({ tone, children }) => <li className={tone}>{tone === "ok" ? <CheckCircle2 size={16} /> : tone === "info" ? <Info size={16} /> : <CircleAlert size={16} />}<span>{children}</span></li>;
  const notes = [...(pv.warnings || []), ...(pr?.warnings || [])];
  return (
    <section className="apl-card" aria-labelledby="apl-checks">
      <div className="apl-card__head"><h2 id="apl-checks">Checks</h2><p className="apl-caption">Totals read against what the files themselves say.</p></div>
      <div className="apl-card__body">
        <ul className="apl-list">
          <Row tone={okPanels ? "ok" : "warn"}>{c.scheduledPanels == null ? `${fmtNum(c.panelsRead, 0)} panel(s) from ${pv.summary.panels} sheet(s) — no panel schedule in the BOQ${pr ? "; quantities checked against the price list below" : ""}.` : `Panel schedule ${c.scheduledPanels} = ${c.panelsRead} panel(s) read${c.scheduleNotPanels.length ? ` (not panels: ${c.scheduleNotPanels.join(", ")})` : ""}.`}</Row>
          <Row tone={c.skippedRows === 0 ? "ok" : "warn"}>{fmtNum(c.componentRows, 0)} component row(s) read{c.skippedRows ? ` — ${c.skippedRows} row(s) set aside` : ", none set aside"}. Each order line carries them all as its BOM.</Row>
          <Row tone={c.feederHeadings === 0 ? "ok" : "warn"}>{c.feederHeadings ? `${c.feederHeadings} feeder heading(s) disagree with their own set count — components taken as written.` : "Every feeder heading agrees with its set count."}</Row>
          {c.assumedQuantities > 0 && <Row tone="warn">{c.assumedQuantities} panel(s) have no quantity anywhere in the BOQ — 1 is assumed; check them (filter “To check”).</Row>}
          {pr
            ? <Row tone={pr.matched === pv.summary.panels && !pr.how.CLOSE ? "ok" : "warn"}>{pr.fromSheets ? "Prices on the panel sheets" : `Price list “${pr.sheet}”`}: {pr.matched} of {pv.summary.panels} panels priced ({pr.how.EXACT + pr.how.SHEET} by name or sheet{pr.how.CLOSE ? `, ${pr.how.CLOSE} close match(es) to confirm` : ""}){pr.unpriced.length ? `; no price for ${pr.unpriced.slice(0, 3).join(", ")}${pr.unpriced.length > 3 ? ` and ${pr.unpriced.length - 3} more` : ""}` : ""}.</Row>
            : <Row tone="info">No price list — add the customer&apos;s price schedule to price every line from it, or type the rates below.</Row>}
          {pr?.totals?.grandTotal != null && <Row tone={Math.abs(pr.totals.grandTotal - pr.totals.lineTotal) < 0.01 ? "ok" : "warn"}>Price list lines add up to {inr(pr.totals.lineTotal)}{Math.abs(pr.totals.grandTotal - pr.totals.lineTotal) < 0.01 ? " = its grand total" : `, its grand total says ${inr(pr.totals.grandTotal)}`}{pr.totals.net != null ? `; net ${inr(pr.totals.net)}` : ""}.</Row>}
          {pr?.unmatched?.length > 0 && <Row tone="info">On the price list but not a BOQ panel: {pr.unmatched.map((e) => `${e.name} (${inr(e.amount ?? e.rate)})`).join(", ")} — order it as its own line if it is supplied.</Row>}
        </ul>
        {notes.length > 0 && (
          <div className="apl-banner apl-banner--warn" style={{ margin: "12px 0 0" }}><CircleAlert size={16} />
            <div><b>Check with the customer or Design</b><ul>{notes.map((w, i) => <li key={i}>{w.message}</li>)}</ul></div>
          </div>
        )}
      </div>
    </section>
  );
}

function PanelRow({ r, setLine, open, onOpen }) {
  const { p, l, state } = r;
  const src = qtySource(p.quantitySource);
  const amount = r.include ? Math.round(r.rate * r.quantity * 100) / 100 : 0;
  const groups = useMemo(() => {
    if (!open) return [];
    const m = new Map();
    for (const [sec, desc, make, cat, qty, uom] of p.lines) { if (!m.has(sec)) m.set(sec, []); m.get(sec).push({ desc, make, cat, qty, uom }); }
    return [...m.entries()].map(([code, ls]) => ({ code, title: p.feeders.find((f) => f.code === code)?.title || "General", sets: p.feeders.find((f) => f.code === code)?.sets, ls }));
  }, [open, p]);
  const tone = { LISTED: "good", CLOSE: "warn", TYPED: "info", NONE: "warn" }[state.key];
  return (
    <>
      <tr className={`${r.include ? "" : "apl-off"}${open ? " apl-open" : ""}`}>
        <td className="center"><input type="checkbox" checked={r.include} onChange={(e) => setLine(p.sheet, "include", e.target.checked)} aria-label={`Order ${p.name}`} /></td>
        <td><span className="apl-name"><b>{p.name}</b><small>Sheet {p.sheet}{p.price ? ` · price list row ${p.price.row}${p.price.name !== p.name ? ` “${p.price.name}”` : ""}` : ""}{p.price?.excluded ? ` · ${p.price.status || "removed"} on the price list` : ""}</small></span></td>
        <td className="apl-muted" style={{ whiteSpace: "nowrap" }}>{p.type}</td>
        <td className="right"><span className="apl-cell-stack">
          <input className="apl-input apl-input--sm apl-input--num" style={{ width: 76 }} type="number" min="1" step="1" value={l.quantity ?? p.quantity} onChange={(e) => setLine(p.sheet, "quantity", e.target.value)} aria-label={`Quantity of ${p.name}`} />
          <span className={`apl-badge${p.quantitySource === "DEFAULT" ? " apl-badge--warn" : ""}`} title={src.hint}>{src.label}</span>
        </span></td>
        <td className="right"><span className="apl-cell-stack">
          <input className="apl-input apl-input--sm apl-input--num" style={{ width: 140 }} inputMode="decimal" value={l.rate ?? ""} placeholder="No rate" onChange={(e) => setLine(p.sheet, "rate", e.target.value)} aria-label={`Rate of ${p.name}`} />
          {state.key === "CLOSE"
            ? <button type="button" className="apl-badge apl-badge--warn apl-badge--btn" onClick={() => setLine(p.sheet, "confirmed", true)} title={`Priced from “${p.price.name}”, row ${p.price.row} — confirm it is this panel`}>Close match · confirm</button>
            : <span className={`apl-badge apl-badge--${tone}`}>{state.label}</span>}
        </span></td>
        <td className="right apl-num">{r.include && amount ? fmtNum(amount, 2) : <span className="apl-faint">—</span>}</td>
        <td className="right apl-num apl-muted">{p.components}</td>
        <td className="center"><button type="button" className="apl-chevron" onClick={onOpen} aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} the BOM of ${p.name}`}>{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</button></td>
      </tr>
      {open && (
        <tr className="apl-open"><td colSpan={8}>
          <div className="apl-bom">
            {groups.map((g) => (
              <div key={g.code || "general"}>
                <h5>{g.code} {g.title}{g.sets ? ` — ${g.sets} set(s)` : ""}</h5>
                <table><tbody>{g.ls.map((x, i) => <tr key={i}><td>{x.desc}</td><td className="apl-muted">{x.make}{x.cat ? ` · ${x.cat}` : ""}</td><td className="right apl-num" style={{ whiteSpace: "nowrap" }}>{fmtNum(x.qty, 2)} {x.uom}</td></tr>)}</tbody></table>
              </div>
            ))}
            {p.skipped?.length > 0 && <p className="apl-muted" style={{ margin: 0, fontSize: 12.5 }}>Set aside: {p.skipped.slice(0, 6).map((s) => `row ${s.row} (${s.reason})`).join("; ")}{p.skipped.length > 6 ? ` and ${p.skipped.length - 6} more` : ""}.</p>}
          </div>
        </td></tr>
      )}
    </>
  );
}

