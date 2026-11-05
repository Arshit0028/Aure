import { useRef } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, MessageSquareText } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, EmptyState, Skeleton, StatusPill, fmtDate } from "../../components/primitives.jsx";
import { STATUS_TONE } from "../sales/InquiryDetail.jsx";
import { APPROVAL_WORD, APPROVAL_TONE } from "./designWork.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";

/**
 * Design › Order inquiries — what Sales sent to Design before there is an order
 * (GET /api/design/inquiries?tab=). The Design Head sees every inquiry on their product lines and
 * assigns them; an engineer sees the ones assigned to them.
 */
export default function DesignInquiries() {
  const [sp, setSp] = useSearchParams();
  const tab = sp.get("tab") || "";
  const q = sp.get("q") || "";
  const { data, meta, loading, error, reload } = useResource("/design/inquiries", { tab: tab || undefined, q: q || undefined }, { live: ["OrderInquiry"] });
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const typing = useRef(null);
  const rows = data || [];
  const scope = meta?.scope;
  const total = Object.values(meta?.counts || {}).reduce((t, n) => t + n, 0);
  return (
    <>
      <PageHeader eyebrow="Design" title={<><MessageSquareText size={20} style={{ verticalAlign: -3 }} /> Order inquiries</>}
        subtitle="Pre-sales requirements from Sales: settle the product and BOM, have each line costed, and take the drawings / GTP to the customer through Sales until approved." />
      {scope && (
        <p className="inq-scope">{scope.head ? "Design Head view — every inquiry" : scope.assignedOnly ? "Your desk — the inquiries the Design Head assigned to you" : "Every inquiry"}{scope.lines ? ` on ${scope.lines.join(", ")}` : ""}.</p>
      )}
      <div className="o2c-toolbar">
        <input className="input" type="search" placeholder="Number, title or customer…" defaultValue={q} aria-label="Search inquiries"
          onChange={(e) => { clearTimeout(typing.current); const v = e.target.value.trim(); typing.current = setTimeout(() => set("q", v), 350); }} />
      </div>
      <div className="twr-tabs" role="tablist" aria-label="Design steps">
        <button type="button" role="tab" aria-selected={!tab} className={`twr-tab${!tab ? " is-on" : ""}`} onClick={() => set("tab", "")}>All<b>{total}</b></button>
        {(meta?.tabs || []).map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={`twr-tab${tab === t.key ? " is-on" : ""}`} onClick={() => set("tab", t.key)}>{t.label}<b>{meta.counts?.[t.key] ?? 0}</b></button>
        ))}
      </div>
      {error && !rows.length ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The inquiries could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
        : loading && !data ? <Skeleton height={240} />
          : !rows.length ? <EmptyState title="Nothing here" body={scope?.assignedOnly ? "No inquiry is assigned to you. The Design Head assigns them." : "No inquiry is with Design at this step."} />
            : (
              <div className="twr-cards">
                {rows.map((r) => (
                  <article key={r._id} className="twr-card">
                    <div className="twr-card__head">
                      <Link className="twr-card__title" to={`/design/inquiries/${r._id}`}>{r.number}</Link>
                      <StatusPill value={r.statusLabel} tone={STATUS_TONE[r.status]} />
                      {r.priority !== "NORMAL" && <StatusPill value={r.priority.toLowerCase()} tone={r.priority === "URGENT" ? "alert" : "warn"} />}
                      <span className="twr-muted twr-small">{r.customerName || "—"}{r.productLine ? ` · ${r.productLine}` : ""}{r.requiredBy ? ` · needed ${fmtDate(r.requiredBy)}` : ""}</span>
                    </div>
                    <div className="twr-small">{r.title}</div>
                    <div className="twr-small twr-muted">
                      {r.engineer ? <>Engineer: {r.engineer}{r.dueDate ? ` · due ${fmtDate(r.dueDate)}` : ""}</> : "Not assigned"}
                      {r.overdue && <span className="dw-late"> · overdue</span>}
                      {" · "}{r.priced}/{r.lines} line(s) priced
                    </div>
                    {r.rounds > 0 && <div className="twr-small"><StatusPill value={APPROVAL_WORD[r.approvalStatus]} tone={APPROVAL_TONE[r.approvalStatus]} /> <span className="twr-muted">{r.rounds} round(s)</span></div>}
                    <div className="twr-card__actions"><Link className="btn" to={`/design/inquiries/${r._id}`}>Open</Link></div>
                  </article>
                ))}
              </div>
            )}
    </>
  );
}
