import { Plus, Trash2 } from "lucide-react";
import { TextInput } from "../primitives.jsx";

export default function ComparisonApproverNames({ value = [], onChange }) {
  return <section className="cmp-approvers">
    <strong>Approver names on sheet</strong>
    <span className="twr-small twr-muted">Recorded names only. ERP award approval is separate.</span>
    {value.map((name, i) => <div className="cmp-approver-row" key={i}>
      <TextInput aria-label={`Approver name ${i + 1}`} maxLength={120} value={name} onChange={e => onChange(value.map((v, j) => j === i ? e.target.value : v))} placeholder="Name as printed" />
      <button type="button" className="btn btn--sm btn--ghost" aria-label={`Remove approver ${i + 1}`} onClick={() => onChange(value.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
    </div>)}
    <button type="button" className="btn btn--sm" disabled={value.length >= 30} onClick={() => onChange([...value, ""])}><Plus size={14} /> Add approver name</button>
  </section>;
}
