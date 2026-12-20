import { isNationalCode } from "../../lib/plantCodes.js";
import {useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import {get,getWorkingPlant} from '../../api/client.js';
import {usePlantAccess} from '../../components/PlantSwitcher.jsx';
import {useAuth} from '../../context/AuthContext.jsx';
import {Field,Panel} from '../../components/primitives.jsx';

export function useProjectPoLink(initial=''){
 const access=usePlantAccess(),{can}=useAuth();
 const national=isNationalCode(access?.plants?.find(p=>String(p._id)===getWorkingPlant())?.code);
 const [id,setId]=useState(initial),[point,setPoint]=useState(''),[project,setProject]=useState(null),[query,setQuery]=useState(''),[list,setList]=useState([]),[error,setError]=useState('');
 useEffect(()=>{
  if(!national||!can('projects.read'))return;
  let live=true;const timer=setTimeout(()=>get('/projects',{q:query},{silent:true}).then(({data})=>{if(live)setList((data.rows||[]).filter(p=>p.status!=='CLOSED'))}).catch(()=>{if(live)setList([])}),200);
  return()=>{live=false;clearTimeout(timer)};
 },[national,query,can]);
 useEffect(()=>{
  setProject(null);setError('');
  if(!id||!national||!can('projects.read'))return;
  let live=true;
  get('/projects/'+id,undefined,{silent:true}).then(({data})=>{if(live){if(data.viewer||data.project.status==='CLOSED')setError('This project is not open for purchase.');else setProject(data.project);}}).catch(()=>{if(live)setError('Project not accessible in National. Choose a valid project.');});
  return()=>{live=false};
 },[id,national,can]);
 const ready=!id||Boolean(national&&project&&String(project._id)===id&&(!point||project.points.some(p=>String(p._id)===point)));
 return {national,visible:national&&can('projects.read'),id,point,project,list,query,setQuery,error,ready,setId:v=>{setId(v);setPoint('');setProject(null);},setPoint,
  payload:id?{nationalProject:id,projectPoint:point||undefined}:{}};
}
export function ProjectPoLink({link}){
 if(!link.visible)return link.id?<p role="alert">Select the authorized National workspace to use this project.</p>:null;
 return <Panel title="National project (optional)">
 <Field label="Search project"><input className="input" value={link.query} onChange={e=>link.setQuery(e.target.value)} placeholder="Project, tender or award reference"/></Field>
 <Field label="Linked project"><select className="select" aria-label="Linked project" value={link.id} onChange={e=>link.setId(e.target.value)}>
 <option value="">No project</option>
 {link.id&&!link.list.some(p=>String(p._id)===link.id)&&<option value={link.id}>{link.project?.number||'Selected project'}</option>}
 {link.list.map(p=><option key={p._id} value={p._id}>{p.number} · {p.name}</option>)}
 </select></Field>
 {link.project&&<><Field label="BOQ point (optional)"><select className="select" value={link.point} onChange={e=>link.setPoint(e.target.value)}><option value="">Whole project</option>{link.project.points.map(p=><option key={p._id} value={p._id}>{p.code} · {p.description.slice(0,90)}</option>)}</select></Field><Link to={'/projects/'+link.id}>Open project</Link><p className="muted">This is a vendor commitment, not a material issue or posted expense. Use manual purchase lines and the existing approval, receipt and Accounts workflow.</p></>}
 {link.id&&!link.ready&&<p role="alert">{link.error||'Checking project…'}</p>}
 </Panel>;
}
