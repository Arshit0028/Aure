import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { leadsApi, fetchReference } from '../../api/salesApi.js';
import { Skeleton, ErrorNote } from '../../components/sales/primitives.jsx';
import { GST_STATES } from '../../components/sales/DocumentForm.jsx';

/**
 * Lead create and edit.
 *
 * Contacts are a repeating group rather than three flat fields because an industrial enquiry
 * routinely involves a purchase contact and a technical one, and losing the second is how
 * quotations end up addressed to the wrong person.
 */

const SOURCES = ['WEBSITE', 'REFERRAL', 'COLD_CALL', 'EXHIBITION', 'EXISTING_CUSTOMER', 'MARKETPLACE', 'EMAIL_CAMPAIGN', 'WALK_IN', 'OTHER'];
const STAGES = ['NEW', 'CONTACTED', 'QUALIFIED', 'NEGOTIATION'];

const blankContact = () => ({ key: Math.random().toString(36).slice(2), name: '', designation: '', phone: '', email: '', isPrimary: false });
const blankAddress = () => ({ line1: '', line2: '', city: '', state: '', stateCode: '', pincode: '', country: 'India' });
const isIndia = (c) => !c || /^(in|ind|india)$/i.test(String(c).trim());
/* An address from the lead (object, or older free text) as form fields. */
const toForm = (a) => (!a ? blankAddress() : typeof a === 'string' ? { ...blankAddress(), line1: a } : { ...blankAddress(), ...a });
const isEmpty = (a) => !a || !['line1', 'line2', 'city', 'state', 'stateCode', 'pincode'].some((k) => String(a[k] || '').trim());
/** What is wrong with an address, or null. Mirrors the server's check. */
const addressProblem = (a, label) => {
  if (isEmpty(a)) return null;
  if (!String(a.line1 || '').trim()) return `${label}: give the building / street (line 1).`;
  if (a.pincode && isIndia(a.country) && !/^[1-9]\d{5}$/.test(String(a.pincode).replace(/\s+/g, ''))) return `${label}: the PIN code should be 6 digits.`;
  return null;
};

