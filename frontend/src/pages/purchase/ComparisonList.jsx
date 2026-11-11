import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, FileSpreadsheet, Search, Upload } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, EmptyState, Skeleton, StatusPill, fmtDate } from "../../components/primitives.jsx";
import { STATUS_TONE, STATUS_WORD, inr } from "./comparisonShared.js";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import "../../styles/comparisons.css";

/**
 * Purchase › Comparison sheets (/purchase/comparisons). A supplier comparison the buyer keeps in
 * Excel, imported once: its items go to the Item Master, its suppliers to the Supplier master, and it
 * stays editable until the award is approved — which approves the supplier for those items at the
 * quoted rates and lets the purchase order be raised from it.
 */
const TABS = [["", "Open"], ["DRAFT", "Draft"], ["SUBMITTED", "Awaiting approval"], ["AWARDED", "Awarded"], ["CANCELLED", "Cancelled"], ["ALL", "All"]];

export default function ComparisonList() {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const status = sp.get("status") || "";
  const q = sp.get("q") || "";
  const [typed, setTyped] = useState(q);
  const { data, meta, loading, error, reload } = useResource("/procurement/comparisons", { status: status || "ALL", q: q || undefined }, { live: ["PurchaseComparison"] });
  const set = (patch) => { const n = new URLSearchParams(sp); Object.entries(patch).forEach(([k, v]) => (v ? n.set(k, v) : n.delete(k))); setSp(n, { replace: true }); };
  const rows = (data || []).filter((r) => status || ["DRAFT", "SUBMITTED"].includes(r.status));
  const counts = meta?.counts || {};
  const countOf = (k) => (k === "" ? (counts.DRAFT || 0) + (counts.SUBMITTED || 0) : counts[k] || 0);

  return (
    <>
      <PageHeader eyebrow="Purchase" title="Comparison sheets"
        subtitle="Import a supplier comparison from Excel: new items go to the Item Master and new suppliers to the Supplier master. Edit it until the award is approved, then raise the purchase order."
        actions={can("purchase.create", "purchase.update") ? <Link className="btn btn--primary" to="/purchase/comparisons/import"><Upload size={15} aria-hidden="true" /> Upload a comparison sheet</Link> : null} />
      <div className="dx-filter" role="tablist" aria-label="Status">
        {TABS.map(([k, label]) => (
          <button key={k || "open"} type="button" role="tab" aria-selected={status === k} className={`dx-filter__tab${status === k ? " is-on" : ""}`} onClick={() => set({ status: k })}>
            {label} <span className="cmp-count">{countOf(k)}</span>
          </button>
        ))}
        <form className="dx-search" role="search" onSubmit={(e) => { e.preventDefault(); set({ q: typed.trim() }); }}>
          <Search size={14} aria-hidden="true" />
          <input className="input" type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Number, title, supplier or item" aria-label="Search comparisons" />
        </form>
      </div>
      <Panel>
        {loading && !data ? <Skeleton height={240} />
          : error && !data ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The comparisons could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
            : !rows.length ? (
              <EmptyState title={q ? "No comparison matches" : "No comparison sheets here"}
                body={q ? "Try another number, supplier or item." : "Upload the Excel comparison you prepared (S.No, Description, Qty, UOM and each supplier's quoted price)."}
                action={!q && can("purchase.create", "purchase.update") ? <Link className="btn btn--primary" to="/purchase/comparisons/import"><FileSpreadsheet size={15} aria-hidden="true" /> Upload a comparison sheet</Link> : null} />
            ) : (
              <table className="twr-table">
                <thead><tr><th>Comparison</th><th>Sheet date</th><th className="num">Suppliers</th><th className="num">Lines</th><th>Lowest (L1)</th><th>Award</th><th>Status</th></tr></thead>
                <tbody>{rows.map((r) => (
                  <tr key={r._id}>
                    <td data-label="Comparison"><Link to={`/purchase/comparisons/${r._id}`}><b>{r.number}</b></Link><div className="twr-small">{r.title}</div>{r.source?.fileName && <div className="twr-small twr-muted">{r.source.fileName} · {r.source.sheetName}</div>}</td>
                    <td data-label="Sheet date">{r.sheetDate ? fmtDate(r.sheetDate) : "—"}</td>
                    <td data-label="Suppliers" className="num">{r.vendors}</td>
                    <td data-label="Lines" className="num">{r.lines}</td>
                    <td data-label="Lowest (L1)">{r.l1 ? <>{r.l1.name}<div className="twr-small twr-muted">{inr(r.l1.basic)} + GST</div></> : <span className="twr-muted">no one quoted every line</span>}</td>
                    <td data-label="Award">{r.award ? <>{r.award.name}<div className="twr-small twr-muted">{inr(r.award.basic)}{r.purchaseOrderNumber ? ` · ${r.purchaseOrderNumber}` : ""}</div></> : "—"}</td>
                    <td data-label="Status"><StatusPill value={STATUS_WORD[r.status]} tone={STATUS_TONE[r.status]} /></td>
                  </tr>
                ))}</tbody>
              </table>
            )}
      </Panel>
    </>
  );
}
