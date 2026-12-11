import { useState } from 'react';
import AddressFields, { toForm, addressProblem, addressSetter } from './AddressFields.jsx';

/** Change where the goods go. */
export default function DeliveryAddressDialog({ title, initial, busy, onClose, onSave, requireReason = false }) {
  const [address, setAddress] = useState(() => toForm(initial));
  const [reason,setReason]=useState('');
  const problem = addressProblem(address, 'Delivery address') || (!String(address.line1 || '').trim() ? 'Give the building / street (line 1).' : null);
  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal s-modal--wide" role="dialog" aria-modal="true" aria-labelledby="addr-title" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title" id="addr-title">{title}</h3>
        <form onSubmit={(e) => { e.preventDefault(); if (!busy && !problem && (!requireReason || reason.trim().length>=10)) onSave(address,reason.trim()); }}>
          <AddressFields value={address} onField={addressSetter(setAddress)} />
          {problem && String(address.line1 || '').trim() && <div className="s-pay__bad">{problem}</div>}
          {requireReason&&<><p className="s-muted">This amendment is audited and follows the existing Design review and costing restrictions.</p><label className="s-field"><span>Reason for amendment (minimum 10 characters)</span><textarea value={reason} onChange={e=>setReason(e.target.value)} required minLength={10} maxLength={1000}/></label></>}
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={busy || Boolean(problem) || (requireReason && reason.trim().length<10)}>{busy ? 'Saving…' : 'Save address'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
