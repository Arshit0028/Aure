import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, ChevronDown, ChevronUp, CircleAlert, Factory, Layers } from "lucide-react";
import { api } from "../api/client.js";
import { Modal, Field, Select, TextInput, Skeleton, fmtNum } from "./primitives.jsx";
import "../styles/accept-order.css";

/**
 * Accept the whole order and open its work orders in one step (round 116, services/orderAcceptance.js).
 *
 * First what will happen: the lines still to open, by shop floor, and each line's BOM — its own,
 * made now from the panel BOM on the order, or none yet (the work order opens all the same and takes
 * it when it is made). Then one button. Then where every work order went: per floor, with the way to
 * that floor's list, and every line that could not be opened, with why.
 *
 *   <AcceptOrderDialog order={{ _id, number }} onClose={…} onDone={reload} />
 */
const BOM_TONE = { READY: "ok", INHERIT: "ok", FROM_PANEL: "info", TO_MATCH: "warn", NONE: "muted" };
const BOM_WORD = { READY: "BOM ready", INHERIT: "BOM of its first WO", FROM_PANEL: "BOM made now", TO_MATCH: "materials to match", NONE: "no BOM yet" };
const msg = (e) => e?.response?.data?.error?.message || e?.message || "Something went wrong.";

export default function AcceptOrderDialog({ order, onClose, onDone }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [showLines, setShowLines] = useState(false);
  const [priority, setPriority] = useState("");
  const [requiredBy, setRequiredBy] = useState("");

  useEffect(() => {
    let live = true;
    api.get(`/workflow/orders/${order._id}/accept-plan`)
      .then((r) => { if (live) setPlan(r.data?.data ?? r.data); })
      .catch((e) => { if (live) setError(msg(e)); });
    return () => { live = false; };
  }, [order._id]);

  const toOpen = useMemo(() => (plan?.lines || []).filter((l) => l.remaining > 0), [plan]);
  const s = plan?.summary;

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post(`/workflow/orders/${order._id}/accept-and-open`, { priority: priority || undefined, requiredBy: requiredBy || undefined });
      setResult(r.data?.data ?? r.data);
      onDone?.();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const title = result ? `${order.number}: ${result.summary.opened ? (result.results.some(r=>r.state==="FAILED")?"work orders partially opened":"work orders opened") : result.results.some(r=>r.state==="FAILED")?"work orders not opened":"no new work orders needed"}` : `Accept ${order.number} and open its work orders`;
  const footer = result
    ? <button type="button" className="btn btn-signal" onClick={onClose}>Done</button>
    : <>
      <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
      <button type="button" className="btn btn-signal" onClick={go} disabled={busy || !plan || plan.blockers.length > 0 || !s?.toOpen}>
        {busy ? `Opening ${s?.toOpen || ""} work orders…` : `Accept and open ${s?.toOpen ?? ""} work order${s?.toOpen === 1 ? "" : "s"}`}
      </button>
    </>;

  return (
    <Modal open onClose={busy ? undefined : onClose} title={title} footer={footer} width={860}>
      {result ? <Result result={result} /> : !plan ? (error ? <div className="aod-note aod-note--bad" role="alert"><CircleAlert size={15} /> {error}</div> : <Skeleton height={220} />) : (
        <div className="aod">
          {plan.blockers.map((b) => <div key={b} className="aod-note aod-note--bad" role="alert"><CircleAlert size={15} /> {b}</div>)}
          {error && <div className="aod-note aod-note--bad" role="alert"><CircleAlert size={15} /> {error}</div>}
          {!s.toOpen && !plan.blockers.length && <div className="aod-note aod-note--ok"><CheckCircle2 size={15} /> Every line of {plan.order.number} already has its work orders.</div>}

          {s.toOpen > 0 && <>
            <p className="aod-lead">
              <b>{s.toOpen}</b> line{s.toOpen === 1 ? "" : "s"} · <b>{fmtNum(s.quantity, 0)}</b> to build get a work order each, on {plan.floors.length === 1 ? "its" : "their"} shop floor.
              {s.alreadyPlanned > 0 && <> {s.alreadyPlanned} line(s) already have theirs.</>}
              {plan.accepted ? " The order is already accepted." : " The order is accepted at the same time."}
            </p>
            <table className="aod-floors">
              <thead><tr><th>Shop floor</th><th className="right">Work orders</th><th className="right">To build</th><th className="right">With their BOM</th><th className="right">BOM made now</th><th className="right">No BOM yet</th></tr></thead>
              <tbody>
                {plan.floors.map((f) => (
                  <tr key={f.key}>
                    <td><Factory size={13} aria-hidden="true" /> <b>{f.label}</b></td>
                    <td className="right">{f.lines}</td><td className="right">{fmtNum(f.quantity, 0)}</td>
                    <td className="right">{f.withBom || "—"}</td><td className="right">{f.bomFromPanel || "—"}</td><td className="right">{f.withoutBom || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {s.bomFromPanel > 0 && <div className="aod-note"><Layers size={15} /> {s.bomFromPanel} panel line(s) get their BOM now, from the panel BOM on the order, approved with it — each work order opens with it.</div>}
            {s.withoutBom > 0 && <div className="aod-note aod-note--warn"><CircleAlert size={15} /> {s.withoutBom} work order(s) open without a BOM: {toOpen.some((l) => l.bom.state === "TO_MATCH") ? "panel materials still to match (the BOM attaches itself once they are) " : ""}{toOpen.some((l) => l.bom.state === "NONE") ? "engineering attaches the BOM on the work order" : ""}. Nothing reaches the store until it has one.</div>}
            {s.offFloor > 0 && <div className="aod-note aod-note--warn"><CircleAlert size={15} /> {s.offFloor} product(s) have no shop-floor group, so their work orders go to “Other”. Set the product's group on the Product Master so a floor team sees them.</div>}
            {plan.heldForDesign && <div className="aod-note aod-note--warn"><CircleAlert size={15} /> Design has not handed {plan.order.number} over yet: the work orders open now and join their floor's list once Design hands the order over.</div>}

            <button type="button" className="aod-toggle" aria-expanded={showLines} onClick={() => setShowLines((v) => !v)}>
              {showLines ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />} {showLines ? "Hide" : "Show"} the {toOpen.length} line{toOpen.length === 1 ? "" : "s"}
            </button>
            {showLines && (
              <div className="aod-lines">
                <table>
                  <thead><tr><th>#</th><th>Product</th><th className="right">Work order for</th><th>Floor</th><th>BOM</th></tr></thead>
                  <tbody>
                    {toOpen.map((l) => (
                      <tr key={String(l.lineId)}>
                        <td className="muted">{l.lineNo}</td>
                        <td><b>{l.description || l.item?.name}</b><div className="muted mono-xs">{l.item?.sku}</div></td>
                        <td className="right">{fmtNum(l.remaining, 0)}{l.planned > 0 ? <div className="muted">of {fmtNum(l.quantity, 0)}</div> : null}</td>
                        <td>{l.floor.label}</td>
                        <td><span className={`aod-pill aod-pill--${BOM_TONE[l.bom.state]}`} title={l.bom.text}>{BOM_WORD[l.bom.state]}</span>{l.bom.label ? <div className="muted mono-xs">{l.bom.label}</div> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="aod-opts">
              <Field label="Priority" hint="Every work order; as the order unless you choose.">
                <Select value={priority} onChange={(e) => setPriority(e.target.value)} options={[{ value: "", label: `As the order (${(plan.order.priority || "NORMAL").toLowerCase()})` }, ...["LOW", "NORMAL", "HIGH", "URGENT"].map((v) => ({ value: v, label: v.toLowerCase() }))]} />
              </Field>
              <Field label="Needed by" hint="Empty: each line's own delivery date, else the order's.">
                <TextInput type="date" value={requiredBy} onChange={(e) => setRequiredBy(e.target.value)} />
              </Field>
            </div>
          </>}
        </div>
      )}
    </Modal>
  );
}

function Result({ result }) {
  const s = result.summary;
  const left = result.results.filter((r) => r.state === "FAILED");
  return (
    <div className="aod">
      <div className={`aod-note ${left.length ? "aod-note--warn" : "aod-note--ok"}`} role="status">
        {left.length ? <CircleAlert size={15} /> : <CheckCircle2 size={15} />}
        <span><b>{s.opened} work order{s.opened === 1 ? "" : "s"} opened</b> for {fmtNum(s.quantity, 0)} to build — {s.withBom} with their BOM{s.withoutBom ? `, ${s.withoutBom} waiting for one` : ""}.{s.planned ? ` ${s.planned} line(s) were already planned.` : ""}{left.length ? ` ${left.length} line(s) could not be opened — below.` : ""}</span>
      </div>
      {result.boms && !result.boms.error && (result.boms.made + result.boms.reused) > 0 && (
        <div className="aod-note"><Layers size={15} /> BOMs from the panel BOM on the order: {result.boms.made} made, {result.boms.reused} identical approved BOM(s) used.</div>
      )}
      {result.boms?.error && <div className="aod-note aod-note--warn"><CircleAlert size={15} /> The panel BOMs were not made: {result.boms.error}</div>}
      {s.opened>0&&<h3 className="aod-h">Sent to their shop floors</h3>}
      <ul className="aod-sent">
        {result.floors.map((f) => (
          <li key={f.key}>
            <Factory size={16} aria-hidden="true" />
            <span><b>{f.label}</b> — {f.workOrders} work order{f.workOrders === 1 ? "" : "s"}, {fmtNum(f.quantity, 0)} to build{f.workOrders - f.withBom ? ` (${f.workOrders - f.withBom} waiting for a BOM)` : ""}</span>
            {result.heldForDesign
              ? <Link className="btn btn-sm" to="/production/work-orders?view=incoming" title="Until Design hands the order over, the floor's list does not show them: they are under Work orders › Incoming › Still with Design">See them (still with Design)</Link>
              : <Link className="btn btn-sm" to={`/production/work-orders?floor=${f.key}`}>Open the {f.label} list</Link>}
          </li>
        ))}
      </ul>
      {s.opened>0 && result.heldForDesign && <div className="aod-note aod-note--warn"><CircleAlert size={15} /> Design has not handed {result.order.number} over yet: each work order is on its floor, and shows on that floor's list as soon as Design hands the order over. Until then they are under Work orders › Incoming › Still with Design.</div>}
      {left.length > 0 && (
        <div className="aod-lines">
          <table>
            <thead><tr><th>#</th><th>Product</th><th>Not opened because</th></tr></thead>
            <tbody>{left.map((r) => <tr key={String(r.lineId)}><td className="muted">{r.lineNo}</td><td>{r.item?.name}<div className="muted mono-xs">{r.item?.sku}</div></td><td>{r.message}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}
