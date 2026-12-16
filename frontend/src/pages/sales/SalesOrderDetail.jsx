import { Fragment, useState, useEffect } from "react";
import { Link, useParams, useNavigate, useLocation } from "react-router-dom";
import { ordersApi } from "../../api/salesApi.js";
import DispatchDecision from "../../components/sales/DispatchDecision.jsx";
import OrderPayments from "../../components/sales/OrderPayments.jsx";
import BusinessDocuments from "../../components/BusinessDocuments.jsx";
import OrderCustomerApproval from "../../components/sales/OrderCustomerApproval.jsx";
import PanelOrderCard from "../../components/PanelOrderCard.jsx";
import LineBomView from "../../components/LineBomView.jsx";
import OrderRemovalModal from "../../components/OrderRemovalModal.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import { ChevronDown, ChevronUp, Factory, Mail, Truck, MapPin, Pencil } from "lucide-react";
import DocumentMailButton from "../../components/DocumentMailButton.jsx";
import DocumentExchange from "../../components/DocumentExchange.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import OrderWorkflowCard from "../o2c/OrderWorkflowCard.jsx";
import ProductSerialPanel from "../../components/ProductSerialPanel.jsx";
import { AddressText } from "../../components/sales/AddressFields.jsx";
import DeliveryAddressDialog from "../../components/sales/DeliveryAddressDialog.jsx";
import "../../styles/sales-orders-workspace.css";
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
 * Confirming the order hands it to Design (round 64): Sales never sends work to Production or the
 * store itself. "Design & production" shows each step after the confirmation as Design and
 * Production take it; documents go to Design through the Document exchange, answered
 * Accepted / Not accepted / On hold. Handoffs raised before this change stay readable here.
 */

