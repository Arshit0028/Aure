import { useState, useEffect } from 'react';
import { Link, useParams, useNavigate, useLocation } from 'react-router-dom';
import { proformaApi, quotationsApi } from '../../api/salesApi.js';
import { api, unwrap } from '../../api/client.js';
import { connectGmail } from '../../lib/googleSignIn.js';
import ProformaPayments from '../../components/sales/ProformaPayments.jsx';
import PlaceOrderDialog from '../../components/sales/PlaceOrderDialog.jsx';
import { AddressText } from '../../components/sales/AddressFields.jsx';
import DeliveryAddressDialog from '../../components/sales/DeliveryAddressDialog.jsx';
import {
  StatusChip, Can, useCan, money, day, dayTime, Skeleton, ErrorNote, ReasonDialog
} from '../../components/sales/primitives.jsx';

export default function ProformaDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const can = useCan();
  const [state, setState] = useState({ loading: true });
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const location = useLocation();
  const [flash, setFlash] = useState(location.state?.flash || null);

  const load = async () => {
    try {
      const res = await proformaApi.get(id);
      setState({ loading: false, ...res.data });
    } catch (error) {
      setState({ loading: false, error });
    }
  };
  useEffect(() => { load(); }, [id]);

  if (state.loading) return <div className="page"><Skeleton rows={7} /></div>;
  if (state.error) return <div className="page"><ErrorNote error={state.error} onRetry={load} /></div>;

  const { proforma: p, emails = [], delivery, ordering } = state;
  /* A PI raised from a quotation places its orders through the quotation (part orders, balance, lock). */
  const viaQuotation = Boolean(p.quotation?._id);
  const canOrder = can('sales.order.punch') && p.status !== 'CANCELLED' && (viaQuotation
    ? Boolean(ordering?.open) && !['CANCELLED', 'REJECTED'].includes(p.quotation.status)
    : !p.salesOrder && ['SENT', 'PAID', 'PARTIALLY_PAID', 'DRAFT'].includes(p.status));
  const canChangeAddress = can('sales.proforma.edit') && !['CANCELLED', 'CONVERTED'].includes(p.status);
  const quoteMoved = viaQuotation && Math.abs(Number(p.quotation.grandTotal || 0) - Number(p.grandTotal || 0)) > 0.5;
  const openOrderDialog = async () => {
    setBusy(true);
    try {
      const res = await quotationsApi.get(p.quotation._id);
      setDialog({ type: 'order', quotation: res.data.quotation, ordering: res.data.ordering, delivery: res.data.delivery });
    } catch (err) {
      setFlash({ tone: 'bad', message: err.message });
    } finally {
      setBusy(false);
    }
  };

  const act = async (fn, message) => {
    setBusy(true);
    try {
      await fn();
      setDialog(null);
      await load();
      setFlash({ tone: 'good', message });
    } catch (err) {
      setFlash({ tone: 'bad', message: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page s-quote">
      <header className="s-quote__head">
        <div>
          <div className="s-lead360__crumb">
            {p.lead && <><Link to={`/sales/leads/${p.lead._id}`}>{p.lead.companyName || p.lead.number}</Link> <span>/</span> </>}
            <Link to="/sales/proforma">Proforma invoices</Link>
          </div>
          <h1><span className="mono">{p.number}</span></h1>
          <div className="s-lead360__sub">
            <StatusChip status={p.status} />
            <span>{p.customer?.name}</span>
            <span>· {day(p.date)}</span>
            {p.origin === 'AUTO_FROM_QUOTATION' && <span className="s-chip s-chip--info s-chip--sm">auto-raised</span>}
            {p.quotation && <Link className="mono" to={`/sales/quotations/${p.quotation._id}`}>from {p.quotation.number}</Link>}
          </div>
        </div>
        <div className="s-quote__total">
          <div className="s-quote__amount num">{money(p.grandTotal, p.currency)}</div>
          {p.advanceAmount > 0 && <div className="s-muted">Advance asked {money(p.advanceAmount)} ({p.advancePercent}%)</div>}
          {Number(p.advanceReceived || 0) > 0 && <div className="s-muted">{money(p.advanceReceived)} was noted on this PI earlier — it is not in the books unless Finance recorded it.</div>}
        </div>
      </header>

      {flash && <div className={`s-flash s-flash--${flash.tone}`}>{flash.message}</div>}

      <div className="s-actionbar">
        {['DRAFT'].includes(p.status) && can('sales.proforma.edit') && (
          <button className="btn btn--ghost" onClick={() => navigate(`/sales/proforma/${id}/edit`)}>Edit</button>
        )}
                        {['DRAFT', 'SENT', 'PARTIALLY_PAID'].includes(p.status) && can('sales.proforma.send') && (
          <button className="btn btn--primary" onClick={() => setDialog({ type: 'send' })}>
            {p.sentAt ? 'Resend' : 'Email to customer'}
          </button>
        )}

        {canOrder && (
          <button className="btn btn--success" disabled={busy}
            onClick={() => (viaQuotation ? openOrderDialog() : act(async () => {
              const res = await proformaApi.punchOrder(id, {});
              navigate(`/sales/orders/${res.data._id}`);
            }))}>
            {ordering?.anyOrdered ? 'Order the balance' : 'Create sales order'}
          </button>
        )}
        <a className="btn btn--ghost" href={proformaApi.pdfUrl(id)} target="_blank" rel="noreferrer">View PDF</a>
        <Can any="sales.proforma.cancel">
          {p.status !== 'CANCELLED' && !p.salesOrder && (
            <button className="btn btn--ghost s-actionbar__end" onClick={() => setDialog({ type: 'cancel' })}>Cancel</button>
          )}
        </Can>
      </div>

      {quoteMoved && (
        <div className="s-nudge s-nudge--warn">
          <div>
            <strong>{p.quotation.number} has changed since this PI</strong>
            <p>The quotation now totals {money(p.quotation.grandTotal, p.currency)}; this PI shows {money(p.grandTotal, p.currency)}. Edit the PI if the customer should pay against the new figures — the order is placed from the quotation.</p>
          </div>
        </div>
      )}

      {/* Payments the customer makes against this PI: kept as receipts against its quotation,
          carried to the order and adjusted on the final invoice. */}
      <ProformaPayments proformaId={id} onChanged={load} />

      <div className="s-quote__grid">
        <div>
          <section className="card">
            <div className="card__head"><h2>Line items</h2></div>
            <div className="card__body card__body--flush">
              <table className="s-table">
                <thead>
                  <tr><th>#</th><th>Item</th><th className="right">Qty</th><th className="right">Rate</th><th className="right">Tax</th><th className="right">Amount</th></tr>
                </thead>
                <tbody>
                  {(p.lines || []).map((l, i) => (
                    <tr key={l._id || i}>
                      <td className="s-muted">{i + 1}</td>
                      <td>{l.item?.name || l.description}</td>
                      <td className="right num">{l.quantity} {l.uom?.code || ''}</td>
                      <td className="right num">{money(l.rate, p.currency)}</td>
                      <td className="right num">{money(l.taxAmount, p.currency)}</td>
                      <td className="right num">{money(l.lineTotal, p.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <dl className="s-totals">
                <dt>Taxable value</dt><dd className="num">{money(p.taxableValue, p.currency)}</dd>
                {p.cgstTotal > 0 && <><dt>CGST</dt><dd className="num">{money(p.cgstTotal)}</dd></>}
                {p.sgstTotal > 0 && <><dt>SGST</dt><dd className="num">{money(p.sgstTotal)}</dd></>}
                {p.igstTotal > 0 && <><dt>IGST</dt><dd className="num">{money(p.igstTotal)}</dd></>}
                <dt className="s-totals__grand">Grand total</dt>
                <dd className="num s-totals__grand">{money(p.grandTotal, p.currency)}</dd>
              </dl>
            </div>
          </section>

          {p.bankAccount && (
            <section className="card">
              <div className="card__head"><h2>Bank details on this invoice</h2></div>
              <div className="card__body">
                <dl className="s-dl s-dl--inline">
                  <div><dt>Bank</dt><dd>{p.bankAccount.bankName}</dd></div>
                  <div><dt>Account</dt><dd className="mono">{p.bankAccount.accountNumber}</dd></div>
                  <div><dt>IFSC</dt><dd className="mono">{p.bankAccount.ifsc}</dd></div>
                  {p.bankAccount.swift && <div><dt>SWIFT</dt><dd className="mono">{p.bankAccount.swift}</dd></div>}
                </dl>
              </div>
            </section>
          )}
        </div>

        <div className="s-quote__rail">
          <section className="card">
            <div className="card__head">
              <h2>Deliver to</h2>
              {canChangeAddress && <button className="btn btn--sm btn--ghost" onClick={() => setDialog({ type: 'address' })}>{delivery?.address ? 'Change' : 'Add'}</button>}
            </div>
            <div className="card__body">
              <AddressText value={delivery?.address} />
              <p className="s-muted" style={{ margin: '8px 0 0', fontSize: 12.5 }}>
                {delivery?.source === 'PROFORMA'
                  ? delivery.from === 'EDITED' ? 'Changed on this PI — the order placed from it delivers here.'
                    : `Taken from the ${delivery.from === 'CUSTOMER' ? 'customer master' : delivery.from === 'QUOTATION' ? 'quotation' : `lead${p.lead?.number ? ` ${p.lead.number}` : ''}`} when the PI was raised — change it here if the goods go elsewhere; the order delivers here.`
                  : delivery?.source === 'LEAD' ? `From the lead${p.lead?.number ? ` ${p.lead.number}` : ''} — change it here if the goods go elsewhere.`
                    : delivery?.source === 'CUSTOMER' ? 'From the customer master — change it here if the goods go elsewhere.'
                      : 'Add where the goods should go.'}
              </p>
            </div>
          </section>

          <section className="card">
            <div className="card__head"><h2>Emails<span className="s-section__count">{emails.length}</span></h2></div>
            <div className="card__body">
              {emails.length === 0 ? <p className="s-muted">Not sent yet.</p> : (
                <ul className="s-emails">
                  {emails.map((e) => (
                    <li key={e._id}>
                      <div className="s-emails__head">
                        <span>{e.subject}</span><StatusChip status={e.status} size="sm" />
                      </div>
                      <div className="s-muted">to {e.to?.join(', ')} · {dayTime(e.sentAt || e.createdAt)}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {viaQuotation && ordering?.anyOrdered ? (
            <section className="card">
              <div className="card__head"><h2>Orders<span className="s-section__count">{ordering.orders.length}</span></h2></div>
              <div className="card__body">
                <p className="s-muted" style={{ marginTop: 0 }}>
                  {ordering.state === 'PARTIAL' ? `${ordering.orderedUnits} of ${ordering.quotedUnits} units ordered — the balance is open on ${p.quotation.number}.`
                    : ordering.state === 'CLOSED' ? `Balance closed on ${p.quotation.number}.` : `${p.quotation.number} is fully ordered.`}
                </p>
                <ul className="s-ordered" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                  {ordering.orders.map((o) => (
                    <li key={o._id} className="s-ordered__row">
                      <Link className="mono" to={`/sales/orders/${o._id}`}>{o.number}</Link>
                      <span className="num s-muted">{money(o.grandTotal, p.currency)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          ) : p.salesOrder && (
            <section className="card">
              <div className="card__head"><h2>Converted</h2></div>
              <div className="card__body">
                <p>Order <Link className="mono" to={`/sales/orders/${p.salesOrder._id}`}>{p.salesOrder.number}</Link> was punched from this proforma.</p>
              </div>
            </section>
          )}
        </div>
      </div>

      <ReasonDialog
        open={dialog?.type === 'cancel'} title={`Cancel ${p.number}`} label="Reason"
        confirmLabel="Cancel proforma" tone="danger" busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(reason) => act(() => proformaApi.cancel(id, reason), 'Cancelled.')}
      />

      {dialog?.type === 'order' && (
        <PlaceOrderDialog
          quotation={dialog.quotation}
          ordering={dialog.ordering}
          delivery={dialog.delivery}
          onClose={() => setDialog(null)}
          onPlaced={(res) => navigate(`/sales/orders/${res.data._id}`, {
            state: { flash: { tone: res.meta?.confirmed ? 'good' : 'warn', message: `${res.data.number} placed from ${dialog.quotation.number}${res.meta?.confirmed ? ' and confirmed' : res.meta?.heldBack?.length ? ` and saved as a draft — ${res.meta.heldBack[0].message}` : ' as a draft'}.` } },
          })}
        />
      )}
      {dialog?.type === 'address' && (
        <DeliveryAddressDialog
          title={`Deliver to — ${p.number}`}
          initial={delivery?.address}
          busy={busy}
          onClose={() => setDialog(null)}
          onSave={(address) => act(() => proformaApi.setDeliveryAddress(id, address), 'Delivery address saved.')}
        />
      )}

      {dialog?.type === 'send' && (
        <SendPiDialog proforma={p} busy={busy} onClose={() => setDialog(null)}
          onSubmit={(body) => act(() => proformaApi.send(id, body), 'Sent.')} />
      )}
    </div>
  );
}

function SendPiDialog({ proforma, busy, onClose, onSubmit }) {
  const [to, setTo] = useState(proforma.customer?.email || '');
  const [subject, setSubject] = useState(`Proforma invoice ${proforma.number}`);
  const [body, setBody] = useState('');
  /* Round 121: the mail leaves from the sender's own Gmail — say which, or why it cannot go yet. */
  const [me, setMe] = useState(null);
  useEffect(() => { api.get('/mail/me').then((r) => setMe(unwrap(r))).catch(() => setMe({ ready: false, message: 'Could not check your Gmail. Close this and try again.' })); }, []);

  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal s-modal--wide" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title">Email {proforma.number}</h3>
        <form onSubmit={(e) => {
          e.preventDefault();
          onSubmit({ to: to.split(',').map((s) => s.trim()).filter(Boolean), subject, body: body || undefined });
        }}>
          <label className="s-field"><span>To</span><input value={to} onChange={(e) => setTo(e.target.value)} required /></label>
          <label className="s-field"><span>Subject</span><input value={subject} onChange={(e) => setSubject(e.target.value)} required /></label>
          <label className="s-field">
            <span>Message</span>
            <textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Leave blank for the standard note with the advance request and bank details." />
          </label>
          {!me ? <p style={{ color: '#64748b', fontSize: 13 }}>Checking your Gmail…</p> : me.ready
            ? <p style={{ color: '#64748b', fontSize: 13 }}>Sent from your Gmail: {me.fromAddress}</p>
            : <p role="alert" style={{ color: '#9a3412' }}>{me.message}{me.reason === 'NOT_CONNECTED' && <> <button type="button" className="btn btn--sm" onClick={() => connectGmail(window.location.pathname).catch(() => {})}>Connect Gmail</button></>}</p>}
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={busy || !me?.ready}>{busy ? 'Sending…' : 'Send'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
