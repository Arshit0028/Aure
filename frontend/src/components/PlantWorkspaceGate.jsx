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
 return <main className="min-h-dvh flex items-center justify-center p-6" style={{background:'var(--page-bg,#f2f5fb)'}}><section className="w-full max-w-xl rounded-3xl border border-line surface p-7 shadow-sm">
 <h1 className="text-2xl font-bold text-primary">Choose your workspace</h1><p className="text-sm text-secondary mt-2 mb-5">Work in one authorized plant at a time. Your selected workspace determines what records are shown.</p>
 {error?<><p role="alert" className="text-red-600">{error}</p><button className="btn btn--primary mt-4" onClick={()=>setReload(x=>x+1)}>Retry</button></>:!access?<p>Verifying plant access…</p>:!access.plants?.length?<p role="alert">You have no active plant assignment. Ask an administrator to assign your plant.</p>:<div className="grid gap-3">{access.plants.map(p=><button key={p._id} type="button" className="flex gap-4 items-center text-left rounded-2xl border border-line surface p-4 hover:border-blue-500" onClick={()=>select(p)}>{isNationalCode(p.code)?<img src="/national-logo.png" loading="lazy" width="48" height="36" alt="" className="h-9 w-12 object-contain rounded-lg bg-white"/>:<Factory size={25} className="text-blue-600"/>}<span className="flex-1"><strong className="block text-primary">{p.name}</strong><small className="text-secondary">{p.code}</small></span><ArrowUpRight size={18}/></button>)}</div>}
 {choose&&current&&<a href="/" className="btn btn--secondary mt-5">Return to current workspace</a>}</section></main>;
}
