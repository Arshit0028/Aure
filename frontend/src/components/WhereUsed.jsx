import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Search } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { fmtDate, fmtDateTime, fmtNum } from "./primitives.jsx";
import "../styles/where-used.css";

/**
 * Where a product's BOM versions — or a design's drawing revisions — have been used: every work
 * order on them now or earlier, the customer, lead, accepted quotation and sales order behind
 * it, the production batches posted under the revision, and who attached and approved what.
 *
 *   <WhereUsed query={{ item }} />            every BOM version of a product
 *   <WhereUsed query={{ designPackage }} />   every revision of a design
 *
 * Server: GET /production/where-used (services/whereUsed.js). History before engineering
 * history was kept shows the current revision only.
 */

const USAGE = { CURRENT: ["on it now", "ok"], EARLIER: ["earlier", "neutral"], AWAITING_APPROVAL: ["awaiting approval", "pending"] };
const word = (s) => String(s || "").toLowerCase().replace(/_/g, " ");

export default function WhereUsed({ query, highlight }) {
  const [q, setQ] = useState("");
  const [version, setVersion] = useState("");
  const params = useMemo(() => ({ ...query, q: q.trim() || undefined }), [JSON.stringify(query), q]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data, loading, error } = useResource(query && Object.values(query).some(Boolean) ? "/production/where-used" : null, params);
  const versions = data?.versions || [];
  const rows = (data?.rows || []).filter((r) => {
    if (!version) return true;
    const v = versions.find((x) => String(x._id) === version);
    if (!v) return true;
    const current = v.kind === "BOM" ? r.bom?.version === Number(String(v.label).replace(/^v/, "")) : r.design?.revisionNo === v.label;
    return current || r.history.some((h) => h.kind === v.kind && h.label === v.label);
  });

  return (
    <div className="wu">
      {versions.length > 0 && (
        <div className="wu__versions" role="group" aria-label="Versions">
          <button type="button" className={`wu__ver${version ? "" : " is-on"}`} onClick={() => setVersion("")}>All</button>
          {versions.map((v) => (
            <button key={v._id} type="button" className={`wu__ver${version === String(v._id) ? " is-on" : ""}${String(v._id) === String(highlight) ? " is-this" : ""}`} onClick={() => setVersion(version === String(v._id) ? "" : String(v._id))}
              title={[v.number, word(v.status), v.approvedAt ? `approved ${fmtDate(v.approvedAt)}` : null, v.supersededAt ? `replaced ${fmtDate(v.supersededAt)}` : null].filter(Boolean).join(" · ")}>
              <b>{v.label}</b> <span>{word(v.status)}{v.isDefault ? " · standard" : ""}</span> <em>{v.workOrders} now{v.earlier ? ` · ${v.earlier} earlier` : ""}</em>
            </button>
          ))}
        </div>
      )}
      <label className="wu__search"><Search size={14} aria-hidden="true" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Customer, lead, quotation, order, work order or batch…" aria-label="Search where used" />
      </label>
      {error && !data ? <p className="wu__muted" role="alert">{error.message}</p>
        : loading && !data ? <div className="wu__skel" />
          : !rows.length ? <p className="wu__muted">{q || version ? "Nothing matches." : "Not used on any work order yet."}</p>
            : (
              <div className="wu__table">
                <table>
                  <thead><tr><th>Work order</th><th>Revision</th><th>Customer · lead</th><th>Quotation · order</th><th>Production</th><th>Approved · by</th></tr></thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.workOrder._id}>
                        <td>
                          <Link className="mono" to={`/production/work-orders/${r.workOrder._id}`}>{r.workOrder.number}</Link>
                          <div className="wu__muted">{word(r.workOrder.stage)} · {fmtNum(r.workOrder.producedQty)} / {fmtNum(r.workOrder.quantity)}</div>
                          <div className="wu__muted">by {r.workOrder.createdBy || "—"}, {fmtDate(r.workOrder.createdAt)}{r.workOrder.updatedBy ? ` · changed by ${r.workOrder.updatedBy}` : ""}</div>
                        </td>
                        <td>
                          <span className={`pill pill--${USAGE[r.usage]?.[1] || "neutral"}`}>{USAGE[r.usage]?.[0] || word(r.usage)}</span>
                          <div className="mono-xs">{[r.bom ? `BOM v${r.bom.version}` : null, r.design?.revisionNo ? `drawing ${r.design.revisionNo}` : null].filter(Boolean).join(" · ") || "—"}</div>
                          {r.newerDrawingWaiting && <div className="wu__warn">newer drawing {r.newerDrawingWaiting} approved — not moved</div>}
                          {r.history.length > 0 && (
                            <div className="wu__muted">{r.history.map((h) => `${h.label || h.kind} ${fmtDate(h.at)}${h.reason ? ` (${h.reason})` : ""}`).join(" → ")}</div>
                          )}
                        </td>
                        <td>
                          {r.customer?.name || "—"}
                          {r.lead && <div className="wu__muted"><Link to={`/sales/leads/${r.lead._id}`}>{r.lead.number}</Link> {r.lead.name}</div>}
                        </td>
                        <td>
                          {r.quotation ? <Link className="mono" to={`/sales/quotations/${r.quotation._id}`}>{r.quotation.number}{r.quotation.revisionNo ? ` R${r.quotation.revisionNo}` : ""}</Link> : <span className="wu__muted">no quotation</span>}
                          {r.quotation?.decision && <div className="wu__muted">{word(r.quotation.decision)}{r.quotation.decidedAt ? ` ${fmtDate(r.quotation.decidedAt)}` : ""}</div>}
                          {r.salesOrder && <div>{r.salesOrder._id ? <Link className="mono" to={`/sales/orders/${r.salesOrder._id}`}>{r.salesOrder.number}</Link> : <span className="mono">{r.salesOrder.number}</span>}{r.salesOrder.date ? <span className="wu__muted"> {fmtDate(r.salesOrder.date)}</span> : null}</div>}
                        </td>
                        <td>
                          {r.batches.length ? (
                            <>
                              <div>{r.batches.length} posting{r.batches.length === 1 ? "" : "s"} · {fmtNum(r.batches.reduce((t, b) => t + Number(b.okQty || 0), 0))} OK</div>
                              <div className="wu__muted">{r.batches.slice(-3).map((b) => `${b.number}${b.batchNo ? ` (${b.batchNo})` : ""}${b.bomVersion != null ? ` v${b.bomVersion}` : ""}${b.designRevisionNo ? ` ${b.designRevisionNo}` : ""} ${fmtDate(b.date)}`).join("; ")}</div>
                            </>
                          ) : <span className="wu__muted">none posted</span>}
                        </td>
                        <td className="wu__muted">
                          {r.bom && <div>BOM {r.bom.approvedAt ? `${fmtDateTime(r.bom.approvedAt)}${r.bom.approvedBy ? ` · ${r.bom.approvedBy}` : ""}` : r.bom.attachedAt ? `attached ${fmtDate(r.bom.attachedAt)}${r.bom.attachedBy ? ` · ${r.bom.attachedBy}` : ""}` : "—"}</div>}
                          {r.design && <div>Drawing {r.design.approvedAt ? `${fmtDateTime(r.design.approvedAt)}${r.design.approvedBy ? ` · ${r.design.approvedBy}` : ""}` : "not approved yet"}</div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
    </div>
  );
}
