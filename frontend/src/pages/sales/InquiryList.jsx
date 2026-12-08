import { useRef } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, MessageSquareText, Plus } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, EmptyState, Skeleton, StatusPill, fmtDate, fmtMoney } from "../../components/primitives.jsx";
import { STATUS_TONE } from "./InquiryDetail.jsx";
import { APPROVAL_WORD, APPROVAL_TONE } from "../design/designWork.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";

/**
 * Sales › Order inquiries — requirements worked with Design before there is an order
 * (GET /api/sales/inquiries?tab=). A salesperson sees their own under "own records"; the list says
 * where each one is: with Design, with the customer, ready to convert, converted.
 */
export default function InquiryList() {
  const { can, user } = useAuth();
  const coordinator = (user?.roleCodes || []).some(r => ["ADMIN","MANAGEMENT","COORDINATOR","SALES_COORDINATOR","DESIGN_COORDINATOR"].includes(r));
  const [sp, setSp] = useSearchParams();
  const tab = sp.get("tab") || "OPEN";
  const q = sp.get("q") || "";
  const mine = sp.get("mine") === "1";
  const { data, meta, loading, error, reload } = useResource("/sales/inquiries", { tab, q: q || undefined, mine: mine ? "1" : undefined }, { live: ["OrderInquiry"] });
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const typing = useRef(null);
  const rows = data || [];
  return (
    <>
      <PageHeader eyebrow="Sales" title={<><MessageSquareText size={20} style={{ verticalAlign: -3 }} /> Order inquiries</>}
        subtitle="The customer's requirement taken to Design before there is an order: drawings, GTP, BOM and an approved price — then one click to the sales order."
        actions={<>{coordinator && <Link className="btn" to="/sales/inquiries/coordination">Coordination desk</Link>}{can("sales.create") && <Link className="btn btn--primary" to="/sales/inquiries/new"><Plus size={14} aria-hidden="true" /> New inquiry</Link>}</>} />
      <div className="o2c-toolbar">
        <input className="input" type="search" placeholder="Number, title or customer…" defaultValue={q} aria-label="Search inquiries"
          onChange={(e) => { clearTimeout(typing.current); const v = e.target.value.trim(); typing.current = setTimeout(() => set("q", v), 350); }} />
        <label className="inq-check"><input type="checkbox" checked={mine} onChange={(e) => set("mine", e.target.checked ? "1" : "")} /> Only mine</label>
      </div>
      <div className="twr-tabs" role="tablist" aria-label="Where the inquiries are">
        {(meta?.tabs || []).map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={`twr-tab${tab === t.key ? " is-on" : ""}`} onClick={() => set("tab", t.key === "OPEN" ? "" : t.key)}>{t.label}<b>{meta.counts?.[t.key] ?? 0}</b></button>
        ))}
      </div>
      {error && !rows.length ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The inquiries could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
        : loading && !data ? <Skeleton height={240} />
          : !rows.length ? <EmptyState title="No inquiries here" body={tab === "OPEN" ? "Start one with New inquiry: the customer's requirement, then send it to Design." : "Nothing in this list."} />
            : (
              <table className="twr-table inq-table">
                <thead><tr><th>Inquiry</th><th>Customer</th><th>Line</th><th>Status</th><th>Design</th><th className="num">Value</th><th>Needed by</th></tr></thead>
                <tbody>{rows.map((r) => (
                  <tr key={r._id}>
                    <td data-label="Inquiry"><Link to={`/sales/inquiries/${r._id}`}><b>{r.number}</b></Link><div className="twr-small">{r.title}</div>{r.priority !== "NORMAL" && <StatusPill value={r.priority.toLowerCase()} tone={r.priority === "URGENT" ? "alert" : "warn"} />}</td>
                    <td data-label="Customer">{r.customerName || "—"}<div className="twr-muted twr-small">{r.owner || ""}</div></td>
                    <td data-label="Line">{r.productLine || "—"}</td>
                    <td data-label="Status"><StatusPill value={r.statusLabel} tone={STATUS_TONE[r.status]} />{r.salesOrder && <div className="twr-small"><Link to={`/sales/orders/${r.salesOrder._id}`}>{r.salesOrder.number}</Link></div>}</td>
                    <td data-label="Design">{r.engineer || <span className="twr-muted">not assigned</span>}{r.rounds ? <div className="twr-small"><StatusPill value={APPROVAL_WORD[r.approvalStatus]} tone={APPROVAL_TONE[r.approvalStatus]} /></div> : null}{r.overdue && <div className="dw-late twr-small">overdue</div>}</td>
                    <td data-label="Value" className="num">{r.value != null ? fmtMoney(r.value) : <span className="twr-muted">{r.priced}/{r.lines} priced</span>}</td>
                    <td data-label="Needed by">{fmtDate(r.requiredBy)}</td>
                  </tr>
                ))}</tbody>
              </table>
            )}
    </>
  );
}
