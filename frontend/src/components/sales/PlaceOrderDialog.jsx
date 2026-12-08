import { useMemo, useRef, useState } from 'react';
import { quotationsApi } from '../../api/salesApi.js';
import { money } from './primitives.jsx';
import AddressFields, { AddressText, toForm, addressProblem, addressSetter } from './AddressFields.jsx';

/**
 * Place an order from a quotation — the whole of it, or part.
 *
 * One row per quotation line: quoted, already ordered, the balance, and "Order now" (the
 * balance by default). Lines left at 0 stay open on the quotation for a later order. The
 * summary says what this order takes, what stays open, and whether it closes the quotation.
 * Charges are shared by value (the order taking the whole balance takes exactly what is left)
 * and can be changed. The delivery address starts from the PI (Sales may have changed it
 * there), else the lead, else the customer, and can be changed for this order.
 *
 * A quotation not yet accepted is accepted in the same step — placing the order is what locks it.
 */

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const CHARGES = [['freightCharges', 'Freight'], ['packingCharges', 'Packing'], ['otherCharges', 'Other charges']];
const SOURCE = { PROFORMA: 'from the PI', QUOTATION: 'from the quotation', LEAD: 'from the lead', CUSTOMER: 'from the customer master', ORDER: 'set on the order' };
const newKey = () => `qo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** Before-GST value of a quantity of a quotation line — the server's rule (salesTotals.lineValueOf). */
function valueOf(line, qty) {
  const gross = r2(qty * line.rate);
  if (line.discountPercent) return r2(gross - r2((gross * line.discountPercent) / 100));
  const disc = line.quoted > 0 ? r2((line.discountAmount * qty) / line.quoted) : 0;
  return r2(gross - disc);
}

export default function PlaceOrderDialog({ quotation: q, ordering, delivery, onClose, onPlaced }) {
  const lines = ordering?.lines || [];
  const open = lines.filter((l) => l.balance > 0);
  const accepted = q.customerDecision === 'ACCEPTED';
  const part = ordering?.anyOrdered;
  const linked = Boolean(q.inquirySource);

  const [qty, setQty] = useState(() => Object.fromEntries(lines.map((l) => [String(l._id), l.balance > 0 ? String(l.balance) : '0'])));
  const [chargeEdits, setChargeEdits] = useState({});
  const [address, setAddress] = useState(() => toForm(delivery?.address));
  const [editAddress, setEditAddress] = useState(false);
  const [po, setPo] = useState({ number: q.customerPoNumber || '', date: q.customerPoDate ? String(q.customerPoDate).slice(0, 10) : '' });
  const [deliveryDate, setDeliveryDate] = useState('');
  const [channel, setChannel] = useState('PHONE');
  const [confirmNow, setConfirmNow] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const key = useRef(newKey());

  const rows = lines.map((l) => {
    const raw = qty[String(l._id)] ?? '0';
    const n = raw === '' ? 0 : Number(raw);
    const bad = !(n >= 0) || n > l.balance + 1e-9;
    return { ...l, raw, n: bad ? 0 : r3(n), bad, value: bad ? 0 : valueOf(l, r3(n)) };
  });
  const chosen = rows.filter((r) => r.n > 0);
  const anyBad = rows.some((r) => r.bad);
  const valueNow = r2(chosen.reduce((t, r) => t + r.value, 0));
  const balanceValue = r2(open.reduce((t, l) => t + valueOf(l, l.balance), 0));
  const takesAll = open.length > 0 && open.every((l) => { const r = rows.find((x) => String(x._id) === String(l._id)); return r && Math.abs(r.n - l.balance) < 1e-9; });
  const unitsNow = r3(chosen.reduce((t, r) => t + r.n, 0));
  const unitsLeft = r3(rows.reduce((t, r) => t + Math.max(0, r.balance - r.n), 0));

  /* Default charges: the order's share by value of what is left; all of it when this completes the quotation. */
  const charges = useMemo(() => Object.fromEntries(CHARGES.map(([k]) => {
    const left = ordering?.charges?.[k]?.remaining || 0;
    if (chargeEdits[k] !== undefined) return [k, chargeEdits[k]];
    const share = takesAll ? 1 : balanceValue > 0 ? Math.min(1, valueNow / balanceValue) : 0;
    return [k, String(takesAll ? left : r2(left * share))];
  })), [ordering, chargeEdits, takesAll, valueNow, balanceValue]);
  const hasCharges = CHARGES.some(([k]) => (ordering?.charges?.[k]?.quoted || 0) > 0 || Number(charges[k]) > 0);
  const chargeTotal = r2(CHARGES.reduce((t, [k]) => t + (Number(charges[k]) || 0), 0));
  const badCharge = CHARGES.some(([k]) => charges[k] !== '' && !(Number(charges[k]) >= 0));
  const addrProblem = editAddress ? addressProblem(address, 'Delivery address') : null;

  const setAll = (mode) => setQty(Object.fromEntries(lines.map((l) => [String(l._id), mode === 'all' && l.balance > 0 ? String(l.balance) : '0'])));

  const submit = async (e) => {
    e.preventDefault();
    if (busy || anyBad || badCharge || addrProblem || !chosen.length || (linked && !takesAll)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await quotationsApi.placeOrder(q._id, {
        lines: chosen.map((r) => ({ quotationLine: r._id, quantity: r.n })),
        charges: Object.fromEntries(CHARGES.map(([k]) => [k, r2(charges[k])])),
        ...(editAddress ? { shippingAddress: address } : {}),
        customerPoNumber: po.number || undefined,
        customerPoDate: po.date || undefined,
        deliveryDate: deliveryDate || undefined,
        confirm: confirmNow,
        requestKey: key.current,
        ...(accepted ? {} : { acceptance: { channel, comments: `Accepted when order was placed (${channel.toLowerCase().replace(/_/g, ' ')})` } }),
      });
      onPlaced?.(res);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="s-modal__backdrop" onClick={busy ? undefined : onClose}>
      <div className="s-modal s-modal--order" role="dialog" aria-modal="true" aria-labelledby="po-title" onClick={(e) => e.stopPropagation()}>
        <header className="s-order__head">
          <div>
            <h3 className="s-modal__title" id="po-title">{part ? 'Order the balance of' : 'Create order from'} {q.number}</h3>
            <p className="s-muted">
              {linked ? 'This inquiry-linked quotation must be ordered in full to preserve the existing one-inquiry / one-order rule.' : 'Enter what the customer is ordering now. Anything you leave out stays open on the quotation for a later order.'}
              {part && ` ${ordering.orders.length} order${ordering.orders.length === 1 ? '' : 's'} placed so far (${ordering.orders.map((o) => o.number).join(', ')}).`}
            </p>
          </div>
          <div className="s-order__quick">
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setAll('all')}>Order everything left</button>
            {!linked && <button type="button" className="btn btn--sm btn--ghost" onClick={() => setAll('none')}>Clear</button>}
          </div>
        </header>

        {!accepted && (
          <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
            <div>
              <strong>This records the customer's acceptance of {q.number}</strong>
              <p>Placing the order locks the figures; any balance left stays open for further orders.</p>
            </div>
            <label className="s-field" style={{ minWidth: 190, margin: 0 }}><span>How did they confirm?</span>
              <select value={channel} onChange={(e) => setChannel(e.target.value)}>
                <option value="PHONE">Phone call</option>
                <option value="EMAIL_REPLY">Email reply</option>
                <option value="INTERNAL">Meeting or in person</option>
              </select>
            </label>
          </div>
        )}

        <form onSubmit={submit}>
          <div className="s-order__tablewrap">
            <table className="s-table s-order__table">
              <thead>
                <tr>
                  <th>#</th><th>Item</th>
                  <th className="right">Quoted</th><th className="right">Ordered</th><th className="right">Balance</th>
                  <th className="right s-order__now">Order now</th><th className="right">Rate</th><th className="right">Value now</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={String(r._id)} className={r.balance <= 0 ? 's-order__done' : r.n > 0 ? 's-order__on' : ''}>
                    <td className="s-muted" data-label="#">{r.seq}</td>
                    <td data-label="Item">
                      <div className="s-order__item">{r.name}</div>
                      {r.code && <div className="mono s-muted">{r.code}</div>}
                    </td>
                    <td className="right num" data-label="Quoted">{r.quoted} {r.uom?.code || ''}</td>
                    <td className="right num" data-label="Ordered">{r.ordered || '—'}</td>
                    <td className="right num" data-label="Balance">{r.balance > 0 ? r.balance : <span className="s-chip s-chip--good s-chip--sm">fully ordered</span>}</td>
                    <td className="right s-order__now" data-label="Order now">
                      {r.balance > 0 ? (
                        <>
                          <input
                            className="s-order__qty"
                            inputMode="decimal"
                            value={r.raw}
                            readOnly={linked}
                            onChange={(e) => setQty((x) => ({ ...x, [String(r._id)]: e.target.value }))}
                            onFocus={(e) => e.target.select()}
                            aria-label={`Order now: ${r.name}`}
                            aria-invalid={r.bad || undefined}
                          />
                          {r.bad && <div className="s-pay__bad s-order__err">0 to {r.balance}</div>}
                        </>
                      ) : '—'}
                    </td>
                    <td className="right num" data-label="Rate">{money(r.rate, q.currency)}</td>
                    <td className="right num" data-label="Value now">{r.n > 0 ? money(r.value, q.currency) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className={`s-order__summary${takesAll ? ' s-order__summary--all' : ''}`} role="status">
            <div><span className="s-muted">This order</span><strong>{chosen.length} line{chosen.length === 1 ? '' : 's'} · {unitsNow} unit{unitsNow === 1 ? '' : 's'} · {money(valueNow, q.currency)}</strong><small className="s-muted">before GST{chargeTotal ? ` · + ${money(chargeTotal, q.currency)} charges` : ''}</small></div>
            <div><span className="s-muted">Left open on the quotation</span>
              {takesAll
                ? <strong>Nothing — this completes {q.number}; it closes for orders</strong>
                : <strong>{unitsLeft} unit{unitsLeft === 1 ? '' : 's'} · {money(r2(balanceValue - valueNow), q.currency)}</strong>}
              {!takesAll && <small className="s-muted">order it later, or close the balance on the quotation</small>}
            </div>
          </div>

          {hasCharges && (
            <fieldset className="s-order__box">
              <legend>Charges on this order</legend>
              <div className="s-pay__form">
                {CHARGES.map(([k, label]) => {
                  const c = ordering?.charges?.[k] || { quoted: 0, remaining: 0 };
                  if (!c.quoted && !Number(charges[k])) return null;
                  return (
                    <label key={k} className="s-field"><span>{label}</span>
                      <input inputMode="decimal" value={charges[k]} onChange={(e) => setChargeEdits((x) => ({ ...x, [k]: e.target.value }))} aria-invalid={!(Number(charges[k]) >= 0) || undefined} />
                      <small className="s-muted">{money(c.remaining, q.currency)} of {money(c.quoted, q.currency)} left on the quotation{chargeEdits[k] === undefined ? (takesAll ? ' · all of it' : ' · share by value') : ''}</small>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}

          <fieldset className="s-order__box">
            <legend>Deliver to</legend>
            {!editAddress ? (
              <div className="s-order__addr">
                <AddressText value={delivery?.address} />
                <div className="s-order__addrside">
                  {delivery?.source && <span className="s-muted">{SOURCE[delivery.source]}{delivery.from ? ` ${delivery.from}` : ''}</span>}
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => setEditAddress(true)}>{delivery?.address ? 'Change for this order' : 'Add the address'}</button>
                </div>
              </div>
            ) : (
              <>
                <AddressFields value={address} onField={addressSetter(setAddress)} />
                {addrProblem && <div className="s-pay__bad">{addrProblem}</div>}
                <button type="button" className="btn btn--sm btn--ghost" onClick={() => { setEditAddress(false); setAddress(toForm(delivery?.address)); }}>Use {delivery?.address ? 'the address above' : 'no address'} instead</button>
              </>
            )}
          </fieldset>

          <div className="s-pay__form">
            <label className="s-field"><span>Customer PO no.</span><input value={po.number} onChange={(e) => setPo((x) => ({ ...x, number: e.target.value }))} placeholder="optional" /></label>
            <label className="s-field"><span>PO date</span><input type="date" value={po.date} onChange={(e) => setPo((x) => ({ ...x, date: e.target.value }))} /></label>
            <label className="s-field"><span>Delivery date</span><input type="date" value={deliveryDate} onChange={(e) => setDeliveryDate(e.target.value)} /></label>
          </div>
          <label className="s-check"><input type="checkbox" checked={confirmNow} onChange={(e) => setConfirmNow(e.target.checked)} /> Confirm now and release to Design / production (if the PO and documents are in order)</label>

          {error && <div className="s-pay__bad" role="alert" style={{ marginTop: 10 }}>{error}</div>}
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="submit" className="btn btn--success" disabled={busy || anyBad || badCharge || Boolean(addrProblem) || !chosen.length || (linked && !takesAll)}>
              {busy ? 'Placing…' : `${takesAll && !part ? 'Create order' : takesAll ? 'Order the balance' : 'Place part order'} (${chosen.length} line${chosen.length === 1 ? '' : 's'})`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
