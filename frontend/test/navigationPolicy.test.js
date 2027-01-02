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
  assert.deepEqual(nemr.map(m=>m.id),['overview','upkeep','sales','production']);
  assert.deepEqual(nemr.find(m=>m.id==='overview').sections[0].items.map(i=>i.to),['/']);
  assert.deepEqual(nemr.find(m=>m.id==='sales').sections[0].items.map(i=>i.to),['/sales/orders','/sales/complaints']);
  assert.deepEqual(nemr.find(m=>m.id==='production').sections[0].items.map(i=>i.to),['/production/work-orders','/production/panel-orders']);
  // National separates Projects, SS & Clean Room, and SOP & Floor while retaining working shared modules (upkeep, complaints) and hiding HT/LT panel-orders
  const national=filterNavigation(nav,allPerms,[],{national:true});
  assert.deepEqual(national.map(m=>m.id),['overview','projects','equipment','sop','upkeep','sales','production']);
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

test('separate sequential SOP stage-gate routes highlight uniquely and advance cleanly stage by stage', async () => {
  const { computeStageTrail, RELEASE_CODES, FABRICATION_CODES } = await import('../src/pages/sop/stageTrail.js');
  const stageMod = {
    id: 'sop',
    label: 'SOP & Floor',
    sections: [
      {
        label: 'Stage pipeline',
        items: [
          { to: '/sop', label: 'Order pipeline', end: true },
          { to: '/sop/release', label: '1. Release & BOM' },
          { to: '/sop/materials', label: '2. Material & 3-day SLA' },
          { to: '/sop/fabrication', label: '3. Fabrication & waste' },
          { to: '/sop/qc-dispatch', label: '4. 4-Way QC & dispatch' },
        ],
      },
      {
        label: 'Daily supervision',
        items: [{ to: '/sop/supervisor', label: 'Supervisor DPR & PPE' }],
      },
    ],
  };
  const all = stageMod.sections.flatMap(s => s.items);
  assert.equal(isNavItemActive(all[0], '/sop', '', all), true);
  assert.equal(isNavItemActive(all[0], '/sop/release', '?order=99', all), false);
  assert.equal(isNavItemActive(all[1], '/sop/release', '?order=99', all), true);
  assert.equal(isNavItemActive(all[2], '/sop/materials', '?order=99', all), true);
  assert.equal(isNavItemActive(all[3], '/sop/fabrication', '?order=99', all), true);
  assert.equal(isNavItemActive(all[4], '/sop/qc-dispatch', '?order=99', all), true);
  assert.equal(isNavItemActive(all[5], '/sop/supervisor', '?order=99', all), true);
  assert.deepEqual(activeCrumbs(stageMod, '/sop/materials', '?order=99'), ['SOP & Floor', '2. Material & 3-day SLA']);

  // Stage 1 -> Stage 2 -> Stage 3 -> Stage 4 -> Dispatch Ready progression
  const s1 = computeStageTrail({ preSteps: [{ code: 'P01', done: true }], prodSteps: [], materialAvailability: 'UNCHECKED' }, {});
  assert.equal(s1.activeKey, 'release');
  assert.equal(s1.ctaPath, '/sop/release');

  const releaseDone = RELEASE_CODES.map(code => ({ code, done: true }));
  const s2 = computeStageTrail({ preSteps: releaseDone, prodSteps: [], materialAvailability: 'SHORTAGE' }, { followUpOverdue: true });
  assert.equal(s2.activeKey, 'materials');
  assert.equal(s2.stages[1].overdue, true);
  assert.equal(s2.ctaPath, '/sop/materials');

  const matDone = [...releaseDone, { code: 'P11', done: true }, { code: 'P12', done: true }];
  const s3 = computeStageTrail({ preSteps: matDone, prodSteps: [{ code: 'F01', status: 'DONE' }], materialAvailability: 'AVAILABLE' }, {});
  assert.equal(s3.activeKey, 'fabrication');
  assert.equal(s3.ctaPath, '/sop/fabrication');

  const fabDone = FABRICATION_CODES.map(code => ({ code, status: 'DONE' }));
  const s4 = computeStageTrail({ preSteps: matDone, prodSteps: fabDone, materialAvailability: 'AVAILABLE', dispatchGate: {} }, { qcCount: 2, dispatchReady: false });
  assert.equal(s4.activeKey, 'qc');
  assert.equal(s4.ctaPath, '/sop/qc-dispatch');
  assert.equal(s4.allComplete, false);

  const done = computeStageTrail(
    { preSteps: matDone, prodSteps: [...fabDone, { code: 'F10', status: 'DONE' }, { code: 'F11', status: 'DONE' }, { code: 'F12', status: 'DONE' }], materialAvailability: 'AVAILABLE', dispatchGate: { advancePaymentVerified: true, againstPiPaymentVerified: true } },
    { qcCount: 4, qcAllSigned: true, dispatchReady: true }
  );
  assert.equal(done.allComplete, true);
  assert.equal(done.stages.every(s => s.done), true);
});

