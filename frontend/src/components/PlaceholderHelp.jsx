/**
 * The plant placeholders a quotation text or terms template may use — filled
 * from the document's own plant at print time. Kept in step with
 * backend/src/services/pdf/plantPlaceholders.js.
 */
export const PLACEHOLDERS = [
  ["plant.legalName", "Legal name"], ["plant.shortName", "Trade name or first word"], ["plant.gstin", "GSTIN"],
  ["plant.pan", "PAN"], ["plant.cin", "CIN"], ["plant.tan", "TAN"], ["plant.address", "Full address"],
  ["plant.phone", "Phone"], ["plant.email", "Email"], ["plant.signatory", "Signatory"],
  ["bank.name", "Bank"], ["bank.branch", "Branch"], ["bank.accountNumber", "Account no."], ["bank.ifsc", "IFSC"],
  ["doc.number", "Document no."], ["doc.validUntil", "Valid until"],
];

export default function PlaceholderHelp() {
  return (
    <details style={{ margin: "10px 0" }}>
      <summary className="dc-step__meta" style={{ cursor: "pointer" }}>
        Placeholders — filled from the document's own plant when it prints
      </summary>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
        {PLACEHOLDERS.map(([k, label]) => (
          <code key={k} title={label} className="dc-badge dc-badge--muted" style={{ userSelect: "all" }}>{`{{${k}}}`}</code>
        ))}
      </div>
      <div className="dc-step__meta" style={{ marginTop: 6 }}>
        Add <code>|upper</code> for capitals, e.g. <code>{"{{plant.legalName|upper}}"}</code>. A placeholder the plant has no value for stays visible in the preview, so gaps are seen before a customer does.
      </div>
    </details>
  );
}

