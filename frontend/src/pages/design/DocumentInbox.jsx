import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowRight, CircleAlert, Search } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, EmptyState, Skeleton, StatusPill, fmtDateTime } from "../../components/primitives.jsx";
import { EXCHANGE_LABEL, EXCHANGE_TONE } from "../../components/DocumentExchange.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import "../../styles/exchange.css";

/**
 * A department's document exchange (/design/documents, /sales/documents):
 *   To answer  transmittals sent to this department still open (a document pending or on hold)
 *   Sent       what this department sent, with the other side's answers
 *   All        both
 * Opening a row goes to the inquiry or order, where the documents are answered
 * (GET /api/document-exchange/inbox — only records the person may open are listed).
 */
const SIDE = { SALES: "Sales", DESIGN: "Design" };
const TABS = [["pending", "To answer"], ["sent", "Sent"], ["all", "All"]];

export default function DocumentInbox({ side = "DESIGN" }) {
  const [sp, setSp] = useSearchParams();
  const state = TABS.some(([k]) => k === sp.get("state")) ? sp.get("state") : "pending";
  const q = sp.get("q") || "";
  const [typed, setTyped] = useState(q);
  const { data, meta, loading, error, reload } = useResource("/document-exchange/inbox", { side, state, q: q || undefined }, { live: ["DocumentTransmittal"] });
  const set = (patch) => { const n = new URLSearchParams(sp); Object.entries(patch).forEach(([k, v]) => (v ? n.set(k, v) : n.delete(k))); setSp(n, { replace: true }); };
  const other = side === "SALES" ? "Design" : "Sales";

  return (
    <>
      <PageHeader eyebrow={SIDE[side]} title="Document exchange"
        subtitle={`Documents between Sales and Design on inquiries and orders. ${other} answers each one Accepted, Not accepted or On hold; open the record to answer or send more.`} />
      <div className="dx-filter" role="tablist" aria-label="Which transmittals">
        {TABS.map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={state === k} className={`dx-filter__tab${state === k ? " is-on" : ""}`} onClick={() => set({ state: k === "pending" ? "" : k })}>
            {label}{k === "pending" && meta?.counts?.pending ? ` (${meta.counts.pending})` : ""}
          </button>
        ))}
        <form className="dx-search" role="search" onSubmit={(e) => { e.preventDefault(); set({ q: typed.trim() }); }}>
          <Search size={14} aria-hidden="true" />
          <input className="input" type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Inquiry or order number" aria-label="Search by inquiry or order number" />
        </form>
      </div>
      <Panel>
        {loading && !data ? <Skeleton height={240} />
          : error && !data ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The exchange could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
            : !data?.length ? <EmptyState title={state === "pending" ? `Nothing waiting on ${SIDE[side]}` : "Nothing here"} body={state === "pending" ? `Documents ${other} sends appear here until each one is answered.` : "Transmittals appear once documents are sent."} />
              : (
                <table className="twr-table">
                  <thead><tr><th>Record</th><th>Transmittal</th><th>From → to</th><th>Documents</th><th>Sent</th><th>Status</th><th aria-label="Open" /></tr></thead>
                  <tbody>{data.map((t) => (
                    <tr key={t._id}>
                      <td data-label="Record"><Link to={t.link} data-section="documents"><b>{t.entityNumber}</b></Link><div className="twr-small twr-muted">{t.entityType === "OrderInquiry" ? "Inquiry" : "Sales order"}</div></td>
                      <td data-label="Transmittal">{t.number}<div className="twr-small twr-muted">{t.purposeLabel}{t.round ? ` · round ${t.round}` : ""}</div></td>
                      <td data-label="From → to">{SIDE[t.from]} → {t.purpose === "CUSTOMER_APPROVAL" ? "customer" : SIDE[t.to]}</td>
                      <td data-label="Documents">
                        <div className="dx-counts">
                          {Object.entries(t.counts || {}).filter(([, n]) => n > 0).map(([s, n]) => <StatusPill key={s} value={`${n} ${EXCHANGE_LABEL[s].toLowerCase()}`} tone={EXCHANGE_TONE[s]} />)}
                        </div>
                        <div className="twr-small twr-muted">{t.items.slice(0, 3).map((i) => i.title).join(", ")}{t.items.length > 3 ? "…" : ""}</div>
                      </td>
                      <td data-label="Sent">{fmtDateTime(t.sentAt)}<div className="twr-small twr-muted">{t.sentByName}</div></td>
                      <td data-label="Status"><StatusPill value={t.status === "OPEN" ? "Open" : "Answered"} tone={t.status === "OPEN" ? "signal" : "neutral"} /></td>
                      <td data-label=""><Link className="btn btn--sm btn--ghost" to={t.link} data-section="documents" aria-label={`Open ${t.entityNumber}`}>Open <ArrowRight size={12} aria-hidden="true" /></Link></td>
                    </tr>
                  ))}</tbody>
                </table>
              )}
      </Panel>
    </>
  );
}
