import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ordersApi } from '../../api/salesApi.js';
import { leaveFlash } from '../../api/businessDocumentsApi.js';
import DocumentForm from '../../components/sales/DocumentForm.jsx';
import CustomerPoPicker, { poFileProblem, uploadCustomerPo } from '../../components/CustomerPoPicker.jsx';

/**
 * Manual order punching — a customer PO that arrived without a preceding quotation, or a
 * repeat order. Orders that came from a quotation or proforma are created by those screens,
 * never here, so this form only ever creates.
 *
 * The customer's PO file is attached here too. It is uploaded straight after
 * the order is created, and before it is confirmed — confirmation needs a PO
 * on file. Anything that would refuse the PO file is checked BEFORE the order
 * is created, so a refusal never leaves a stray draft behind that a second
 * save would duplicate.
 */
export default function OrderForm() {
  const navigate = useNavigate();
  const [poFile, setPoFile] = useState(null);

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
      if (poError) { navigate(`/sales/orders/${savedId}`); return; } // the order page says why
    }
    if (submit) {
      try {
        await ordersApi.confirm(savedId, {});
      } catch (err) {
        leaveFlash(savedId, `The order was saved as a draft but not confirmed: ${err.message}`);
      }
    }
    navigate(`/sales/orders/${savedId}`);
  };

  return (
    <DocumentForm
      kind="ORDER"
      title="Punch a sales order"
      initial={null}
      onSave={save}
      onCancel={() => navigate(-1)}
      submitLabel="Punch and confirm"
      extraHeaderFields={({ form, set }) => (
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