test('strict National ModuleShell enforces job roles and hides ungranted modules even when templates include cross-desk *.read', () => {
  const fullNav = [
    { id: 'overview', always: true, home: '/', sections: [{ items: [{ to: '/' }, { to: '/national/hub', perm: ['projects.read', 'sales.read', 'production.read'], nationalOnly: true }] }] },
    { id: 'projects', nationalOnly: true, home: '/projects', sections: [{ items: [{ to: '/projects', perm: 'projects.read' }, { to: '/projects/new', perm: ['projects.create', 'projects.import'] }] }] },
    { id: 'equipment', nationalOnly: true, home: '/equipment', sections: [{ items: [{ to: '/equipment', perm: ['projects.read', 'sales.read', 'production.read'] }] }] },
    { id: 'sop', nationalOnly: true, home: '/sop', sections: [{ items: [{ to: '/sop', perm: ['projects.read', 'production.read', 'sales.read', 'accounts.read', 'inventory.read', 'quality.read', 'dispatch.read'] }] }] },
    { id: 'sales', home: '/sales/orders', sections: [{ items: [{ to: '/sales/orders', perm: 'sales.read' }] }] },
    { id: 'purchase', home: '/purchase/desk', sections: [{ items: [{ to: '/purchase/desk', perm: 'purchase.read' }] }] },
    { id: 'store', home: '/inventory/balances', sections: [{ items: [{ to: '/inventory/balances', perm: 'inventory.read' }] }] },
    { id: 'production', home: '/production/work-orders', sections: [{ items: [{ to: '/production/work-orders', perm: 'production.read' }] }] },
    { id: 'quality', home: '/quality/inspections', sections: [{ items: [{ to: '/quality/inspections', perm: 'quality.read' }] }] },
    { id: 'finance', home: '/accounts/reports', sections: [{ items: [{ to: '/accounts/reports', perm: 'accounts.read' }] }] },
    { id: 'admin', home: '/admin/access', sections: [{ items: [{ to: '/admin/access', perm: 'admin.read' }] }] },
  ];

  // Buyer + Purchase Manager + custom projects.{read,create,update,delete} (inherits background inventory/production/quality/accounts.read)
  const purchaseWithProjectsPerms = [
    'purchase.read', 'purchase.create', 'purchase.update', 'purchase.approve',
    'inventory.read', 'production.read', 'quality.read', 'accounts.read',
    'projects.read', 'projects.create', 'projects.update', 'projects.delete',
  ];
  const strictNationalBuyer = filterNavigation(
    fullNav,
    purchaseWithProjectsPerms,
    ['PURCHASE', 'PURCHASE_MANAGER'],
    { national: true, strictNational: true, extraPermissions: ['projects.read', 'projects.create', 'projects.update', 'projects.delete'] },
  );
  assert.deepEqual(strictNationalBuyer.map(m => m.id), ['overview', 'projects', 'purchase']);
  assert.deepEqual(strictNationalBuyer.find(m => m.id === 'projects').sections[0].items.map(i => i.to), ['/projects', '/projects/new']);

  // NEMR behavior for the same permissions remains 100% untouched (national: false)
  const nemrBuyer = filterNavigation(fullNav, purchaseWithProjectsPerms, ['PURCHASE', 'PURCHASE_MANAGER'], { national: false });
  assert.deepEqual(nemrBuyer.map(m => m.id), ['overview', 'purchase', 'store', 'production', 'quality', 'finance']);

  // National Project Supervisor sees ONLY Home, Projects, SOP & Floor (not Store despite inventory.read)
  const supervisor = filterNavigation(
    fullNav,
    ['projects.read', 'projects.create', 'projects.update', 'inventory.read'],
    ['PROJECT_SUPERVISOR'],
    { national: true, strictNational: true },
  );
  assert.deepEqual(supervisor.map(m => m.id), ['overview', 'projects', 'sop']);

  // National Project Manager sees ONLY Home, Projects, Equipment, SOP & Floor (not Store/Purchase despite readOnly lookups)
  const manager = filterNavigation(
    fullNav,
    ['projects.read', 'projects.create', 'projects.update', 'projects.approve', 'projects.import', 'inventory.read', 'purchase.read'],
    ['PROJECT_MANAGER'],
    { national: true, strictNational: true },
  );
  assert.deepEqual(manager.map(m => m.id), ['overview', 'projects', 'equipment', 'sop']);

  // Explicitly denying purchase.read removes Purchase even when user holds PURCHASE role
  const deniedPurchase = filterNavigation(
    fullNav,
    ['projects.read', 'projects.create'],
    ['PURCHASE'],
    { national: true, strictNational: true },
  );
  assert.deepEqual(deniedPurchase.map(m => m.id), ['overview', 'projects']);

  // External custom viewer role (not in ROLE_MODULES) with only projects.read sees ONLY Home + Projects
  const viewer = filterNavigation(
    fullNav,
    ['projects.read'],
    ['CI_PROJECT_VIEWER'],
    { national: true, strictNational: true },
  );
  assert.deepEqual(viewer.map(m => m.id), ['overview', 'projects']);

  // Admin keeps full visibility across all National modules
  const admin = filterNavigation(
    fullNav,
    ['*'],
    ['ADMIN'],
    { national: true, strictNational: true },
  );
  assert.deepEqual(admin.map(m => m.id), ['overview', 'projects', 'equipment', 'sop', 'sales', 'purchase', 'store', 'production', 'quality', 'finance', 'admin']);
});

