import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, Zap, X } from "lucide-react";
import { api } from "../api/client.js";
import { useToast } from "../context/ToastContext.jsx";
import "../styles/voltage-tidy.css";

/**
 * Voltage ratio off the Product Master (round 105).
 *
 * The salesperson now writes the voltage ratio on each quotation line. Products added before still
 * carry one — in a "Voltage ratio" line, in their name, in their specification — and some were
 * separate products only because of it. This banner says so to the people who keep the master; the
 * dialog shows exactly what would change (each rename; which product is kept and which are retired
 * as the same product) and applies that, nothing else. Codes never change and nothing is deleted:
 * documents that name a retired product keep naming it. A product on a quotation (or its proforma,
 * order inquiry or sales order) is left exactly as it is and stays linked (round 106).
 *
 *   <VoltageTidy onDone={refresh} />
 */
export default function VoltageTidy({ onDone }) {
  const toast = useToast();
  const [plan, setPlan] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = () => api.get("/product-catalog/voltage-tidy").then((r) => setPlan(r.data?.data ?? r.data)).catch(() => setPlan(null));
  useEffect(() => { load(); }, []);

  if (!plan || plan.nothingToDo) return null;
  const merging = plan.merges.filter((m) => m.retire.some((r) => !r.alreadyRetired));

  const apply = async () => {
    setBusy(true);
    try {
      const r = await api.post("/product-catalog/voltage-tidy", { planId: plan.planId });
      const d = r.data?.data ?? r.data;
      toast.success(`Voltage ratio taken off the Product Master: ${d.renamed} renamed, ${d.retired} retired as the same product as another${d.leftAsIs ? `, ${d.leftAsIs} on a quotation left as they are` : ""}.`);
      setOpen(false);
      setPlan(null);
      onDone?.();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not apply it");
      if (err.response?.status === 409) load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="vt-banner" role="status">
        <Zap size={15} aria-hidden="true" />
        <span>
          Voltage ratio is now written on each quotation line. <b>{plan.renames.length}</b> product{plan.renames.length === 1 ? "" : "s"} still carr{plan.renames.length === 1 ? "ies" : "y"} one in the name or specification
          {plan.retireCount > 0 && <>, and <b>{plan.retireCount}</b> would then be the same as another product</>}.
        </span>
        <button type="button" className="btn btn--sm btn--primary" onClick={() => setOpen(true)}>Review and remove</button>
      </div>
      {open && createPortal(
        <div className="vt-backdrop" role="dialog" aria-modal="true" aria-label="Remove the voltage ratio from products">
          <div className="vt">
            <header className="vt__head">
              <div>
                <span className="vt__eyebrow">Product Master · voltage ratio</span>
                <h2>Take the voltage ratio off the products</h2>
                <p>Nothing changes until you apply it. Codes stay the same and nothing is deleted. Products on a quotation are not touched, and no quotation is changed.</p>
              </div>
              <button type="button" className="li__icon" onClick={() => setOpen(false)} aria-label="Close"><X size={18} /></button>
            </header>
            <div className="vt__body">
              {merging.length > 0 && (
                <section>
                  <h3>The same product once the voltage is gone — one kept, the others retired</h3>
                  <p className="vt__note">A retired product is Discontinued: no longer offered on a new quotation. Only products on no quotation are retired; work orders and BOMs that use one keep it.</p>
                  <table className="vt__table">
                    <thead><tr><th>Product</th><th>Kept</th><th>Retired</th></tr></thead>
                    <tbody>
                      {merging.map((m) => (
                        <tr key={m.keep.sku}>
                          <td>{m.name}</td>
                          <td className="mono">{m.keep.sku}{m.keep.voltage && <div className="vt__muted">was {m.keep.voltage}</div>}</td>
                          <td>
                            {m.retire.filter((r) => !r.alreadyRetired).map((r) => (
                              <div key={r.sku}><span className="mono">{r.sku}</span>{r.voltage && <span className="vt__muted"> · {r.voltage}</span>}{r.approvedBoms > 0 && <span className="vt__muted"> · on {r.approvedBoms} approved BOM(s) — kept on those</span>}</div>
                            ))}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
              {plan.renames.length > 0 && (
                <section>
                  <h3>Renamed without the voltage ratio ({plan.renames.length})</h3>
                  <table className="vt__table">
                    <thead><tr><th>Code</th><th>Name now</th><th /><th>Name after</th></tr></thead>
                    <tbody>
                      {plan.renames.map((r) => (
                        <tr key={r.sku}>
                          <td className="mono">{r.sku}</td>
                          <td>{r.from}</td>
                          <td aria-hidden="true"><ArrowRight size={13} /></td>
                          <td><b>{r.to}</b>{r.from === r.to && <div className="vt__muted">name unchanged — the voltage comes out of its specification</div>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
              {plan.leftAsIs?.length > 0 && (
                <section>
                  <h3>Left exactly as they are — on a quotation ({plan.leftAsIs.length})</h3>
                  <p className="vt__note">Not renamed, not retired, nothing changed: they stay linked to their quotations as they are.</p>
                  <table className="vt__table">
                    <thead><tr><th>Code</th><th>Name</th><th>On</th></tr></thead>
                    <tbody>
                      {plan.leftAsIs.map((r) => (
                        <tr key={r.sku}>
                          <td className="mono">{r.sku}</td>
                          <td>{r.name}</td>
                          <td className="vt__muted">{Object.entries(r.usedOn).map(([k, v]) => `${k} ${v.slice(0, 3).join(", ")}${v.length > 3 ? ` +${v.length - 3}` : ""}`).join(" · ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
            </div>
            <footer className="vt__foot">
              <span>{plan.renames.length} renamed · {plan.retireCount} retired · {plan.leftAsIs?.length || 0} on a quotation left as they are · {plan.scanned} products checked</span>
              <button type="button" className="btn btn--ghost" onClick={() => setOpen(false)}>Not now</button>
              <button type="button" className="btn btn--primary" disabled={busy} onClick={apply}>{busy ? "Applying…" : "Apply"}</button>
            </footer>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
