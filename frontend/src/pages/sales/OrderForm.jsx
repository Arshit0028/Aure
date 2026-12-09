import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ordersApi } from '../../api/salesApi.js';
import { leaveFlash } from '../../api/businessDocumentsApi.js';
import DocumentForm from '../../components/sales/DocumentForm.jsx';
import CustomerPoPicker, { poFileProblem, uploadCustomerPo } from '../../components/CustomerPoPicker.jsx';

/**
 * Manual order punching — a customer PO that arrived without a preceding quotation, or a
 * repeat order. Orders that came from a quotation or proforma are created by those screens.
 *
 * With an id it edits a draft order (the order page's Edit button, which had no screen
 * behind it). Only the commercial fields are sent; the PO number stays in step with the
 * PO document, so it is changed through Customer documents on the order page.
 *
 * The customer's PO file is attached here too. It is uploaded straight after
 * the order is created, and before it is confirmed — confirmation needs a PO
 * on file. Anything that would refuse the PO file is checked BEFORE the order
 * is created, so a refusal never leaves a stray draft behind that a second
 * save would duplicate.
 */
/* What the edit form may change on a draft order. Status, approval, confirmation and the
   roll-ups are the server's, and the PO number follows the attached PO document. */
const EDITABLE_FIELDS = [
  'customer', 'lead', 'currency', 'exchangeRate', 'placeOfSupply', 'customerGstin', 'deliveryDate',
  'lines', 'freightCharges', 'packingCharges', 'otherCharges', 'paymentTerms', 'deliveryTerms',
  'warrantyTerms', 'terms', 'notes', 'priority', 'billingAddress', 'shippingAddress',
];

export default function OrderForm() {
  const navigate = useNavigate();
  const { id } = useParams();
  const isEdit = Boolean(id);
  const [poFile, setPoFile] = useState(null);
  const [initial, setInitial] = useState(null);
  const [loading, setLoading] = useState(isEdit);
  const [locked, setLocked] = useState(null);

  useEffect(() => {
    if (!isEdit) return;
    ordersApi.get(id)
      .then((res) => {
        const o = res.data.order;
        if (o.status !== 'DRAFT' || o.confirmedAt) {
          setLocked(`${o.number} is ${o.confirmedAt ? 'confirmed' : o.status.toLowerCase().replace(/_/g, ' ')} and can no longer be edited.`);
        }
        setInitial(o);
      })
      .catch((err) => setLocked(err.message || 'The order could not be loaded.'))
      .finally(() => setLoading(false));
  }, [id, isEdit]);

  const saveEdit = async (payload, { submit }) => {
    const body = Object.fromEntries(EDITABLE_FIELDS.filter((k) => payload[k] !== undefined).map((k) => [k, payload[k]]));
    await ordersApi.update(id, body);
    if (submit) {
      try {
        await ordersApi.confirm(id, {});
      } catch (err) {
        leaveFlash(id, `The changes were saved but the order was not confirmed: ${err.message}`);
      }
    }
    navigate(`/sales/orders/${id}`);
  };

  const save = async (payload, { submit }) => {
    const poNumber = String(payload.customerPoNumber || '').trim();
    if (poFile) {
      const problem = poFileProblem(poFile);
      if (problem) throw new Error(problem);
      if (!poNumber || !payload.customerPoDate) throw new Error('Enter the customer PO number and PO date for the attached PO.');
    }

    const res = await ordersApi.create(payload);
    const savedId = res.data._id;

    /* From here on the order exists: every outcome lands on its page, never back
       on this form, so the order cannot be punched twice. */
    if (poFile) {
      const poError = await uploadCustomerPo({ orderId: savedId, file: poFile, poNumber, poDate: payload.customerPoDate });
      if (poError) { navigate(`/sales/orders/${savedId}`, { state: { justPunched: true } }); return; } // the order page says why
    }
    if (submit) {
      try {
        await ordersApi.confirm(savedId, {});
      } catch (err) {
        leaveFlash(savedId, `The order was saved as a draft but not confirmed: ${err.message}`);
      }
    }
    /* Round 122: the order page offers to mail it to the shop floor straight away. */
    navigate(`/sales/orders/${savedId}`, { state: { justPunched: true } });
  };

  return (
    <DocumentForm
      kind="ORDER"
      title={isEdit ? `Edit ${initial?.number || 'sales order'}` : 'Punch a sales order'}
      initial={initial}
      loading={loading}
      lockedMessage={locked}
      onSave={isEdit ? saveEdit : save}
      onCancel={() => navigate(-1)}
      submitLabel={isEdit ? 'Save and confirm' : 'Punch and confirm'}
      extraHeaderFields={({ form, set }) => (
        <>
          {isEdit ? (
            <p className="s-muted">
              Customer PO {initial?.customerPoNumber || 'not entered'}
              {initial?.customerPoDate ? ` dated ${String(initial.customerPoDate).slice(0, 10)}` : ''}. The PO number follows the
              PO document — attach or replace it under Customer documents on the order page.
            </p>
          ) : (
            <>
              <div className="s-field__row">
                <label className="s-field">
                  <span>Customer PO number</span>
                  <input value={form.customerPoNumber || ''} onChange={set('customerPoNumber')} />
                </label>
                <label className="s-field">
                  <span>PO date</span>
                  <input type="date" value={form.customerPoDate || ''} onChange={set('customerPoDate')} />
                </label>
              </div>
              <CustomerPoPicker file={poFile} onChange={setPoFile} poNumber={form.customerPoNumber} poDate={form.customerPoDate} />
            </>
          )}
          <label className="s-field">
            <span>Priority</span>
            <select value={form.priority || 'NORMAL'} onChange={set('priority')}>
              <option value="LOW">Low</option>
              <option value="NORMAL">Normal</option>
              <option value="HIGH">High</option>
              <option value="URGENT">Urgent</option>
            </select>
          </label>
          <p className="s-muted">
            Confirming this order releases it to production and store automatically. It needs the
            customer's PO (or letter of intent) attached.
          </p>
        </>
      )}
    />
  );
}
