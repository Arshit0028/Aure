import { Field, TextInput, TextArea } from "../primitives.jsx";

export default function InvoiceShipToFields({ values, onChange, states, defaultAddress, readOnly = false }) {
  const custom = Boolean(values.shipToAddress || values.shipToStateCode || values.shipToPincode);
  return (
    <fieldset className="shi-set" disabled={readOnly}>
      <legend>Ship To · delivery site</legend>
      <p className="muted cr-small">Invoice only. The customer's permanent Bill To address stays unchanged. Leave all fields empty to use the existing customer address.</p>
      {!custom && <p className="cr-small" style={{ whiteSpace: "pre-line" }}><b>Default Ship To:</b>{" "}{(defaultAddress || []).join("\n") || "No address recorded"}</p>}
      <Field label="Site address" hint="Building / site, street and city. Up to four lines.">
        <TextArea rows={3} maxLength={300} value={values.shipToAddress || ""} onChange={e => onChange({ shipToAddress: e.target.value })} placeholder="Enter this invoice's delivery site" />
      </Field>
      <div className="dsk-form-grid">
        <Field label="Delivery state">
          <select className="input" value={values.shipToStateCode || ""} onChange={e => onChange({ shipToStateCode: e.target.value })}>
            <option value="">Choose state…</option>
            {Object.entries(states || {}).map(([code, name]) => <option key={code} value={code}>{code} · {name}</option>)}
          </select>
        </Field>
        <Field label="Delivery PIN"><TextInput inputMode="numeric" maxLength={6} value={values.shipToPincode || ""} onChange={e => onChange({ shipToPincode: e.target.value })} /></Field>
      </div>
      {custom && !readOnly && <button type="button" className="btn btn--ghost btn--sm" onClick={() => onChange({ shipToAddress: "", shipToStateCode: "", shipToPincode: "" })}>Use default address</button>}
      <p className="muted cr-small">For a custom site, complete all three fields. Verify place of supply separately; it controls GST. The site is locked after posting.</p>
    </fieldset>
  );
}