test('dedicated Finance Portal stays strictly independent of Accounts in both NEMR and National portals', () => {
  const nav = [
    { id: 'overview', always: true, home: '/', sections: [{ items: [{ to: '/' }] }] },
    { id: 'finance', home: '/accounts/reports', sections: [{ items: [{ to: '/accounts/reports', perm: 'accounts.read' }] }] },
    { id: 'financePortal', home: '/finance-portal', sections: [{ items: [{ to: '/finance-portal', perm: 'finance.read' }] }] },
    { id: 'admin', home: '/admin/access', sections: [{ items: [{ to: '/admin/access', perm: 'admin.read' }] }] },
  ];

  // Accounts users NEVER see Finance Portal in either NEMR or National
  for (const opts of [{ national: false }, { national: true, strictNational: true }]) {
    const accounts = filterNavigation(nav, ['accounts.read', 'accounts.create', 'accounts.approve'], ['ACCOUNTS_MANAGER'], opts);
    assert.deepEqual(accounts.map((m) => m.id), ['overview', 'finance']);

    // Explicitly authorised Finance Portal users see Finance Portal and NOT Accounts
    const fpOfficer = filterNavigation(nav, ['finance.read', 'finance.create', 'finance.update'], ['FINANCE_OFFICER'], opts);
    assert.deepEqual(fpOfficer.map((m) => m.id), ['overview', 'financePortal']);

    // Admin sees both
    const admin = filterNavigation(nav, ['*'], ['ADMIN'], opts);
    assert.deepEqual(admin.map((m) => m.id), ['overview', 'finance', 'financePortal', 'admin']);
  }
});