export default function SalesOrderDetail() {
  const { id } = useParams();
  const navigate = useNavigate(); // the Edit button used navigate() without declaring it
  const can = useCan();
  const { can: appCan } = useAuth() || {};
  const [removing, setRemoving] = useState(false);
  const [state, setState] = useState({ loading: true });
  const [handoffs, setHandoffs] = useState([]);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [dispatchOpen,setDispatchOpen]=useState(false);
  /* A screen that punched this order may say how it went (confirmed, or held and why). */
  const [flash, setFlash] = useState(useLocation().state?.flash || null);
  /* Just punched (round 122): offer to mail the order to the shop floor that builds it. */
  const [justPunched, setJustPunched] = useState(Boolean(useLocation().state?.justPunched));
  /* What stands between this order and confirmation (services/orderPolicy.js). */
  const [check, setCheck] = useState(null);
  /* Lines whose BOM is open — the ▼ at the end of a line (round 115). "?line=<id>" opens one from a
     link, e.g. the work order's "on the sales order". */
  const { search } = useLocation();
  const linkedLine = new URLSearchParams(search).get("line");
  const [openBoms, setOpenBoms] = useState(() => new Set(linkedLine ? [linkedLine] : []));
  const toggleBom = (lineId) => setOpenBoms((cur) => {
    const next = new Set(cur);
    const k = String(lineId);
    if (next.has(k)) next.delete(k); else next.add(k);
    return next;
  });
  useEffect(() => {
    if (!linkedLine || state.loading) return;
    setOpenBoms((cur) => (cur.has(linkedLine) ? cur : new Set([...cur, linkedLine])));
    const t = setTimeout(() => document.getElementById(`line-bom-${linkedLine}`)?.scrollIntoView({ block: "start", behavior: "smooth" }), 150);
    return () => clearTimeout(t);
  }, [linkedLine, state.loading]);

  const load = async () => {
    try {
      const [res, hs, ck] = await Promise.all([
        ordersApi.get(id),
        /* Legacy production / store handoffs (read-only) — only for those who may see them. */
        can("sales.production.view") || can("sales.store.view") ? ordersApi.handoffs(id).catch(() => ({ data: [] })) : { data: [] },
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
  const draftAddress = o.status === "DRAFT" && !o.confirmedAt;
  const canChangeAddress = can("sales.order.edit") && !["CANCELLED","CLOSED","REJECTED","DELIVERED","COMPLETED"].includes(o.status) && (draftAddress || (o.confirmedAt && o.invoiceStatus === "NOT_INVOICED" && (!o.dispatchStatus || o.dispatchStatus === "NOT_DISPATCHED") && !o.shipments?.length));
  const billTo = state.billing?.address || o.billingAddress;
  const shipTo = delivery?.address;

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
      {justPunched && o.status !== "CANCELLED" && can("sales.order.send") && (
        <div className="s-flash s-flash--good" style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <span><b>{o.number} is punched.</b> Let the shop floor know — the mail lists its products and quantities, without prices, and goes from your Gmail.</span>
          <DocumentMailButton path={`/sales/orders/${id}/mail/shopfloor`} label="Send to shop floor" icon={<Factory size={14} />} className="btn btn--sm btn--primary" onSent={() => setJustPunched(false)} />
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => setJustPunched(false)}>Not now</button>
        </div>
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
            <strong>An earlier production / store handoff failed</strong>
            <p>
              {o.handoffError || "Production and store were not notified."} The
              order is still confirmed and is with Design — Design releases it to
              Production once the drawings and BOM are frozen.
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
        {!["CANCELLED","REJECTED","CLOSED","DELIVERED","COMPLETED"].includes(o.status) && o.dispatchStatus !== "DISPATCHED" && can("sales.order.send") && <DocumentMailButton path={`/sales/orders/${id}/mail/dispatch`} label="Dispatch mail" icon={<Truck size={16}/>} className="btn btn--primary so-dispatch-mail" title="Email any valid recipient; Production, Quality and Dispatch contacts are suggested. Does not release or post a shipment." onSent={()=>load()}/>}
        {canChangeAddress && <button className="btn" onClick={()=>setDialog({type:"address",field:"shippingAddress"})}><MapPin size={15}/> Edit ship to</button>}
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
                  "Confirmed — handed to Design.",
                )
              }
            >
              Confirm order
            </button>
          )}

        {/* Round 122: mail the order — its products to the floors that build it (no prices), or the
            acknowledgement with the PDF to the customer. From the sender's own Gmail. */}
        {o.status !== "CANCELLED" && can("sales.order.send") && (
          <>
            <DocumentMailButton path={`/sales/orders/${id}/mail/shopfloor`} label="Send to shop floor" icon={<Factory size={14} />}
              className="btn" title="Mail the order's products and quantities (no prices) to the production people on its shop floors" />
            <DocumentMailButton path={`/sales/orders/${id}/mail/customer`} label="Email customer" icon={<Mail size={14} />}
              className="btn btn--ghost" title="Order acknowledgement to the customer, with the sales order PDF" />
          </>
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
          {/* Round 121: an order punched by mistake goes with its work orders, after a preview. */}
          {o.invoiceStatus === "NOT_INVOICED" && appCan?.("production.cancel", "production.delete") && (
            <button className="btn btn--ghost" style={{ color: "var(--color-red-600, #dc2626)" }} onClick={() => setRemoving(true)} title="Cancel and archive this order with its work orders and requisitions — after a preview">
              Delete order
            </button>
          )}
        </Can>
        <OrderRemovalModal open={removing} onClose={() => setRemoving(false)} orderId={id} onDone={() => { setRemoving(false); navigate("/sales/orders"); }} />
      </div>

      <div className="s-quote__grid">
        <div>
          <section className="card">
            <div className="card__head">
              <h2>Line items</h2>
              {openBoms.size > 0 && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpenBoms(new Set())}>
                  <ChevronUp size={14} aria-hidden="true" /> Close the BOMs
                </button>
              )}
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
                    <th className="right" style={{ width: 44 }}><span className="sr-only">BOM</span></th>
                  </tr>
                </thead>
                <tbody>
                  {(o.lines || []).map((l, i) => {
                    /* The ▼ at the end of the line opens its BOM, reconciled; ▲ closes it (round 115). */
                    const open = Boolean(l._id) && openBoms.has(String(l._id));
                    return (
                    <Fragment key={l._id || i}>
                    <tr className={open ? "lbv-open" : undefined}>
                      <td className="s-muted">{i + 1}</td>
                      <td>
                        <ItemCell name={l.item?.name || l.description} sku={l.item?.sku} />
                        {l.description && l.description !== (l.item?.name || "") && l.item?.name && <div className="s-muted">{l.description}</div>}
                        {l.voltageRatio && <div className="s-muted">Voltage ratio {l.voltageRatio}</div>}
                      </td>
                      <td className="right num">
                        {l.quantity} {l.uom?.code || ""}
                      </td>
                      <td className="right num">{money(l.rate, o.currency)}</td>
                      <td className="right num">
                        {money(l.lineTotal, o.currency)}
                      </td>
                      <td className="right">
                        {l._id && (
                          <button
                            type="button"
                            className="lbv-toggle"
                            aria-expanded={open}
                            aria-controls={`line-bom-${l._id}`}
                            aria-label={`${open ? "Hide" : "Show"} the BOM of line ${i + 1}`}
                            title={open ? "Hide this line's BOM" : "This line's BOM, reconciled with the BOQ and the work orders"}
                            onClick={() => toggleBom(l._id)}
                          >
                            {open ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
                          </button>
                        )}
                      </td>
                    </tr>
                    {open && (
                      <tr className="lbv-row" id={`line-bom-${l._id}`}>
                        <td colSpan={6}>
                          {o.civilImportKey && <div className="lbv" role="region" aria-label="Contract material takeoff"><strong>Contract work code: {l.civilSourceCode || l.productCode}</strong><p className="lbv-muted">Material takeoff snapshot for engineering review — not an approved BOM or a stock issue.</p>{l.civilTakeoff?.length ? <div className="so-table-scroll"><table className="so-table"><thead><tr><th>Store material</th><th>Qty / work unit</th><th>Order requirement (review)</th><th>Source reference</th></tr></thead><tbody>{l.civilTakeoff.map((m,i)=><tr key={`${m.material}-${i}`}><td>{m.material} — {m.name}</td><td>{m.quantityPerUnit} {m.uom}</td><td>{Number((m.quantityPerUnit*l.quantity).toFixed(12))} {m.uom}</td><td>{m.sourceReference}</td></tr>)}</tbody></table></div>:<p>Material takeoff not supplied. Add the approved takeoff through Design before store or procurement allocation.</p>}</div>}
                          <LineBomView soId={id} lineId={l._id} />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                    );
                  })}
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

          {/* HT / LT panel lines (round 114): where the panels stand, and the panels board. */}
          <PanelOrderCard orderId={id} />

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
          <ProductSerialPanel kind="order" id={id}/>
          <OrderCustomerApproval orderId={id} confirmed={Boolean(o.confirmedAt)} />

          {/* Documents between Sales and Design, each answered Accepted / Not accepted / On hold. */}
          <DocumentExchange entityType="SalesOrder" entityId={id} side="SALES" />

          {handoffs.length > 0 && (
          <section className="card">
            <div className="card__head">
              <h2>Earlier production &amp; store handoffs</h2>
              <StatusChip status={o.handoffStatus} size="sm" />
            </div>
            <div className="card__body">
              <p className="s-muted" style={{ marginTop: 0 }}>
                Raised before orders went through Design — kept for the record. New work reaches Production from Design.
              </p>
              {handoffs.map((h) => (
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
                ))}
            </div>
          </section>
          )}
        </div>

        <div className="s-quote__rail">
          <section className="card so-address-card">
            <div className="card__head"><h2><MapPin size={16}/> Billing & delivery</h2></div>
            <div className="card__body">
              {[{label:"Bill To",field:"billingAddress",value:billTo,source:state.billing?.source},{label:"Ship To",field:"shippingAddress",value:shipTo,source:delivery?.source}].map(a=><div className="so-address-block" key={a.field}>
                <div className="so-address-heading"><strong>{a.label}</strong>{canChangeAddress&&<button className="btn btn--sm btn--ghost" onClick={()=>setDialog({type:"address",field:a.field})}><Pencil size={13}/> {a.value?"Edit":"Set"}</button>}</div>
                <AddressText value={a.value}/>
                {a.source&&a.source!=="ORDER"&&<p className="s-muted">From {a.source==="LEAD"?"lead":"customer master"} — not yet saved on this order.</p>}
              </div>)}
              {!canChangeAddress&&<p className="s-muted">Address changes are restricted after invoicing, shipment or closure. Existing documents are not rewritten.</p>}
              {canChangeAddress&&!draftAddress&&<p className="s-muted">Confirmed orders require an audited amendment. Approved costing or frozen engineering must be reopened through the existing workflow before editing.</p>}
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

          <OrderPayments orderId={o._id} />

          {/*
            Whether goods actually leave. Production builds it and the store
            releases it into finished goods; neither of them knows whether the
            customer is ready, the advance has cleared, or three orders are
            waiting to ship together. Sales does.
          */}
          <section className="card so-dispatch-details">
            <button type="button" className="so-detail-toggle" aria-expanded={dispatchOpen} aria-controls="so-dispatch-detail" onClick={()=>setDispatchOpen(v=>!v)}><Truck size={16}/><span>Shipment history & release controls</span><ChevronDown size={16} className={dispatchOpen?"so-rotate":""}/></button>
            {dispatchOpen&&<div id="so-dispatch-detail"><section className="card">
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
          </section><DispatchDecision orderId={o._id} onChanged={load}/></div>}
          </section>
        </div>
      </div>

      {dialog?.type === "address" && (
        <DeliveryAddressDialog
          key={dialog.field}
          title={`${dialog.field==="billingAddress"?"Bill To":"Ship To"} — ${o.number}`}
          initial={dialog.field==="billingAddress"?billTo:shipTo}
          requireReason={!draftAddress}
          busy={busy}
          onClose={() => !busy && setDialog(null)}
          onSave={(address,reason) => act(() => draftAddress ? ordersApi.update(id,{[dialog.field]:address}) : ordersApi.amendAddress(id,{changes:{[dialog.field]:address},reason}), "Order address saved.")}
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

