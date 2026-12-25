/** Effective VIEW permissions only. A shared child screen must not unlock another desk. */
export const MODULE_READ = Object.freeze({
 overview:[], projects:["projects.read"],
 equipment:["projects.read","sales.read","production.read"],
 sop:["projects.read","production.read","sales.read","accounts.read","inventory.read","quality.read","dispatch.read"],
 workflow:['production.read','inventory.read'], sales:['sales.read'],
 hr:['hr.read'], costing:['design.read','costing.read'], purchase:['purchase.read'],
 store:['inventory.read'], production:['production.read'], quality:['quality.read'],
 upkeep:['maintenance.read'], dispatch:['dispatch.read'], finance:['accounts.read'],
 admin:['admin.read'], gate:['gate.read']
});
export function moduleReadAllowed(module,allowed){
 if(module.always)return true;
 const keys=MODULE_READ[module.id]||[];
 return keys.some(k=>allowed.has(k));
}
export function filterNavigation(modules,permissions,roles=[],{national=false}={}){
 const allowed=new Set(permissions||[]);
 const plantOk=x=>(!x.nationalOnly||national)&&(!x.nemrOnly||!national);
 const may=i=>plantOk(i)&&(!i.roles||i.roles.some(r=>roles.includes(r)))&&(!i.perm||[].concat(i.perm).some(p=>allowed.has(p)));
 const menu=i=>!i.menu||(typeof i.menu==='function'?i.menu(allowed):[].concat(i.menu).some(p=>allowed.has(p)));
 return modules.filter(m=>plantOk(m)&&moduleReadAllowed(m,allowed)).map(m=>{
   const sections=m.sections.map(s=>({...s,items:s.items.filter(i=>!i.hidden&&may(i)&&menu(i))})).filter(s=>s.items.length);
   const items=sections.flatMap(s=>s.items);
   const home=items.some(i=>i.to===m.home)?m.home:items[0]?.to;
   return {...m,home,sections};
 }).filter(m=>m.home&&m.sections.length);
}

