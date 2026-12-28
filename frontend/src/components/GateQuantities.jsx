export default function GateQuantities({ lines, qty, onChange }) {
  return (
    <div style={{ overflowX: "auto", marginBlock: 12 }}>
      <p>Enter only the quantities on this vehicle’s invoice. Leave other lines blank.</p>
      <table className="grid-table">
        <thead><tr><th>#</th><th>Material</th><th>Ordered</th><th>Accepted</th><th>At gate / QC / awaiting post</th><th>Available</th><th>Invoice qty</th></tr></thead>
        <tbody>{lines.map((l, index) => (
          <tr key={l._id}>
            <td>{index + 1}</td>
            <td>{typeof l.item === "string" ? l.item : [l.item?.sku, l.item?.name || l.description].filter(Boolean).join(" · ")}</td>
            <td>{l.orderedQty}</td><td>{l.acceptedQty}</td><td>{l.inProcessQty}</td>
            <td>{l.outstandingQty} {typeof l.uom === "string" ? l.uom : l.uom?.code}</td>
            <td>{l.outstandingQty > 0 ? (
              <input className="input" type="number" min="0" max={l.outstandingQty} step="any"
                style={{ width: 100 }} aria-label={`Invoice quantity for PO line ${index + 1}`}
                value={qty[l._id] ?? ""} onChange={(e) => onChange({ ...qty, [l._id]: e.target.value })} />
            ) : "—"}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}
