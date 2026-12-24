import test from 'node:test';import assert from 'node:assert/strict';import {filterNavigation} from '../src/config/navigationPolicy.js';
const modules=[{id:'overview',always:true,home:'/',sections:[{items:[{to:'/'}]}]},{id:'purchase',home:'/purchase',sections:[{items:[{to:'/purchase',perm:'purchase.read'},{to:'/hidden',hidden:true,perm:'purchase.read'}]}]},{id:'production',home:'/production',sections:[{items:[{to:'/production',perm:'production.read'},{to:'/shared',perm:'purchase.read'}]}]},{id:'admin',home:'/admin',sections:[{items:[{to:'/admin',perm:'admin.read'}]}]}];
test('view permission reveals only its own module, not shared screens or write-only roles',()=>{assert.deepEqual(filterNavigation(modules,['purchase.read','production.update']).map(m=>m.id),['overview','purchase']);assert.deepEqual(filterNavigation(modules,['admin.read']).map(m=>m.id),['overview','admin']);assert.deepEqual(filterNavigation(modules,[]).map(m=>m.id),['overview']);assert.deepEqual(filterNavigation(modules,undefined).map(m=>m.id),['overview']);assert.equal(filterNavigation(modules,['purchase.read'])[1].sections[0].items.length,1);});
test('a denied home falls back to the first allowed screen; empty sections removed',()=>{const m={id:'purchase',home:'/restricted',sections:[{items:[{to:'/restricted',perm:'purchase.update'}]},{items:[{to:'/read',perm:'purchase.read'}]}]};const [v]=filterNavigation([m],['purchase.read']);assert.equal(v.home,'/read');assert.equal(v.sections.length,1);});
test('national workspace hides nemrOnly modules/items while default NEMR keeps NEMR intact and hides nationalOnly',()=>{
  const nav=[
    {id:'overview',always:true,home:'/',sections:[{items:[{to:'/'}]}]},
    {id:'projects',nationalOnly:true,home:'/projects',sections:[{items:[{to:'/projects',perm:'projects.read'},{to:'/projects/sop',perm:'projects.read'}]}]},
    {id:'workflow',nemrOnly:true,home:'/workflow',sections:[{items:[{to:'/workflow',perm:'production.read'}]}]},
    {id:'upkeep',nemrOnly:true,home:'/upkeep',sections:[{items:[{to:'/upkeep',perm:'maintenance.read'}]}]},
    {id:'sales',home:'/sales/orders',sections:[{items:[{to:'/sales/orders',perm:'sales.read'},{to:'/sales/proforma',perm:'sales.read',nationalOnly:true},{to:'/sales/complaints',perm:'sales.read',nemrOnly:true}]}]},
    {id:'production',home:'/production/work-orders',sections:[{items:[{to:'/projects/sop',perm:'production.read',nationalOnly:true},{to:'/production/work-orders',perm:'production.read'},{to:'/production/panel-orders',perm:'production.read',nemrOnly:true}]}]},
  ];
  const allPerms=['projects.read','production.read','maintenance.read','sales.read'];
  // Default (NEMR) preserves NEMR modules & items untouched and hides National-only entries
  const nemr=filterNavigation(nav,allPerms,[]);
  assert.deepEqual(nemr.map(m=>m.id),['overview','workflow','upkeep','sales','production']);
  assert.deepEqual(nemr.find(m=>m.id==='sales').sections[0].items.map(i=>i.to),['/sales/orders','/sales/complaints']);
  assert.deepEqual(nemr.find(m=>m.id==='production').sections[0].items.map(i=>i.to),['/production/work-orders','/production/panel-orders']);
  // National hides NEMR-only modules (workflow, upkeep) and items (complaints, panel-orders), showing National entries
  const national=filterNavigation(nav,allPerms,[],{national:true});
  assert.deepEqual(national.map(m=>m.id),['overview','projects','sales','production']);
  assert.deepEqual(national.find(m=>m.id==='sales').sections[0].items.map(i=>i.to),['/sales/orders','/sales/proforma']);
  assert.deepEqual(national.find(m=>m.id==='production').sections[0].items.map(i=>i.to),['/projects/sop','/production/work-orders']);
});

