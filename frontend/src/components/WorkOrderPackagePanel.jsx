import { useMemo, useState } from "react";
import { Boxes, Layers, PencilRuler, PlayCircle, CheckCircle2, AlertTriangle } from "lucide-react";
import { Link } from "react-router-dom";
import { attachPackage, moveToProduction } from "../api/workflowApi.js";
import { Panel, Field, Select } from "./primitives.jsx";
import { useToast } from "../context/ToastContext.jsx";
import "../styles/wo-package.css";

/**
 * The engineering package of a work order — its BOM and its drawing, attached together in one
 * step (round 101), not one picker at a time.
 *
 * Offers ready-made packages first (the server's `kits`: this order's package, what an earlier
 * order of the same customer was built from, the product standard), then "Choose them myself"
 * with a BOM and a drawing side by side. One button attaches both — the server takes both or
 * neither — and, if ticked, sends the work order straight to the store for material issue.
 * Production starts only once the store has issued material; the panel says so.
 *
 *   <WorkOrderPackagePanel wo={wo} options={options} needDesign onDone={reload} onBlockers={setBlockers} />
 */
const SOURCE = { PACKAGE: "This order", EARLIER: "Same customer, earlier order", STANDARD: "Product standard" };

export default function WorkOrderPackagePanel({ wo, options, needDesign = true, onDone, onBlockers }) {
  const toast = useToast();
  const kits = options?.kits || [];
  /* A package without an approved drawing cannot go on a work order that needs one: listed, greyed. */
  const usable = (k) => Boolean(k.bom) && (!needDesign || Boolean(k.design));
  const [choice, setChoice] = useState(() => (kits.find(usable)?.key || "CUSTOM"));
  const [bomId, setBomId] = useState("");
  const [designId, setDesignId] = useState("");
  const [revisionId, setRevisionId] = useState("");
  const [sendToStore, setSendToStore] = useState(true);
  const [busy, setBusy] = useState(false);

  const boms = options?.boms || [];
  const designs = options?.designs || [];
  const design = designs.find((d) => String(d._id) === String(designId));
  const kit = kits.find((k) => k.key === choice) || null;

  /* What will be attached, whichever way it was chosen. */
  const pick = useMemo(() => {
    if (kit) return { bomId: kit.bom?._id, designPackageId: kit.design?.packageId, designRevisionId: kit.design?.revisionId };
    return { bomId, designPackageId: designId || undefined, designRevisionId: revisionId || undefined };
  }, [kit, bomId, designId, revisionId]);
  const missing = !pick.bomId ? "Choose the BOM." : needDesign && !pick.designRevisionId ? "Choose the drawing — this work order needs an approved one." : null;

  const attach = async () => {
    setBusy(true);
    onBlockers?.(null);
    try {
      await attachPackage(wo._id, pick);
      if (sendToStore) {
        try {
          await moveToProduction(wo._id, {});
        } catch (err) {
          if (err.details?.blockers) onBlockers?.(err.details.blockers);
          else toast.error(err.message || "Attached, but it could not be sent to the store yet");
        }
      }
      onDone?.();
    } catch (err) {
      toast.error(err.message || "The package could not be attached");
    } finally {
      setBusy(false);
    }
  };

  const bomLine = (b) => (b ? `${b.number || b.code} v${b.version} · ${b.componentCount} component${b.componentCount === 1 ? "" : "s"}${b.isDefault ? " · product default" : ""}` : "—");
  const designLine = (d) => (d ? `${d.number} ${d.revisionNo ? `· ${d.revisionNo}` : ""}${d.title ? ` · ${d.title}` : ""}` : needDesign ? "no approved drawing" : "not needed");

  return (
    <Panel
      title={<><Boxes size={15} style={{ verticalAlign: "-2px" }} /> Engineering package — BOM + drawing together</>}
      actions={options?.package?.ref ? <Link className="s-chip" to={`/engineering/packages/${options.package._id}`}>{options.package.ref}</Link> : null}
    >
      <p className="wop-lead">
        Attach the work order's BOM and its approved drawing as one package. Both go on, or neither.
        {" "}Production can start only after the store has issued the material.
      </p>

      <div className="wop-list" role="radiogroup" aria-label="Engineering package">
        {kits.map((k) => (
          <label key={k.key} className={`wop-kit${choice === k.key ? " is-on" : ""}${usable(k) ? "" : " is-off"}`} title={usable(k) ? undefined : "No approved drawing in this package — choose one below"}>
            <input type="radio" name="wop" checked={choice === k.key} disabled={!usable(k)} onChange={() => setChoice(k.key)} />
            <span className="wop-kit__body">
              <span className="wop-kit__head"><b>{k.label}</b><span className="wop-tag">{SOURCE[k.source] || k.source}</span></span>
              <span className="wop-kit__row"><Layers size={13} aria-hidden="true" /> BOM {bomLine(k.bom)}</span>
              <span className={`wop-kit__row${!k.design && needDesign ? " is-bad" : ""}`}><PencilRuler size={13} aria-hidden="true" /> Drawing {designLine(k.design)}</span>
            </span>
          </label>
        ))}
        <label className={`wop-kit${choice === "CUSTOM" ? " is-on" : ""}`}>
          <input type="radio" name="wop" checked={choice === "CUSTOM"} onChange={() => setChoice("CUSTOM")} />
          <span className="wop-kit__body">
            <span className="wop-kit__head"><b>Choose the BOM and drawing myself</b></span>
            {choice === "CUSTOM" && (
              <span className="wop-custom">
                <Field label="BOM">
                  <Select value={bomId} onChange={(e) => setBomId(e.target.value)}
                    options={boms.map((b) => ({ value: b._id, label: `${bomLine(b)}${b.scope === "PACKAGE" ? " · this order" : b.salesOrderNumber ? ` · from ${b.salesOrderNumber}` : " · library"}` }))} />
                </Field>
                <Field label={needDesign ? "Drawing" : "Drawing (optional)"}>
                  <Select value={designId} onChange={(e) => { setDesignId(e.target.value); setRevisionId(""); }}
                    options={designs.map((d) => ({ value: d._id, label: `${d.number || d.code} — ${d.title}${d.scope === "PACKAGE" ? " · this order" : ""}` }))} />
                </Field>
                <Field label="Revision" hint="Approved revisions only.">
                  <Select value={revisionId} disabled={!design} onChange={(e) => setRevisionId(e.target.value)}
                    options={(design?.revisions || []).map((r) => ({ value: r._id, label: `Rev ${r.revisionNo}` }))} />
                </Field>
              </span>
            )}
          </span>
        </label>
      </div>

      <label className="wop-send">
        <input type="checkbox" checked={sendToStore} onChange={(e) => setSendToStore(e.target.checked)} />
        <span><PlayCircle size={14} aria-hidden="true" /> Then move it to production — the store checks and issues the material</span>
      </label>

      <div className="wop-foot">
        {missing ? <span className="wop-miss"><AlertTriangle size={13} aria-hidden="true" /> {missing}</span>
          : <span className="wop-ok"><CheckCircle2 size={13} aria-hidden="true" /> Ready to attach</span>}
        <button type="button" className="btn btn-signal" disabled={busy || Boolean(missing)} onClick={attach}>
          {busy ? "Attaching…" : sendToStore ? "Attach package and send to store" : "Attach package"}
        </button>
      </div>
    </Panel>
  );
}
