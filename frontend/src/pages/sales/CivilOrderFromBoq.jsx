import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FileSpreadsheet, CheckCircle2, AlertCircle } from 'lucide-react';
import { api, UPLOAD_TIMEOUT_MS, getWorkingPlant } from '../../api/client.js';
import { fetchReference } from '../../api/salesApi.js';
import '../../styles/sales-orders-workspace.css';
import '../../styles/civil-order-import.css';
const money = n => new Intl.NumberFormat('en-IN', {style:'currency',currency:'INR',minimumFractionDigits:2,maximumFractionDigits:2}).format(n);
const err = e => e?.response?.data?.error?.message || e?.message || 'Request failed.';
const unwrap = r => r.data?.data ?? r.data;
const fixed = v => v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
export default function CivilOrderFromBoq() {
  const nav = useNavigate(), generation = useRef(0), submit = useRef(false);
  const [file,setFile] = useState(null), [review,setReview] = useState(null), [customers,setCustomers] = useState([]), [busy,setBusy] = useState(false), [error,setError] = useState('');
  const [availability,setAvailability] = useState({status:'checking',message:''});
  const [availabilityAttempt,retryAvailability] = useState(0);
  const [head,setHead] = useState({customer:'',customerPoNumber:'',scheduleReference:'',placeOfSupply:''});
  const [contract,setContract] = useState({subtotal:'',tax:'',total:''});
  const [confirmed,setConfirmed] = useState(false);
  useEffect(()=>{ let active=true; fetchReference('customers','?limit=500').then(x=>{if(active)setCustomers(x);}).catch(e=>{if(active)setError(err(e));}); return ()=>{active=false;generation.current++;}; },[]);
  useEffect(()=>{
    let active=true;
    setAvailability({status:'checking',message:''});
    api.get('/sales/orders/civil/availability').then(r=>{
      if(!active)return;
      const data=unwrap(r);
      setAvailability(data?.enabled===true ? {status:'ready',message:''} : {status:'blocked',message:data?.reason||'Civil import is not enabled for this working plant. Ask the administrator to complete National catalogue setup.'});
    }).catch(e=>{if(active)setAvailability({status:'blocked',message:err(e)});});
    return ()=>{active=false;};
  },[availabilityAttempt]);
  const upload = async f => {
    if(availability.status!=='ready')return;
    const seq=++generation.current; const plant=getWorkingPlant(); setFile(f);setReview(null);setConfirmed(false);setError('');
    if (!f) return;
    setBusy(true);
    try {const data=new FormData();data.append('file',f);const r=unwrap(await api.post('/sales/orders/civil/preview',data,{headers:{'Content-Type':'multipart/form-data'},timeout:UPLOAD_TIMEOUT_MS}));
      if(seq!==generation.current)return;
      if(plant!==getWorkingPlant())throw new Error('Working plant changed. Read the file again.');
      setReview(r);
    }catch(e){if(seq===generation.current)setError(err(e));}finally{if(seq===generation.current)setBusy(false);}
  };
  const totalMatch = review && ['subtotal','tax','total'].every(k=>fixed(contract[k])!==null && Math.round(Number(contract[k])*100)===Math.round(review.summary[k]*100));
  const canSubmit = availability.status==='ready' && review?.ready && totalMatch && confirmed && head.customer && head.customerPoNumber.trim() && head.scheduleReference.trim() && /^\d{2}$/.test(head.placeOfSupply) && !busy;
  const punch = async () => {
    if(!canSubmit || submit.current)return; submit.current=true;setBusy(true);setError('');
    try {const data=new FormData();data.append('file',file);data.append('data',JSON.stringify({...head,contract:Object.fromEntries(Object.entries(contract).map(([k,v])=>[k,Number(v)])),token:review.token}));
      const order=unwrap(await api.post('/sales/orders/civil/punch',data,{headers:{'Content-Type':'multipart/form-data'},timeout:UPLOAD_TIMEOUT_MS}));
      nav(`/sales/orders/${order._id}`,{replace:true});
    }catch(e){setError(err(e));setConfirmed(false);}finally{submit.current=false;setBusy(false);}
  };
  const updateHead=(key,value)=>{setHead(h=>({...h,[key]:value}));setConfirmed(false);};
  return <div className="page so-workspace civil-import">
    <div className="so-head"><div><Link to="/sales/orders">Sales orders</Link><h1>Civil work order import</h1><p className="so-subtitle">National Industries · every measured work item is an individual sales line.</p></div></div>
    {availability.status==='checking'&&<p role="status">Checking National plant import authorization…</p>}
    {availability.status==='blocked'&&<section className="civil-card"><div role="alert" className="civil-alert"><AlertCircle size={18}/>{availability.message}</div><button className="btn" type="button" onClick={()=>retryAvailability(v=>v+1)}>Check again</button></section>}
    {error&&<div role="alert" className="civil-alert"><AlertCircle size={18}/>{error}</div>}
    <section className="civil-card"><h2><FileSpreadsheet size={19}/> Order Punch workbook</h2><p>Switch to National Industries before uploading. Choose the Excel workbook containing the Order Punch tab (Product Code, Item Description, Qty, Unit, Rate each, Amount, GST %).</p><input disabled={busy||availability.status!=='ready'} type="file" accept=".xlsx" aria-label="Civil order workbook" onChange={e=>upload(e.target.files?.[0]||null)}/>{busy&&!review&&<p role="status">Validating workbook and plant catalogue…</p>}</section>
    {review&&<><section className="civil-card"><h2>{review.plant.name} ({review.plant.code})</h2><div className="civil-metrics">{[['Order lines',review.summary.lineCount],['Basic amount',money(review.summary.subtotal)],['GST',money(review.summary.tax)],['Total',money(review.summary.total)]].map(([label,value])=><div key={label}><small>{label}</small><strong>{value}</strong></div>)}</div><p role="status" className={review.ready?'civil-ok':'civil-alert'}>{review.ready?<><CheckCircle2 size={18}/> All products, prices, units and GST verified.</>:<><AlertCircle size={18}/> Resolve all blocked rows in National Product Master before importing.</>}</p><div className="so-table-scroll"><table className="so-table"><thead><tr><th>Product code / activity</th><th>Quantity</th><th>UOM</th><th>Unit rate (₹)</th><th>Amount</th><th>GST %</th><th>Validation</th></tr></thead><tbody>{review.rows.map(r=><tr key={r.code}><td><strong>{r.code}</strong><div>{r.description}</div>{r.product&&<small>Master: {r.product.name}</small>}</td><td>{r.quantity}</td><td>{r.uom}</td><td>{r.rate}</td><td>{money(r.amount)}</td><td>{r.gst}</td><td>{r.errors.length?<span className="civil-problem">{r.errors.join(' ')}</span>:<span className="civil-ok">Matched</span>}</td></tr>)}</tbody></table></div></section>
      <section className="civil-card"><h2>Order details and contract control</h2><div className="civil-form"><label>Customer<select value={head.customer} onChange={e=>updateHead('customer',e.target.value)}><option value="">Choose customer</option>{customers.map(c=><option key={c._id} value={c._id}>{c.name}</option>)}</select></label><label>PO / LOA number<input value={head.customerPoNumber} onChange={e=>updateHead('customerPoNumber',e.target.value)} maxLength={120}/></label><label>Schedule reference<input placeholder="Annexure IV" value={head.scheduleReference} onChange={e=>updateHead('scheduleReference',e.target.value)} maxLength={100}/></label><label>Place-of-supply state code<input inputMode="numeric" maxLength={2} placeholder="Two-digit GST state code" value={head.placeOfSupply} onChange={e=>updateHead('placeOfSupply',e.target.value)}/></label>{[['subtotal','Award subtotal (₹)'],['tax','Award GST (₹)'],['total','Award grand total (₹)']].map(([k,label])=><label key={k}>{label}<input inputMode="decimal" value={contract[k]} onChange={e=>{setContract(c=>({...c,[k]:e.target.value}));setConfirmed(false);}}/></label>)}</div><p className={totalMatch?'civil-ok':'civil-problem'}>{totalMatch?'Contract totals match exactly.':'Enter the three contractual amounts from the award to reconcile the import.'}</p><label className="civil-confirm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> I verified the award, customer, quantities and prices. This saves a draft only, with no material BOM or stock posting.</label><button className="btn btn--primary" type="button" disabled={!canSubmit} onClick={punch}>{busy?'Saving…':'Create civil sales order'}</button></section></>}
  </div>;
}

