import assert from 'node:assert/strict';

// Same disposable replica set and authenticated sessions as project-integration.mjs.
export async function projectRequisitions({ db, id, api, web, national, manager, m, a, f, viewer, warehouse, projectSupplier, materialId, hash, signIn }) {
  const _id = id(), pointA = id(), pointB = id();
  const employee = id();
  await db.collection('users').insertOne({_id:employee, name:'Requester', email:'requester@example.test',
    passwordHash:hash, roles:[], extraPermissions:['projects.read','projects.update','inventory.read','inventory.update'],isActive:true});
  await db.collection('user_plant_access').insertOne({user:employee,allPlants:false,plants:[national],defaultPlant:national,version:1});
  const requester = await signIn('requester');
  const stock = await db.collection('items').findOne({_id:materialId});
  const unit = await db.collection('uoms').findOne({_id:stock.uom});
  const material = {item:materialId, name:stock.name, sku:stock.sku, uom:unit.code, planned:5, issued:0};
  const point = {item:materialId, quantity:5, uom:unit.code, description:stock.name, rate:500, amount:250000,
    manager, materials:[material], executed:0, billed:0, expenses:0, materialCost:0};
  const link = 'CI-BOQ-REQUEST-' + _id;
  await db.collection('nationalprojects').insertOne({_id, number:link, contractKey:link, sourceSelectionKey:link,
    name:'CI requisition project', clientName:'Test', plant:national, revision:1, version:0, manager, viewers:[],
    status:'IN_PROGRESS', contractValue:500000, isActive:true, points:[
      {...point, _id:pointA, manager:employee, code:'A', kind:'MATERIAL'},
      {...point, _id:pointB, code:'B', kind:'WORK', item:id(), description:'Installation with approved takeoff'}
    ]});
  async function call(who, path, data, status=200, method=data ? 'post' : 'get') {
    const response = await who.c.request[method](api+'/api'+path,{headers:who.h, data});
    const raw = await response.text();
    assert.equal(response.status(),status,method+' '+path+' '+raw.slice(0,500));
    return JSON.parse(raw).data;
  }
  const path = '/projects/'+_id+'/requisitions';
  await call(f, path, undefined, 403);
  await call(viewer, path, undefined, 403);
  const plan = await call(m,path);
  assert.deepEqual(plan.rows.map(r=>r.open),[5,5]);
  const body = {version:0,revision:1,requiredBy:'2031-01-01',requestKey:String(id()),
    lines:[{item:String(materialId),point:String(pointA),quantity:6}]};
  assert.deepEqual((await call(requester,path)).rows.map(r=>r.code),['A']);
  await call(requester,path,{...body,lines:[{...body.lines[0],point:String(pointB),quantity:1}]},403);
  await call(m,path,body,409);
  await call(m,path,{...body,lines:[{...body.lines[0],item:String(id()),quantity:1}]},403);
  await call(f,path,body,403);

  const page = m.p;
  await page.goto(web+'/projects/'+_id);
  await page.getByRole('button',{name:'Raise requisition',exact:true}).click();
  await page.getByRole('button',{name:'Select all matching (2)'}).click();
  await page.getByLabel('Quantity A · '+stock.sku,{exact:true}).fill('2');
  await page.getByLabel('Quantity B · '+stock.sku,{exact:true}).fill('3');
  await page.getByLabel('Search BOQ materials').fill('Installation with approved');
  assert.equal(await page.locator('.bqr-row').count(),1);
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.locator('.bqr').evaluate(el=>el.scrollWidth<=el.clientWidth+2));
  await page.getByLabel('Required by',{exact:true}).fill(body.requiredBy);
  const sent = page.waitForResponse(r=>r.url().endsWith('/api'+path) && r.request().method()==='POST');
  await page.getByRole('button',{name:'Create draft requisition'}).click();
  const response = await sent;
  assert.equal(response.status(),201,await response.text());
  const created = (await response.json()).data;
  await page.waitForURL('**/inventory/purchase-requisitions/'+created._id);
  await page.getByRole('button',{name:'Send to purchase'}).waitFor();
  await page.setViewportSize({width:1280,height:720});
  const submitted = response.request().postDataJSON();
  assert.equal((await call(m,path,submitted,201))._id,created._id);
  await call(m,path,{...submitted,requestKey:String(id())},409);
  await call(m,path,{...submitted,priority:'HIGH'},409);
  const pr = '/workflow/requisitions/'+created._id;
  const doc = await call(m,pr);
  assert.equal(doc.source,'PROJECT_BOQ');
  assert.equal(doc.status,'DRAFT');
  assert.equal(doc.estimatedValue,0);
  assert.deepEqual(doc.lines.map(l=>[l.projectPointCode,l.quantity,l.estimatedRate]),[['A',2,0],['B',3,0]]);
  await call(m,pr,{lines:[]},409,'patch');
  const order = {supplier:String(projectSupplier),warehouse:String(warehouse), requestKey:String(id()),
    lines:doc.lines.map(l=>({requisitionLine:l._id,quantity:1,rate:100}))};
  await call(a,pr+'/purchase-order',order,409);
  await call(m,pr+'/submit',{});
  await call(requester,pr+'/decision',{action:'ACCEPT'},403);
  await call(a,pr+'/decision',{action:'ACCEPT'});
  const preview = await call(a,pr+'/purchase-order/preview',order);
  assert.equal(preview.projectNumber,link);
  assert.equal(preview.lines.length,1);
  const po = await call(a,pr+'/purchase-order',order,201);
  assert.equal(po.status,'DRAFT');
  assert.equal(po.nationalProject,String(_id));
  assert.equal(po.projectPoint,undefined);
  assert.equal(po.lines[0].quantity,2);
  assert.deepEqual(po.lines[0].allocations.map(l=>l.projectPointCode),['A','B']);
  assert.deepEqual((await call(m,pr)).lines.map(l=>l.orderedQty),[1,1]);
  assert.deepEqual((await call(m,path)).rows.map(r=>r.open),[3,2]);
  const single = await call(a,pr+'/purchase-order/preview',{...order, lines:order.lines.slice(1)});
  assert.equal(single.projectPointCode,'B');
  // Simulate a later issue from existing stock and a posted receipt. Only
  // point A is covered by the first unit on this combined PO line.
  const project = db.collection('nationalprojects');
  await project.updateOne({_id},{$set:{'points.0.materials.0.issued':4}});
  await call(a,pr+'/purchase-order/preview',order,409);
  const orders = db.collection('purchaseorders');
  await orders.updateOne({nationalProject:_id},{$set:{'lines.0.receivedQty':1}});
  assert.deepEqual((await call(m,path)).rows.map(r=>r.open),[0,2]);
  await call(a,pr+'/purchase-order/preview',order);
  await project.updateOne({_id},{$set:{'points.0.materials.0.issued':0}});
  await orders.updateOne({nationalProject:_id},{$set:{'lines.0.receivedQty':0}});
  const before = await call(m,path);
  assert.deepEqual((await call(requester,path)).recent,[]);
  const send = (who,version=before.version) => who.c.request.post(api+'/api'+path,{headers:who.h,data:{...body, version,
    requestKey:String(id()),lines:[{...body.lines[0], quantity:3}]}});
  const results = await Promise.all([send(m),send(requester)]);
  assert.deepEqual(results.map(r=>r.status()).sort(),[201,409]);
  const second = (await results.find(r=>r.status()===201).json()).data;
  assert.equal((await call(m,path)).rows[0].open,0);
  await call(m,'/workflow/requisitions/'+second._id+'/cancel',{reason:'CI release'});
  const reopened = await call(requester,path);
  assert.equal(reopened.rows[0].open,3);
  const own = await send(requester,reopened.version);
  assert.equal(own.status(),201,await own.text());
  const recent = (await call(requester,path)).recent;
  assert.equal(recent[0]._id,(await own.json()).data._id);
  assert.ok(!recent.some(mr=>mr._id===created._id));
  await requester.c.close();
  console.log('National BOQ multi-select, PR review, partial PO allocations, retry, race, cancellation and isolation passed.');
}
