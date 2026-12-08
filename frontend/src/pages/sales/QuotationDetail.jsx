import EmailComposer from "../../components/EmailComposer.jsx";
import { useState, useEffect } from "react";
import { Link, useParams, useNavigate, useLocation } from "react-router-dom";
import { quotationsApi } from "../../api/salesApi.js";
import RevisionTrail from "../../components/sales/RevisionTrail.jsx";
import AnnexureManager from "../../components/sales/AnnexureManager.jsx";
import QuotationAnnexures from "../../components/QuotationAnnexures.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import QuotationPayments from "../../components/sales/QuotationPayments.jsx";
import PlaceOrderDialog from "../../components/sales/PlaceOrderDialog.jsx";
import PdfPagesDialog from "../../components/sales/PdfPagesDialog.jsx";
import {
  StatusChip,
  LockBadge,
  Can,
  useCan,
  money,
  day,
  dayTime,
  ago,
  Skeleton,
  ErrorNote,
  ReasonDialog,
} from "../../components/sales/primitives.jsx";

/**
 * Quotation detail.
 *
 * The action bar is driven by document state as much as by permission, because offering a
 * button the server will refuse is how people stop trusting a screen. A locked revision
 * offers "revise", never "edit"; an accepted one offers "create order".
 *
 * "Is this the current revision?" is DERIVED from the revisions list, not read from the
 * stored isLatestRevision flag. The flag is a denormalisation and can drift — if a revise
 * writes the child but not the parent, the parent still claims to be current and the screen
 * offers Accept on a document the server will reject with a 409. The revisions array is the
 * evidence; the flag is only a hint.
 *
 * There is no approval panel. Sales owns this document — what protects it is that a revision
 * freezes the moment it is sent or accepted, and that every later change is recorded as a new
 * version with an account of exactly what moved.
 */

/**
 * Pulls the server's sentence out of whatever shape the HTTP client hands back.
 *
 * axios buries it under response.data; some wrappers unwrap a level; a raw fetch error has
 * only .message, which for a 409 reads "Request failed with status code 409" and tells the
 * user nothing. The sales API always answers { success:false, error:{ message } } on failure,
 * so that is what we dig for first.
 */
function describe(error) {
  return (
    error?.response?.data?.error?.message ||
    error?.response?.data?.message ||
    error?.data?.error?.message ||
    error?.body?.error?.message ||
    error?.error?.message ||
    error?.message ||
    "That did not work."
  );
}

