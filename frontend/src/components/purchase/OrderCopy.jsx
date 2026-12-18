import { useState } from "react";
import { Modal } from "../primitives.jsx";
import { post } from "../../api/client.js";
import { readTerms } from "../../lib/termsImport.js";

const fields = {width:"100%", minWidth:0, padding:9, borderRadius:9, boxSizing:"border-box"};
export default function OrderCopy({po,close,saved}) {
  const [clauses,setClauses] = useState((po.terms||[]).map(c=>({heading:c.heading||"",text:c.body||""})));
  const [cats,setCats] = useState(po.lines.map(l=>l.catalogueNo||""));
  const [clear,setClear] = useState(false);
  const [busy,setBusy] = useState(false);
  const [checked,confirm] = useState(false);
  const [message,report] = useState("");
  const pending=po.status==="PENDING_APPROVAL";
  async function load(e) {
    const file=e.target.files?.[0];
    e.target.value="";
    if(!file)return;
    setBusy(true); confirm(false); report("");
    try {
      if (/\.json$/i.test(file.name)) {
        if(file.size>1000000) throw Error("Choose a PO review file under 1 MB.");
        const d=JSON.parse(await file.text());
        if(d.number!==po.number || d.subTotal!==po.subTotal || d.grandTotal!==po.grandTotal ||
          d.supplier!==po.supplier?.code || !Array.isArray(d.lines) || d.lines.length!==po.lines.length ||
          !Array.isArray(d.clauses) || !d.clauses.length || d.clauses.some(c=>typeof c?.heading!=="string"||typeof c?.text!=="string"))
          throw Error("Check the order, supplier, totals and clauses in this file.");
        const numbers=po.lines.map((l,i)=>{
          const r=d.lines[i];
          if(!r || r.sku!==l.item?.sku || r.quantity!==l.quantity || Math.round(l.rate*100)!==Math.round(r.rate*100) ||
            typeof r.catalogueNo!=="string") throw Error("Check SKU, quantity and rate on line "+(i+1)+". No changes were imported.");
          return r.catalogueNo;
        });
        setCats(numbers);setClauses(d.clauses);
      } else setClauses((await readTerms(file)).clauses);
    } catch(err) { report(err.message); }
    finally { setBusy(false); }
  }
  async function save() {
    if(!checked||busy)return;
    setBusy(true);report("");
    try {
      await post(`/purchase/orders/${po._id}/terms`,{expectedUpdatedAt:po.updatedAt,
        expectedRequest:po.approval?.requestId||null,clearPaymentDays:clear,
        orderCopy:{number:po.number,subTotal:po.subTotal,grandTotal:po.grandTotal,clauses,
          lines:po.lines.map((l,i)=>({id:l._id,quantity:l.quantity,rate:l.rate,catalogueNo:cats[i]}))}
      },{silent:true});
      await saved();
    } catch(err) { report(err.message); setBusy(false); }
  }
  return <Modal open width={800} title={"Edit "+po.number} onClose={busy?undefined:close}
    footer={<><button className="btn" disabled={busy} onClick={close}>Cancel</button>
      <button className="btn btn-signal" disabled={busy||!checked||!clauses.length||clauses.some(c=>!c.text.trim())}
        onClick={save}>{pending?"Save and restart approval":"Save this PO"}</button></>}>
    <p>Only this PO changes. The shared template, item master and prices stay unchanged.
      {pending && " Saving cancels the current request and restarts approval at step one."}</p>
    <fieldset disabled={busy} style={{border:0,minWidth:0,padding:0,display:"grid",gap:12}} onChange={()=>confirm(false)}>
      <label>Import clauses (.docx, .txt) or a complete PO review file (.json)
        <input type="file" style={fields} accept=".docx,.txt,.json" onChange={load}/></label>
      {po.paymentTerms && <strong>Separate payment text · {po.paymentTerms}</strong>}
      {po.paymentTermDays!=null && <label><input type="checkbox" checked={clear} onChange={e=>setClear(e.target.checked)}/> Remove separate payment period of {po.paymentTermDays} days</label>}
      <details open><summary>Terms and Conditions · {clauses.length} entries</summary>
        {clauses.map((c,i)=><div key={i} style={{marginTop:12}}>
          <input style={fields} aria-label={"Heading "+(i+1)} value={c.heading} maxLength={120}
            onChange={e=>setClauses(clauses.map((v,j)=>i===j?{...v,heading:e.target.value}:v))}/>
          <textarea style={fields} rows={4} maxLength={2000} aria-label={"Clause "+(i+1)} value={c.text}
            onChange={e=>setClauses(clauses.map((v,j)=>i===j?{...v,text:e.target.value}:v))}/>
          <button className="btn btn-sm" onClick={()=>{confirm(false);setClauses(clauses.filter((_,j)=>i!==j));}}>Remove clause {i+1}</button>
        </div>)}
        <button className="btn" onClick={()=>{confirm(false);setClauses([...clauses,{heading:"",text:""}]);}}>Add clause</button>
      </details>
      <details><summary>CAT numbers · {cats.filter(Boolean).length} of {cats.length} lines</summary>
        {po.lines.map((l,i)=><label key={l._id} style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) 42%",gap:12,marginBlock:12}}>
          <span>{i+1}. {l.description||l.item?.name}<br/>{l.item?.sku} · {l.quantity} × ₹{l.rate}</span>
          <input style={fields} maxLength={120} aria-label={"CAT No. "+(i+1)} value={cats[i]}
            onChange={e=>setCats(cats.map((v,j)=>i===j?e.target.value:v))}/>
        </label>)}
      </details>
    </fieldset>
    {message && <p role="alert">{message}</p>}
    <p><label><input type="checkbox" disabled={busy} checked={checked} onChange={e=>confirm(e.target.checked)}/> I checked the clauses, payment schedule and catalogue numbers for this PO.</label></p>
  </Modal>;
}