export default function LeadForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isEdit = Boolean(id);

  const [form, setForm] = useState({
    title: '', companyName: '', source: 'WEBSITE', stage: 'NEW',
    priority: 'NORMAL', estimatedValue: '', probability: 25, currency: 'INR',
    gstin: '', industry: '', notes: '',
    contacts: [{ ...blankContact(), isPrimary: true }],
    nextFollowUpAt: '',
    billingAddress: blankAddress(),
    shippingAddress: blankAddress(),
    differentDelivery: false
  });
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(isEdit);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    fetchReference('users', '?limit=200').then(setUsers);
  }, []);

  useEffect(() => {
    if (!isEdit) return;
    leadsApi.get(id)
      .then((res) => {
        const lead = res.data;
        setForm({
          ...form,
          ...lead,
          owner: lead.owner?._id || lead.owner || '',
          nextFollowUpAt: lead.nextFollowUpAt ? new Date(lead.nextFollowUpAt).toISOString().slice(0, 10) : '',
          contacts: (lead.contacts || []).length
            ? lead.contacts.map((c) => ({ ...c, key: c._id || Math.random().toString(36).slice(2) }))
            : [{ ...blankContact(), isPrimary: true }],
          billingAddress: toForm(lead.billingAddress),
          shippingAddress: toForm(lead.shippingAddress),
          differentDelivery: !isEmpty(lead.shippingAddress)
        });
      })
      .catch(setError)
      .finally(() => setLoading(false));
  }, [id, isEdit]);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const setContact = (key, field, value) => setForm((f) => ({
    ...f,
    contacts: f.contacts.map((c) => {
      if (c.key !== key) return c;
      return { ...c, [field]: value };
    })
  }));

  /** Exactly one contact is primary — selecting a new one clears the old. */
  const makePrimary = (key) => setForm((f) => ({
    ...f,
    contacts: f.contacts.map((c) => ({ ...c, isPrimary: c.key === key }))
  }));

  const setAddr = (which, field) => (e) => {
    const value = e.target.value;
    setForm((f) => {
      const next = { ...f[which], [field]: value };
      if (field === 'stateCode') next.state = GST_STATES.find((st) => st.code === value)?.name || '';
      return { ...f, [which]: next };
    });
  };

  /* The state follows the GSTIN (its first two digits) until someone picks one. */
  useEffect(() => {
    const code = String(form.gstin || '').trim().slice(0, 2);
    if (!form.billingAddress.stateCode && GST_STATES.some((st) => st.code === code)) {
      setForm((f) => (f.billingAddress.stateCode ? f : {
        ...f, billingAddress: { ...f.billingAddress, stateCode: code, state: GST_STATES.find((st) => st.code === code)?.name || '' }, stateFromGstin: true
      }));
    }
  }, [form.gstin]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const { differentDelivery, stateFromGstin, ...rest } = form;
      const problem = addressProblem(form.billingAddress, 'Address') || (differentDelivery ? addressProblem(form.shippingAddress, 'Delivery address') : null);
      if (problem) throw new Error(problem);
      const payload = {
        ...rest,
        estimatedValue: Number(form.estimatedValue) || 0,
        probability: Number(form.probability) || 0,
        contacts: form.contacts
          .filter((c) => c.name || c.email || c.phone)
          .map(({ key, _id, ...c }) => c),
        billingAddress: isEmpty(form.billingAddress) ? null : form.billingAddress,
        shippingAddress: differentDelivery && !isEmpty(form.shippingAddress) ? form.shippingAddress : null
      };
      if (!payload.companyName && !payload.title) throw new Error('Give the lead a company name or a title.');

      const res = isEdit ? await leadsApi.update(id, payload) : await leadsApi.create(payload);
      navigate(`/sales/leads/${res.data._id}`);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="page"><Skeleton rows={7} /></div>;

  return (
    <div className="page s-form">
      <header className="s-dash__head">
        <div><h1>{isEdit ? `Edit ${form.number || 'lead'}` : 'New lead'}</h1></div>
        <div className="s-actionbar">
          <button className="btn btn--ghost" onClick={() => navigate(-1)}>Cancel</button>
          <button className="btn btn--primary" disabled={saving} onClick={save}>
            {saving ? 'Saving…' : isEdit ? 'Save changes' : 'Create lead'}
          </button>
        </div>
      </header>

      <ErrorNote error={error} />

      <div className="s-form__grid">
        <section className="card">
          <div className="card__head"><h2>The enquiry</h2></div>
          <div className="card__body">
            <label className="s-field">
              <span>Company</span>
              <input value={form.companyName || ''} onChange={set('companyName')} placeholder="Who is asking" />
            </label>
            <label className="s-field">
              <span>What they want</span>
              <input value={form.title || ''} onChange={set('title')} placeholder="e.g. 200 machined housings, annual rate contract" />
            </label>
            <div className="s-field__row">
              <label className="s-field">
                <span>Source</span>
                <select value={form.source} onChange={set('source')}>
                  {SOURCES.map((s) => <option key={s} value={s}>{s.toLowerCase().replace(/_/g, ' ')}</option>)}
                </select>
              </label>
              <label className="s-field">
                <span>Stage</span>
                <select value={form.stage} onChange={set('stage')}>
                  {STAGES.map((s) => <option key={s} value={s}>{s.toLowerCase()}</option>)}
                </select>
              </label>
            </div>
            <label className="s-field">
              <span>GSTIN</span>
              <input className="mono" value={form.gstin || ''} onChange={set('gstin')} placeholder="Optional" />
            </label>
          </div>
        </section>

        <section className="card">
          <div className="card__head"><h2>Value and ownership</h2></div>
          <div className="card__body">
            <div className="s-field__row">
              <label className="s-field">
                <span>Estimated value</span>
                <input type="number" value={form.estimatedValue} onChange={set('estimatedValue')} />
              </label>
              <label className="s-field">
                <span>Probability %</span>
                <input type="number" min={0} max={100} value={form.probability} onChange={set('probability')} />
              </label>
            </div>
            <div className="s-field__row">
              <label className="s-field">
                <span>Owner</span>
                <select value={form.owner || ''} onChange={set('owner')}>
                  <option value="">Me</option>
                  {users.map((u) => <option key={u._id} value={u._id}>{u.name}</option>)}
                </select>
              </label>
              <label className="s-field">
                <span>Priority</span>
                <select value={form.priority} onChange={set('priority')}>
                  <option value="LOW">Low</option>
                  <option value="NORMAL">Normal</option>
                  <option value="HIGH">High</option>
                  <option value="URGENT">Urgent</option>
                </select>
              </label>
            </div>
            <label className="s-field">
              <span>Next follow-up</span>
              <input type="date" value={form.nextFollowUpAt || ''} onChange={set('nextFollowUpAt')} />
            </label>
          </div>
        </section>

        <section className="card s-form__wide">
          <div className="card__head"><h2>Address</h2></div>
          <div className="card__body">
            <AddressFields value={form.billingAddress} onField={(f) => setAddr('billingAddress', f)} hint={form.stateFromGstin && form.billingAddress.stateCode ? 'State taken from the GSTIN' : null} />
            <label className="s-check" style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0 10px' }}>
              <input type="checkbox" checked={form.differentDelivery} onChange={(e) => setForm((f) => ({ ...f, differentDelivery: e.target.checked }))} />
              <span>Deliver to a different address</span>
            </label>
            {form.differentDelivery && (
              <>
                <h3 className="s-subhead" style={{ fontSize: 13, margin: '6px 0 8px' }}>Delivery address</h3>
                <AddressFields value={form.shippingAddress} onField={(f) => setAddr('shippingAddress', f)} />
              </>
            )}
            <p className="s-muted" style={{ marginBottom: 0 }}>
              Saved on the lead and on the customer record (customer master) — where the customer has no address yet. The quotation prints it under the customer's name.
            </p>
          </div>
        </section>

        <section className="card s-form__wide">
          <div className="card__head">
            <h2>Contacts</h2>
            <button
              className="btn btn--ghost btn--sm"
              onClick={() => setForm((f) => ({ ...f, contacts: [...f.contacts, blankContact()] }))}
            >
              Add contact
            </button>
          </div>
          <div className="card__body card__body--flush">
            <table className="s-table s-table--edit">
              <thead>
                <tr><th>Name</th><th>Designation</th><th>Phone</th><th>Email</th><th>Primary</th><th /></tr>
              </thead>
              <tbody>
                {form.contacts.map((c) => (
                  <tr key={c.key}>
                    <td><input value={c.name || ''} onChange={(e) => setContact(c.key, 'name', e.target.value)} /></td>
                    <td><input value={c.designation || ''} onChange={(e) => setContact(c.key, 'designation', e.target.value)} /></td>
                    <td><input value={c.phone || ''} onChange={(e) => setContact(c.key, 'phone', e.target.value)} /></td>
                    <td><input type="email" value={c.email || ''} onChange={(e) => setContact(c.key, 'email', e.target.value)} /></td>
                    <td>
                      <input type="radio" name="primaryContact" checked={Boolean(c.isPrimary)} onChange={() => makePrimary(c.key)} />
                    </td>
                    <td>
                      <button
                        className="btn btn--ghost btn--sm"
                        onClick={() => setForm((f) => ({
                          ...f,
                          contacts: f.contacts.length > 1 ? f.contacts.filter((x) => x.key !== c.key) : f.contacts
                        }))}
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="s-muted" style={{ padding: '10px 14px' }}>
              The primary contact's email is what the quotation is addressed to by default.
            </p>
          </div>
        </section>

        <section className="card s-form__wide">
          <div className="card__head"><h2>Notes</h2></div>
          <div className="card__body">
            <label className="s-field">
              <span>Anything worth remembering</span>
              <textarea rows={4} value={form.notes || ''} onChange={set('notes')} />
            </label>
          </div>
        </section>
      </div>
    </div>
  );
}

/** One address: street, area, city, state (GST list), PIN, country. */
function AddressFields({ value, onField, hint }) {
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