export default function QuotationDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const can = useCan();

  const [state, setState] = useState({ loading: true });
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(null);

  const load = async () => {
    try {
      const res = await quotationsApi.get(id);
      setState({ loading: false, ...res.data });
    } catch (error) {
      setState({ loading: false, error });
    }
  };

  useEffect(() => {
    load();
  }, [id]);

  useEffect(() => {
    if (location.state?.flash) {
      setFlash(location.state.flash);
      navigate(location.pathname, { replace: true, state: {} });
    }
    /* Another screen (the lead, the PI) sent the person here to place an order. */
    if (location.state?.placeOrder) {
      setDialog({ type: "order" });
      navigate(location.pathname, { replace: true, state: {} });
    }
  }, [location.state, location.pathname, navigate]);

  if (state.loading)
    return (
      <div className="page">
        <Skeleton rows={8} />
      </div>
    );
  if (state.error)
    return (
      <div className="page">
        <ErrorNote error={state.error} onRetry={load} />
      </div>
    );

  const {
    quotation: q,
    revisions = [],
    emails = [],
    responses = [],
    annexures,
    editable,
    ordering,
    delivery,
  } = state;

  /**
   * Every mutation goes through here.
   *
   * The busy guard is not cosmetic: a double-fired submit used to send two requests, and on
   * punch-order that means two sales orders. One in-flight action at a time, always.
   *
   * On failure the document is reloaded before the message is shown. A 409 nearly always
   * means the screen is looking at a stale copy, so re-reading it makes the banner that
   * explains the refusal appear alongside the refusal itself.
   */
  const act = async (fn, message) => {
    if (busy) return;
    setBusy(true);
    setFlash(null);
    try {
      await fn();
      setDialog(null);
      await load();
      if (message) setFlash({ tone: "good", message });
    } catch (error) {
      await load();
      setFlash({ tone: "bad", message: describe(error) });
    } finally {
      setBusy(false);
    }
  };

  /* ------------------------------ Derived state ----------------------------- */

  /*
   * A newer revision found in the trail beats the stored flag. Cancelled revisions do not
   * count — a revision that was raised and then abandoned must not strand its parent.
   */
  const myRev = q.revisionNo ?? 0;
  const newerRevision = revisions.find(
    (r) =>
      (r.revisionNo ?? 0) > myRev &&
      r.status !== "CANCELLED" &&
      String(r._id) !== String(q._id),
  );
  const isCurrentRevision = Boolean(q.isLatestRevision) && !newerRevision;
  const currentRevisionId = q.supersededBy || newerRevision?._id;

  /* An order that was cancelled no longer holds the quotation: it can be punched again or revised
     (the server frees it on the first such action). */
  const liveOrder = q.salesOrder && q.salesOrder.status !== "CANCELLED" ? q.salesOrder : null;
  const dead = q.status === "CANCELLED" || (q.status === "CONVERTED" && Boolean(liveOrder));
  /* Part orders (services/quotationOrders.js): quoted / ordered / balance per line. A quotation
     with a balance stays open for further orders; fully ordered or closed, it is done. */
  const pos = ordering || { state: "NONE", open: true, anyOrdered: false, lines: [], orders: [] };
  const partly = pos.state === "PARTIAL";

  const canEdit = editable && !newerRevision && can("sales.quotation.edit");
  const canSend = isCurrentRevision && !dead && can("sales.quotation.send");
  const canRevise =
    isCurrentRevision &&
    !liveOrder &&
    !dead &&
    can("sales.quotation.revise");
  const canRespond =
    isCurrentRevision &&
    q.customerDecision === "PENDING" &&
    !dead &&
    can("sales.quotation.accept");
  /* Placing the order accepts a quotation not accepted yet — that is the step that locks it. */
  const canPunch =
    pos.open &&
    q.status !== "CANCELLED" &&
    can("sales.order.punch") &&
    (q.customerDecision === "ACCEPTED" ||
      (q.customerDecision === "PENDING" && isCurrentRevision && can("sales.quotation.accept")));
  /* Proforma invoice (PI) for the advance: one per revision. It neither accepts nor locks the
     quotation — it can still be edited or revised until the order is placed. */
  const hasPi = Boolean(q.proformaInvoice);
  const canCreatePi =
    !hasPi &&
    isCurrentRevision &&
    !["CANCELLED", "REJECTED"].includes(q.status) &&
    q.customerDecision !== "REJECTED" &&
    !pos.anyOrdered &&
    can("sales.proforma.create");
  const orderLabel = pos.anyOrdered ? "Order the balance" : "Create order";
  const expired =
    q.validUntil &&
    new Date(q.validUntil) < new Date() &&
    q.customerDecision === "PENDING";

  return (
    <div className="page s-quote">
      <header className="s-quote__head">
        <div>
          <div className="s-lead360__crumb">
            {q.lead && (
              <>
                <Link to={`/sales/leads/${q.lead._id}`}>
                  {q.lead.companyName || q.lead.number}
                </Link>{" "}
                <span>/</span>{" "}
              </>
            )}
            <Link to="/sales/quotations">Quotations</Link>
          </div>
          <h1>
            <span className="mono">{q.number}</span>
            {q.revisionNo > 0 && (
              <span className="s-quote__rev">Rev-{q.revisionNo}</span>
            )}
          </h1>
          <div className="s-lead360__sub">
            <StatusChip status={q.status} />
            {q.customerDecision !== "PENDING" && (
              <StatusChip status={q.customerDecision} />
            )}
            {partly ? <span className="s-chip s-chip--info s-chip--sm">balance open</span> : <LockBadge quotation={q} />}
            <span>{q.customer?.name}</span>
            <span>· {day(q.date || q.createdAt)}</span>
            {q.owner?.name && <span>· {q.owner.name}</span>}
          </div>
        </div>

        <div className="s-quote__total">
          <div className="s-quote__amount num">
            {money(q.grandTotal, q.currency)}
          </div>
          <div className="s-muted">{q.amountInWords}</div>
        </div>
      </header>

      {q.inquirySource && <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}><div><strong>Quotation from order inquiry</strong><p>Current costing and approved design are verified before conversion. This quotation creates one full Sales Order.</p><Link to={`/sales/inquiries/${q.inquirySource?._id || q.inquirySource}`}>Open source inquiry</Link></div></div>}
      {flash && (
        <div className={`s-flash s-flash--${flash.tone}`}>{flash.message}</div>
      )}

      {!isCurrentRevision && (
        <div className="s-nudge s-nudge--warn">
          <div>
            <strong>This revision has been superseded</strong>
            <p>
              It is kept exactly as the customer received it. Accept, send and
              revise all belong to the current revision — work there instead.
            </p>
          </div>
          {currentRevisionId && (
            <Link
              className="btn btn--sm btn--primary"
              to={`/sales/quotations/${currentRevisionId}`}
            >
              Go to current revision
            </Link>
          )}
        </div>
      )}

      {q.customerDecision === "ACCEPTED" && !pos.anyOrdered && (
        <div className="s-nudge s-nudge--good">
          <div>
            <strong>The customer accepted this revision</strong>
            <p>
              Create the order for all of it, or for the part the customer is ordering now —
              anything left stays open on the quotation for a later order.
              {q.salesOrder && !liveOrder && ` Order ${q.salesOrder.number} was cancelled — a new order can be punched; money received against this quotation carries to it.`}
            </p>
          </div>
          {canPunch && (
            <button className="btn btn--sm btn--success" disabled={busy} onClick={() => setDialog({ type: "order" })}>
              Create order
            </button>
          )}
        </div>
      )}

      {partly && (
        <div className="s-nudge s-nudge--info">
          <div>
            <strong>Partly ordered — {pos.orderedUnits} of {pos.quotedUnits} units on {pos.orders.map((o) => o.number).join(", ")}</strong>
            <p>
              The balance ({pos.balanceUnits} unit{pos.balanceUnits === 1 ? "" : "s"}, {money(pos.balanceValue, q.currency)} before GST) stays open:
              order it when the customer confirms, or close the balance if they will not.
            </p>
          </div>
          <div className="s-nudge__actions">
            {canPunch && <button className="btn btn--sm btn--success" disabled={busy} onClick={() => setDialog({ type: "order" })}>Order the balance</button>}
            {can("sales.order.punch") && <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => setDialog({ type: "close-balance" })}>Close balance</button>}
          </div>
        </div>
      )}

      {(pos.state === "FULL" || pos.state === "CLOSED") && (
        <div className="s-nudge s-nudge--info">
          <div>
            <strong>
              {pos.state === "FULL"
                ? `Fully ordered${pos.orders.length > 1 ? ` on ${pos.orders.length} orders` : ""} — closed for orders`
                : "Balance closed — no more orders from this quotation"}
            </strong>
            <p>
              {pos.state === "CLOSED" && pos.balanceClosed
                ? `${pos.balanceClosed.byName || "Sales"} closed the balance on ${day(pos.balanceClosed.at)}: ${pos.balanceClosed.reason}. `
                : ""}
              {pos.orders.map((o) => o.number).join(", ")}
              {liveOrder?.handoffStatus && pos.orders.length === 1 && ` · handoff ${String(liveOrder.handoffStatus).toLowerCase().replace(/_/g, " ")}`}
              {liveOrder?.dispatchStatus && pos.orders.length === 1 && ` · dispatch ${String(liveOrder.dispatchStatus).toLowerCase().replace(/_/g, " ")}`}
            </p>
          </div>
          <div className="s-nudge__actions">
            {pos.state === "CLOSED" && can("sales.order.punch") && (
              <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => act(() => quotationsApi.reopenBalance(id), "The balance is open again.")}>Open the balance again</button>
            )}
            {pos.orders.length === 1 && (
              <Link className="btn btn--sm btn--primary" to={`/sales/orders/${pos.orders[0]._id}`}>Open the order</Link>
            )}
          </div>
        </div>
      )}

      {expired && isCurrentRevision && (
        <div className="s-nudge s-nudge--warn">
          <div>
            <strong>This quotation expired on {day(q.validUntil)}</strong>
            <p>
              The customer can no longer accept it from the emailed link. Raise
              a revision with fresh validity.
            </p>
          </div>
        </div>
      )}

      {q.isLocked && !dead && !pos.anyOrdered && (
        <div className="s-nudge s-nudge--info">
          <div>
            <strong>
              {q.lockReason === "ACCEPTED"
                ? "Locked because the customer accepted it"
                : "Locked because it was emailed to the customer"}
            </strong>
            <p>
              {q.lockReason === "ACCEPTED"
                ? "Someone agreed to exactly these figures. Nothing here can change; any change becomes a new revision."
                : "The customer holds a copy of exactly these figures, so nothing here can change. Any change becomes a new revision."}
            </p>
          </div>
        </div>
      )}

      {/* ------------------------------ Action bar ------------------------------ */}
      <div className="s-actionbar">
        {canEdit && (
          <button
            className="btn btn--ghost"
            onClick={() => navigate(`/sales/quotations/${id}/edit`)}
          >
            Edit
          </button>
        )}

        {canSend && (
          <button
            className="btn btn--primary"
            onClick={() => setDialog({ type: "send" })}
          >
            {q.sentAt ? "Resend to customer" : "Email to customer"}
          </button>
        )}

        {canRespond && (
          <button
            className="btn btn--success"
            onClick={() => setDialog({ type: "respond" })}
          >
            Accept quotation
          </button>
        )}

        {canPunch && (
          <button
            className="btn btn--success"
            disabled={busy}
            onClick={() => setDialog({ type: "order" })}
          >
            {orderLabel}
          </button>
        )}

        {canCreatePi && (
          <button
            className="btn btn--primary"
            onClick={() => setDialog({ type: "pi" })}
          >
            Create PI
          </button>
        )}
        {hasPi && (
          <Link
            className="btn btn--ghost"
            to={`/sales/proforma/${q.proformaInvoice._id || q.proformaInvoice}`}
          >
            Open PI
          </Link>
        )}

        {canRevise && (
          <button
            className="btn btn--ghost"
            onClick={() => setDialog({ type: "revise" })}
          >
            Create revision
          </button>
        )}

        <Can any="sales.quotation.duplicate">
          <button
            className="btn btn--ghost"
            onClick={() => setDialog({ type: "duplicate" })}
          >
            Duplicate
          </button>
        </Can>

        <a
          className="btn btn--ghost"
          href={quotationsApi.pdfUrl(id)}
          target="_blank"
          rel="noreferrer"
        >
          {q.isLocked && q.pdfFile ? "View original PDF" : "View PDF"}
        </a>
        {q.isLocked && <a className="btn btn--ghost" href={`${quotationsApi.pdfUrl(id)}?layout=current`} target="_blank" rel="noreferrer" title="Render with today’s letterhead without replacing the archived issued PDF">View current layout</a>}
        {/* Round 100: choose the pages — the commercial offer is always included. */}
        <button type="button" className="btn btn--ghost" onClick={() => setDialog({ type: "download" })}>
          Download
        </button>

        <Can any="sales.quotation.cancel">
          {!dead && !liveOrder && (
            <button
              className="btn btn--ghost s-actionbar__end"
              onClick={() => setDialog({ type: "cancel" })}
            >
              Cancel
            </button>
          )}
        </Can>
      </div>

      {/* Money is recorded here, against what the customer accepted; the order and its invoices inherit it. */}
      {q.customerDecision === "ACCEPTED" && <QuotationPayments quotationId={id} />}

      <div className="s-quote__grid">
        <div>
          <section className="card">
            <div className="card__head">
              <h2>Line items</h2>
            </div>
            <div className="card__body card__body--flush">
              <table className="s-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Item</th>
                    <th>HSN</th>
                    <th className="right">Qty</th>
                    <th className="right">Rate</th>
                    <th className="right">Disc.</th>
                    <th className="right">Tax</th>
                    <th className="right">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {(q.lines || []).map((line, i) => (
                    <tr key={line._id || i}>
                      <td className="s-muted">{i + 1}</td>
                      <td>
                        <ItemCell name={line.item?.name || line.description} sku={line.item?.sku} />
                        {line.voltageRatio && <div className="s-muted">Voltage ratio {line.voltageRatio}</div>}
                        {line.remarks && (
                          <div className="s-muted">{line.remarks}</div>
                        )}
                      </td>
                      <td className="mono s-muted">
                        {line.hsnCode || line.item?.hsnSac || "—"}
                      </td>
                      <td className="right num">
                        {line.quantity} {line.uom?.code || ""}
                        {/* Part orders: how much of this line is ordered and what is still open. */}
                        {pos.anyOrdered && (() => {
                          const p = pos.lines.find((x) => String(x._id) === String(line._id));
                          if (!p) return null;
                          return (
                            <div className="s-qtyline">
                              {p.balance > 0
                                ? <>{p.ordered ? <span>{p.ordered} ordered</span> : null}<strong>{p.balance} open</strong></>
                                : <span className="s-chip s-chip--good s-chip--sm">ordered</span>}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="right num">
                        {money(line.rate, q.currency)}
                        {/* An HT / LT line: what its cost sheet calculates, beside the rate quoted. */}
                        {line.panel?.calculatedRate != null && (
                          <div className="s-muted" title="Calculated by the panel cost sheet (the costing workbook's formulas)">
                            sheet {money(line.panel.calculatedRate, q.currency)}
                            {line.panel.rateSource === "OVERRIDE" && line.panel.deviationPct != null ? ` · ${line.panel.deviationPct > 0 ? "+" : ""}${line.panel.deviationPct}%` : ""}
                          </div>
                        )}
                      </td>
                      <td className="right num">
                        {line.discountAmount
                          ? money(line.discountAmount, q.currency)
                          : "—"}
                      </td>
                      <td className="right num">
                        {line.taxAmount
                          ? money(line.taxAmount, q.currency)
                          : "—"}
                        {line.taxRate ? (
                          <div className="s-muted">{line.taxRate}%</div>
                        ) : null}
                      </td>
                      <td className="right num">
                        {money(line.lineTotal, q.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <dl className="s-totals">
                <dt>Subtotal</dt>
                <dd className="num">{money(q.subTotal, q.currency)}</dd>
                {q.discountTotal > 0 && (
                  <>
                    <dt>Discount</dt>
                    <dd className="num">
                      − {money(q.discountTotal, q.currency)}
                    </dd>
                  </>
                )}
                <dt>Taxable value</dt>
                <dd className="num">{money(q.taxableValue, q.currency)}</dd>
                {q.cgstTotal > 0 && (
                  <>
                    <dt>CGST</dt>
                    <dd className="num">{money(q.cgstTotal, q.currency)}</dd>
                  </>
                )}
                {q.sgstTotal > 0 && (
                  <>
                    <dt>SGST</dt>
                    <dd className="num">{money(q.sgstTotal, q.currency)}</dd>
                  </>
                )}
                {q.igstTotal > 0 && (
                  <>
                    <dt>IGST</dt>
                    <dd className="num">{money(q.igstTotal, q.currency)}</dd>
                  </>
                )}
                {q.freightCharges > 0 && (
                  <>
                    <dt>Freight</dt>
                    <dd className="num">
                      {money(q.freightCharges, q.currency)}
                    </dd>
                  </>
                )}
                {q.packingCharges > 0 && (
                  <>
                    <dt>Packing</dt>
                    <dd className="num">
                      {money(q.packingCharges, q.currency)}
                    </dd>
                  </>
                )}
                {q.roundOff !== 0 && (
                  <>
                    <dt>Round off</dt>
                    <dd className="num">{money(q.roundOff, q.currency)}</dd>
                  </>
                )}
                <dt className="s-totals__grand">Grand total</dt>
                <dd className="num s-totals__grand">
                  {money(q.grandTotal, q.currency)}
                </dd>
              </dl>
            </div>
          </section>

          {pos.anyOrdered && (
            <section className="card">
              <div className="card__head">
                <h2>Orders from this quotation<span className="s-section__count">{pos.orders.length}</span></h2>
                <span className="s-muted" style={{ fontSize: 12.5 }}>{pos.orderedUnits} of {pos.quotedUnits} units ordered</span>
              </div>
              <div className="card__body">
                <div className="s-bar" aria-hidden="true"><i style={{ width: `${pos.quotedUnits ? Math.min(100, (pos.orderedUnits / pos.quotedUnits) * 100) : 0}%` }} /></div>
                <ul className="s-ordered" style={{ listStyle: "none", padding: 0, margin: "12px 0 0" }}>
                  {pos.orders.map((o, i) => (
                    <li key={o._id} className="s-ordered__row">
                      <span>
                        <span className="s-muted">Part {i + 1} · </span>
                        <Link className="mono" to={`/sales/orders/${o._id}`}>{o.number}</Link>
                        <span className="s-muted"> · {day(o.date)}{o.confirmed ? " · confirmed" : " · draft"}</span>
                      </span>
                      <span className="s-muted">
                        {o.wholeQuotation
                          ? "the whole quotation"
                          : o.lines.map((l) => {
                              const p = pos.lines.find((x) => String(x._id) === String(l.quotationLine));
                              return `${p?.name || "line"} × ${l.quantity}`;
                            }).join(" · ")}
                        <span className="num"> · {money(o.grandTotal, q.currency)}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          )}

          <section className="card">
            <div className="card__head">
              <h2>
                Annexures
                <span className="s-section__count">
                  {annexures?.annexures?.length || 0}
                </span>
              </h2>
            </div>
            <div className="card__body">
              <AnnexureManager
                quotation={q}
                annexures={annexures}
                locked={q.isLocked || !isCurrentRevision}
                canEdit={can("sales.annexure.edit")}
                onChange={load}
              />
            </div>
          </section>

          {(q.terms?.length > 0 || q.paymentTerms) && (
            <section className="card">
              <div className="card__head">
                <h2>Terms</h2>
                {q.termsTemplateCode && <span className="s-muted" style={{ fontSize: 12.5 }}>from {q.termsTemplateCode} v{q.termsTemplateVersion || 1}</span>}
              </div>
              <div className="card__body">
                {(q.termsDeviations || []).length > 0 && (
                  <div className="s-nudge s-nudge--warn" role="note" style={{ marginBottom: 10 }}>
                    <div>
                      <strong>{q.termsDeviations.length} difference{q.termsDeviations.length > 1 ? "s" : ""} from the approved terms</strong>
                      <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                        {q.termsDeviations.map((d, i) => (
                          <li key={i}>
                            {{ VALUE: "Value", HEADLINE: "Headline term reworded", CLAUSE_EDITED: "Clause reworded", CLAUSE_ADDED: "Special clause added", CLAUSE_REMOVED: "Optional clause left out" }[d.kind] || d.kind}: {d.label}
                            {d.kind === "VALUE" ? ` — standard ${d.standard}, offered ${d.offered}` : ""}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}
                {q.paymentTerms && (
                  <p>
                    <strong>Payment.</strong> {q.paymentTerms}
                  </p>
                )}
                {q.deliveryTerms && (
                  <p>
                    <strong>Delivery.</strong> {q.deliveryTerms}
                  </p>
                )}
                {q.warrantyTerms && (
                  <p>
                    <strong>Warranty.</strong> {q.warrantyTerms}
                  </p>
                )}
                <ol className="s-terms">
                  {(q.terms || []).map((t, i) => (
                    <li key={i}>
                      <strong>{t.heading}.</strong> {t.body}
                    </li>
                  ))}
                </ol>
              </div>
            </section>
          )}
        </div>

        <div className="s-quote__rail">
          <section className="card">
            <div className="card__head">
              <h2>
                Revisions
                <span className="s-section__count">{revisions.length}</span>
              </h2>
            </div>
            <div className="card__body">
              <RevisionTrail
                revisions={revisions}
                currentId={q._id}
                canRevise={canRevise}
                onRevise={() => setDialog({ type: "revise" })}
              />
            </div>
          </section>

          <section className="card">
            <div className="card__head">
              <h2>Customer response</h2>
            </div>
            <div className="card__body">
              {responses.length === 0 ? (
                <p className="s-muted">
                  {q.sentAt
                    ? "Sent — no response yet."
                    : "Not sent to the customer yet."}
                </p>
              ) : (
                responses.map((r) => (
                  <div key={r._id} className="s-response">
                    <div className="s-response__head">
                      <StatusChip status={r.action} size="sm" />
                      <span className="s-muted">
                        {r.channel === "PORTAL"
                          ? "via the emailed link"
                          : `recorded by ${r.recordedBy?.name || "staff"}`}
                      </span>
                    </div>
                    <div className="s-muted">
                      {dayTime(r.respondedAt || r.createdAt)} · against Rev-
                      {r.revisionNo}
                    </div>
                    {r.comments && <p>“{r.comments}”</p>}
                    {r.rejectionReason && (
                      <p className="s-muted">
                        Reason:{" "}
                        {r.rejectionReason.toLowerCase().replace(/_/g, " ")}
                      </p>
                    )}
                    {r.poNumber && <p className="mono">PO {r.poNumber}</p>}
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="card">
            <div className="card__head">
              <h2>
                Emails<span className="s-section__count">{emails.length}</span>
              </h2>
            </div>
            <div className="card__body">
              {emails.length === 0 ? (
                <p className="s-muted">Nothing sent yet.</p>
              ) : (
                <ul className="s-emails">
                  {emails.map((e) => (
                    <li key={e._id}>
                      <div className="s-emails__head">
                        <span>{e.subject}</span>
                        <StatusChip status={e.status} size="sm" />
                      </div>
                      <div className="s-muted">
                        to {e.to?.join(", ")} ·{" "}
                        {dayTime(e.sentAt || e.createdAt)}
                      </div>
                      <div className="s-emails__track">
                        {e.openCount > 0 ? (
                          <span className="s-chip s-chip--good s-chip--sm">
                            opened {e.openCount}× · first {ago(e.firstOpenedAt)}
                          </span>
                        ) : (
                          <span className="s-chip s-chip--neutral s-chip--sm">
                            not opened
                          </span>
                        )}
                        {e.clickCount > 0 && (
                          <span className="s-chip s-chip--info s-chip--sm">
                            {e.clickCount} click(s)
                          </span>
                        )}
                      </div>
                      {e.error && <div className="s-error">{e.error}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {q.lead && (
            <section className="card">
              <div className="card__head">
                <h2>Origin</h2>
              </div>
              <div className="card__body">
                <p>
                  Belongs to lead{" "}
                  <Link to={`/sales/leads/${q.lead._id}`} className="mono">
                    {q.lead.number}
                  </Link>
                  {q.lead.companyName ? ` — ${q.lead.companyName}` : ""}.
                </p>
                <Link
                  className="btn btn--ghost btn--sm"
                  to={`/sales/leads/${q.lead._id}`}
                >
                  Open the 360 view
                </Link>
              </div>
            </section>
          )}
        </div>
      </div>

      {/* -------------------------------- Dialogs -------------------------------- */}

      <ReasonDialog
        open={dialog?.type === "revise"}
        title="Create the next revision"
        label="Why is this being revised?"
        placeholder="Customer asked for 5% off the machining lines…"
        confirmLabel="Create revision"
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(reason) =>
          act(async () => {
            const res = await quotationsApi.revise(id, {
              reason,
              requestedBy: "INTERNAL",
            });
            navigate(`/sales/quotations/${res.data._id}/edit`);
          })
        }
      >
        <p className="s-muted">
          {q.number} stays exactly as it is. A new revision carries its lines
          forward, and the history records precisely what you change.
        </p>
      </ReasonDialog>

      <ReasonDialog
        open={dialog?.type === "duplicate"}
        title="Duplicate this quotation"
        label="What is this one for?"
        placeholder="Second machine, same customer"
        confirmLabel="Duplicate"
        required={false}
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(notes) =>
          act(async () => {
            const res = await quotationsApi.duplicate(id, {
              internalNotes: notes,
            });
            navigate(`/sales/quotations/${res.data._id}/edit`);
          })
        }
      >
        <p className="s-muted">
          A separate quotation on the same lead, with its own number, revisions
          and acceptance — not another revision of this one.
        </p>
      </ReasonDialog>

      <ReasonDialog
        open={dialog?.type === "cancel"}
        title={`Cancel ${q.number}`}
        label="Reason"
        confirmLabel="Cancel quotation"
        tone="danger"
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(reason) =>
          act(() => quotationsApi.cancel(id, reason), "Cancelled.")
        }
      />

      <PdfPagesDialog open={dialog?.type === "download"} quotation={q} onClose={() => setDialog(null)} />

      {dialog?.type === "send" && (
        <SendDialog
          quotation={q}
          annexures={annexures}
          busy={busy}
          onClose={() => setDialog(null)}
          onSend={(body) =>
            act(() => quotationsApi.send(id, body), "Sent to the customer.")
          }
        />
      )}

      {dialog?.type === "pi" && (
        <CreatePiDialog
          quotation={q}
          busy={busy}
          onClose={() => setDialog(null)}
          onSubmit={(form) =>
            act(async () => {
              /* A PI does not accept or lock the quotation: that happens when the order is placed. */
              const res = await quotationsApi.toProforma(id, { advancePercent: form.advancePercent });
              const piId = res?.meta?.proformaInvoice || res?.data?._id;
              if (piId) navigate(`/sales/proforma/${piId}`, { state: { flash: { tone: "good", message: "Proforma invoice created. Email it to the customer; record their payments on it." } } });
            })
          }
        />
      )}
      {dialog?.type === "order" && (
        <PlaceOrderDialog
          quotation={q}
          ordering={pos}
          delivery={delivery}
          onClose={() => setDialog(null)}
          onPlaced={(res) => {
            const held = res.meta?.heldBack || [];
            const after = res.meta?.ordering;
            const left = after && after.state === "PARTIAL" ? ` ${after.balanceUnits} unit(s) stay open on ${q.number}.` : "";
            navigate(`/sales/orders/${res.data._id}`, {
              state: {
                flash: res.meta?.confirmed
                  ? { tone: "good", message: `${res.data.number} placed from ${q.number} and confirmed.${left}` }
                  : { tone: res.meta?.created === false ? "good" : "warn", message: `${res.data.number} placed from ${q.number}${held.length ? ` and saved as a draft — ${held[0].message}` : " as a draft."}${left}` },
              },
            });
          }}
        />
      )}
      <ReasonDialog
        open={dialog?.type === "close-balance"}
        title={`Close the balance of ${q.number}`}
        label="Why will the rest not be ordered?"
        confirmLabel="Close balance"
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(reason) => act(() => quotationsApi.closeBalance(id, reason), `${q.number} is closed for orders.`)}
      />
      {dialog?.type === "respond" && (
        <RespondDialog
          quotation={q}
          busy={busy}
          onClose={() => setDialog(null)}
          onSubmit={(body) =>
            act(() => quotationsApi.respond(id, body), "Acceptance recorded.")
          }
        />
      )}
      <QuotationAnnexures />
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Send
 * ------------------------------------------------------------------ */

function SendDialog({ quotation, annexures, busy, onClose, onSend }) {
  /* The shared composer: To / Cc / Bcc chips, sender preview, archive copy, e-mail verification. */
  const [includeSeparateFiles, setIncludeSeparateFiles] = useState(true);
  return (
    <EmailComposer
      title={`Email ${quotation.number} to the customer`}
      initial={{
        to: [quotation.customer?.email].filter(Boolean),
        subject: `Quotation ${quotation.number}${quotation.revisionNo ? ` — Revision ${quotation.revisionNo}` : ""}`,
      }}
      attachments={[`${quotation.number}.pdf`, ...(includeSeparateFiles ? (annexures || []).map((a) => a.filename || a.name).filter(Boolean) : [])]}
      extra={(annexures || []).length > 0 ? (
        <label className="ml-attach"><input type="checkbox" checked={includeSeparateFiles} onChange={(e) => setIncludeSeparateFiles(e.target.checked)} /> Also attach the annexures as separate files</label>
      ) : null}
      busy={busy}
      onClose={onClose}
      onSend={({ to, cc, bcc, subject, body }) => onSend({ to, cc, bcc, subject, body: body || undefined, includeSeparateFiles })}
    />
  );
}

/* ------------------------------------------------------------------ *
 * Record acceptance
 *
 * Acceptance is an internal act by an authenticated Sales user or administrator. The
 * customer does not accept through the emailed link — they reply, call, or send a PO, and
 * someone here records it. That is why there is one outcome and no reject branch: rejection
 * and revision requests are handled elsewhere in the lead, not on this document.
 * ------------------------------------------------------------------ */

/** Proforma invoice for the advance. It copies the quotation and the lead's delivery address; it does not lock the quotation. */
function CreatePiDialog({ quotation, busy, onClose, onSubmit }) {
  const [form, setForm] = useState({ advancePercent: "" });
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const pct = form.advancePercent === "" ? null : Number(form.advancePercent);
  const bad = pct != null && (!(pct >= 0) || pct > 100);
  const advance = pct ? Math.round(Number(quotation.grandTotal || 0) * pct) / 100 : 0;
  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal s-modal--wide" role="dialog" aria-modal="true" aria-labelledby="pi-title" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title" id="pi-title">Create proforma invoice for {quotation.number}</h3>
        <p className="s-muted">
          The PI copies this quotation ({money(quotation.grandTotal, quotation.currency)}) and the lead's delivery address,
          and asks for the advance. Check or change the delivery address on the PI, then email it; every payment the customer
          makes is recorded on the PI and carried to the order and the final invoice.
        </p>
        <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
          <div>
            <strong>The quotation stays open</strong>
            <p>Creating a PI does not lock {quotation.number}{quotation.isLocked ? "" : " — you can still edit or revise it"}. It is locked when the order is placed.</p>
          </div>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); if (!busy && !bad) onSubmit({ ...form, advancePercent: pct ?? undefined }); }}>
          <div className="s-pay__form">
            <label className="s-field"><span>Advance %</span>
              <input inputMode="decimal" value={form.advancePercent} onChange={set("advancePercent")} placeholder="company default" aria-invalid={bad || undefined} autoFocus />
              <small className={bad ? "s-pay__bad" : "s-muted"}>{bad ? "Between 0 and 100." : advance ? `Advance asked: ${money(advance, quotation.currency)}` : "Blank uses the company default."}</small>
            </label>
          </div>
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={busy || bad}>{busy ? "Creating…" : "Create PI"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function RespondDialog({ quotation, busy, onClose, onSubmit }) {
  const [form, setForm] = useState({ channel: "PHONE", autoProforma: false });
  const set = (key) => (e) =>
    setForm((f) => ({
      ...f,
      [key]: e.target.type === "checkbox" ? e.target.checked : e.target.value,
    }));

  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div
        className="s-modal s-modal--wide"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="s-modal__title">Accept {quotation.number}</h3>
        <p className="s-muted">
          Record how the customer confirmed the order, with any supporting
          reference. This is logged against you as the authenticated Sales or
          Admin user.
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (busy) return;
            onSubmit({
              action: "ACCEPTED",
              revisionNo: quotation.revisionNo ?? 0,
              ...form,
            });
          }}
        >
          <label className="s-field">
            <span>How did the customer confirm?</span>
            <select value={form.channel} onChange={set("channel")}>
              <option value="PHONE">Phone call</option>
              <option value="EMAIL_REPLY">Email reply</option>
              <option value="INTERNAL">Meeting or in person</option>
            </select>
          </label>

          <label className="s-field">
            <span>Acceptance note</span>
            <textarea
              rows={3}
              value={form.comments || ""}
              onChange={set("comments")}
              placeholder="Record the customer's confirmation, reference, or relevant note."
            />
          </label>

          <div className="s-field__row">
            <label className="s-field">
              <span>Their PO number</span>
              <input
                value={form.poNumber || ""}
                onChange={set("poNumber")}
                placeholder="Optional"
              />
            </label>
            <label className="s-field">
              <span>PO date</span>
              <input
                type="date"
                value={form.poDate || ""}
                onChange={set("poDate")}
              />
            </label>
          </div>

          <label className="s-check">
            <input
              type="checkbox"
              checked={form.autoProforma}
              onChange={set("autoProforma")}
            />
            Also raise a proforma invoice for the advance
          </label>

          <p className="s-muted">
            Accepting locks this revision. Anything that changes afterwards
            becomes a new one.
          </p>

          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {busy ? "Accepting…" : "Accept quotation"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
