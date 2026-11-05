import { Fragment, useState, useEffect } from "react";
import { Link, useParams, useNavigate, useLocation } from "react-router-dom";
import { ordersApi } from "../../api/salesApi.js";
import DispatchDecision from "../../components/sales/DispatchDecision.jsx";
import OrderPayments from "../../components/sales/OrderPayments.jsx";
import BusinessDocuments from "../../components/BusinessDocuments.jsx";
import OrderCustomerApproval from "../../components/sales/OrderCustomerApproval.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import OrderWorkflowCard from "../o2c/OrderWorkflowCard.jsx";
import { AddressText } from "../../components/sales/AddressFields.jsx";
import DeliveryAddressDialog from "../../components/sales/DeliveryAddressDialog.jsx";
import {
  StatusChip,
  Can,
  useCan,
  money,
  day,
  dayTime,
  Skeleton,
  ErrorNote,
  ReasonDialog,
} from "../../components/sales/primitives.jsx";

/**
 * Sales order detail.
 *
 * The handoff panel is the part that matters operationally: it shows whether production and
 * store actually picked the order up, and offers a manual handoff when the automatic one
 * failed — because a confirmed order with no handoff is the single worst state this module
 * can be in, and it should never be invisible.
 */

export default function SalesOrderDetail() {
  const { id } = useParams();
  const navigate = useNavigate(); // the Edit button used navigate() without declaring it
  const can = useCan();
  const [state, setState] = useState({ loading: true });
  const [handoffs, setHandoffs] = useState([]);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  /* A screen that punched this order may say how it went (confirmed, or held and why). */
  const [flash, setFlash] = useState(useLocation().state?.flash || null);
  /* What stands between this order and confirmation (services/orderPolicy.js). */
  const [check, setCheck] = useState(null);

  const load = async () => {
    try {
      const [res, hs, ck] = await Promise.all([
        ordersApi.get(id),
        ordersApi.handoffs(id).catch(() => ({ data: [] })),
        ordersApi.confirmationCheck(id).catch(() => ({ data: null })),
      ]);
      setState({ loading: false, ...res.data });
      setHandoffs(hs.data || []);
      setCheck(ck.data);
    } catch (error) {
      setState({ loading: false, error });
    }
  };
  useEffect(() => {
    load();
  }, [id]);

  if (state.loading)
    return (
      <div className="page">
        <Skeleton rows={7} />
      </div>
    );
  if (state.error)
    return (
      <div className="page">
        <ErrorNote error={state.error} onRetry={load} />
      </div>
    );

  const { order: o, delivery, fromQuotation: fq } = state;
  /* The delivery address is the order's own; a draft can still change it (a confirmed order is amended). */
  const canChangeAddress = can("sales.order.edit") && o.status === "DRAFT" && !o.confirmedAt;

  const act = async (fn, message) => {
    setBusy(true);
    try {
      await fn();
      setDialog(null);
      await load();
      setFlash({ tone: "good", message });
    } catch (err) {
      setFlash({ tone: "bad", message: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page s-quote">
      <header className="s-quote__head">
        <div>
          <div className="s-lead360__crumb">
            {o.lead && (
              <>
                <Link to={`/sales/leads/${o.lead._id}`}>
                  {o.lead.companyName || o.lead.number}
                </Link>{" "}
                <span>/</span>{" "}
              </>
            )}
            <Link to="/sales/orders">Sales orders</Link>
          </div>
          <h1>
            <span className="mono">{o.number}</span>
          </h1>
          <div className="s-lead360__sub">
            <StatusChip status={o.status} />
            <span>{o.customer?.name}</span>
            <span>· {day(o.date)}</span>
            <span>· {o.origin?.toLowerCase().replace(/_/g, " ")}</span>
            {o.inquiry && (
              <span>· from <Link to={`/sales/inquiries/${o.inquiry._id || o.inquiry}`}>{o.inquiryNumber || "the inquiry"}</Link></span>
            )}
            {o.customerPoNumber && (
              <span className="mono">· PO {o.customerPoNumber}</span>
            )}
            {!o.confirmedAt && o.status !== "CANCELLED" && check?.pendingDocuments && (
              <span className="s-chip s-chip--warn s-chip--sm">pending documents</span>
            )}
            {o.approval?.status && o.approval.status !== "NOT_REQUIRED" && (
              <StatusChip status={`APPROVAL_${o.approval.status}`} size="sm" />
            )}
          </div>
        </div>
        <div className="s-quote__total">
          <div className="s-quote__amount num">
            {money(o.grandTotal, o.currency)}
          </div>
          <div className="s-muted">
            <StatusChip status={o.invoiceStatus} size="sm" />
            <StatusChip status={o.dispatchStatus} size="sm" />
            {o.invoicedAmount > 0 && ` ${money(o.invoicedAmount)} invoiced`}
          </div>
        </div>
      </header>

      {flash && (
        <div className={`s-flash s-flash--${flash.tone}`}>{flash.message}</div>
      )}

      {o.customer?.creditHold && (
        <div className="s-nudge s-nudge--warn">
          <div>
            <strong>{o.customer.name} is on credit hold</strong>
            <p>
              Finance has to release this order before it can be confirmed and
              handed off.
            </p>
          </div>
        </div>
      )}

      {o.handoffStatus === "FAILED" && (
        <div className="s-nudge s-nudge--warn">
          <div>
            <strong>The automatic handoff failed</strong>
            <p>
              {o.handoffError || "Production and store were not notified."} The
              order is still confirmed — raise the handoff manually below.
            </p>
          </div>
        </div>
      )}

      {!o.confirmedAt && o.status !== "CANCELLED" && check && !check.canConfirm && check.blockers?.length > 0 && (
        <div className="s-nudge s-nudge--warn">
          <div>
            <strong>{check.pendingDocuments && check.documents?.required ? "Saved — waiting for the customer's documents" : "Not ready to confirm yet"}</strong>
            <ul className="s-reasons-list">
              {check.blockers.map((b) => <li key={b.code}>{b.message}</li>)}
            </ul>
            {check.blockers.some((b) => b.code === "APPROVAL_REQUIRED") && can("sales.order.edit") && (
              <button
                className="btn btn--sm btn--primary"
                disabled={busy}
                onClick={() => act(() => ordersApi.submitForApproval(id), "Sent for approval.")}
              >
                Send for approval
              </button>
            )}
          </div>
        </div>
      )}

      <div className="s-actionbar">
        {o.status === "DRAFT" && !o.confirmedAt && can("sales.order.edit") && (
          <button
            className="btn btn--ghost"
            onClick={() => navigate(`/sales/orders/${id}/edit`)}
          >
            Edit
          </button>
        )}

        {!o.confirmedAt &&
          o.status !== "CANCELLED" &&
          can("sales.order.convert") && (
            <button
              className="btn btn--primary"
              disabled={busy || (check && !check.canConfirm)}
              title={check && !check.canConfirm ? check.blockers.map((b) => b.message).join("\n") : undefined}
              onClick={() =>
                act(
                  () => ordersApi.confirm(id, {}),
                  "Confirmed and released to the floor.",
                )
              }
            >
              Confirm order
            </button>
          )}

        {/* The two one-click handoffs the brief asks for, available once confirmed. */}
        {o.confirmedAt && can("sales.production.handoff") && (
          <button
            className="btn btn--ghost"
            disabled={busy}
            onClick={() =>
              act(
                () => ordersApi.punchToProduction(id, {}),
                "Punched to production.",
              )
            }
          >
            Punch to production
          </button>
        )}
        {o.confirmedAt && can("sales.store.handoff") && (
          <button
            className="btn btn--ghost"
            disabled={busy}
            onClick={() =>
              act(
                () => ordersApi.sendToStore(id, {}),
                "Material requirement sent to store.",
              )
            }
          >
            Send material requirement
          </button>
        )}

        <Can any="sales.order.cancel">
          {!["CANCELLED", "COMPLETED"].includes(o.status) &&
            o.invoiceStatus === "NOT_INVOICED" && (
              <button
                className="btn btn--ghost s-actionbar__end"
                onClick={() => setDialog({ type: "cancel" })}
              >
                Cancel order
              </button>
            )}
        </Can>
      </div>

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
                    <th className="right">Qty</th>
                    <th className="right">Rate</th>
                    <th className="right">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {(o.lines || []).map((l, i) => (
                    <tr key={l._id || i}>
                      <td className="s-muted">{i + 1}</td>
                      <td>
                        <ItemCell name={l.item?.name || l.description} sku={l.item?.sku} />
                      </td>
                      <td className="right num">
                        {l.quantity} {l.uom?.code || ""}
                      </td>
                      <td className="right num">{money(l.rate, o.currency)}</td>
                      <td className="right num">
                        {money(l.lineTotal, o.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <dl className="s-totals">
                <dt>Taxable value</dt>
                <dd className="num">{money(o.taxableValue, o.currency)}</dd>
                <dt>Tax</dt>
                <dd className="num">{money(o.taxTotal, o.currency)}</dd>
                {/* Charges carried from the quotation, so the figures above add up to the total. */}
                {[["Freight", o.freightCharges], ["Packing", o.packingCharges], ["Other charges", o.otherCharges], ["Round off", o.roundOff]]
                  .filter(([, v]) => Number(v))
                  .map(([label, v]) => (
                    <Fragment key={label}>
                      <dt>{label}</dt>
                      <dd className="num">{money(v, o.currency)}</dd>
                    </Fragment>
                  ))}
                <dt className="s-totals__grand">Grand total</dt>
                <dd className="num s-totals__grand">
                  {money(o.grandTotal, o.currency)}
                </dd>
              </dl>
            </div>
          </section>

          {/*
            The customer's PO and the files they sent. Confirming needs a PO or
            LOI here; the order's PO number is kept in step with the document.
          */}
          <BusinessDocuments
            entityType="SalesOrder"
            entityId={id}
            onChanged={load}
          />

          {/* Drawings Design sent for the customer's approval, and the decision Sales records. */}
          <OrderCustomerApproval orderId={id} confirmed={Boolean(o.confirmedAt)} />

          <section className="card">
            <div className="card__head">
              <h2>Production & store handoff</h2>
              <StatusChip status={o.handoffStatus} size="sm" />
            </div>
            <div className="card__body">
              {handoffs.length === 0 ? (
                <p className="s-muted">
                  {o.confirmedAt
                    ? "No handoff has been raised. Use the buttons above."
                    : "Handoff happens automatically the moment this order is confirmed."}
                </p>
              ) : (
                handoffs.map((h) => (
                  <div key={h._id} className="s-handoff">
                    <div className="s-handoff__head">
                      <Link className="mono" to={`/sales/handoffs/${h._id}`}>
                        {h.number}
                      </Link>
                      <span className="s-chip s-chip--info s-chip--sm">
                        {h.target === "PRODUCTION" ? "production" : "store"}
                      </span>
                      <StatusChip status={h.status} size="sm" />
                    </div>
                    <div className="s-muted">
                      {h.lines?.length || 0} line(s)
                      {h.requiredBy && ` · needed by ${day(h.requiredBy)}`}
                      {h.acknowledgedAt &&
                        ` · acknowledged ${dayTime(h.acknowledgedAt)}`}
                    </div>
                    <ul className="s-handoff__lines">
                      {(h.lines || []).map((l, i) => (
                        <li key={i}>
                          <span>{l.description || l.item?.name || l.item}</span>
                          <span className="num">{l.quantity}</span>
                          <span className="s-chip s-chip--neutral s-chip--sm">
                            {String(l.fulfilment || "").toLowerCase()}
                          </span>
                          {l.shortfallQty > 0 && (
                            <span className="s-muted">
                              short {l.shortfallQty}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>

        <div className="s-quote__rail">
          <section className="card">
            <div className="card__head">
              <h2>Deliver to</h2>
              {canChangeAddress && (
                <button className="btn btn--sm btn--ghost" onClick={() => setDialog({ type: "address" })}>
                  {delivery?.source === "ORDER" ? "Change" : "Set"}
                </button>
              )}
            </div>
            <div className="card__body">
              <div style={{ fontWeight: 600, marginBottom: 2 }}>{o.customer?.name}</div>
              <AddressText value={delivery?.address} />
              {delivery && delivery.source !== "ORDER" && (
                <p className="s-muted" style={{ margin: "8px 0 0", fontSize: 12.5 }}>
                  Not recorded on the order — this is the {delivery.source === "LEAD" ? "lead's" : "customer master's"} address.
                </p>
              )}
            </div>
          </section>
          <OrderWorkflowCard soId={id} />
          <section className="card">
            <div className="card__head">
              <h2>Where this came from</h2>
            </div>
            <div className="card__body">
              <dl className="s-dl">
                {o.quotation && (
                  <div>
                    <dt>Quotation</dt>
                    <dd>
                      <Link
                        className="mono"
                        to={`/sales/quotations/${o.quotation._id}`}
                      >
                        {o.quotation.number}
                      </Link>
                      {fq && fq.orders.length > 1 && (
                        <div className="s-muted" style={{ fontSize: 12.5 }}>part {fq.partNo || "?"} of {fq.orders.length} orders</div>
                      )}
                      {fq?.state === "PARTIAL" && (
                        <div className="s-muted" style={{ fontSize: 12.5 }}>{fq.balanceUnits} unit{fq.balanceUnits === 1 ? "" : "s"} still open on the quotation</div>
                      )}
                    </dd>
                  </div>
                )}
                {o.proformaInvoice && (
                  <div>
                    <dt>Proforma</dt>
                    <dd>
                      <Link
                        className="mono"
                        to={`/sales/proforma/${o.proformaInvoice._id}`}
                      >
                        {o.proformaInvoice.number}
                      </Link>
                    </dd>
                  </div>
                )}
                {o.lead && (
                  <div>
                    <dt>Lead</dt>
                    <dd>
                      <Link className="mono" to={`/sales/leads/${o.lead._id}`}>
                        {o.lead.number}
                      </Link>
                    </dd>
                  </div>
                )}
                {o.customerPoNumber && (
                  <div>
                    <dt>Customer PO</dt>
                    <dd className="mono">{o.customerPoNumber}</dd>
                  </div>
                )}
                {o.confirmedAt && (
                  <div>
                    <dt>Confirmed</dt>
                    <dd>{dayTime(o.confirmedAt)}</dd>
                  </div>
                )}
              </dl>
            </div>
          </section>

          <section className="card">
            <div className="card__head">
              <h2>
                Dispatch
                <span className="s-section__count">
                  {o.shipments?.length || 0}
                </span>
              </h2>
              <StatusChip status={o.dispatchStatus} size="sm" />
            </div>
            <div className="card__body">
              {!o.shipments?.length ? (
                <p className="s-muted">
                  {o.handoffStatus === "DONE"
                    ? "Production is finished. Nothing has shipped yet."
                    : "Shipments appear here once dispatch raises them against this order."}
                </p>
              ) : (
                <ul className="s-files">
                  {o.shipments.map((sh) => (
                    <li key={sh.shipment}>
                      <Link
                        className="mono"
                        to={`/dispatch/shipments/${sh.shipment}`}
                      >
                        {sh.number}
                      </Link>
                      <span className="num">{sh.quantity}</span>
                      <StatusChip status={sh.status} size="sm" />
                      <span className="s-muted">{day(sh.date)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          <OrderPayments orderId={o._id} />

          {/*
            Whether goods actually leave. Production builds it and the store
            releases it into finished goods; neither of them knows whether the
            customer is ready, the advance has cleared, or three orders are
            waiting to ship together. Sales does.
          */}
          <DispatchDecision orderId={o._id} onChanged={load} />
        </div>
      </div>

      {dialog?.type === "address" && (
        <DeliveryAddressDialog
          title={`Deliver to — ${o.number}`}
          initial={delivery?.address}
          busy={busy}
          onClose={() => setDialog(null)}
          onSave={(address) => act(() => ordersApi.update(id, { shippingAddress: address }), "Delivery address saved.")}
        />
      )}
      <ReasonDialog
        open={dialog?.type === "cancel"}
        title={`Cancel ${o.number}`}
        label="Reason"
        confirmLabel="Cancel order"
        tone="danger"
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(reason) =>
          act(() => ordersApi.cancel(id, reason), "Cancelled.")
        }
      >
        <p className="s-muted">
          Open handoffs will be cancelled with it. Production may already have
          started work.
        </p>
      </ReasonDialog>
    </div>
  );
}
