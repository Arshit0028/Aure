import { useState, useEffect } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { portalApi } from '../../api/salesApi.js';

/**
 * The page a customer lands on from the Accept / Request changes / Decline buttons in the
 * quotation email.
 *
 * No login, no ERP chrome, no navigation — the token in the URL is the authorisation and the
 * only thing on screen is the quotation and three buttons. Anything else here is friction
 * between the customer and the word "yes".
 */

const LABELS = {
  ACCEPTED: { title: 'Accept this quotation', cta: 'Accept', tone: 'accept' },
  REVISION_REQUESTED: { title: 'Request changes', cta: 'Send request', tone: 'revise' },
  REJECTED: { title: 'Decline this quotation', cta: 'Decline', tone: 'decline' }
};

const ACTION_FROM_QUERY = { accept: 'ACCEPTED', revise: 'REVISION_REQUESTED', reject: 'REJECTED' };

const money = (n, currency = 'INR') => new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(Number(n || 0));
const day = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');

export default function CustomerDecision() {
  const { token } = useParams();
  const [search] = useSearchParams();

  const [quote, setQuote] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState(ACTION_FROM_QUERY[search.get('action')] || null);
  const [form, setForm] = useState({ respondentName: '', respondentEmail: '', comments: '', poNumber: '' });
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(null);

  useEffect(() => {
    portalApi.quotation(token)
      .then((res) => {
        if (res.success === false) setError(res.error?.message || 'This link is no longer valid.');
        else setQuote(res.data);
      })
      .catch(() => setError('We could not load this quotation. Please contact your sales representative.'))
      .finally(() => setLoading(false));
  }, [token]);

  const submit = async (e) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await portalApi.respond(token, { action, ...form });
      if (res.success === false) setError(res.error?.message || 'We could not record that.');
      else setDone(res.data);
    } catch {
      setError('We could not record your response. Please reply to the email instead.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) return <div className="portal"><div className="portal__card">Loading…</div></div>;

  if (error) {
    return (
      <div className="portal">
        <div className="portal__card portal__card--message">
          <h1>This link is no longer active</h1>
          <p>{error}</p>
          <p className="portal__muted">Please reply to the email you received and we will send a fresh copy.</p>
        </div>
      </div>
    );
  }

  if (done) {
    return (
      <div className="portal">
        <div className="portal__card portal__card--message">
          <div className="portal__tick">✓</div>
          <h1>Thank you</h1>
          <p>{done.message}</p>
          {done.proformaNumber && (
            <p className="portal__muted">
              Proforma invoice {done.proformaNumber} has been raised and will reach you shortly.
            </p>
          )}
        </div>
      </div>
    );
  }

  const meta = action ? LABELS[action] : null;

  return (
    <div className="portal">
      <div className="portal__card">
        <header className="portal__head">
          <div>
            <div className="portal__label">Quotation</div>
            <h1>{quote.number}</h1>
          </div>
          <div className="portal__amount">{money(quote.grandTotal, quote.currency)}</div>
        </header>

        <div className="portal__meta">
          <span>Dated {day(quote.date)}</span>
          {quote.validUntil && <span>· Valid until {day(quote.validUntil)}</span>}
          {quote.revisionNo > 0 && <span>· Revision {quote.revisionNo}</span>}
        </div>

        {quote.expired && (
          <div className="portal__notice">
            This quotation expired on {day(quote.validUntil)}. Please contact us for an updated one.
          </div>
        )}

        {!quote.canRespond && !quote.expired && (
          <div className="portal__notice">
            A response has already been recorded for this quotation. Contact your sales
            representative if something needs to change.
          </div>
        )}

        <table className="portal__table">
          <thead>
            <tr><th>Item</th><th className="right">Qty</th><th className="right">Rate</th><th className="right">Amount</th></tr>
          </thead>
          <tbody>
            {(quote.lines || []).map((l, i) => (
              <tr key={i}>
                <td>{l.item?.name || l.description}</td>
                <td className="right">{l.quantity}</td>
                <td className="right">{money(l.rate, quote.currency)}</td>
                <td className="right">{money(l.lineTotal, quote.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <dl className="portal__totals">
          <dt>Taxable value</dt><dd>{money(quote.taxableValue, quote.currency)}</dd>
          <dt>Tax</dt><dd>{money(quote.taxTotal, quote.currency)}</dd>
          <dt className="grand">Total</dt><dd className="grand">{money(quote.grandTotal, quote.currency)}</dd>
        </dl>

        {quote.paymentTerms && <p className="portal__terms"><strong>Payment.</strong> {quote.paymentTerms}</p>}
        {quote.deliveryTerms && <p className="portal__terms"><strong>Delivery.</strong> {quote.deliveryTerms}</p>}

        <div className="portal__notice">
          Please contact your Sales representative to accept, decline, or request changes to this quotation.
          Quotation decisions are recorded by our authorised Sales team or administrator.
        </div>
      </div>
    </div>
  );
}
