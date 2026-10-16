import { useState, useEffect } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { proformaApi } from '../../api/salesApi.js';
import { useAuth } from '../../context/AuthContext.jsx';
import {
  StatusChip, Can, useCan, money, day, dayTime, Skeleton, ErrorNote, ReasonDialog
} from '../../components/sales/primitives.jsx';

export default function ProformaDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const can = useCan();
  const { can: canAny } = useAuth();
  const [state, setState] = useState({ loading: true });
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(null);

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

  const { proforma: p, emails = [] } = state;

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

  /* What is in the books: receipts Finance posted against the quotation this proforma came from. */
  const booked = Number(p.advanceBooked || 0);
  const outstanding = Number(p.advanceAmount || p.grandTotal || 0) - booked;
  const receiptTo = p.quotation
    ? `/sales/receipts/new?quotation=${p.quotation._id || p.quotation}&back=${encodeURIComponent(`/sales/proforma/${id}`)}`
    : `/sales/receipts/new?back=${encodeURIComponent(`/sales/proforma/${id}`)}`;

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
          {p.advanceAmount > 0 && (
            <div className="s-muted">
              Advance received {money(booked)} of {money(p.advanceAmount)}
              {outstanding > 0 && ` · ${money(outstanding)} outstanding`}
              {Number(p.advanceReceived || 0) > 0 && <div>{money(p.advanceReceived)} was noted on this proforma earlier — it is not in the books unless Finance recorded it.</div>}
            </div>
          )}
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
        {/* Money is recorded against the accepted quotation (in the books), not noted here. */}
        {!['CANCELLED', 'DRAFT'].includes(p.status) && canAny('accounts.create', 'sales.create') && (
          <Link className="btn btn--ghost" to={receiptTo}>Record receipt</Link>
        )}
        {!p.salesOrder && ['SENT', 'PAID', 'PARTIALLY_PAID', 'DRAFT'].includes(p.status) && can('sales.order.punch') && (
          <button className="btn btn--success" disabled={busy}
            onClick={() => act(async () => {
              const res = await proformaApi.punchOrder(id, {});
              navigate(`/sales/orders/${res.data._id}`);
            })}>
            Punch sales order
          </button>
        )}
        <a className="btn btn--ghost" href={proformaApi.pdfUrl(id)} target="_blank" rel="noreferrer">View PDF</a>
        <Can any="sales.proforma.cancel">
          {p.status !== 'CANCELLED' && !p.salesOrder && (
            <button className="btn btn--ghost s-actionbar__end" onClick={() => setDialog({ type: 'cancel' })}>Cancel</button>
          )}
        </Can>
      </div>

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

          {p.salesOrder && (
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

      {dialog?.type === 'payment' && (
        <PaymentDialog proforma={p} busy={busy} onClose={() => setDialog(null)}
          onSubmit={(body) => act(() => proformaApi.payment(id, body), 'Payment recorded.')} />
      )}
      {dialog?.type === 'send' && (
        <SendPiDialog proforma={p} busy={busy} onClose={() => setDialog(null)}
          onSubmit={(body) => act(() => proformaApi.send(id, body), 'Sent.')} />
      )}
    </div>
  );
}

function PaymentDialog({ proforma, busy, onClose, onSubmit }) {
  const due = Number(proforma.advanceAmount || proforma.grandTotal) - Number(proforma.advanceReceived || 0);
  const [amount, setAmount] = useState(due > 0 ? due : '');
  const [reference, setReference] = useState('');
  const [paidAt, setPaidAt] = useState(new Date().toISOString().slice(0, 10));

  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title">Record a receipt against {proforma.number}</h3>
        <form onSubmit={(e) => { e.preventDefault(); onSubmit({ amount: Number(amount), reference, paidAt }); }}>
          <label className="s-field">
            <span>Amount received</span>
            <input type="number" step="any" value={amount} onChange={(e) => setAmount(e.target.value)} required autoFocus />
          </label>
          <label className="s-field">
            <span>Reference</span>
            <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="UTR or cheque number" />
          </label>
          <label className="s-field">
            <span>Received on</span>
            <input type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} />
          </label>
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={busy}>{busy ? 'Saving…' : 'Record'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function SendPiDialog({ proforma, busy, onClose, onSubmit }) {
  const [to, setTo] = useState(proforma.customer?.email || '');
  const [subject, setSubject] = useState(`Proforma invoice ${proforma.number}`);
  const [body, setBody] = useState('');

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
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={busy}>{busy ? 'Sending…' : 'Send'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
