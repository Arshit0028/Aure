import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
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
 await db.collection('quotations').insertOne({number:'QT/'+year+'/00055',customer:quoteCustomer,plant:otherPlant,division:'MEDICAL',owner:b,status:'DRAFT',deletedAt:new Date()});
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
 await db.collection('purchaseorders').insertOne({_id:legacyPO,number:'CI-LEGACY-PO',plant,division:'TRANSFORMER',owner:buyer,status:'APPROVED',materialRequest:assignedPR,lines:[{_id:new mongoose.Types.ObjectId(),materialRequestLine:legacyLine,quantity:2,rate:125}]});
 await db.collection('rfqs').insertOne({_id:missingParentRfq,number:'CI-HISTORICAL-RFQ',plant,division:'TRANSFORMER',owner:buyer,status:'COMPLETED',materialRequest:new mongoose.Types.ObjectId(),lines:[]});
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
 assert.equal(savedQuote.number,'QT/'+year+'/00056','occupied archived cross-plant number is skipped');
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
 await buyerContext.close();
 console.log('PR assignment regression: assigned manual requisition visible; other employee, other division, other plant and missing plant denied.');
 console.log('Authenticated Chromium smoke: login, identity, explicit scope, forbidden policy reads/writes, anonymous denial passed.');
}finally{
 await browser?.close();
 for(const p of children)p.kill('SIGTERM');
 if(mongoose.connection.readyState)await mongoose.disconnect();
}
