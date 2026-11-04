import { GST_STATES } from './DocumentForm.jsx';

/**
 * Address entry and display shared by the lead, the PI and the sales order.
 *
 * An address is { line1, line2, city, state, stateCode, pincode, country } — the shape a lead keeps
 * and the server checks (services/partyAddress.js normaliseAddress). Older documents and the
 * customer master hold free text; that is shown as text and edited as line 1.
 */

export const blankAddress = () => ({ line1: '', line2: '', city: '', state: '', stateCode: '', pincode: '', country: 'India' });
const isIndia = (c) => !c || /^(in|ind|india)$/i.test(String(c).trim());
/* An address (object, or older free text) as form fields. */
export const toForm = (a) => (!a ? blankAddress() : typeof a === 'string' ? { ...blankAddress(), line1: a } : { ...blankAddress(), ...a });
export const isEmpty = (a) => !a || (typeof a === 'string' ? !a.trim() : !['line1', 'line2', 'city', 'state', 'stateCode', 'pincode'].some((k) => String(a[k] || '').trim()));
/** What is wrong with an address, or null. Mirrors the server's check. */
export const addressProblem = (a, label) => {
  if (isEmpty(a)) return null;
  if (!String(a.line1 || '').trim()) return `${label}: give the building / street (line 1).`;
  if (a.pincode && isIndia(a.country) && !/^[1-9]\d{5}$/.test(String(a.pincode).replace(/\s+/g, ''))) return `${label}: the PIN code should be 6 digits.`;
  return null;
};

/** The address as lines of text. */
export function addressLines(a) {
  if (!a) return [];
  if (typeof a === 'string') return a.split(/\n/).map((s) => s.trim()).filter(Boolean);
  const state = a.state || GST_STATES.find((s) => s.code === a.stateCode)?.name;
  const place = `${[a.city, state].filter(Boolean).join(', ')}${a.pincode ? ` ${a.pincode}` : ''}`.trim();
  return [a.line1, a.line2, place, isIndia(a.country) ? '' : a.country].filter(Boolean);
}

export function AddressText({ value, className = '' }) {
  const lines = addressLines(value);
  if (!lines.length) return <span className="s-muted">No address recorded</span>;
  return <address className={`s-addrtext ${className}`}>{lines.map((l, i) => <span key={i}>{l}</span>)}</address>;
}

export default function AddressFields({ value, onField, hint }) {
  return (
    <div className="s-addr">
      <label className="s-field s-addr__wide">
        <span>Building / street *</span>
        <input value={value.line1 || ''} onChange={onField('line1')} placeholder="Plot / building, street" autoComplete="address-line1" />
      </label>
      <label className="s-field s-addr__wide">
        <span>Area / landmark</span>
        <input value={value.line2 || ''} onChange={onField('line2')} placeholder="Industrial area, landmark" autoComplete="address-line2" />
      </label>
      <label className="s-field">
        <span>City</span>
        <input value={value.city || ''} onChange={onField('city')} autoComplete="address-level2" />
      </label>
      <label className="s-field">
        <span>State</span>
        <select value={value.stateCode || ''} onChange={onField('stateCode')}>
          <option value="">Choose a state</option>
          {GST_STATES.map((st) => <option key={st.code} value={st.code}>{st.name}</option>)}
        </select>
        {hint && <small className="s-muted" style={{ color: 'var(--s-good)' }}>{hint}</small>}
      </label>
      <label className="s-field">
        <span>PIN code</span>
        <input value={value.pincode || ''} onChange={onField('pincode')} inputMode="numeric" maxLength={10} autoComplete="postal-code" />
      </label>
      <label className="s-field">
        <span>Country</span>
        <input value={value.country || ''} onChange={onField('country')} autoComplete="country-name" />
      </label>
    </div>
  );
}

/** The onField handler for an address kept in React state: addressSetter(setAddress)('city') → onChange. */
export const addressSetter = (setValue) => (field) => (e) => {
  const v = e.target.value;
  setValue((a) => ({
    ...a,
    [field]: v,
    ...(field === 'stateCode' ? { state: GST_STATES.find((s) => s.code === v)?.name || '' } : {}),
  }));
};
