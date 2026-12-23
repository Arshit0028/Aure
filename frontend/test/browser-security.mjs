import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { reviewRows, checkReview } from '../src/lib/bomImportReview.js';
const browserRequire=process.env.AURE_BROWSER_TOOLS ? createRequire(process.env.AURE_BROWSER_TOOLS+'/package.json') : createRequire(import.meta.url);
const {chromium}=browserRequire('playwright');
const requireBackend=createRequire(new URL('../../backend/package.json',import.meta.url));
const mongoose=requireBackend('mongoose');
const argon2=requireBackend('argon2');
const root=new URL('../../',import.meta.url);
const uri='mongodb://127.0.0.1:27017/aure_ci_browser?replicaSet=rs0&directConnection=true';
const web='http://localhost:5173';
const api='http://localhost:4000';
const password='SyntheticTestOnly42!';
const env={...process.env,SUPPLIER_REGISTRATION_REQUIRED:'off',MONGO_URI:uri,NODE_ENV:'test',PORT:'4000',CLIENT_ORIGIN:web,JWT_ACCESS_SECRET:'isolated-ci-access-secret-never-production',JWT_REFRESH_SECRET:'isolated-ci-refresh-secret-never-production',PANEL_SHEET_RELOCATE:'off',ORDER_REMINDERS:'off',DISPATCH_REMINDERS:'off',VITE_API_BASE_URL:api+'/api',VITE_API_TARGET:api};
const children=[];
function start(cmd,args,cwd){const p=spawn(cmd,args,{cwd:new URL(cwd,root),env,stdio:'inherit'});children.push(p);return p;}
async function ready(url){for(let i=0;i<120;i++){try{const r=await fetch(url);if(r.ok)return;}catch{}await new Promise(r=>setTimeout(r,1000));}throw Error('Service did not become ready: '+url);}
let browser;
try{
 await mongoose.connect(uri);
 const db=mongoose.connection.db;
 assert.equal(db.databaseName,'aure_ci_browser');
 const role=new mongoose.Types.ObjectId(),adminRole=new mongoose.Types.ObjectId();
 const quoteLead=new mongoose.Types.ObjectId(),quoteCustomer=new mongoose.Types.ObjectId(),quoteProduct=new mongoose.Types.ObjectId(),quoteTax=new mongoose.Types.ObjectId();
 const a=new mongoose.Types.ObjectId(),b=new mongoose.Types.ObjectId(),admin=new mongoose.Types.ObjectId();
 await db.collection('roles').insertMany([{_id:role,code:'SALES',name:'Synthetic sales',permissions:['sales.read','sales.create','sales.update'],isActive:true},{_id:adminRole,code:'ADMIN',name:'Synthetic administrator',permissions:['*'],isActive:true}]);
 const hash=await argon2.hash(password);
 await db.collection('users').insertMany([[a,'a'],[b,'b'],[admin,'admin']].map(([id,name])=>({_id:id,name:'CI '+name,email:name+'@example.test',passwordHash:hash,roles:[name==='admin'?adminRole:role],isActive:true})));
 await db.collection('employeevisibility').insertMany([{_id:a,levels:{sales:'OWN'},version:1},{_id:b,levels:{sales:'NONE'},version:1}]);
 const buyerRole=new mongoose.Types.ObjectId(),buyer=new mongoose.Types.ObjectId();
 const assignedPR=new mongoose.Types.ObjectId(),unassignedPR=new mongoose.Types.ObjectId(),otherDivisionPR=new mongoose.Types.ObjectId(),otherPlantPR=new mongoose.Types.ObjectId(),noPlantPR=new mongoose.Types.ObjectId();
 const plant=new mongoose.Types.ObjectId(),otherPlant=new mongoose.Types.ObjectId();
 // Strict plant scope is always enabled. A fixture without plant access must see nothing.
 await db.collection('plants').insertMany([{_id:plant,code:'CI-A',name:'CI Plant A',isActive:true},{_id:otherPlant,code:'CI-B',name:'CI Plant B',isActive:true}]);
 await db.collection('user_plant_access').insertMany([{user:buyer,allPlants:false,plants:[plant],defaultPlant:plant,version:1},{user:a,allPlants:false,plants:[plant],defaultPlant:plant,version:1}]);
 await db.collection('users').updateOne({_id:a},{$set:{divisions:['TRANSFORMER'],primaryDivision:'TRANSFORMER',shopfloors:['TRANSFORMER']}});
 await db.collection('customers').insertOne({_id:quoteCustomer,code:'CI-CUST',name:'CI quotation customer',isActive:true});
 await db.collection('leads').insertOne({_id:quoteLead,number:'CI-LEAD',customer:quoteCustomer,companyName:'CI quotation customer',title:'CI quotation',owner:a,createdBy:a,plant,division:'TRANSFORMER',stage:'NEW',isActive:true});
 await db.collection('taxes').insertOne({_id:quoteTax,code:'CI-GST18',name:'GST 18',rate:18,isActive:true});
 await db.collection('items').insertOne({_id:quoteProduct,sku:'CI-TRANSFORMER',name:'500 kVA Distribution Transformer',category:'Transformer',subCategory:'Distribution Transformer',isActive:true,isProduct:true,isSaleable:true,productStatus:'ACTIVE',type:'FINISHED',tax:quoteTax});
 const year=String(new Date().getFullYear());
 await db.collection('numberseries').insertOne({documentType:'Quotation',prefix:'QT',padding:5,nextNumber:55,resetPolicy:'YEARLY',lastResetKey:year,suffix:''});
 await db.collection('quotations').insertOne({number:'QT/CI-A/'+year+'/00055',customer:quoteCustomer,plant:otherPlant,division:'MEDICAL',owner:b,status:'DRAFT',deletedAt:new Date()});
 await db.collection('roles').insertOne({_id:buyerRole,code:'PURCHASE',name:'Synthetic buyer',permissions:['purchase.read','purchase.create','purchase.update'],isActive:true});
 await db.collection('users').insertOne({_id:buyer,name:'CI Buyer',email:'buyer@example.test',passwordHash:hash,roles:[buyerRole],isActive:true,divisions:['TRANSFORMER'],shopfloors:['HT_PANEL']});
 await db.collection('employeevisibility').insertOne({_id:buyer,levels:{purchase:'OWN'},version:1});
 await db.collection('accesspolicy').insertOne({_id:'policy',divisionEnforced:true,ownerDefault:'OWN'});
 await db.collection('divisions').insertMany([{code:'TRANSFORMER',name:'Transformer',active:true,groups:['A','B','C','D','E']},{code:'MEDICAL',name:'Medical',active:true,groups:['F']}]);
 const legacyLine=new mongoose.Types.ObjectId(),legacyPO=new mongoose.Types.ObjectId(),missingParentRfq=new mongoose.Types.ObjectId();
 const mappedItem=new mongoose.Types.ObjectId(),registeredSupplier=new mongoose.Types.ObjectId(),draftSupplier=new mongoose.Types.ObjectId(),blockedSupplier=new mongoose.Types.ObjectId(),inactiveSupplier=new mongoose.Types.ObjectId();
 await db.collection('suppliers').insertMany([{_id:registeredSupplier,code:'CI-APPROVED',name:'CI Approved supplier',registrationStatus:'APPROVED',isActive:true},{_id:draftSupplier,code:'CI-DRAFT',name:'CI Draft supplier',registrationStatus:'DRAFT',isActive:true},{_id:blockedSupplier,code:'CI-BLOCKED',name:'CI Blocked supplier',registrationStatus:'BLOCKED',isActive:true},{_id:inactiveSupplier,code:'CI-INACTIVE',name:'CI Inactive supplier',registrationStatus:'APPROVED',isActive:false}]);
 await db.collection('items').insertOne({_id:mappedItem,sku:'CI-MATERIAL',name:'CI material',isProduct:false,isActive:true,approvedSuppliers:[{supplier:registeredSupplier},{supplier:draftSupplier},{supplier:blockedSupplier},{supplier:inactiveSupplier}]});
 await db.collection('materialrequests').insertMany([
 {_id:assignedPR,number:'CI-ASSIGNED',plant,status:'APPROVED',source:'MANUAL',division:'TRANSFORMER',owner:a,assignment:{to:buyer},sharedWith:[buyer],lines:[{_id:legacyLine,item:mappedItem,description:'Synthetic material',quantity:2,estimatedRate:100}],purchaseOrders:[legacyPO],createdAt:new Date()},
 {_id:unassignedPR,number:'CI-UNASSIGNED',plant,status:'APPROVED',source:'MANUAL',division:'TRANSFORMER',owner:a,assignment:{to:b},sharedWith:[b],lines:[],createdAt:new Date()},
 {_id:otherDivisionPR,number:'CI-DIVISION-DENIED',plant,status:'APPROVED',source:'MANUAL',division:'MEDICAL',owner:a,assignment:{to:buyer},sharedWith:[buyer],lines:[],createdAt:new Date()},
 {_id:otherPlantPR,number:'CI-PLANT-DENIED',plant:otherPlant,status:'APPROVED',source:'MANUAL',division:'TRANSFORMER',owner:a,assignment:{to:buyer},sharedWith:[buyer],lines:[],createdAt:new Date()},
 {_id:noPlantPR,number:'CI-NO-PLANT-DENIED',status:'APPROVED',source:'MANUAL',division:'TRANSFORMER',owner:a,assignment:{to:buyer},sharedWith:[buyer],lines:[],createdAt:new Date()}
 ]);
 // Legacy single-PR PO without allocation array and an RFQ whose source was removed.
 await db.collection('purchaseorders').insertOne({_id:legacyPO,number:'CI-LEGACY-PO',grandTotal:250,supplier:registeredSupplier,plant,division:'TRANSFORMER',owner:buyer,status:'APPROVED',materialRequest:assignedPR,lines:[{_id:new mongoose.Types.ObjectId(),materialRequestLine:legacyLine,quantity:2,rate:125}]});
 await db.collection('rfqs').insertOne({_id:missingParentRfq,number:'CI-HISTORICAL-RFQ',plant,division:'TRANSFORMER',owner:buyer,status:'COMPLETED',materialRequest:new mongoose.Types.ObjectId(),lines:[]});

 // Release-specific synthetic documents. Never use production data or a production database.
 const id=()=>new mongoose.Types.ObjectId();
 const raw=id(),kg=id(),nos=id(),order=id(),orderLine=id(),wo=id(),serial=id(),inspection=id(),shipment=id(),secondShipment=id();
 const qualityRole=id(),qualityUser=id();
 await db.collection('roles').insertOne({_id:qualityRole,code:'QUALITY',name:'CI Quality',permissions:['quality.read','quality.update'],isActive:true});
 await db.collection('users').insertOne({_id:qualityUser,name:'CI Quality',email:'quality@example.test',passwordHash:hash,roles:[qualityRole],isActive:true,divisions:['TRANSFORMER'],shopfloors:['TRANSFORMER']});
 await db.collection('user_plant_access').insertMany([{user:admin,allPlants:true,plants:[plant,otherPlant],defaultPlant:plant,version:1},{user:qualityUser,allPlants:false,plants:[plant],defaultPlant:plant,version:1}]);
 await db.collection('uoms').insertMany([{_id:kg,code:'KG',name:'Kilogram',decimals:3,isActive:true},{_id:nos,code:'NOS',name:'Numbers',decimals:0,isActive:true}]);
 await db.collection('items').updateOne({_id:quoteProduct},{$set:{hsnCode:'85042100',uom:nos}});
 for(const [code,name,type] of [['1200','Accounts receivable','ASSET'],['4000','Sales revenue','INCOME'],['2200','Output GST','LIABILITY']]){
   await db.collection('accounts').updateOne({code},{$setOnInsert:{name,type,code,isActive:true,currentBalance:0,openingBalance:0,currency:'INR'}},{upsert:true});
 }
 await db.collection('items').insertOne({_id:raw,sku:'CI-RAW-COPPER',name:'CI copper strip 10 x 2 mm',type:'RAW',isActive:true,uom:kg,standardCost:800});
 await db.collection('salesorders').insertOne({_id:order,number:'CI-SERIAL-SO',customer:quoteCustomer,plant,division:'TRANSFORMER',owner:admin,status:'CONFIRMED',customerPoNumber:'CI-PO-1',customerPoDate:new Date('2026-01-01'),placeOfSupply:'02',lines:[{_id:orderLine,item:quoteProduct,quantity:1,uom:nos,rate:850000,taxRate:18,hsnCode:'85042100'}],serialTrackedLines:[orderLine],serialTrackingVersion:1,createdAt:new Date()});
 await db.collection('workorders').insertOne({_id:wo,number:'CI-SERIAL-WO',salesOrder:order,salesOrderLine:orderLine,item:quoteProduct,plant,division:'TRANSFORMER',quantity:1,status:'COMPLETED'});
 await db.collection('productserials').insertOne({_id:serial,number:'CI-SERIAL-0001',productName:'CI transformer',plant,salesOrder:order,salesOrderLine:orderLine,item:quoteProduct,customer:quoteCustomer,ordinal:1,state:'ASSIGNED',workOrder:wo});
 await db.collection('inspections').insertOne({_id:inspection,number:'CI-FINAL-QC',stage:'FINAL',referenceType:'WorkOrder',referenceId:wo,item:quoteProduct,status:'POSTED',verdict:'PASS',reports:[],plant,division:'TRANSFORMER',owner:qualityUser,inspector:qualityUser});
 await db.collection('shipments').insertMany([shipment,secondShipment].map((ship,i)=>({_id:ship,number:'CI-SHIP-'+(i+1),plant,division:'TRANSFORMER',customer:quoteCustomer,salesOrder:order,status:i===0?'APPROVED':'DRAFT',lines:[{salesOrderLine:orderLine,item:quoteProduct,quantity:1,allocations:[{workOrder:wo,quantity:1}]}],productSerials:[]})));
 // Received stock with an approved match but no posted bill, as on older completed orders.
 const receivedPO=id(),receipt=id(),receiptLine=id(),receivedLine=id();
 const received={plant,division:'TRANSFORMER',owner:buyer,supplier:registeredSupplier};
 await db.collection('purchaseorders').insertOne({...received,_id:receivedPO,number:'CI-RECEIVED',status:'COMPLETED',receiptStatus:'RECEIVED',
   billingStatus:'BILLED',supplyType:'INTRA',grandTotal:212.4,lines:[{_id:receivedLine,item:mappedItem,description:'CI switch',receivedQty:2,quantity:2,rate:100,discountPct:10,taxRate:18}]});
 await db.collection('grns').insertOne({...received,_id:receipt,number:'CI-RECEIPT',purchaseOrder:receivedPO,status:'POSTED',qcStatus:'ACCEPTED',
   lines:[{_id:receiptLine,item:mappedItem,purchaseOrderLine:receivedLine,receivedQty:2,acceptedQty:2,billedQty:0}]});
 await db.collection('supplier_invoice_matches').insertOne({...received,number:'CI-MATCH',active:true,status:'APPROVED',purchaseOrder:receivedPO,poNumber:'CI-RECEIVED',
   invoiceNo:'CI-12289',invoiceKey:'CI12289',invoiceDate:new Date(),invoiceTotal:802.23,computedTotal:712.4,otherCharges:500,roundOff:0,taxTotal:32.4,
   lines:[{item:mappedItem,purchaseOrderLine:receivedLine,qty:2,rate:90,taxRate:18,allocations:[{grn:receipt,grnLine:receiptLine,qty:2}]}]});
 await mongoose.disconnect();
 start(process.execPath,['src/index.js'],'backend/');
 start('npm',['run','dev','--','--host','localhost','--strictPort'],'frontend/');
 await ready(api+'/health');await ready(web);
 browser=await chromium.launch({headless:true});
 const context=await browser.newContext();
 const page=await context.newPage();
 await page.goto(web+'/login');
 await page.locator('input[autocomplete="username"]').waitFor();
 assert.equal(await page.locator('input[autocomplete="username"]').inputValue(),'','no prefilled demo login');
 assert.equal(await page.locator('input[autocomplete="current-password"]').inputValue(),'','no prefilled password');
 assert.equal(await page.getByText('DEMO ACCOUNTS',{exact:true}).count(),0);
 await page.locator('input[autocomplete="username"]').fill('a@example.test');
 await page.locator('input[autocomplete="current-password"]').fill(password);
 await page.getByRole('button',{name:'Sign in to workspace'}).click();
 await page.waitForFunction(()=>!!localStorage.getItem('ferp.access'),{},{timeout:30000});
 const salesRail=page.getByRole('navigation',{name:'Authorized modules'});
 await salesRail.getByRole('button',{name:'Sales',exact:true}).waitFor({timeout:30000});
 assert.equal(await salesRail.getByRole('button',{name:'Setup',exact:true}).count(),0,'sales cannot see Setup');
 assert.equal(await salesRail.getByRole('button',{name:'Purchase',exact:true}).count(),0,'sales cannot see Purchase without purchase.read');
 const token=await page.evaluate(()=>localStorage.getItem('ferp.access'));
 const headers={Authorization:'Bearer '+token};
 let response=await context.request.get(api+'/api/auth/me',{headers});
 assert.equal(response.status(),200,'browser session is accepted by backend');
 response=await context.request.get(api+'/api/visibility/me',{headers});
 assert.equal(response.status(),200);assert.equal((await response.json()).data.levels.sales,'OWN');
 response=await context.request.get(api+'/api/visibility/employees/'+b,{headers});
 assert.equal(response.status(),403,'employee cannot read another employee policy');
 response=await context.request.put(api+'/api/visibility/employees/'+b,{headers,data:{levels:{sales:'ALL'},version:1,reason:'Forbidden test'}});
 assert.equal(response.status(),403,'employee cannot widen another employee policy');
 const quoteBody={customer:String(quoteCustomer),lead:String(quoteLead),currency:'INR',validUntil:'2027-01-09',placeOfSupply:'',format:'STANDARD',lines:[{item:String(quoteProduct),quantity:1,rate:850000,taxRate:18}]};
 const quoteHeaders={...headers,'Idempotency-Key':'ci-quotation-save-1'};
 const saved=await context.request.post(api+'/api/sales/quotations',{headers:quoteHeaders,data:quoteBody});
 assert.equal(saved.status(),201,'authenticated quotation saves: '+await saved.text());
 const savedQuote=(await saved.json()).data;
 assert.equal(savedQuote.number,'QT/CI-A/'+year+'/00056','occupied archived cross-plant number is skipped');
 assert.equal(savedQuote.grandTotal,1003000);
 assert.equal(String(savedQuote.owner),String(a));
 const replay=await context.request.post(api+'/api/sales/quotations',{headers:quoteHeaders,data:quoteBody});
 assert.equal(replay.status(),201);assert.equal((await replay.json()).data._id,savedQuote._id);
 console.log('Quotation regression: restricted salesperson save, occupied number skip, total and same-key retry passed.');
 response=await context.request.get(api+'/api/auth/me');assert.equal(response.status(),401);
 await context.close();
 const buyerContext=await browser.newContext();
 const buyerPage=await buyerContext.newPage();
 await buyerPage.goto(web+'/login');
 await buyerPage.locator('input[autocomplete="username"]').fill('buyer@example.test');
 await buyerPage.locator('input[autocomplete="current-password"]').fill(password);
 await buyerPage.getByRole('button',{name:'Sign in to workspace'}).click();
 await buyerPage.waitForFunction(()=>!!localStorage.getItem('ferp.access'),{},{timeout:30000});
 const buyerRail=buyerPage.getByRole('navigation',{name:'Authorized modules'});
 await buyerRail.getByRole('button',{name:'Purchase',exact:true}).waitFor({timeout:30000});
 assert.equal(await buyerRail.getByRole('button',{name:'Sales',exact:true}).count(),0,'purchase cannot see Sales without sales.read');
 assert.equal(await buyerRail.getByRole('button',{name:'Setup',exact:true}).count(),0,'purchase cannot see Setup');
 // HR and Gate have their own shells; a typed address outside the role shows the refusal and asks for no data.
 for(const path of ['/hr/joining','/gate']){
   let dataCalls=0;const count=(r)=>{if(/\/api\/(hr\/onboarding|hr\/reference|gate\/)/.test(r.url()))dataCalls++;};
   buyerPage.on('request',count);
   await buyerPage.goto(web+path);
   await buyerPage.locator('.refusal').waitFor({timeout:30000});
   await buyerPage.waitForLoadState('networkidle');
   buyerPage.off('request',count);
   assert.equal(dataCalls,0,path+' outside the role is refused without requesting its data');
 }
 await buyerPage.goto(web+'/');
 const buyerHeaders={Authorization:'Bearer '+await buyerPage.evaluate(()=>localStorage.getItem('ferp.access'))};
 const list=await buyerContext.request.get(api+'/api/workflow/requisitions?assigned=me',{headers:buyerHeaders});
 assert.equal(list.status(),200);
 const rows=(await list.json()).data;
 assert.deepEqual(rows.map(x=>String(x._id)),[String(assignedPR)],'assigned manual PR in authorized plant is visible; other division, other plant and missing plant remain denied');
 const all=await buyerContext.request.get(api+'/api/workflow/requisitions',{headers:buyerHeaders});
 assert.equal(all.status(),200);
 assert.deepEqual((await all.json()).data.map(x=>String(x._id)),[String(assignedPR)],'unassigned PR and out-of-scope PRs are not exposed');
 const suppliers=await buyerContext.request.get(api+'/api/workflow/requisitions/'+assignedPR+'/suppliers?lines='+legacyLine+'&diagnostics=true',{headers:buyerHeaders});
 assert.equal(suppliers.status(),200);const supplierRows=(await suppliers.json()).data;
 for(const id of [registeredSupplier,draftSupplier])assert.equal(supplierRows.find(x=>String(x._id)===String(id))?.eligible,true);
 for(const id of [blockedSupplier,inactiveSupplier])assert.equal(supplierRows.find(x=>String(x._id)===String(id))?.eligible,false);
 const allowedSuppliers=await buyerContext.request.get(api+'/api/workflow/requisitions/'+assignedPR+'/suppliers?lines='+legacyLine,{headers:buyerHeaders});
 assert.equal(allowedSuppliers.status(),200);
 assert.deepEqual((await allowedSuppliers.json()).data.map(x=>String(x._id)).sort(),[String(registeredSupplier),String(draftSupplier)].sort());
 console.log('Supplier regression: registration optional; active mapped draft is orderable; blocked and inactive suppliers denied.');
 const detail=await buyerContext.request.get(api+'/api/workflow/requisitions/'+assignedPR,{headers:buyerHeaders});
 assert.equal(detail.status(),200,'assigned requisition detail opens');
 const detailData=(await detail.json()).data;
 assert.equal(detailData.pricing.actualValue,250,'legacy PO line remains included in actual bought value');
 assert.equal(detailData.pricing.lines[0].actualRate,125);
 for(const deniedId of [unassignedPR,otherDivisionPR,otherPlantPR,noPlantPR]){
   const denied=await buyerContext.request.get(api+'/api/workflow/requisitions/'+deniedId,{headers:buyerHeaders});
   assert.equal(denied.status(),404,'direct requisition URL remains scoped');
 }
 const historical=await buyerContext.request.get(api+'/api/workflow/rfqs/'+missingParentRfq,{headers:buyerHeaders});
 assert.equal(historical.status(),200,'historical RFQ detail remains readable to its owner');
 assert.equal((await historical.json()).data.materialRequest,null,'missing historical parent is not fabricated');
 console.log('Document regression: PR detail, legacy PO actual value, direct URL authorization and historical missing RFQ parent checked.');

 // Exact release regressions: use actual HTTP multipart handlers and a real Chromium session.
 const holiday={day:'2027-01-19',name:'CI synthetic holiday',kind:'FESTIVAL',plants:[String(plant)],departments:[]};
 const forbiddenHoliday=await buyerContext.request.post(api+'/api/hr/holidays',{headers:buyerHeaders,data:holiday});
 assert.equal(forbiddenHoliday.status(),403,'purchase user cannot change HR holidays');
 const gstLookup=await buyerContext.request.post(api+'/api/procurement/gstin',{headers:buyerHeaders,data:{gstin:'27AAPFU0939F1ZV'}});
 assert.equal(gstLookup.status(),200);
 assert.equal((await gstLookup.json()).data.pan,'AAPFU0939F');
 await buyerPage.goto(web+'/purchase/bills/new');
 await buyerPage.locator('select[aria-label="Purchase order"]').selectOption(String(receivedPO));
 await buyerPage.getByRole('link',{name:'Create bill from match'}).click();
 const draftResult=buyerPage.waitForResponse(r=>r.url().endsWith('/vendor-bills/from-receipts')&&r.request().method()==='POST');
 await buyerPage.getByRole('button',{name:'Create draft from match'}).click();
 const draftResponse=await draftResult;
 assert.equal(draftResponse.status(),201,await draftResponse.text());
 const draftBill=(await draftResponse.json()).data;
 assert.equal(draftBill.grandTotal,712.4);
 assert.equal(draftBill.match.status,'EXCEPTION');
 const forwarded=buyerPage.waitForResponse(r=>r.url().endsWith('/'+draftBill._id+'/accounts')&&r.request().method()==='POST');
 await buyerPage.getByRole('button',{name:'Send to Accounts'}).click();
 const handoff=await forwarded;
 assert.equal(handoff.status(),200,await handoff.text());
 assert.ok((await handoff.json()).data.sentAt);
 await buyerPage.getByText(/^Forwarded /).first().waitFor();
 await buyerContext.close();
 async function signInAs(email){
   const c=await browser.newContext(),p=await c.newPage();
   await p.goto(web+'/login');
   await p.locator('input[autocomplete="username"]').fill(email);
   await p.locator('input[autocomplete="current-password"]').fill(password);
   await p.getByRole('button',{name:'Sign in to workspace'}).click();
   await p.waitForFunction(()=>!!localStorage.getItem('ferp.access'),{},{timeout:30000});
   return {c,p,h:{Authorization:'Bearer '+await p.evaluate(()=>localStorage.getItem('ferp.access'))}};
 }
 const manager=await signInAs('admin@example.test');
 await manager.p.goto(web+'/design/home');
 await manager.p.getByRole('heading',{name:'Choose your workspace'}).waitFor({timeout:30000});
 await manager.p.getByRole('button',{name:/CI Plant A/}).click();
 await manager.p.getByRole('heading',{name:'Design workspace',exact:true}).waitFor({timeout:30000});
 async function checkSearch(path, term, submit, number) {
   const pending=manager.p.waitForResponse(response=>{
     const url=new URL(response.url());
     return url.pathname.endsWith(path) && url.searchParams.get('q')===term && response.request().method()==='GET';
   });
   await submit();
   const response=await pending;
   assert.equal(response.status(),200);
   const {data}=await response.json();
   assert.ok((data.rows || data).some(row=>row.number===number), 'Search must find '+number);
 }
 await manager.p.getByLabel('Search sales orders',{exact:true}).fill('ci-po-1');
 await checkSearch('/design/sales-orders','ci-po-1',()=>manager.p.locator('.ds-find button[type=submit]').click(),'CI-SERIAL-SO');
 await manager.p.locator('.ds-order').getByText('CI-SERIAL-SO',{exact:true}).waitFor();
 await manager.p.locator('.ds-find').getByRole('button',{name:'Clear'}).click();
 await manager.p.getByRole('link',{name:'Open sales orders'}).click();
 await manager.p.waitForURL('**/design/workspace?view=orders*',{timeout:30000});
 const designRead=await manager.c.request.get(api+'/api/design/orders/'+order,{headers:manager.h});
 assert.equal(designRead.status(),200,'Design detail: '+await designRead.text());
 const designData=(await designRead.json()).data;
 assert.equal(designData.order.number,'CI-SERIAL-SO');
 assert.equal(designData.design.workOrders[0].workOrder.number,'CI-SERIAL-WO');
 assert.ok(designData.work && designData.sees && Array.isArray(designData.stages));
 assert.equal(Object.hasOwn(designData,'profitability'),false);
 console.log('Design regression: authenticated home loads and the primary Sales Order action opens the work desk.');

 // The shell must use one fresh plant check even if this tab has a session cache.
 const plantReads=[];
 const watchPlant=req=>{if(new URL(req.url()).pathname==='/api/plant-access/me' && req.method()==='GET')plantReads.push(req);};
 manager.p.on('request',watchPlant);
 const poPage=manager.p.waitForResponse(r=>new URL(r.url()).pathname==='/api/purchase/orders' && r.request().method()==='GET');
 await manager.p.goto(web+'/purchase/orders');
 const poResponse=await poPage;
 assert.equal(poResponse.status(),200);
 assert.equal(new URL(poResponse.url()).searchParams.get('register'),'purchaseOrders');
 const compactPo=(await poResponse.json()).data.find(p=>p.number==='CI-LEGACY-PO');
 assert.equal(compactPo.supplier.name,'CI Approved supplier');
 assert.equal(Object.hasOwn(compactPo,'lines'),false);
 await manager.p.getByText('CI-LEGACY-PO',{exact:true}).waitFor();
 manager.p.off('request',watchPlant);
 assert.equal(plantReads.length,1);
 const fullPage=await manager.c.request.get(api+'/api/purchase/orders',{headers:{...manager.h,'X-Plant':String(plant)}});
 assert.equal(fullPage.status(),200);
 const fullPo=(await fullPage.json()).data.find(p=>p.number==='CI-LEGACY-PO');
 assert.ok(fullPo.lines.length);
 assert.equal(fullPo.number,compactPo.number);
 assert.equal(fullPo.status,compactPo.status);
 assert.equal(fullPo.grandTotal,compactPo.grandTotal);
 console.log('Single workspace check and compact PO register matched original order data.');
 const supplierSearch=manager.p.getByPlaceholder('PO no., supplier name or code');
 await supplierSearch.fill('approved supplier');
 await checkSearch('/purchase/orders','approved supplier',()=>supplierSearch.press('Enter'),'CI-LEGACY-PO');
 console.log('Order searches passed for customer PO and partial supplier name.');

 // Arbitrary headings, multiple sheets, repeated existing material, and a non-material total.
 const XLSX=requireBackend('xlsx');
 const wb=XLSX.utils.book_new();
 XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Cover / notes']]),'Cover');
 XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Engineering material calculation'],['Item code','Item name','Qty','UOM','Unit rate'],['CI-RAW-COPPER','CI copper strip 10 x 2 mm',2.5,'KG',800],['CI-RAW-COPPER','CI copper strip 10 x 2 mm',1.25,'KG',800],['','Grand total',3.75,'KG',3000]]),'Materials');
 const excel={name:'arbitrary-layout.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:XLSX.write(wb,{type:'buffer',bookType:'xlsx'})};
 const previewUrl=api+'/api/bom-engineering/upload-preview';
 const inspect=await manager.c.request.post(previewUrl,{headers:manager.h,multipart:{file:excel,sheet:'Materials',inspectOnly:'true'}});
 assert.equal(inspect.status(),200,'workbook layout inspection: '+await inspect.text());
 const layout=(await inspect.json()).data;
 assert.deepEqual(layout.sheetNames,['Cover','Materials']);
 assert.equal(layout.suggested.headerRow,2);
 const imported=await manager.c.request.post(previewUrl,{headers:manager.h,multipart:{file:excel,sheet:'Materials',mapping:JSON.stringify(layout.suggested)}});
 assert.equal(imported.status(),200,'mapped BOM preview: '+await imported.text());
 const matches=(await imported.json()).data;
 assert.equal(matches.summary.rows,2);
 assert.equal(matches.summary.resolved,2);
 assert.deepEqual(matches.lines.map(l=>l.item._id),[String(raw),String(raw)]);
 assert.equal(matches.lines.reduce((n,l)=>n+l.quantity,0),3.75,'decimal source quantities preserved');
 assert.ok(matches.skipped.some(r=>r.row===5),'grand total not imported');
 const suggested=await manager.c.request.post(previewUrl,{headers:manager.h,multipart:{file:excel}});
 assert.equal(suggested.status(),200,'automatic worksheet selection: '+await suggested.text());
 assert.equal((await suggested.json()).data.summary.resolved,2);
 // Execute the same pure review code the actual React BOM importer uses, and submit the result.
 const reviewed=checkReview(reviewRows(matches.lines),String(quoteProduct));
 assert.deepEqual(reviewed.errors,{});
 assert.equal(reviewed.merged,1);
 assert.equal(reviewed.components.length,1);
 assert.equal(reviewed.components[0].quantity,'3.75');
 const bomBody={item:String(quoteProduct),quantity:1,components:reviewed.components,importSource:'EXCEL'};
 const bomUrl=api+'/api/bom-engineering/boms';
 const createdBom=await manager.c.request.post(bomUrl,{headers:manager.h,data:bomBody});
 assert.equal(createdBom.status(),201,'BOM reviewed and saved: '+await createdBom.text());
 const bomId=(await createdBom.json()).data._id;
 const duplicateBom=await manager.c.request.post(bomUrl,{headers:manager.h,data:bomBody});
 assert.equal(duplicateBom.status(),409,'re-import does not create a duplicate BOM: '+await duplicateBom.text());
 console.log('BOM regression: real XLSX upload, worksheet discovery, auto/manual mapping, exact Item Master identity, decimal quantities, total exclusion, React review consolidation, actual save and duplicate re-import denial passed.');

 const serialUrl=api+'/api/dispatch/shipments/'+shipment+'/product-serials';
 const before=await manager.c.request.get(serialUrl,{headers:manager.h});
 assert.equal(before.status(),200,'shipment serials before PDI: '+await before.text());
 assert.equal((await before.json()).data.inherited,false,'unconfirmed serial is not inherited');
 const quality=await signInAs('quality@example.test');
 const qcUrl=api+'/api/quality/inspections/'+inspection;
 const qcSerials=await quality.c.request.get(qcUrl+'/product-serials',{headers:quality.h});
 assert.equal(qcSerials.status(),200,'Quality can read assigned serials: '+await qcSerials.text());
 assert.deepEqual((await qcSerials.json()).data.map(x=>x._id),[String(serial)]);
 const {PDFDocument}=requireBackend('pdf-lib');
 const pdfDoc=await PDFDocument.create();pdfDoc.addPage();
 const pdf={name:'ci-pdi.pdf',mimeType:'application/pdf',buffer:Buffer.from(await pdfDoc.save())};
 const report=(file,ids)=>quality.c.request.post(qcUrl+'/reports',{headers:quality.h,multipart:{file,type:'PDI',productSerials:JSON.stringify(ids)}});
 const empty=await report({...pdf,buffer:Buffer.alloc(0)},[String(serial)]);
 assert.equal(empty.status(),400,'empty PDF rejected: '+await empty.text());
 const missing=await report(pdf,[]);
 assert.equal(missing.status(),400,'PDI without serials rejected: '+await missing.text());
 const wrong=await report(pdf,[String(id())]);
 assert.equal(wrong.status(),400,'PDI with unrelated serial rejected: '+await wrong.text());
 // Exercise the real screen, not just the multipart endpoint: the test-parameter
 // component, serial picker and file upload must all render together.
 const qualityPageErrors=[];
 quality.p.on('pageerror',error=>qualityPageErrors.push(error.message));
 await quality.p.goto(web+'/quality/inspections/'+inspection);
 await quality.p.getByRole('heading',{name:'CI-FINAL-QC',exact:true}).waitFor({timeout:30000});
 await quality.p.getByText('Test parameters',{exact:true}).waitFor({timeout:30000});
 await quality.p.getByRole('checkbox',{name:'CI-SERIAL-0001'}).check({timeout:30000});
 await quality.p.getByRole('button',{name:'Choose report file'}).waitFor({timeout:30000});
 assert.equal(await quality.p.getByRole('button',{name:'Choose report file'}).isEnabled(),true);
 const uploading=quality.p.waitForResponse(r=>r.url()===qcUrl+'/reports'&&r.request().method()==='POST',{timeout:30000});
 await quality.p.locator('input[type="file"]').setInputFiles(pdf);
 const uploaded=await uploading;
 assert.equal(uploaded.status(),201,'valid PDI PDF from actual Quality screen: '+await uploaded.text());
 await quality.p.getByText('ci-pdi.pdf',{exact:true}).waitFor({timeout:30000});
 await quality.p.reload();
 await quality.p.getByText('ci-pdi.pdf',{exact:true}).waitFor({timeout:30000});
 assert.deepEqual(qualityPageErrors,[],'Quality inspection renders and reloads without uncaught browser exceptions');
 // Simulate a route module disappearing during deployment or a network drop.
 // Only the content area may fail; the logged-in workspace shell must survive.
 const blockedModule='**/src/pages/quality/InspectionDetail.jsx*';
 await quality.p.route(blockedModule,route=>route.abort());
 await quality.p.reload();
 await quality.p.locator('#main-content').getByRole('heading',{name:/This page needs a fresh connection|This screen could not be opened/}).waitFor({timeout:30000});
 await quality.p.unroute(blockedModule);
 await quality.p.getByRole('button',{name:'Reload page'}).click();
 await quality.p.getByText('ci-pdi.pdf',{exact:true}).waitFor({timeout:30000});
 console.log('Quality browser regression: inspection renders, PDF is uploaded through React, route chunk failure keeps the shell, explicit reload restores the saved document.');
 const inherited=await manager.c.request.get(serialUrl,{headers:manager.h});
 assert.equal(inherited.status(),200);
 const selection=(await inherited.json()).data;
 assert.equal(selection.inherited,true);assert.equal(selection.editable,false);
 assert.deepEqual(selection.rows.map(x=>x._id),[String(serial)]);

 // The actual Accounts invoice flow must post without calling the dispatch serial-selection API.
 const invoiceBase=api+'/api/sales/invoices';
 const draft=await manager.c.request.post(invoiceBase+'/shipments/'+shipment+'/draft',{headers:manager.h,data:{}});
 assert.equal(draft.status(),201,'shipment invoice draft: '+await draft.text());
 const invoiceId=(await draft.json()).data.invoice._id;
 const posting=await manager.c.request.post(invoiceBase+'/'+invoiceId+'/post',{headers:manager.h,data:{customerPoNumber:'CI-PO-1',customerPoDate:'2026-01-01',placeOfSupplyCode:'02',mode:'OWN_VEHICLE'}});
 assert.equal(posting.status(),201,'invoice posts with inherited Quality identity, no manual serial selection: '+await posting.text());
 assert.equal((await posting.json()).data.invoice.status,'POSTED');
 const duplicatePost=await manager.c.request.post(invoiceBase+'/'+invoiceId+'/post',{headers:manager.h,data:{}});
 assert.equal(duplicatePost.status(),409,'invoice cannot post twice');
 const locked=await manager.c.request.get(serialUrl,{headers:manager.h});
 assert.equal(locked.status(),200);
 const lockedSelection=(await locked.json()).data;
 assert.equal(lockedSelection.editable,false);
 assert.deepEqual(lockedSelection.selected,[String(serial)]);
 // A second shipment may not reuse the invoiced unit.
 const duplicate=await manager.c.request.post(api+'/api/dispatch/shipments/'+secondShipment+'/product-serials',{headers:manager.h,data:{serialIds:[String(serial)]}});
 assert.equal(duplicate.status(),409,'same approved serial cannot be reserved on two shipments: '+await duplicate.text());
 await quality.c.close();
 console.log('Quality/Dispatch regression: actual PDF upload by Quality role, invalid PDF/serial rejection, automatic identity, invoice posting with no manual selection, double-post and duplicate shipment rejection passed.');

 const added=await manager.c.request.post(api+'/api/hr/holidays',{headers:manager.h,data:holiday});
 assert.equal(added.status(),201,'holiday save: '+await added.text());
 assert.equal((await added.json()).data.added,1);
 const duplicateHoliday=await manager.c.request.post(api+'/api/hr/holidays',{headers:manager.h,data:holiday});
 assert.equal(duplicateHoliday.status(),400,'duplicate holiday rejected: '+await duplicateHoliday.text());
 const holidayList=await manager.c.request.get(api+'/api/hr/holidays?year=2027&plant='+plant,{headers:manager.h});
 assert.equal(holidayList.status(),200);
 assert.equal((await holidayList.json()).data.filter(h=>h.day===holiday.day).length,1);
  // Re-read the isolated database to ensure the multipart preview did not create Item Master records.
 await mongoose.connect(uri);
 assert.equal(await mongoose.connection.db.collection('items').countDocuments({sku:'CI-RAW-COPPER'}),1);
 assert.equal(await mongoose.connection.db.collection('items').countDocuments({}),3,'BOM import creates no items');
 const storedBom=await mongoose.connection.db.collection('boms').findOne({_id:new mongoose.Types.ObjectId(bomId)});
 assert.equal(await mongoose.connection.db.collection('boms').countDocuments({item:quoteProduct}),1);
 assert.equal(storedBom.components.length,1);assert.equal(String(storedBom.components[0].item),String(raw));assert.equal(storedBom.components[0].quantity,3.75);assert.equal(storedBom.components[0].rate,800);
 assert.equal(await mongoose.connection.db.collection('hr_holidays').countDocuments({day:holiday.day,plant}),1);
 const storedInspection=await mongoose.connection.db.collection('inspections').findOne({_id:inspection});
 assert.deepEqual(storedInspection.reports[0].productSerials.map(String),[String(serial)]);
 assert.deepEqual(storedInspection.reports[0].serialNumbers,['CI-SERIAL-0001']);
 const storedAsset=await mongoose.connection.db.collection('fileassets').findOne({_id:storedInspection.reports[0].file});
 assert.ok(storedAsset,'report points to a stored asset');
 assert.equal(storedAsset.provider,'local','isolated CI must never send a test report to a live cloud');
 const downloaded=await manager.c.request.get(api+storedAsset.secureUrl,{headers:manager.h});
 assert.equal(downloaded.status(),200,'uploaded PDF can be fetched again');
 assert.deepEqual(await downloaded.body(),pdf.buffer,'stored report bytes are unchanged');
 const invoiceRecord=await mongoose.connection.db.collection('salesinvoices').findOne({_id:new mongoose.Types.ObjectId(invoiceId)});
 assert.equal(invoiceRecord.status,'POSTED');assert.equal(invoiceRecord.grandTotal,1003000);
 assert.deepEqual(invoiceRecord.soBilling.productSerials.map(x=>String(x.serial)),[String(serial)]);
 assert.deepEqual(invoiceRecord.soBilling.productSerials.map(x=>x.number),['CI-SERIAL-0001']);
 const shipmentRecord=await mongoose.connection.db.collection('shipments').findOne({_id:shipment});
 assert.deepEqual(shipmentRecord.productSerials.map(String),[String(serial)]);
 assert.ok(shipmentRecord.serialSelectionLockedAt);
 const postedJournals=await mongoose.connection.db.collection('journalentries').find({referenceId:new mongoose.Types.ObjectId(invoiceId),status:'POSTED'}).toArray();
 assert.equal(postedJournals.length,1);assert.equal(postedJournals[0].totalDebit,postedJournals[0].totalCredit);
 await mongoose.disconnect();
 await manager.c.close();
 console.log('Holiday and persistence regression: authorized save, duplicate denial, one stored holiday, no Item Master duplicates, exact PDI serial identity persisted.');

 console.log('PR assignment regression: assigned manual requisition visible; other employee, other division, other plant and missing plant denied.');
 console.log('Authenticated Chromium smoke: login, identity, explicit scope, forbidden policy reads/writes, anonymous denial passed.');
}finally{
 await browser?.close();
 for(const p of children)p.kill('SIGTERM');
 if(mongoose.connection.readyState)await mongoose.disconnect();
}

