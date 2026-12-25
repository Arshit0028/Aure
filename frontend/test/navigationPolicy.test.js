import test from 'node:test';import assert from 'node:assert/strict';import {filterNavigation} from '../src/config/navigationPolicy.js';import {isNavItemActive,activeCrumbs} from '../src/components/shell/navMatch.js';
const modules=[{id:'overview',always:true,home:'/',sections:[{items:[{to:'/'}]}]},{id:'purchase',home:'/purchase',sections:[{items:[{to:'/purchase',perm:'purchase.read'},{to:'/hidden',hidden:true,perm:'purchase.read'}]}]},{id:'production',home:'/production',sections:[{items:[{to:'/production',perm:'production.read'},{to:'/shared',perm:'purchase.read'}]}]},{id:'admin',home:'/admin',sections:[{items:[{to:'/admin',perm:'admin.read'}]}]}];
test('view permission reveals only its own module, not shared screens or write-only roles',()=>{assert.deepEqual(filterNavigation(modules,['purchase.read','production.update']).map(m=>m.id),['overview','purchase']);assert.deepEqual(filterNavigation(modules,['admin.read']).map(m=>m.id),['overview','admin']);assert.deepEqual(filterNavigation(modules,[]).map(m=>m.id),['overview']);assert.deepEqual(filterNavigation(modules,undefined).map(m=>m.id),['overview']);assert.equal(filterNavigation(modules,['purchase.read'])[1].sections[0].items.length,1);});
test('a denied home falls back to the first allowed screen; empty sections removed',()=>{const m={id:'purchase',home:'/restricted',sections:[{items:[{to:'/restricted',perm:'purchase.update'}]},{items:[{to:'/read',perm:'purchase.read'}]}]};const [v]=filterNavigation([m],['purchase.read']);assert.equal(v.home,'/read');assert.equal(v.sections.length,1);});
test('national separates projects, equipment and sop modules while keeping working shared modules and leaving NEMR untouched',()=>{
  const nav=[
    {id:'overview',always:true,home:'/',sections:[{items:[{to:'/national/hub',perm:'projects.read',nationalOnly:true},{to:'/'}]}]},
    {id:'projects',nationalOnly:true,home:'/projects',sections:[{items:[{to:'/projects',perm:'projects.read'}]}]},
    {id:'equipment',nationalOnly:true,home:'/equipment',sections:[{items:[{to:'/equipment',perm:['projects.read','sales.read','production.read']}]}]},
    {id:'sop',nationalOnly:true,home:'/sop',sections:[{items:[{to:'/sop',perm:['projects.read','production.read']}]}]},
    {id:'workflow',home:'/workflow',sections:[{items:[{to:'/workflow',perm:'production.read'}]}]},
    {id:'upkeep',home:'/upkeep',sections:[{items:[{to:'/upkeep',perm:'maintenance.read'}]}]},
    {id:'sales',home:'/sales/orders',sections:[{items:[{to:'/sales/orders',perm:'sales.read'},{to:'/sales/proforma',perm:'sales.read',nationalOnly:true},{to:'/sales/complaints',perm:'sales.read'}]}]},
    {id:'production',home:'/production/work-orders',sections:[{items:[{to:'/sop',perm:'production.read',nationalOnly:true},{to:'/production/work-orders',perm:'production.read'},{to:'/production/panel-orders',perm:'production.read',nemrOnly:true}]}]},
  ];
  const allPerms=['projects.read','production.read','maintenance.read','sales.read'];
  // Default (NEMR) preserves NEMR modules & items untouched and hides all National-only modules/items
  const nemr=filterNavigation(nav,allPerms,[]);
  assert.deepEqual(nemr.map(m=>m.id),['overview','workflow','upkeep','sales','production']);
  assert.deepEqual(nemr.find(m=>m.id==='overview').sections[0].items.map(i=>i.to),['/']);
  assert.deepEqual(nemr.find(m=>m.id==='sales').sections[0].items.map(i=>i.to),['/sales/orders','/sales/complaints']);
  assert.deepEqual(nemr.find(m=>m.id==='production').sections[0].items.map(i=>i.to),['/production/work-orders','/production/panel-orders']);
  // National separates Projects, SS & Clean Room, and SOP & Floor while retaining working shared modules (workflow, upkeep, complaints) and hiding HT/LT panel-orders
  const national=filterNavigation(nav,allPerms,[],{national:true});
  assert.deepEqual(national.map(m=>m.id),['overview','projects','equipment','sop','workflow','upkeep','sales','production']);
  assert.deepEqual(national.find(m=>m.id==='overview').sections[0].items.map(i=>i.to),['/national/hub','/']);
  assert.deepEqual(national.find(m=>m.id==='sales').sections[0].items.map(i=>i.to),['/sales/orders','/sales/proforma','/sales/complaints']);
  assert.deepEqual(national.find(m=>m.id==='production').sections[0].items.map(i=>i.to),['/sop','/production/work-orders']);
});
test('query-aware navMatch highlights only the matching tab item and builds accurate breadcrumbs',()=>{
  const sopModule={
    id:'sop',label:'SOP & Floor',
    sections:[{items:[
      {to:'/sop',label:'16-Step Material & PI Flow',end:true},
      {to:'/sop?tab=prod',label:'12-Step Fabrication & 4-Way QC'},
      {to:'/sop?tab=supervisor',label:'Supervisor DPR & Safety PPE'},
    ]}],
  };
  const items=sopModule.sections[0].items;
  assert.equal(isNavItemActive(items[0],'/sop','',items),true);
  assert.equal(isNavItemActive(items[1],'/sop','',items),false);
  assert.equal(isNavItemActive(items[0],'/sop','?order=123&tab=prod',items),false);
  assert.equal(isNavItemActive(items[1],'/sop','?order=123&tab=prod',items),true);
  assert.equal(isNavItemActive(items[2],'/sop','?order=123&tab=supervisor',items),true);
  assert.deepEqual(activeCrumbs(sopModule,'/sop','?order=123'),['SOP & Floor','16-Step Material & PI Flow']);
  assert.deepEqual(activeCrumbs(sopModule,'/sop','?order=123&tab=prod'),['SOP & Floor','12-Step Fabrication & 4-Way QC']);
  assert.deepEqual(activeCrumbs(sopModule,'/sop','?tab=supervisor'),['SOP & Floor','Supervisor DPR & Safety PPE']);
});

