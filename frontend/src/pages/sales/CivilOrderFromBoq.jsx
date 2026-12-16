import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FileSpreadsheet, FileText, CheckCircle2, AlertCircle, Layers } from 'lucide-react';
import { api, UPLOAD_TIMEOUT_MS, getWorkingPlant } from '../../api/client.js';
import { fetchReference } from '../../api/salesApi.js';
import { businessDocumentsApi as docsApi } from '../../api/businessDocumentsApi.js';
import { useAuth } from '../../context/AuthContext.jsx';
import '../../styles/sales-orders-workspace.css';
import '../../styles/civil-order-import.css';
const money = n => new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',minimumFractionDigits:2,maximumFractionDigits:2}).format(n);
const err = e => e?.response?.data?.error?.message || e?.message || 'Request failed.';
const unwrap = r => r.data?.data ?? r.data;
const fixed = v => v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
const numberContract = contract => Object.fromEntries(Object.entries(contract).map(([k,v])=>[k,Number(v)]));

function MaterialReview({row}) {
  const takeoff=row.takeoff||[];
  return <div>
    {row.approvedBom&&<details><summary>Approved BOM · {row.approvedBom.components} components</summary><p><Link to={`/production/boms/${row.approvedBom.id}`}>{row.approvedBom.label} · v{row.approvedBom.version}</Link> · basis {row.approvedBom.basis} work unit(s)</p>{row.approvedBom.warning&&<p className="civil-problem">{row.approvedBom.warning}</p>}{row.approvedBom.lines?.map((m,i)=><div className="civil-material-line" key={`${m.code}-${i}`}><strong>{m.code}</strong> {m.name}<p>{m.quantity} {m.unit||'UOM not specified'} · scrap {m.scrapPct}%</p></div>)}</details>}
    {!takeoff.length?<span className="muted">{row.approvedBom?'No contract takeoff supplied.':'Material takeoff not supplied'}</span>:<details><summary><Layers size={14} aria-hidden="true"/> {takeoff.length} material line(s) · review</summary><div>{takeoff.map(m=><div key={m.material} className="civil-material-line"><strong>{m.material}</strong> {m.item?.name}<p>{m.quantityPerUnit} {m.uom} per work unit × {row.quantity} = {m.totalQuantity} {m.uom}</p><small>{m.sourceReference}</small>{m.errors.length>0&&<p className="civil-problem">{m.errors.join(' ')}</p>}</div>)}</div></details>}
  </div>;
}
export default function CivilOrderFromBoq() {
  const nav=useNavigate(), {can}=useAuth(), generation=useRef(0), submit=useRef(false);
  const [file,setFile]=useState(null),[contractFiles,setContractFiles]=useState([]),[review,setReview]=useState(null),[customers,setCustomers]=useState([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[savedOrder,setSavedOrder]=useState(null);
  const [availability,setAvailability]=useState({status:'checking',message:''}),[availabilityAttempt,retryAvailability]=useState(0);
  const [head,setHead]=useState({customer:'',customerPoNumber:'',scheduleReference:'',placeOfSupply:''}),[contract,setContract]=useState({subtotal:'',tax:'',total:''});
  const [confirmed,setConfirmed]=useState(false),[createConfirmed,setCreateConfirmed]=useState(false);
  useEffect(()=>{let active=true;fetchReference('customers','?limit=500').then(x=>{if(active)setCustomers(x);}).catch(e=>{if(active)setError(err(e));});return()=>{active=false;generation.current++;};},[]);
  useEffect(()=>{let active=true;setAvailability({status:'checking',message:''});api.get('/sales/orders/civil/availability').then(r=>{if(!active)return;const d=unwrap(r);setAvailability(d?.enabled===true?{status:'ready',message:''}:{status:'blocked',message:d?.reason||'Civil import is not enabled for this plant.'});}).catch(e=>{if(active)setAvailability({status:'blocked',message:err(e)});});return()=>{active=false;};},[availabilityAttempt]);

  const read=async f=>{
    if(availability.status!=='ready'||savedOrder)return;
    const seq=++generation.current,plant=getWorkingPlant();setFile(f);setReview(null);setConfirmed(false);setCreateConfirmed(false);setError('');
    if(!f)return;
    setBusy(true);
    try{const data=new FormData();data.append('file',f);const r=unwrap(await api.post('/sales/orders/civil/preview',data,{timeout:UPLOAD_TIMEOUT_MS}));if(seq!==generation.current)return;if(plant!==getWorkingPlant())throw new Error('Working plant changed. Read the file again.');setReview(r);}
    catch(e){if(seq===generation.current)setError(err(e));}finally{if(seq===generation.current)setBusy(false);}
  };
  const totalMatch=Boolean(review&&['subtotal','tax','total'].every(k=>fixed(contract[k])!==null&&Math.round(Number(contract[k])*100)===Math.round(review.summary[k]*100)));
  const canCreate=availability.status==='ready'&&can('sales.create')&&review?.creatable>0&&totalMatch&&createConfirmed&&!busy&&!savedOrder;
  const canPunch=availability.status==='ready'&&review?.ready&&totalMatch&&confirmed&&head.customer&&head.customerPoNumber.trim()&&head.scheduleReference.trim()&&/^\d{2}$/.test(head.placeOfSupply)&&!busy&&!savedOrder;
  const createProducts=async()=>{
    if(!canCreate||submit.current)return;submit.current=true;setBusy(true);setError('');setNotice('');
    try{const data=new FormData();data.append('file',file);data.append('data',JSON.stringify({token:review.token,confirmed:true,contract:numberContract(contract)}));const result=unwrap(await api.post('/sales/orders/civil/products',data,{timeout:UPLOAD_TIMEOUT_MS}));setNotice(`${result.created} National work products created. Rechecking the contract.`);await read(file);}
    catch(e){setError(err(e));setCreateConfirmed(false);}finally{submit.current=false;setBusy(false);}
  };
  const chooseContractFiles=e=>{const next=Array.from(e.target.files||[]);if(next.length>5||next.some(f=>!f.name.toLowerCase().endsWith('.pdf'))){setError('Choose up to five original contract or annexure PDF files.');e.target.value='';setContractFiles([]);return;}setContractFiles(next);setConfirmed(false);setError('');};
  const punch=async()=>{
    if(!canPunch||submit.current)return;submit.current=true;setBusy(true);setError('');setNotice('');
    try{
      const data=new FormData();data.append('file',file);data.append('data',JSON.stringify({...head,contract:numberContract(contract),token:review.token}));
      const order=unwrap(await api.post('/sales/orders/civil/punch',data,{timeout:UPLOAD_TIMEOUT_MS}));
      // A draft saved successfully is never punched a second time because evidence upload fails.
      setSavedOrder(order);
      try{for(const evidence of [file,...contractFiles]){setNotice(`Attaching ${evidence.name} to the saved draft…`);await docsApi.upload('SalesOrder',order._id,evidence,{docType:'OTHER',title:`Contract evidence: ${evidence.name}`.slice(0,140),reference:head.customerPoNumber.trim(),notes:'Reviewed civil work schedule or original contract / annexure for review. This file is not classified as an approved customer commitment.'});}}
      catch(e){setNotice('');setError(`Draft ${order.number||'order'} was saved. A contract attachment may not have completed. Open the draft and check Documents before retrying the missing file. ${err(e)}`);return;}
      nav(`/sales/orders/${order._id}`,{replace:true});
    }catch(e){setError(err(e));setConfirmed(false);}finally{submit.current=false;setBusy(false);}
  };
  const updateHead=(k,v)=>{setHead(h=>({...h,[k]:v}));setConfirmed(false);};
  return <div className="page so-workspace civil-import">
    <div className="so-head"><div><Link to="/sales/orders">Sales orders</Link><h1>Civil contract workspace</h1><p className="so-subtitle">National Industries · work schedule, material takeoff and contract evidence.</p></div></div>
    {availability.status==='checking'&&<p role="status">Checking National plant import authorization…</p>}
    {availability.status==='blocked'&&<section className="civil-card"><div role="alert" className="civil-alert"><AlertCircle size={18}/>{availability.message}</div><button className="btn" onClick={()=>retryAvailability(v=>v+1)}>Check again</button></section>}
    {error&&<div role="alert" className="civil-alert"><AlertCircle size={18}/>{error}</div>}{notice&&<p role="status" className="civil-ok">{notice}</p>}
    {savedOrder&&<section className="civil-card"><h2>Draft saved</h2><p>Open the order to review its lines, takeoff and documents. Do not punch it again.</p><Link className="btn btn--primary" to={`/sales/orders/${savedOrder._id}`}>Open saved draft</Link></section>}
    <section className="civil-card"><h2><FileText size={19}/> Contract and work schedule</h2><div className="civil-form"><label>Original contract / annexure PDFs<input type="file" accept=".pdf,application/pdf" multiple disabled={busy||!!savedOrder} onChange={chooseContractFiles}/><small>Optional evidence attached to the draft. PDF-only extraction is not enabled; upload the reviewed BOQ workbook below.</small></label><label>Priced work schedule (.xlsx)<input disabled={busy||!!savedOrder||availability.status!=='ready'} type="file" accept=".xlsx" aria-label="Civil order workbook" onChange={e=>{setNotice('');read(e.target.files?.[0]||null);}}/><small>Order Punch: Product Code, Item Description, Qty, Unit, Rate each, Amount, GST %.</small></label></div>
      {contractFiles.length>0&&<p>{contractFiles.map(f=>f.name).join(' · ')}</p>}
      <details><summary>Include material takeoff for each work line</summary><p>Add an optional <strong>Material BOM</strong> tab with literal values: Work Product Code, Material Code, Qty per work unit, Unit, Source Reference. Codes must match National Store Item Master. A work description or cement mix ratio is not a material quantity.</p></details>
      {busy&&!review&&<p role="status">Validating contract workbook and National catalogue…</p>}
    </section>
    {review&&<>
      <section className="civil-card"><h2>{review.plant.name} ({review.plant.code})</h2><div className="civil-metrics">{[['Work lines',review.summary.lineCount],['Basic amount',money(review.summary.subtotal)],['GST',money(review.summary.tax)],['Total',money(review.summary.total)],['Missing services to create',review.creatable||0],['Supplied material lines',review.materialCount||0]].map(([label,value])=><div key={label}><small>{label}</small><strong>{value}</strong></div>)}</div><p role="status" className={review.ready?'civil-ok':'civil-alert'}>{review.ready?<><CheckCircle2 size={18}/> Work products, contract prices and supplied materials verified.</>:<><AlertCircle size={18}/> Review missing work products and material issues before creating the draft.</>}</p>
        <div className="so-table-scroll"><table className="so-table"><thead><tr><th>Work code / activity</th><th>Quantity</th><th>UOM</th><th>Rate (₹)</th><th>Amount</th><th>GST %</th><th>Product Master</th><th>Material BOM / takeoff</th></tr></thead><tbody>{review.rows.map(r=><tr key={r.code}><td><strong>{r.code}</strong><div>{r.description}</div></td><td>{r.quantity}</td><td>{r.uom}</td><td>{r.rate}</td><td>{money(r.amount)}</td><td>{r.gst}</td><td>{r.product&&<div><strong>{r.product.sku}</strong><small> {r.product.name}</small></div>}{r.create&&<div><strong>Create SERVICE: {r.create.sku}</strong><small> Tax: {r.create.taxCode}</small></div>}{r.errors.length?<span className="civil-problem">{r.errors.join(' ')}</span>:<span className="civil-ok">Matched</span>}</td><td><MaterialReview row={r}/></td></tr>)}</tbody></table></div>
      </section>
      <section className="civil-card"><h2>Order details and award controls</h2><div className="civil-form"><label>Customer<select value={head.customer} onChange={e=>updateHead('customer',e.target.value)}><option value="">Choose customer</option>{customers.map(c=><option key={c._id} value={c._id}>{c.name}</option>)}</select></label><label>PO / LOA number<input value={head.customerPoNumber} onChange={e=>updateHead('customerPoNumber',e.target.value)} maxLength={120}/></label><label>Schedule reference<input placeholder="Annexure IV" value={head.scheduleReference} onChange={e=>updateHead('scheduleReference',e.target.value)} maxLength={100}/></label><label>Place-of-supply state code<input inputMode="numeric" maxLength={2} value={head.placeOfSupply} onChange={e=>updateHead('placeOfSupply',e.target.value)}/></label>{[['subtotal','Award subtotal (₹)'],['tax','Award GST (₹)'],['total','Award grand total (₹)']].map(([k,label])=><label key={k}>{label}<input inputMode="decimal" value={contract[k]} onChange={e=>{setContract(c=>({...c,[k]:e.target.value}));setConfirmed(false);setCreateConfirmed(false);}}/></label>)}</div><p className={totalMatch?'civil-ok':'civil-problem'}>{totalMatch?'Contract totals match exactly.':'Enter the three amounts independently from the signed award.'}</p>
      {review.creatable>0&&<div className="civil-setup"><h2>Set up {review.creatable} National work products</h2><p>Only new SERVICE products are created. Occupied codes receive a distinct National SKU; no existing material, product or stock is changed. No contract-specific price is written into the master.</p>{can('sales.create')?<><label className="civil-confirm"><input type="checkbox" checked={createConfirmed} onChange={e=>setCreateConfirmed(e.target.checked)}/> I reviewed each proposed work code, unit and GST against the contract.</label><button type="button" className="btn" disabled={!canCreate} onClick={createProducts}>{busy?'Working…':`Create ${review.creatable} work products and recheck`}</button></>:<p className="civil-problem">A user with Sales create permission must create the missing services.</p>}</div>}
      <label className="civil-confirm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> I verified the award, customer, quantities, prices and supplied takeoff. This saves a draft; it does not approve a BOM, issue stock or release production.</label><button type="button" className="btn btn--primary" disabled={!canPunch} onClick={punch}>{busy?'Working…':'Create civil sales order'}</button></section>
    </>}
  </div>;
}
