import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { AlertTriangle, ArrowLeft, Calculator, CheckCircle2, ClipboardList, Eye, FilePlus2, FileSpreadsheet, History as HistoryIcon, MessageSquare, Send } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { Modal, PageHeader, Panel, Skeleton, fmtMoney } from "../../components/primitives.jsx";
import CostSheetEditor, { editableSheet, fromVersion, OTHER_HEAD_KEYS } from "../../components/costing/CostSheetEditor.jsx";
import { WorkbookImportDialog, SheetSourceDialog } from "../../components/costing/WorkbookImport.jsx";
import { normalizeSheet, blankSheet } from "../../lib/costSheetEngine.js";
import BusinessDocuments from "../../components/BusinessDocuments.jsx";
import PriceSummary from "../../components/PriceSummary.jsx";
import { CostingPill, costingBase } from "./CostingRequests.jsx";
import "../../styles/costing.css";

const HEADS = [
  ["material", "Raw material"], ["labour", "Labour"], ["manufacturing", "Manufacturing / machine"], ["overhead", "Factory overhead"],
  ["transport", "Transport / freight"], ["packing", "Packing"], ["testing", "Testing & certification"], ["other", "Other"],
];
const DERIVED = ["material", "labour", "manufacturing"];
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export default function CostingRequestDetail({ side = "desk" }) {
  const { id } = useParams();
  const sales = side === "sales";
  const base = costingBase(side);
  const { can } = useAuth();
  const toast = useToast();
  const { data: r, loading, reload } = useResource(`/costing/requests/${id}`);
  const [busy, setBusy] = useState(null);
  const [ask, setAsk] = useState(null); // { kind, text }
  const [basisPick, setBasisPick] = useState(null);
  const [viewing, setViewing] = useState(null); // a version whose cost sheet is shown read-only

  const act = async (kind, path, body, okText) => {
    setBusy(kind);
    try { await api.post(`/costing/requests/${id}/${path}`, body || {}); toast.success(okText); setAsk(null); reload(); }
    catch (err) { toast.error(err.response?.data?.error?.message || err.message); }
    finally { setBusy(null); }
  };

  if (loading && !r) return <div className="stack" style={{ padding: 16 }}><Skeleton height={60} /><Skeleton height={240} /></div>;
  if (!r) return null;
  const versions = r.versions || [];
  const last = versions[versions.length - 1];
  const sent = versions.find((v) => v.version === r.sentVersion);
  const open = ["SUBMITTED", "IN_PROGRESS", "REVISION_REQUESTED"].includes(r.status);
  /* On the Sales screen the desk's tools stay with the desk; someone who holds both opens it there. */
  const desk = !sales && can("costing.update");
  const approver = !sales && can("costing.approve");
  const seesCost = !sales && (can("costing.update") || can("costing.approve") || can("profit.read"));
  const canEdit = desk && (open || (last && !last.sent));
  /* The way it is costed: the draft's, else a cost sheet if it was costed on one before, else the BOM where there is a product. */
  const basis = basisPick || (last && !last.sent ? last.basis : last?.basis === "SHEET" ? "SHEET" : r.product ? "BOM" : "MANUAL");
  const chips = (
    <div className="cr-row" role="group" aria-label="How to cost it">
      <button className={`chip${basis === "SHEET" ? " is-on" : ""}`} onClick={() => setBasisPick("SHEET")}>Cost sheet (panel)</button>
      <button className={`chip${basis === "BOM" ? " is-on" : ""}`} disabled={!r.product} onClick={() => setBasisPick("BOM")} title={r.product ? "" : "Only for products in the Product Master"}>From the approved BOM</button>
      <button className={`chip${basis === "MANUAL" ? " is-on" : ""}`} onClick={() => setBasisPick("MANUAL")}>Enter by hand</button>
    </div>
  );

  return (
    <>
      <PageHeader
        eyebrow={sales ? "Sales · costing request" : "Costing & pricing"}
        title={`${r.number} · ${r.productName}`}
        subtitle={`${r.quantity} ${r.uom || ""}${r.customerName ? ` for ${r.customerName}` : ""} · asked by ${r.requestedByName} on ${day(r.createdAt)}${r.requiredBy ? ` · needed by ${day(r.requiredBy)}` : ""}`}
        actions={
          <>
            <Link className="btn btn--ghost" to={base}><ArrowLeft size={14} /> All requests</Link>
            {sales && open && (can("costing.update") || can("costing.approve")) && <Link className="btn btn--ghost" to={`/costing/requests/${id}`}>Open on the costing desk</Link>}
            {desk && open && String(r.assignedTo || "") === "" && <button className="btn btn--primary" disabled={busy} onClick={() => act("take", "take", null, "It's yours")}>Take it</button>}
            {desk && open && <button className="btn btn--ghost" onClick={() => setAsk({ kind: "reject", text: "" })}>Reject</button>}
            {can("costing.create") && ["COSTED", "ACCEPTED"].includes(r.status) && <button className="btn btn--ghost" onClick={() => setAsk({ kind: "revise", text: "" })}>Ask for a revision</button>}
            {can("costing.create") && !["CANCELLED", "REJECTED"].includes(r.status) && <button className="btn btn--ghost" onClick={() => setAsk({ kind: "cancel", text: "" })}>Cancel request</button>}
          </>
        }
      />

      <div className="cr-status-row"><CostingPill status={r.status} />{r.assignedToName && <span className="muted">Costing by {r.assignedToName}</span>}{r.priority === "URGENT" && <strong className="cr-urgent">Urgent</strong>}</div>

      {ask && (
        <div className="cr-ask">
          <label className="cr-field cr-field--wide"><span>{{ reject: "Why can it not be costed?", revise: "What should change in the costing?", cancel: "Why cancel? (optional)" }[ask.kind]}</span>
            <textarea className="input" rows={2} maxLength={2000} value={ask.text} onChange={(e) => setAsk({ ...ask, text: e.target.value })} autoFocus />
          </label>
          <div className="cr-row">
            <button className="btn btn--primary btn--sm" disabled={busy || (ask.kind !== "cancel" && ask.text.trim().length < 5)}
              onClick={() => act(ask.kind, ask.kind === "revise" ? "revise" : ask.kind, { reason: ask.text }, { reject: "Rejected", revise: "Sent back to costing", cancel: "Cancelled" }[ask.kind])}>
              {{ reject: "Reject", revise: "Send back to costing", cancel: "Cancel request" }[ask.kind]}
            </button>
            <button className="btn btn--ghost btn--sm" onClick={() => setAsk(null)}>Close</button>
          </div>
        </div>
      )}

      {sent && (
        <div className="cr-answer">
          <CheckCircle2 size={18} aria-hidden="true" />
          <div>
            <div><strong>Recommended {fmtMoney(sent.unitPrice)}</strong> per unit · floor {fmtMoney(sent.minimumPrice)}{sent.validUntil ? ` · valid until ${day(sent.validUntil)}` : ""}{sent.unitCost != null && ` · cost ${fmtMoney(sent.unitCost)} (markup ${sent.markupPct}%)`}</div>
            <div className="muted cr-small">Version {sent.version}, approved by {sent.approvedByName} on {day(sent.sentAt)}.{sent.appliedToProduct ? " Also set as the Product Master price." : ""} To quote it: on the quotation line choose this product, then <strong>Costing</strong> → use {r.number}.</div>
          </div>
          {sales && can("sales.create") && (
            <Link className="btn btn--primary btn--sm cr-answer__cta" to={`/sales/quotations/new${r.lead ? `?lead=${r.lead}` : ""}`}><FilePlus2 size={14} /> New quotation</Link>
          )}
        </div>
      )}
      {r.status === "REJECTED" && <div className="banner banner--warn">Rejected: {r.closedReason}</div>}
      {r.inquiry && seesCost && (
        <div className="cr-row"><Link className="btn btn--ghost btn--sm" to={`/costing/inquiries/${r.inquiry}`}><ClipboardList size={14} /> Order inquiry — every line's costing and the summary</Link></div>
      )}

      {canEdit && basis === "SHEET" && <SheetCosting key={`${last?.version || 0}-${last?.sent ? "s" : "d"}`} request={r} last={last} chips={chips} onSaved={reload} />}

      <div className="cr-layout">
        <div className="cr-main">
          <Panel title="Request">
            <dl className="cr-facts">
              <div><dt>Product</dt><dd>{r.productCode ? <Link to={`/masters/products/${r.product}`}>{r.productCode}</Link> : "Not in the Product Master"} · {r.productName}</dd></div>
              <div><dt>Quantity</dt><dd>{r.quantity} {r.uom}</dd></div>
              <div><dt>Customer</dt><dd>{r.customerName || "—"}</dd></div>
              <div><dt>Target price</dt><dd>{r.targetPrice ? `${fmtMoney(r.targetPrice)} per unit` : "—"}</dd></div>
              {r.specifications && <div className="cr-wide"><dt>Specification</dt><dd className="cr-pre">{r.specifications}</dd></div>}
              {r.notes && <div className="cr-wide"><dt>Notes</dt><dd className="cr-pre">{r.notes}</dd></div>}
            </dl>
          </Panel>

          {canEdit && basis !== "SHEET" && <CostEditor key={basis} request={r} last={last} basis={basis} chips={chips} onSaved={reload} />}

          {last && !last.sent && approver && r.status === "IN_PROGRESS" && (
            <SendBox request={r} version={last} busy={busy} onSend={(applyToProduct) => act("send", "send", { applyToProduct }, `${r.number} sent to sales`)} />
          )}

          {versions.length > 0 && !sales && (can("costing.update") || can("costing.approve")) && (
            <Panel title="Costing versions" padded={false}>
              <div className="table-wrap">
                <table className="grid-table">
                  <thead><tr><th>Version</th><th>Basis</th><th className="right">Cost</th><th className="right">Markup</th><th className="right">Price</th><th className="right">Floor</th><th>Valid until</th><th>Prepared</th><th>Sent</th><th /></tr></thead>
                  <tbody>
                    {[...versions].reverse().map((v) => (
                      <tr key={v.version}>
                        <td>v{v.version}</td>
                        <td className="muted">{v.basis === "BOM" ? `BOM ${v.bomCode || ""}` : v.basis === "SHEET" ? <>Cost sheet{v.sheetSummary?.title ? ` · ${v.sheetSummary.title}` : ""}{v.sheetSource?.fileName ? <div className="cr-small">from {v.sheetSource.fileName}</div> : null}</> : "By hand"}</td>
                        <td className="right cell-num">{fmtMoney(v.unitCost)}</td>
                        <td className="right">{v.markupPct}%</td>
                        <td className="right cell-num">{fmtMoney(v.unitPrice)}</td>
                        <td className="right cell-num">{fmtMoney(v.minimumPrice)}</td>
                        <td className="muted">{day(v.validUntil)}</td>
                        <td className="muted cr-small">{v.preparedByName}<br />{when(v.preparedAt)}</td>
                        <td className="muted cr-small">{v.sent ? <>{v.approvedByName}<br />{when(v.sentAt)}</> : "draft"}</td>
                        <td>{v.sheet && <button className="btn btn--ghost btn--sm" onClick={() => setViewing(v)}><Eye size={13} /> Sheet</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {last?.confidenceNote && <div className="cr-note"><AlertTriangle size={13} /> {last.confidenceNote}</div>}
            </Panel>
          )}

          {viewing && (
            <Modal open onClose={() => setViewing(null)} title={`${r.number} v${viewing.version} — cost sheet${viewing.sent ? "" : " (draft)"}`} width={1280}>
              <CostSheetEditor readOnly sheet={editableSheet(viewing.sheet)} onSheet={() => {}} pricing={fromVersion(viewing).pricing} quantity={r.quantity} uom={r.uom} />
            </Modal>
          )}

          <BusinessDocuments entityType="CostingRequest" entityId={id} title="Documents — from the customer and the costing working" />

          {r.usedOn?.length > 0 && (
            <Panel title="Quoted and sold from this costing" padded={false}>
              <table className="grid-table">
                <thead><tr><th>Document</th><th>Date</th><th>Status</th><th className="right">Qty</th><th className="right">Net rate</th><th className="right">vs floor</th></tr></thead>
                <tbody>
                  {r.usedOn.map((u) => (
                    <tr key={`${u.docType}${u._id}${u.qty}`}>
                      <td>{u.docLabel} <span className="mono-xs">{u.number}</span></td>
                      <td className="muted">{day(u.date)}</td><td className="muted">{u.status}</td>
                      <td className="right">{u.qty}</td><td className="right cell-num">{fmtMoney(u.net)}</td>
                      <td className={`right cell-num ${sent && u.net < sent.minimumPrice ? "cr-late" : "muted"}`}>{sent ? `${u.net >= sent.minimumPrice ? "+" : ""}${fmtMoney(r2(u.net - sent.minimumPrice))}` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          )}
        </div>

        <aside className="cr-side">
          {r.product && <PriceSummary itemId={r.product} compact />}
          <History request={r} onAdded={reload} />
        </aside>
      </div>
    </>
  );
}

/** The costing desk's working: from the BOM, or every head by hand. */
function CostEditor({ request, last, basis, chips, onSaved }) {
  const toast = useToast();
  const draft = last && !last.sent && last.basis === basis ? last : null;
  const [heads, setHeads] = useState(() => Object.fromEntries(HEADS.map(([k]) => [k, String((draft || last)?.heads?.find((h) => h.key === k)?.amount ?? "")])));
  const [markup, setMarkup] = useState(String((draft || last)?.markupPct ?? 15));
  const [roundTo, setRoundTo] = useState((draft || last)?.roundTo ?? 0);
  const [floor, setFloor] = useState(draft ? String(draft.minimumPrice) : "");
  const [valid, setValid] = useState(draft?.validUntil ? String(draft.validUntil).slice(0, 10) : "");
  const [notes, setNotes] = useState(draft?.notes || "");
  const [busy, setBusy] = useState(false);

  const preview = useMemo(() => {
    const cost = HEADS.reduce((s, [k]) => s + (basis === "BOM" && DERIVED.includes(k) ? 0 : Number(heads[k] || 0)), 0);
    const raw = cost * (1 + Number(markup || 0) / 100);
    const price = Number(roundTo) > 0 ? Math.ceil(Math.round((raw / Number(roundTo)) * 1e6) / 1e6) * Number(roundTo) : raw;
    return { cost: r2(cost), price: r2(price) };
  }, [heads, markup, basis, roundTo]);

  const save = async () => {
    setBusy(true);
    try {
      await api.post(`/costing/requests/${request._id}/versions`, {
        basis, heads: HEADS.map(([key]) => ({ key, amount: Number(heads[key] || 0) })),
        markupPct: Number(markup || 0), roundTo: Number(roundTo) || 0, minimumPrice: floor === "" ? undefined : Number(floor), validUntil: valid || undefined, notes,
      });
      toast.success("Costing saved. Check it, then send it to sales.");
      onSaved();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message);
    } finally { setBusy(false); }
  };

  return (
    <Panel title={<><Calculator size={15} /> Cost sheet — per unit{draft ? ` (draft v${draft.version})` : ""}</>}>
      {chips}
      {basis === "BOM" && <p className="muted cr-small">Material, labour and machine cost come from the product's approved BOM and routing when you save. Add the other heads below.</p>}
      <div className="cr-heads">
        {HEADS.map(([k, label]) => (
          <label key={k} className="cr-field"><span>{label}</span>
            {basis === "BOM" && DERIVED.includes(k)
              ? <input className="input" disabled value="from BOM" />
              : <input className="input num-input" inputMode="decimal" value={heads[k]} onChange={(e) => setHeads({ ...heads, [k]: e.target.value })} placeholder="0" />}
          </label>
        ))}
      </div>
      <div className="cr-heads">
        <label className="cr-field"><span>Markup on cost %</span><input className="input num-input" inputMode="decimal" value={markup} onChange={(e) => setMarkup(e.target.value)} /></label>
        <label className="cr-field"><span>Round the price up to</span>
          <select className="input" value={roundTo} onChange={(e) => setRoundTo(Number(e.target.value))}>{[[0, "No rounding"], [1, "₹1"], [10, "₹10"], [100, "₹100"], [1000, "₹1,000"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </label>
        <label className="cr-field"><span>Floor price (lowest sales may quote)</span><input className="input num-input" inputMode="decimal" value={floor} onChange={(e) => setFloor(e.target.value)} placeholder="defaults to cost" /></label>
        <label className="cr-field"><span>Valid until</span><input className="input" type="date" value={valid} onChange={(e) => setValid(e.target.value)} /></label>
      </div>
      <label className="cr-field cr-field--wide"><span>Notes (assumptions, rates used)</span><textarea className="input" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
      {basis === "MANUAL" && <div className="cr-preview">Cost {fmtMoney(preview.cost)} → recommended price {fmtMoney(preview.price)} per unit{request.targetPrice ? ` · customer target ${fmtMoney(request.targetPrice)}` : ""}</div>}
      <div className="cr-row"><button className="btn btn--primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save costing"}</button></div>
    </Panel>
  );
}

/**
 * The panel cost sheet as this request's costing (round 67): start blank, from an earlier sheet or
 * from the costing workbook; the figures are live; Save keeps it as the working version.
 */
function SheetCosting({ request, last, chips, onSaved }) {
  const toast = useToast();
  /* The working draft if it is a sheet; else the last sheet sent (a revision starts from it); else blank. */
  const base = last?.basis === "SHEET" && last.sheet ? last : null;
  const start = base ? fromVersion(base) : { sheet: blankSheet(request.productName), pricing: { markupPct: "10", roundTo: 100, otherHeads: {} } };
  const [sheet, setSheet] = useState(start.sheet);
  const [pricing, setPricing] = useState(start.pricing);
  const [floor, setFloor] = useState(base && !base.sent ? String(base.minimumPrice) : "");
  const [valid, setValid] = useState(base && !base.sent && base.validUntil ? String(base.validUntil).slice(0, 10) : "");
  const [notes, setNotes] = useState(base && !base.sent ? base.notes || "" : "");
  const [source, setSource] = useState(base?.sheetSource?.fileName ? base.sheetSource : null);
  const [dialog, setDialog] = useState(null); // "import" | "source"
  const [epoch, setEpoch] = useState(0); // remounts the editor when a whole sheet is loaded
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);

  const load = (s, p, src) => { setSheet(editableSheet(s)); if (p) setPricing(p); setSource(src || null); setEpoch((x) => x + 1); setDirty(true); setDialog(null); };
  const save = async () => {
    setBusy(true);
    try {
      let clean;
      try { clean = normalizeSheet(sheet); } catch (e) { toast.error(e.message); return; }
      await api.post(`/costing/requests/${request._id}/versions`, {
        basis: "SHEET", sheet: clean, markupPct: Number(pricing.markupPct || 0), roundTo: Number(pricing.roundTo) || 0,
        heads: OTHER_HEAD_KEYS.map((key) => ({ key, amount: Number(pricing.otherHeads?.[key] || 0) })),
        minimumPrice: floor === "" ? undefined : Number(floor), validUntil: valid || undefined, notes, sheetSource: source || undefined,
      });
      toast.success("Cost sheet saved. Check it, then send it to sales.");
      setDirty(false);
      onSaved();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message);
    } finally { setBusy(false); }
  };

  const footer = (
    <div className="cs-only-edit" style={{ display: "grid", gap: 8 }}>
      <label className="cs-f">Floor price (lowest sales may quote)<input className="input cs-num" inputMode="decimal" value={floor} onChange={(e) => { setFloor(e.target.value); setDirty(true); }} placeholder="defaults to cost" /></label>
      <label className="cs-f">Valid until<input className="input" type="date" value={valid} onChange={(e) => { setValid(e.target.value); setDirty(true); }} /></label>
      <label className="cs-f">Notes (assumptions, rates used)<textarea className="input" rows={2} maxLength={2000} value={notes} onChange={(e) => { setNotes(e.target.value); setDirty(true); }} /></label>
      {source?.fileName && <div className="cs-note">From {source.fileName}{source.sheetName ? ` › ${String(source.sheetName).trim()}` : ""}</div>}
      <button className="btn btn--primary" disabled={busy} onClick={save}>{busy ? "Saving…" : dirty || !base || base.sent ? "Save cost sheet" : "Save again"}</button>
    </div>
  );

  return (
    <section className="cs-shell" aria-label="Cost sheet">
      <div className="cs-shell__head"><h2><Calculator size={15} /> Cost sheet — {request.quantity} {request.uom || ""} {base && !base.sent ? `(draft v${base.version})` : base ? `(starting from v${base.version})` : ""}</h2></div>
      <div className="cs-shell__body">
      {chips}
      <CostSheetEditor
        key={epoch}
        sheet={sheet} onSheet={(s) => { setSheet(s); setDirty(true); }}
        pricing={pricing} onPricing={(p) => { setPricing(p); setDirty(true); }}
        quantity={request.quantity} uom={request.uom}
        footer={footer}
        toolbar={(
          <>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDialog("source")}><HistoryIcon size={14} /> Start from an earlier sheet</button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDialog("import")}><FileSpreadsheet size={14} /> Import workbook</button>
          </>
        )}
      />
      <WorkbookImportDialog open={dialog === "import"} onClose={() => setDialog(null)}
        onUse={(panel, fileName) => load(panel.sheet, { markupPct: String(panel.pricing.markupPct), roundTo: panel.pricing.roundTo, otherHeads: {} }, { fileName, sheetName: panel.sheetName })} />
      <SheetSourceDialog open={dialog === "source"} onClose={() => setDialog(null)}
        onPick={(src) => load(src.sheet, { markupPct: String(src.markupPct ?? 10), roundTo: src.roundTo ?? 100, otherHeads: Object.fromEntries((src.heads || []).filter((h) => OTHER_HEAD_KEYS.includes(h.key) && h.amount).map((h) => [h.key, String(h.amount)])) })} />
      </div>
    </section>
  );
}

function SendBox({ request, version, busy, onSend }) {
  const [apply, setApply] = useState(false);
  return (
    <div className="cr-send">
      <div><strong>v{version.version} ready:</strong> cost {fmtMoney(version.unitCost)} · price {fmtMoney(version.unitPrice)} · floor {fmtMoney(version.minimumPrice)}</div>
      {request.product && (
        <label className="cr-check"><input type="checkbox" checked={apply} onChange={(e) => setApply(e.target.checked)} /> Also make {fmtMoney(version.unitPrice)} the Product Master selling price (and {fmtMoney(version.unitCost)} its standard cost)</label>
      )}
      <button className="btn btn--primary" disabled={busy} onClick={() => onSend(apply)}><Send size={14} /> Approve and send to sales</button>
    </div>
  );
}

function History({ request, onAdded }) {
  const toast = useToast();
  const [text, setText] = useState("");
  const add = async () => {
    try { await api.post(`/costing/requests/${request._id}/comments`, { text }); setText(""); onAdded(); }
    catch (err) { toast.error(err.response?.data?.error?.message || err.message); }
  };
  const LABEL = { SUBMITTED: "Requested", TAKEN: "Taken", COSTED_DRAFT: "Costing saved", SENT: "Sent to sales", REVISION_REQUESTED: "Revision asked", REJECTED: "Rejected", CANCELLED: "Cancelled", COMMENT: "Comment" };
  return (
    <Panel title={<><MessageSquare size={15} /> History and messages</>}>
      <ul className="cr-history">
        {[...(request.history || [])].reverse().map((h, i) => (
          <li key={i}><div className="cr-small"><strong>{LABEL[h.action] || h.action}</strong> · {h.byName} · {when(h.at)}</div>{h.text && <div className="cr-pre">{h.text}</div>}</li>
        ))}
      </ul>
      <div className="cr-row">
        <input className="input" style={{ flex: 1 }} value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} placeholder="Message to sales / costing" />
        <button className="btn btn--ghost btn--sm" disabled={!text.trim()} onClick={add}>Post</button>
      </div>
    </Panel>
  );
}
