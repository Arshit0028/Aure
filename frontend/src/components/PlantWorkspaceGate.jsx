import { invalidateSession } from '../api/sessionCache.js';
import WorkspaceSkeleton from './WorkspaceSkeleton.jsx';
import { WorkspaceContext, VerifiedPlant } from '../context/WorkspaceContext.jsx';
import { isNationalCode } from "../lib/plantCodes.js";
import { useContext,useEffect,useState } from 'react';
import { Factory,ArrowUpRight } from 'lucide-react';
import { get,setWorkingPlant,getWorkingPlant } from '../api/client.js';

/** Never mount an operational module with an all-plants catalogue context. */
export default function PlantWorkspaceGate({children,choose=false}){
 const [access,setAccess]=useState(null),[error,setError]=useState(''),[reload,setReload]=useState(0);
 const workspace = useContext(WorkspaceContext);
 useEffect(() => {
   let live = true;
   setError('');
   const request = workspace && !reload ? workspace.verify() : get('/plant-access/me', undefined, { silent: true });
   request.then(({ data }) => {
     if (!live) return;
     workspace?.consume();
     // First entry has no previous plant data to tear down. Use only the
     // server-confirmed sole assignment, before mounting any operational view.
     // Actual switches and invalid remembered IDs still require a clean reload.
     if (!choose && !getWorkingPlant() && !data?.selectedIgnored &&
         data?.allPlants === false && data.plants?.length === 1 && data.plants[0]?._id) {
       const id = String(data.plants[0]._id);
       setWorkingPlant(id);
       invalidateSession();
       setAccess({ ...data, selected: id });
       return;
     }
     setAccess(data);
   }).catch(e => {
     if (live) setError(e?.message || 'Unable to verify your plant access.');
   });
   return () => { live = false; };
 }, [workspace, reload, choose]);
 const current=access?.plants?.find(p=>String(p._id)===getWorkingPlant());
 function select(p){setWorkingPlant(String(p._id));window.location.assign(choose?'/':window.location.pathname+window.location.search);}
 useEffect(()=>{if(!choose&&access&&!current&&access.plants?.length===1)select(access.plants[0]);},[access,current,choose]);
 if(!access&&!error)return <WorkspaceSkeleton />;
 if(!choose&&current)return <VerifiedPlant.Provider value={access}>{children}</VerifiedPlant.Provider>;
 return <main className="min-h-dvh flex items-center justify-center p-5 sm:p-8" style={{background:'var(--canvas)',backgroundImage:'var(--grad-canvas)'}}>
  <section className="w-full max-w-xl rounded-3xl border border-line surface p-6 sm:p-8 shadow-md">
   <div className="eyebrow mb-2">Workspace Access</div>
   <h1 className="text-2xl font-bold text-primary tracking-tight">Choose your workspace</h1>
   <p className="text-[13.5px] text-secondary mt-2 mb-6 leading-relaxed">Work in one authorized plant at a time. Your selected workspace scopes all records, approvals, and notifications.</p>
   {error?<><div role="alert" className="banner banner--risk mb-4">{error}</div><button className="btn btn--primary" onClick={()=>setReload(x=>x+1)}>Retry</button></>:!access?<p className="text-sm text-secondary">Verifying plant access…</p>:!access.plants?.length?<p role="alert" className="banner banner--warn">You have no active plant assignment. Ask an administrator to assign your plant.</p>:<div className="grid gap-3">{access.plants.map(p=>{
    const nat=isNationalCode(p.code);
    const isCurrent=current&&String(current._id)===String(p._id);
    return <button key={p._id} type="button" className="group flex gap-4 items-center text-left rounded-2xl border border-line surface p-4 transition-all duration-150 hover:-translate-y-0.5 hover:border-iris-400 hover:shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-iris-500" onClick={()=>select(p)}>
     <span className="grid h-11 w-13 shrink-0 place-items-center rounded-xl border border-line bg-white p-1.5 shadow-xs">
      {nat?<img src="/national-logo.png" loading="lazy" width="48" height="36" alt="" className="h-8 w-11 object-contain"/>:<Factory size={22} className="text-iris-600"/>}
     </span>
     <span className="min-w-0 flex-1">
      <strong className="flex items-center gap-2 text-[15px] font-semibold text-primary">
       <span className="truncate">{p.name}</span>
       {isCurrent&&<span className="pill pill--ok">Current</span>}
      </strong>
      <small className="mt-0.5 block text-[12px] text-secondary">
       <span className="mono">{p.code}</span> · {nat?'Turnkey EPC Projects & Clean Room Equipment':'Manufacturing & Operations ERP'}
      </small>
     </span>
     <ArrowUpRight size={18} className="shrink-0 text-tertiary transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-primary"/>
    </button>;
   })}</div>}
   {choose&&current&&<div className="mt-6 flex justify-end"><a href="/" className="btn">Return to current workspace</a></div>}
  </section>
 </main>;
}
