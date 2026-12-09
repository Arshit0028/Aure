import {useEffect,useState,useRef} from 'react';
import {get,put} from '../../api/client.js';
const labels={NONE:'No records',OWN:'Own records',TEAM:'Own + team',ALL:'All authorized records'};
const err=e=>e?.response?.data?.error?.message||e?.message||'Unable to verify access.';
export default function EmployeeRecordAccess({employeeId,editable}){
 const [data,setData]=useState(null),[draft,setDraft]=useState({}),[reason,setReason]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[reload,setReload]=useState(0);
 const saving=useRef(false),mounted=useRef(false);
 useEffect(()=>{mounted.current=true;let active=true;setData(null);setError('');setNotice('');
 get('/visibility/employees/'+employeeId).then(({data:value})=>{if(active){setData(value);setDraft(value.levels||{});setReason('');}}).catch(e=>{if(active)setError(err(e));});
 return()=>{active=false;mounted.current=false;};},[employeeId,reload]);
 const canEdit=editable&&!data?.locked;
 const dirty=data&&data.modules.some(({key})=>(draft[key]||'')!==(data.levels?.[key]||''));
 const change=(key,value)=>setDraft(old=>{const next={...old};if(value)next[key]=value;else delete next[key];return next;});
 const save=async()=>{if(!canEdit||!dirty||reason.trim().length<5||saving.current)return;saving.current=true;setBusy(true);setError('');setNotice('');
 try{const {data:value}=await put('/visibility/employees/'+employeeId,{levels:draft,version:data.version,reason:reason.trim()});if(mounted.current){setData(value);setDraft(value.levels);setReason('');setNotice('Individual record access saved.');}}catch(e){if(mounted.current)setError(err(e));}finally{saving.current=false;if(mounted.current)setBusy(false);}};
 return <section className="access-roles"><h3>Records &amp; documents</h3><p className="muted">Individual ownership scope for Sales, Purchase and Costing. Existing module permissions, plant and floor restrictions still apply. Inherit keeps the current role policy. Restricted scopes may prevent approval of records outside the employee's scope; review assignments before saving.</p>
 {!canEdit&&<p className="muted">Read-only for your own account or privileged management accounts.</p>}
 {error&&<div role="alert" className="banner banner--alert">{error} <button className="btn btn--sm" disabled={busy} onClick={()=>setReload(n=>n+1)}>Reload</button></div>}
 {notice&&<p role="status">{notice}</p>}
 {!data&&!error&&<p>Loading employee record access…</p>}
 {data&&<>{data.teamCount===0&&Object.values(draft).includes('TEAM')&&<div role="status" className="banner banner--info">No reporting team is assigned. Own + team currently includes only this employee’s own and explicitly shared records. Configure reporting relationships in HR before relying on team access.</div>}<div className="table-wrap"><table className="grid-table"><thead><tr><th>Module</th><th>Record scope</th></tr></thead><tbody>{data.modules.map(m=><tr key={m.key}><td>{m.label}</td><td><select className="input" aria-label={m.label} value={draft[m.key]||''} disabled={!canEdit||busy} onChange={e=>change(m.key,e.target.value)}><option value="">Inherit existing policy</option>{Object.entries(labels).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></td></tr>)}</tbody></table></div>
 <label>Reason for access change<input className="input" value={reason} maxLength={500} disabled={!canEdit||busy} onChange={e=>setReason(e.target.value)}/></label>
 <div className="row"><button className="btn btn--primary" type="button" disabled={!canEdit||!dirty||busy||reason.trim().length<5} onClick={save}>{busy?'Saving…':'Save record access'}</button><button className="btn" type="button" disabled={busy||!dirty} onClick={()=>{setDraft(data.levels||{});setReason('');}}>Revert</button></div>
 <p className="muted">Other modules retain their existing access policies. This configuration does not independently grant document downloads or module access.</p></>}</section>;
}
