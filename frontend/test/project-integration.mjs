// Real authenticated HTTP + Chromium, entirely disposable MongoDB replica set.
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const requireBackend=createRequire(new URL('../../backend/package.json',import.meta.url));
const {chromium}=createRequire(process.env.AURE_BROWSER_TOOLS+'/package.json')('playwright');
const {createCanvas}=createRequire(new URL('../../backend/ocr/package.json',import.meta.url))('@napi-rs/canvas');
const mongoose=requireBackend('mongoose'),argon2=requireBackend('argon2'),XLSX=requireBackend('xlsx'),PDFDocument=requireBackend('pdfkit');
const uri='mongodb://127.0.0.1:27017/aure_ci_projects?replicaSet=rs0&directConnection=true';
const web='http://localhost:5174',api='http://localhost:4001',password='SyntheticProjectOnly42!';
const root=new URL('../../',import.meta.url),children=[];
const env={...process.env,GROQ_API_KEY:'',MONGO_URI:uri,NODE_ENV:'test',PORT:'4001',CLIENT_ORIGIN:web,JWT_ACCESS_SECRET:'isolated-ci-access-secret-never-production',JWT_REFRESH_SECRET:'isolated-ci-refresh-secret-never-production',NATIONAL_CATALOG_ISOLATION:'true',PLANT_SCOPE_STRICT:'true',ORDER_REMINDERS:'off',DISPATCH_REMINDERS:'off',WARRANTY_REMINDERS:'off',PROJECT_BG_REMINDERS:'off',VITE_API_BASE_URL:api+'/api',VITE_API_TARGET:api};
function start(cmd,args,cwd){const p=spawn(cmd,args,{cwd:new URL(cwd,root),env,stdio:'inherit'});children.push(p);}
async function ready(url){for(let i=0;i<120;i++){try{if((await fetch(url)).ok)return;}catch{}await new Promise(r=>setTimeout(r,1000));}throw Error('Service not ready '+url);}
const id=()=>new mongoose.Types.ObjectId();
const file=(name,buffer,mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')=>({name,buffer,mimeType});
let browser;
try{
 await mongoose.connect(uri);const db=mongoose.connection.db;assert.equal(db.databaseName,'aure_ci_projects');
 const national=id(),first=id(),manager=id(),approver=id(),firstUser=id(),viewerUser=id(),viewerRole=id(),role=id(),unit=id(),gst=id(),existing=id(),firstItem=id(),warehouse=id(),otherWarehouse=id(),cashAccount=id(),counterAccount=id(),order=id(),customer=id();
 await db.collection('plants').insertMany([{_id:national,code:'NILS002',name:'National CI',isActive:true},{_id:first,code:'NEMR001',name:'Manufacturing CI',isActive:true}]);
 await db.collection('plant_document_profiles').insertOne({plant:national,legalName:'National CI Company',address:{line1:'Synthetic address',city:'Test city',stateCode:'02',pincode:'174101'},gstin:'02AAAAA0000A1Z5',signatoryName:'Synthetic signatory',isActive:true});
 const nationalMailLog=id(),firstMailLog=id(),legacyMailLog=id();
 await db.collection('emaillogs').insertMany([{_id:nationalMailLog,plant:national,number:'CI-MAIL-NATIONAL',sentBy:manager,subject:'National mail fixture',entityType:'Quotation',status:'SENT',createdAt:new Date()},{_id:firstMailLog,plant:first,number:'CI-MAIL-FIRST',sentBy:firstUser,subject:'First plant mail fixture',entityType:'Quotation',status:'SENT',createdAt:new Date()},{_id:legacyMailLog,number:'CI-MAIL-LEGACY',sentBy:firstUser,subject:'Legacy mail fixture',entityType:'Quotation',status:'SENT',createdAt:new Date()}]);
 await db.collection('mail_settings').insertOne({key:'default',companyName:'NEMR synthetic identity',alwaysBcc:['archive@nemr.example.test'],autoDeliveryMail:true});
 await db.collection('roles').insertMany([{_id:role,code:'ADMIN',name:'Synthetic admin',permissions:['*'],isActive:true},{_id:viewerRole,code:'CI_PROJECT_VIEWER',name:'Synthetic client viewer',permissions:['projects.read'],isActive:true}]);
 const hash=await argon2.hash(password);
 await db.collection('users').insertMany([[manager,'manager'],[approver,'approver'],[firstUser,'first']].map(([uid,n])=>({_id:uid,name:n,email:n+'@example.test',passwordHash:hash,roles:[role],isActive:true})));
 await db.collection('users').insertOne({_id:viewerUser,name:'viewer',email:'viewer@example.test',passwordHash:hash,roles:[viewerRole],isActive:true});
 await db.collection('user_plant_access').insertMany([{user:viewerUser,allPlants:false,plants:[national],defaultPlant:national,version:1},{user:manager,allPlants:true,plants:[national,first],defaultPlant:national,version:1},{user:approver,allPlants:false,plants:[national],defaultPlant:national,version:1},{user:firstUser,allPlants:false,plants:[first],defaultPlant:first,version:1}]);
 const editor=id();
 await db.collection('users').insertOne({_id:editor,name:'editor',email:'editor@example.test',passwordHash:hash,roles:[],extraPermissions:['projects.read','projects.update','admin.update'],isActive:true});
 await db.collection('user_plant_access').insertOne({user:editor,allPlants:false,plants:[national],defaultPlant:national,version:1});
 const hrUser=id(),hrRole=id();
 await db.collection("roles").insertOne({_id:hrRole,code:"HR_MANAGER",name:"HR manager",permissions:["hr.read","hr.update","hr.approve"],isActive:true});
 await db.collection("users").insertOne({_id:hrUser,name:"National HR fixture",email:"hr-fixture@example.test",passwordHash:hash,roles:[hrRole],isActive:true});
 await db.collection("user_plant_access").insertOne({user:hrUser,allPlants:false,plants:[national],defaultPlant:national,version:1});
 await db.collection('uoms').insertOne({_id:unit,code:'NOS',name:'Numbers',isActive:true,decimals:0});
 await db.collection('taxes').insertOne({_id:gst,code:'CI-GST18',name:'GST 18%',type:'GST',rate:18,isActive:true});
 await db.collection('items').insertMany([{_id:existing,plant:national,sku:'CI-NATIONAL-WORK',name:'Install test fixture',type:'SERVICE',uom:unit,isActive:true,isProduct:true,isSaleable:true,productStatus:'ACTIVE',isManufactured:false,isSerialTracked:false},{_id:firstItem,plant:first,sku:'CI-FIRST-WORK',name:'Install test fixture',type:'SERVICE',uom:unit,isActive:true,isProduct:true,isSaleable:true,productStatus:'ACTIVE'}]);
 await db.collection('warehouses').insertMany([{_id:warehouse,plant:national,code:'CI-NIL-STORE',name:'National synthetic store',type:'RAW',isActive:true},{_id:otherWarehouse,plant:first,code:'CI-NEMR-STORE',name:'Manufacturing synthetic store',type:'RAW',isActive:true}]);
 await db.collection('customers').insertOne({_id:customer,code:'CI-RA-CLIENT',name:'CI tender customer',isActive:true});
 await db.collection('salesorders').insertOne({_id:order,plant:national,number:'CI-RA-SO',customer,status:'CONFIRMED',lines:[]});
 await db.collection('accounts').insertMany([{_id:cashAccount,code:'CI-NIL-CASH',name:'Cash CI',type:'ASSET',isBank:true,isActive:true},{_id:counterAccount,code:'CI-NIL-COST',name:'Site cost CI',type:'EXPENSE',isActive:true}]);
 await db.collection('items').createIndex({sku:1},{unique:true});
 const preflight=()=>{
   const report=spawnSync(process.execPath,['scripts/check-national-catalogue.mjs'],{
     cwd:new URL('backend/',root),env:{...env,DB_NAME:db.databaseName},encoding:'utf8',timeout:20000
   });
   assert.equal(report.status,0,report.stderr);
   return JSON.parse(report.stdout);
 };
 const priorCatalogue=preflight();
 assert.deepEqual(priorCatalogue.nationalWarehouses,['CI-NIL-STORE']);
 assert.equal(priorCatalogue.nationalProducts,1);
 // Rename the existing plants only. All linked records, permissions and
 // legacy catalogue entries were created before the switch.
 for (const [_id, previous, code] of [[national,'NILS002','NILS'],[first,'NEMR001','NEMR']]) {
   const result=await db.collection('plants').updateOne({_id,code:previous},{$set:{code}});
   assert.equal(result.modifiedCount,1);
 }
 assert.deepEqual(preflight(),priorCatalogue);
 console.log('Read-only catalogue audit matched before and after renaming both plant codes.');
 await mongoose.disconnect();
 // Exercise the release bundle in CI. Both UI and API use loopback only.
 const release = process.env.GITHUB_ACTIONS === 'true';
 if (release) {
   const build=spawnSync('npm',['run','build'],{cwd:new URL('frontend/',root),env:{...env,NODE_ENV:'production'},stdio:'inherit'});
   assert.equal(build.status,0,'Release frontend build failed');
 }
 start(process.execPath,['src/index.js'],'backend/');
 start('npm',['run',release?'preview':'dev','--','--host','localhost','--strictPort','--port','5174'],'frontend/');
 await ready(api+'/health');await ready(web);
 browser=await chromium.launch({headless:true});
 async function signIn(n){const c=await browser.newContext(),p=await c.newPage();await p.goto(web+'/login');await p.locator('input[autocomplete="username"]').fill(n+'@example.test');await p.locator('input[autocomplete="current-password"]').fill(password);await p.getByRole('button',{name:'Sign in to workspace'}).click();await p.waitForFunction(()=>!!localStorage.getItem('ferp.access'),{},{timeout:30000});return {c,p,h:{Authorization:'Bearer '+await p.evaluate(()=>localStorage.getItem('ferp.access')),'X-Plant':String(n==='first'?first:national)}};}
 const m=await signIn('manager'),a=await signIn('approver'),f=await signIn('first'),viewer=await signIn('viewer');
 await m.p.goto(web+'/projects');await m.p.getByRole('heading',{name:'Choose your workspace'}).waitFor();await m.p.getByRole('button',{name:/National CI/}).click();await m.p.getByRole('heading',{name:'Projects',exact:true}).waitFor({timeout:30000});
 const browserRail=m.p.getByRole('navigation',{name:'Authorized modules'});await browserRail.getByRole('button',{name:'Projects',exact:true}).waitFor();
 await m.p.getByRole('button',{name:'National Enterprises ERP home'}).waitFor();
 assert.equal(await m.p.getByRole('button',{name:'National Enterprises ERP home'}).locator('img').getAttribute('src'),'/national-logo.png');
 const settings=async(who,method='get',data)=>{const response=await who.c.request[method](api+'/api/mail/settings',{headers:who.h,...(data?{data}:{})});return {status:response.status(),body:(await response.json()).data};};
 const oldMail=await settings(f);assert.equal(oldMail.status,200);assert.deepEqual(oldMail.body.alwaysBcc,['archive@nemr.example.test']);assert.equal(oldMail.body.companyName,'NEMR synthetic identity');
 const nationalMail=await settings(m);assert.equal(nationalMail.status,200);assert.equal(nationalMail.body.companyName,'National Enterprises');assert.deepEqual(nationalMail.body.alwaysBcc,[]);assert.equal(nationalMail.body.autoDeliveryMail,false);
 assert.equal((await settings(m,'put',{alwaysBcc:['archive@nemr.example.test']})).status,400);
 assert.equal((await settings(m,'put',{autoDeliveryMail:true})).status,400);
 assert.equal((await settings(m,'put',{alwaysBcc:['archive@nationalgroupinc.com'],autoDeliveryMail:false})).status,200);
 assert.deepEqual((await settings(m)).body.alwaysBcc,['archive@nationalgroupinc.com']);assert.deepEqual((await settings(f)).body,oldMail.body);
 const sender=await m.c.request.get(api+'/api/mail/me',{headers:m.h});assert.equal(sender.status(),200);assert.equal((await sender.json()).data.reason,'NATIONAL_SENDER_REQUIRED');
 const history=async(who)=>{const response=await who.c.request.get(api+'/api/mail/history',{headers:who.h});assert.equal(response.status(),200);return (await response.json()).data.rows.map(x=>x.number).sort();};
 assert.deepEqual(await history(m),['CI-MAIL-NATIONAL']);assert.deepEqual(await history(f),['CI-MAIL-FIRST','CI-MAIL-LEGACY']);
 for(const [who,log] of [[m,firstMailLog],[m,legacyMailLog],[f,nationalMailLog]])assert.equal((await who.c.request.get(api+'/api/mail/history/'+log,{headers:who.h})).status(),404);

 // Employee profile edit is explicit; SS/Clean Room work in either authorized single-plant workspace.
 await m.p.goto(web+'/admin/users');
 await m.p.getByRole('heading',{name:'Employee accounts',exact:true}).waitFor();
 const employeeRow=m.p.getByRole('row').filter({hasText:'approver@example.test'});
 await employeeRow.getByRole('button',{name:'Edit',exact:true}).click();
 await m.p.getByRole('heading',{name:'Edit approver',exact:true}).waitFor();
 await m.p.getByRole('button',{name:'Cancel',exact:true}).click();
 const list=await m.c.request.get(api+'/api/admin/users?workingPlantOnly=true',{headers:m.h});
 assert.equal(list.status(),200);assert.ok((await list.json()).data.every(u=>String(u._id)!==String(firstUser)));
 const profile=await m.c.request.patch(api+'/api/admin/users/'+approver,{headers:m.h,data:{phone:'0123456789'}});
 assert.equal(profile.status(),200);assert.equal((await profile.json()).data.phone,'0123456789');
 assert.equal((await m.c.request.patch(api+'/api/admin/users/'+approver,{headers:m.h,data:{shopfloors:['SS']}})).status(),403);
 assert.equal((await m.c.request.patch(api+'/api/admin/users/'+firstUser,{headers:m.h,data:{phone:'not allowed'}})).status(),403);
 const repair=api+'/api/admin/users/'+hrUser+'/repair-hr-department';
 assert.equal((await m.c.request.post(repair,{headers:m.h,data:{confirm:false}})).status(),400);
 const repaired=await m.c.request.post(repair,{headers:m.h,data:{confirm:true}});
 assert.equal(repaired.status(),200);assert.equal((await repaired.json()).data.code,'HR');
 assert.equal((await m.c.request.post(repair,{headers:m.h,data:{confirm:true}})).status(),400);
 const hrAccount=await m.c.request.get(api+'/api/admin/users/'+hrUser,{headers:m.h});
 assert.equal(hrAccount.status(),200);const hrAccountData=(await hrAccount.json()).data;assert.equal(hrAccountData.department.code,'HR');assert.deepEqual(hrAccountData.roles.map(r=>r.code),['HR_MANAGER']);
 const newFloors=await m.c.request.post(api+'/api/admin/users/'+approver+'/shopfloors',{headers:m.h,data:{shopfloors:['SS','CLEAN_ROOM']}});
 assert.equal(newFloors.status(),200);assert.deepEqual((await newFloors.json()).data.shopfloors,['SS','CLEAN_ROOM']);
 assert.equal((await m.c.request.post(api+'/api/admin/users/'+approver+'/shopfloors',{headers:m.h,data:{shopfloors:['OTHER']}})).status(),400);
 assert.equal((await f.c.request.post(api+'/api/admin/users/'+manager+'/shopfloors',{headers:f.h,data:{shopfloors:['SS']}})).status(),403);
 const nemrHeaders={...m.h,'X-Plant':String(first)};
 const nemrFloors=await m.c.request.post(api+'/api/admin/users/'+firstUser+'/shopfloors',{headers:nemrHeaders,data:{shopfloors:['SS','CLEAN_ROOM']}});
 assert.equal(nemrFloors.status(),200);assert.deepEqual((await nemrFloors.json()).data.shopfloors,['SS','CLEAN_ROOM']);
 assert.equal((await m.c.request.post(api+'/api/admin/users/'+firstUser+'/shopfloors',{headers:m.h,data:{shopfloors:[]}})).status(),403);
 assert.equal((await m.c.request.post(api+'/api/admin/users/'+firstUser+'/shopfloors',{headers:nemrHeaders,data:{shopfloors:[]}})).status(),200);
 assert.equal((await m.c.request.post(api+'/api/admin/users/'+approver+'/shopfloors',{headers:m.h,data:{shopfloors:[]}})).status(),200);
 // Explicit plant is authoritative even for an admin.
 const request=async (who,method,path,options={},expected=200)=>{const r=await who.c.request[method](api+'/api/projects'+path,{headers:who.h,...options});const body=await r.text();assert.equal(r.status(),expected,method+' '+path+': '+body.slice(0,1200));return JSON.parse(body).data;};
 const denied=await f.c.request.get(api+'/api/projects',{headers:f.h});assert.equal(denied.status(),403);
 const forged=await f.c.request.get(api+'/api/projects',{headers:{...f.h,'X-Plant':String(national)}});assert.equal(forged.status(),403);
 const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Arbitrary tender schedule'],['Ref','Activity / Supply','Measure','Count','Price','Total','Line type','GST'],['A1','Install test fixture','NOS',2,125,250,'WORK',18],['A2','Supply new test fixture','NOS',1,100,100,'PRODUCT',18],['','Subtotal','','','',350],['','GST @ 18%','','','',63]]),'Schedule Q');
 XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Parent','Description','UOM','Quantity','Point','Kind'],['A1','Test fixing','NOS',4,'M1','MATERIAL']]),'Material takeoff');
 const bytes=XLSX.write(wb,{bookType:'xlsx',type:'buffer'}),annexure=file('schedule.xlsx',bytes);
 const inspection=await request(m,'post','/inspect',{multipart:{file:annexure}});assert.equal(inspection.sheets[0].rows[2][4],125);assert.equal(inspection.rows.length,3,JSON.stringify(inspection.rows));assert.equal(inspection.coverage.filter(c=>c.tableDetected).length,2);assert.equal(inspection.rows[2].parent,'A1');assert.equal(inspection.declaredTotal,'350');assert.equal(inspection.declaredTax,'63.00');
 const pdf=await new Promise((resolve,reject)=>{const p=new PDFDocument(),parts=[];p.on('data',x=>parts.push(x));p.on('end',()=>resolve(Buffer.concat(parts)));p.on('error',reject);p.text('CI Test BOQ');p.text('A1    Install test fixture    NOS    2    125    250');p.end();});
 const pdfResult=await request(m,'post','/inspect',{multipart:{file:file('test.pdf',pdf,'application/pdf'),consent:'false'}});assert.ok(pdfResult.sheets?.some(s=>s.rows.some(r=>r.join(' ').includes('Install test fixture'))),'real local PDF text extraction');
 const canvas=createCanvas(1200,380),ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,1200,380);ctx.fillStyle='#000';ctx.font='44px sans-serif';ctx.fillText('CONTRACT SCHEDULE',50,80);ctx.fillText('A1 INSTALL PIPE NOS 2 125 250',50,180);ctx.fillText('TOTAL INR 250',50,280);
 const scanned=await new Promise((resolve,reject)=>{const p=new PDFDocument(),parts=[];p.on('data',x=>parts.push(x));p.on('end',()=>resolve(Buffer.concat(parts)));p.on('error',reject);p.image(canvas.toBuffer('image/png'),35,50,{width:525});p.end();});
 const ocr=await request(m,'post','/inspect',{multipart:{file:file('scanned.pdf',scanned,'application/pdf'),consent:'true'}});assert.equal(ocr.method,'LOCAL');assert.ok(ocr.sheets?.[0]?.name.includes('(OCR)'),JSON.stringify(ocr));const printed=ocr.sheets[0].rows.flat().join(' ').toUpperCase();assert.match(printed,/INSTALL PIPE/);assert.match(printed,/\b125\b.*\b250\b/);
 const withoutKey=await request(m,'post','/inspect',{multipart:{file:file('test.pdf',pdf,'application/pdf'),assistance:'groq-v1'}});
 assert.equal(withoutKey.assistant.status,'unconfigured');
 assert.equal(withoutKey.sourceHash,pdfResult.sourceHash);
 assert.deepEqual(withoutKey.rows,pdfResult.rows);
 assert.equal(ocr.assistant,undefined);
 assert.equal(ocr.vision,undefined);
 assert.equal(withoutKey.vision,undefined);
 const combinedGroqFallback=await request(m,'post','/inspect',{multipart:{file:file('scanned.pdf',scanned,'application/pdf'),assistance:'groq-v1',groqReview:'yes'}});
 assert.equal(combinedGroqFallback.assistant.status,'unconfigured');
 assert.equal(combinedGroqFallback.vision.eligible,1);
 assert.equal(combinedGroqFallback.vision.checked,0);
 assert.match(combinedGroqFallback.vision.notes[0],/key missing/);
 assert.equal(combinedGroqFallback.sourceHash,ocr.sourceHash);
 assert.deepEqual(combinedGroqFallback.rows,ocr.rows);
 // Real multi-page ruled scan: header alignment, numeric cells and page consolidation.
 const gridImage=(point,desc,quantity,rate,amount)=>{const c=createCanvas(1500,620),x=c.getContext('2d'),edges=[15,135,740,875,1050,1240,1485];x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);x.strokeStyle='#000';x.lineWidth=4;
 x.fillStyle='#000';x.font='36px sans-serif';x.fillText('Project name: CI grid project',40,55);x.fillText('Client: CI grid customer',40,105);x.fillText('Tender No. CI-2027',40,155);
 for(const b of edges){x.beginPath();x.moveTo(b,215);x.lineTo(b,585);x.stroke();}for(const b of [215,300,585]){x.beginPath();x.moveTo(15,b);x.lineTo(1485,b);x.stroke();}
 x.fillStyle='#000';x.font='bold 35px sans-serif';['Point','Description','Unit','Qty','Rate','Amount'].forEach((v,i)=>x.fillText(v,edges[i]+12,270));x.font='36px sans-serif';[point,desc,'NOS',quantity,rate,amount].forEach((v,i)=>x.fillText(String(v),edges[i]+12,375));x.fillText('including approved fittings',edges[1]+12,435);return c.toBuffer('image/png');};
 const ruled=await new Promise((resolve,reject)=>{const p=new PDFDocument(),parts=[];p.on('data',x=>parts.push(x));p.on('end',()=>resolve(Buffer.concat(parts)));p.on('error',reject);p.image(gridImage('1','Install pipe',2,125,250),35,50,{width:525});p.addPage().image(gridImage('2','Fit valve',3,100,300),35,50,{width:525});p.end();});
 const gridDraft=await request(m,'post','/inspect',{multipart:{file:file('ruled-tender.pdf',ruled,'application/pdf'),consent:'false'}});
 assert.equal(gridDraft.coverage.length,2,JSON.stringify(gridDraft));assert.equal(gridDraft.rows.length,2,JSON.stringify(gridDraft.rows));assert.deepEqual(gridDraft.rows.map(r=>r.amount),['250','300']);assert.ok(gridDraft.rows.every(r=>r.description.toLowerCase().includes('approved fittings')));assert.equal(gridDraft.metadata.name,'CI grid project');assert.equal(gridDraft.metadata.clientName,'CI grid customer');assert.equal(gridDraft.metadata.tenderNo,'CI-2027');
 // End-to-end single confirmation on a rounded schedule and separate award.
 // No real tender, external provider or production database in this rehearsal.
 const importPage=m.p;
 await importPage.goto(web+'/projects/new');
 const scheduleCsv=Buffer.from([
   'Project name: Trial canal works','Client: CI State Water Board','Tender No. SSD-1001',
   'Point,Description,Unit,Qty,Rate,Amount,GST',
   'A1,Install test fixture,NOS,1000,70.73,70733.95,18',
   ',Subtotal,,,,70733.95,',',GST @ 18%,,,,12732.11,'
 ].join('\n'));
 const tenderFile=(name,buffer)=>({name,buffer,mimeType:'text/csv'});
 await importPage.locator('input[type=file]').setInputFiles([
   tenderFile('Schedule-SSD-1001.csv',scheduleCsv),
   tenderFile('Award-SSD-1001.csv',Buffer.from('Letter of Award\nTerms and conditions\n1. Payment Terms: 90% payment within 30 days of RA bill submission.\n2. Liquidated Damages: 0.5% per week subject to max 5% of contract value.')),
   tenderFile('Award-SSD-1002.csv',Buffer.from('Letter of Award\nOther contract'))]);
 await importPage.getByRole('button',{name:'Use SSD-1001'}).click();
 const actionBar=importPage.getByRole('region',{name:'Create project action'});
 const createBtn=actionBar.getByRole('button',{name:'Create project'});
 await createBtn.waitFor({timeout:20000});
 // Zero manual review checkboxes required before creating project.
 assert.equal(await actionBar.getByRole('checkbox').count(),0);
 // Verify extracted Terms & Conditions filter tab works in preview.
 await importPage.getByRole('tab',{name:/Terms & Conditions/}).click();
 await importPage.getByRole('region',{name:'Terms and Conditions filter'}).or(importPage.locator('.tp-tc-panel')).waitFor({timeout:10000});
 assert.match(await importPage.locator('.tp-tc-panel').innerText(),/Payment Terms/);
 assert.match(await importPage.locator('.tp-tc-panel').innerText(),/LD & Penalties/);
 const saving=importPage.waitForResponse(r=>r.url().endsWith('/api/projects')&&r.request().method()==='POST');
 await createBtn.click();
 const saved=await saving;
 assert.equal(saved.status(),201);
 const createdProject=(await saved.json()).data;
 assert.equal(createdProject.contractValue,7073395);
 assert.equal(createdProject.contractTax,1273211);
 assert.equal(String(createdProject.points[0].item),String(existing));
 assert.equal(createdProject.points[0].printedRate,70.73);
 assert.equal(createdProject.points[0].rateBasis,'PRINTED_AMOUNT');
 assert.equal(createdProject.sourceReview.coverage.length,2);
 assert.ok(createdProject.sourceReview.coverage[1].reason.includes('Award reference'));
 assert.ok(!createdProject.sourceName.includes('1002'));
 assert.ok(Array.isArray(createdProject.termsAndConditions)&&createdProject.termsAndConditions.some(t=>t.category==='PAYMENT'));
 await importPage.waitForURL('**/projects/'+createdProject._id);
 console.log('Separated mixed tender, automatic rounded price and master review, T&C filter, and 1-click Create project passed.');
 // Use a disposable imported tender, never a production project.
 {
   const path='/'+createdProject._id;
   const editorSession=await signIn('editor');
   const original=(await request(m,'get',path)).project;
   const update={version:original.version,name:'Corrected National tender'};
   const deletion={version:original.version,confirmNumber:original.number};
   for(const who of [viewer,editorSession,f]){
     await request(who,'patch',path,{data:update},403);
     await request(who,'delete',path,{data:deletion},403);
   }
   assert.equal((await request(editorSession,'get',path)).canAdminProject,false);
   await request(editorSession,'post',path+'/actions',{data:{action:'HEADER',requestKey:String(id()),awardNo:'blocked'}},403);
   await request(m,'patch',path,{data:{...update,contractValue:0}},400);
   await request(m,'patch',path,{data:{...update,awardDate:'2026-12-01',completionDate:'2026-11-30'}},400);
   await request(m,'delete',path,{data:{...deletion,confirmNumber:'wrong'}},400);
   await importPage.getByRole('button',{name:'Edit project',exact:true}).click();
   await importPage.getByLabel('Project name',{exact:true}).fill(update.name);
   await importPage.getByRole('button',{name:'Save project',exact:true}).click();
   await importPage.getByRole('heading',{name:update.name,exact:true}).waitFor();
   const edited=(await request(m,'get',path)).project;
   assert.equal(edited.name,update.name);
   assert.equal(edited.contractValue,original.contractValue);
   assert.deepEqual(edited.points,original.points);
   await request(m,'patch',path,{data:update},409);
   await request(m,'delete',path,{data:deletion},409);
   await importPage.getByRole('button',{name:'Delete project',exact:true}).click();
   const confirm=importPage.getByRole('button',{name:'Confirm deletion'});
   assert.ok(await confirm.isDisabled());
   await importPage.getByLabel('Confirm project number').fill(original.number);
   await confirm.click();
   await importPage.waitForURL(web+'/projects');
   await request(m,'get',path,{},404);
   assert.equal((await request(m,'get','?q='+original.number)).count,0);
   await editorSession.c.close();
   console.log('National admin edit/delete, protected fields, stale requests and plant isolation passed');
 }
 // Browser automatically prepares all sheets without selecting a worksheet.
 await m.p.goto(web+'/projects/new');await m.p.locator('input[type=file]').setInputFiles({name:'schedule.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:bytes});
 await m.p.getByRole('heading',{name:/BOQ & Pricing · 3 lines/}).waitFor({timeout:30000});assert.equal(await m.p.getByText('Allow configured AI provider').count(),0);assert.equal(await m.p.getByLabel('point row 3').inputValue(),'M1');
 const preview=m.p.getByTestId('project-preview');
 await preview.waitFor({timeout:30000});
 assert.match(await preview.innerText(),/schedule.xlsx/i);
 await preview.getByRole('button',{name:'Edit details'}).click();
 await m.p.getByLabel('Project name',{exact:true}).fill('Preview only');
 await preview.getByRole('heading',{name:'Preview only'}).waitFor();
 await preview.getByRole('button',{name:'Manage files'}).click();
 await m.p.getByRole('button',{name:'Add files'}).waitFor();
 await preview.getByRole('button',{name:'Preview BOQ'}).click();
 assert.equal(await m.p.getByLabel('point row 3').inputValue(),'M1');
 await m.p.locator('.tp-row-details summary').first().click();await m.p.getByLabel('sku row 1',{exact:true}).waitFor();assert.equal(await m.p.locator('.tp-essential-table thead th').count(),7);
 const rows=inspection.rows;
 const review=await request(m,'post','/review',{data:{rows,sourceHash:inspection.sourceHash}});assert.equal(review.ready,true,JSON.stringify(review.rows));assert.equal(review.rows[0].item.id,String(existing));assert.equal(review.newCount,2);assert.equal(review.total,35000);assert.equal(review.taxTotal,6300);
 const wrongKind=await request(m,'post','/review',{data:{rows:[{...rows[0],kind:'PRODUCT',sku:'CI-NATIONAL-WORK'}],sourceHash:inspection.sourceHash}});assert.equal(wrongKind.ready,false);assert.equal(wrongKind.rows[0].create,null);
 const conflictingDraft=await request(m,'post','/review',{data:{sourceHash:inspection.sourceHash,rows:[{...rows[0],point:'X1',description:'Synthetic new conflicting identity',kind:'WORK'},{...rows[0],point:'X2',description:'Synthetic new conflicting identity',kind:'MATERIAL'}]}});assert.equal(conflictingDraft.ready,false);assert.ok(conflictingDraft.rows.every(r=>r.errors.some(e=>/conflicting unit or classification/.test(e))));
 const data={receipt:inspection.receipt,coverageReview:inspection.coverage.map(c=>({name:c.name,count:c.extracted,reason:''})),name:'CI National project',clientName:'CI tender customer',awardNo:'CI-NT-001',schedule:'A',salesOrder:String(order),rows,token:review.token,declaredTotal:'350.00',declaredTax:'63.00',confirmed:true};
 const submit=(payload,expected)=>request(m,'post','',{multipart:{file:annexure,payload:JSON.stringify(payload)}},expected);
 await submit({...data,receipt:'tampered'},400);await submit({...data,coverageReview:[]},400);await submit({...data,declaredTotal:'349.99'},409);
 const project=await submit(data,201);assert.equal(String(project.plant),String(national));assert.equal(project.points.length,2);
 // Re-review after creation; same schedule is still blocked with fresh token.
 const nextReview=await request(m,'post','/review',{data:{rows,sourceHash:inspection.sourceHash}});assert.equal(nextReview.newCount,0);await submit({...data,token:nextReview.token},409);
 const base='/'+project._id,point=project.points[0]._id;
 await request(m,'delete',base,{data:{version:project.version,confirmNumber:project.number}},409);
 const action=(name,data={},expected=200)=>request(m,'post',base+'/actions',{data:{action:name,requestKey:id().toString(),...data}},expected);
 await request(viewer,'get',base,{},404);await action('VIEWER',{viewer:String(viewerUser)});
 const visibleProject=await request(viewer,'get',base);assert.equal(visibleProject.viewer,true);assert.equal(visibleProject.project.sourceReview,undefined);assert.equal(visibleProject.purchaseOrders,undefined);
 const approve=(event,who=a,expected=200)=>request(who,'post',base+'/events/'+event._id+'/decision',{data:{decision:'APPROVE'}},expected);
 const attach=async(kind,extra={})=>request(m,'post',base+'/documents',{multipart:{file:file(kind+'.pdf',pdf,'application/pdf'),payload:JSON.stringify({kind,...extra})}},201);
 const docApprove=async(doc)=>{await request(m,'post',base+'/documents/'+doc._id+'/submit');await request(m,'post',base+'/documents/'+doc._id+'/decision',{data:{action:'APPROVE'}},403);await request(a,'post',base+'/documents/'+doc._id+'/decision',{data:{action:'APPROVE'}});};
 await action('STATUS',{target:'AWARDED'});await action('STATUS',{target:'IN_PROGRESS'},409);
 for(const kind of ['PO','AGREEMENT'])await docApprove(await attach(kind));
 await action('STATUS',{target:'IN_PROGRESS'});
 const materialId=new mongoose.Types.ObjectId(project.points[0].materials[0].item);
 await mongoose.connect(uri);const testDb=mongoose.connection.db;
 const materialTerms=id(), serviceTerms=id();
 await testDb.collection('document_terms_templates').insertMany([
  {_id:materialTerms,code:'SITE',title:'Site delivery',module:'PURCHASE_ORDER',isActive:true,isDefault:false,version:3,clauses:[{text:'Deliver to site.'}]},
  {_id:serviceTerms,code:'TEST',title:'Commissioning',module:'SERVICE_PURCHASE_ORDER',isActive:true,isDefault:true,version:1,clauses:[{text:'Provide test reports.'}]}
 ]);
 const projectSupplier=id();await testDb.collection('suppliers').insertOne({_id:projectSupplier,code:'CI-NIL-PROJ-SUP',name:'Synthetic project supplier',stateCode:'02',registrationStatus:'APPROVED',isActive:true});
 await testDb.collection('items').updateOne({_id:materialId},{$set:{tax:gst,preferredSupplier:projectSupplier}});
 await testDb.collection('items').updateOne({_id:existing},{$set:{tax:gst,preferredSupplier:projectSupplier}});
 for(const [batchNo,q,cost,at] of [['FIRST',2,10,'2026-01-01'],['SECOND',3,15,'2026-01-02']]){
  await testDb.collection('stockbalances').insertOne({item:materialId,warehouse,batchNo,quantity:q,reserved:0,valuation:q*cost,avgCost:cost});
  await testDb.collection('stockledgerentries').insertOne({item:materialId,warehouse,batchNo,direction:'IN',quantity:q,signedQuantity:q,unitCost:cost,value:q*cost,balanceAfter:q,valuationAfter:q*cost,movementType:'OPENING',postedAt:new Date(at)});
 }
 await mongoose.disconnect();
 // Project-linked procurement uses the standard service, preview, master tax and idempotent draft.
 const poPayload={termsTemplate:String(materialTerms),termsVersion:3,supplier:String(projectSupplier),warehouse:String(warehouse),nationalProject:project._id,projectPoint:point,manualReason:'Synthetic site procurement',lines:[{item:String(materialId),quantity:2,rate:50}],requestKey:id().toString()};
 const poRequest=async(who,path,data,expected)=>{const r=await who.c.request.post(api+'/api/procurement/purchase-orders'+path,{headers:who.h,data});const raw=await r.text();assert.equal(r.status(),expected,raw.slice(0,1000));return JSON.parse(raw).data;};
 const poPreview=await poRequest(m,'/preview',poPayload,200);assert.equal(poPreview.projectNumber,project.number);assert.equal(poPreview.taxTotal,18);
 assert.equal(poPreview.paymentTermDays ?? null,null);
 assert.equal(poPreview.termsTemplate,String(materialTerms));
 await poRequest(m,'/preview',{...poPayload,termsVersion:2},409);
 await poRequest(m,'/preview',{...poPayload,termsTemplate:String(serviceTerms)},400);
 await poRequest(f,'/preview',poPayload,403);
 await poRequest(m,'/preview',{...poPayload,projectPoint:id().toString()},400);
 await poRequest(m,'/preview',{...poPayload,warehouse:String(otherWarehouse)},400);
 await poRequest(m,'/preview',{...poPayload,lines:[{item:String(existing),quantity:1,rate:50}]},400);
 const linkedPo=await poRequest(m,'',poPayload,201);assert.equal(String(linkedPo.nationalProject),String(project._id));assert.equal(String(linkedPo.plant),String(national));assert.equal(linkedPo.grandTotal,118);
 assert.equal(linkedPo.terms[0].body,'Deliver to site.');
 assert.equal(linkedPo.termsVersion,3);
 const againPo=await poRequest(m,'',poPayload,201);assert.equal(againPo._id,linkedPo._id);
 const servicePo=await poRequest(m,'',{supplier:String(projectSupplier),nationalProject:project._id,projectPoint:point,poType:'SERVICE',manualReason:'Synthetic site service',lines:[{item:String(existing),quantity:1,rate:50}],requestKey:id().toString()},201);assert.equal(servicePo.poType,'SERVICE');assert.equal(servicePo.terms[0].body,'Provide test reports.');
 const projectPoDetail=await request(m,'get',base);assert.equal(projectPoDetail.purchaseOrders.length,2);assert.equal(projectPoDetail.project.totalMaterial,0);assert.equal(projectPoDetail.project.totalExpense,0);
 await m.p.goto(web+'/projects/'+project._id);await m.p.getByRole('tab',{name:'Purchase orders'}).click();await m.p.getByRole('link',{name:linkedPo.number}).waitFor();await m.p.getByRole('link',{name:'New material PO'}).click();await m.p.getByLabel('Linked project').waitFor();assert.equal(await m.p.getByLabel('Linked project').inputValue(),String(project._id));
 // Authenticated purchase composer presentation regression. Only this page's
 // requisition GET is decorated with synthetic rows; no PO is submitted.
 await m.p.getByRole('button',{name:'Go to manual lines'}).click();
 await m.p.getByText('No manual lines',{exact:true}).waitFor();
 assert.equal(await m.p.getByRole('button',{name:'Add line',exact:true}).isDisabled(),true);
 const fixtureGroups=Array.from({length:13},(_,i)=>({
   item:{_id:id().toString(),name:'Composer test item '+i,sku:'CI-PO-'+i,uom:'NOS',hsnSac:'8536'},
   open:5,taxRate:18,approvedSuppliers:[String(projectSupplier)],
   lines:[{materialRequest:id().toString(),materialRequestLine:id().toString(),materialRequestNumber:'CI-PR-'+i,workOrderNumber:'CI-WO-'+i,open:5,quantity:5,uomCode:'NOS'}]
 }));
 const requisitionRoute='**/api/procurement/requisition-lines**';
 await f.p.route(requisitionRoute,async route=>{
   const response=await route.fetch();
   assert.equal(response.status(),200);
   const json=await response.json();
   await route.fulfill({response,json:{...json,data:fixtureGroups}});
 });
 await f.p.goto(web+'/purchase/orders/new');
 await f.p.getByRole('heading',{name:'New purchase order',exact:true}).waitFor();
 await f.p.getByLabel('Order CI-PO-0',{exact:true}).waitFor();
 assert.equal(await f.p.locator('.pc-group').count(),6);
 await f.p.getByLabel('Order CI-PO-0',{exact:true}).check();
 await f.p.getByLabel('Quantity from CI-PR-0').fill('2');
 await f.p.getByLabel('Rate (₹ per unit) *',{exact:true}).fill('45');
 await f.p.getByRole('button',{name:'Next requisition page'}).click();
 await f.p.getByLabel('Order CI-PO-6',{exact:true}).waitFor();
 await f.p.getByLabel('Search accepted requisitions').fill('CI-WO-12');
 await f.p.getByLabel('Order CI-PO-12',{exact:true}).waitFor();
 assert.equal(await f.p.locator('.pc-group').count(),1);
 await f.p.getByLabel('Order CI-PO-12',{exact:true}).check();
 await f.p.getByRole('button',{name:'Clear requisition search'}).click();
 await f.p.getByRole('button',{name:'Selected (2)',exact:true}).click();
 await f.p.getByLabel('Order CI-PO-0',{exact:true}).waitFor();
 assert.equal(await f.p.getByLabel('Quantity from CI-PR-0').inputValue(),'2');
 assert.equal(await f.p.locator('.pc-group').count(),2);
 await f.p.getByRole('button',{name:/Manual lines 0/}).click();
 await f.p.getByText('No manual lines',{exact:true}).waitFor();
 await f.p.getByRole('button',{name:/Accepted requisitions 2/}).click();
 await f.p.getByLabel('Quantity from CI-PR-0').waitFor();
 assert.equal(await f.p.getByLabel('Quantity from CI-PR-0').inputValue(),'2');
 assert.equal(await f.p.getByRole('button',{name:'Review and raise purchase order'}).isDisabled(),true);
 assert.equal(await f.p.locator('#po-order-summary .po-summary-line').count(),2);
 await f.p.setViewportSize({width:390,height:844});
 assert.ok(await f.p.locator('.po-composer').evaluate(el=>el.scrollWidth<=el.clientWidth+2),'PO composer must not overflow on mobile');
 await f.p.setViewportSize({width:1280,height:720});
 await f.p.unroute(requisitionRoute);
 console.log('Authenticated PO composer: search, pagination, allocation retention, manual navigation, summary and mobile width passed.');

 for(const po of [linkedPo,servicePo]){const cancel=await m.c.request.post(api+'/api/purchase/orders/'+po._id+'/cancel',{headers:m.h,data:{reason:'Synthetic test draft cancellation'}});assert.equal(cancel.status(),200,await cancel.text());}
  await action('ISSUE',{point,item:String(materialId),warehouse:String(otherWarehouse),quantity:1},404);
 await action('ISSUE',{point,item:String(materialId),warehouse:String(warehouse),quantity:5},409);
 const issue=await action('ISSUE',{point,item:String(materialId),warehouse:String(warehouse),quantity:3});assert.equal(issue.amount,3500);assert.equal(issue.data.ledger.length,2);
 const mis=await m.c.request.get(api+'/api/projects'+base+'/events/'+issue._id+'/mis',{headers:m.h});assert.equal(mis.status(),200);assert.equal((await mis.body()).subarray(0,5).toString(),'%PDF-');
 const bg=await attach('BG',{bgNumber:'CI-BG-001',bank:'CI BANK',bgValue:'100',validityDate:new Date(Date.now()+5*86400000).toISOString().slice(0,10)});await docApprove(bg);
 const scan=spawnSync(process.execPath,['--input-type=module','-e',"await import('./src/tenancy/plantScope.js'); await import('./src/app.js'); const mongoose=(await import('mongoose')).default; await mongoose.connect(process.env.MONGO_URI); const {scanProjectBgReminders}=await import('./src/modules/projects/bgReminders.js'); const a=await scanProjectBgReminders();const b=await scanProjectBgReminders();await mongoose.disconnect(); if(a!==1||b!==0)throw Error('BG scan did not deduplicate: '+a+'/'+b); process.exit(0);"],{cwd:new URL('backend/',root),env,encoding:'utf8',timeout:60000});
 assert.equal(scan.status,0,scan.stderr+' '+scan.stdout);
 const notice=async(headers)=>{const r=await m.c.request.get(api+'/api/notifications?module=projects',{headers});assert.equal(r.status(),200);return (await r.json()).data.rows;};
 assert.equal((await notice(m.h)).filter(x=>x.type==='PROJECT_BG_EXPIRY').length,1);
 assert.equal((await notice({...m.h,'X-Plant':String(first)})).filter(x=>x.type==='PROJECT_BG_EXPIRY').length,0);
 
 await action('EXECUTION',{point,quantity:3},409);await action('EXECUTION',{point,quantity:2});
 const bill=await action('RA_BILL',{lines:[{point,quantity:2}],discountKind:'FLAT',discountValue:'0'});
 await approve(bill,m,403);await approve(bill);
 const invoice=id(),invoiceJournal=id(),wrongInvoice=id();
 await mongoose.connect(uri);const accountsDb=mongoose.connection.db;
 await accountsDb.collection('salesinvoices').insertMany([{_id:invoice,plant:national,number:'CI-RA-INVOICE',customer,salesOrder:order,status:'POSTED',subTotal:250,taxTotal:45,grandTotal:295,journalEntry:invoiceJournal},{_id:wrongInvoice,plant:national,number:'CI-RA-WRONG',customer,salesOrder:order,status:'POSTED',subTotal:249,taxTotal:45,grandTotal:294,journalEntry:invoiceJournal}]);
 await accountsDb.collection('journalentries').insertOne({_id:invoiceJournal,plant:national,number:'CI-RA-INVOICE-JOURNAL',status:'POSTED',type:'SALES',referenceType:'SalesInvoice',referenceId:invoice,totalDebit:295,totalCredit:295});
 await mongoose.disconnect();
 await request(m,'post',base+'/events/'+bill._id+'/accounting',{data:{confirmed:true,invoice:String(wrongInvoice)}},409);
 const raLink=await request(m,'post',base+'/events/'+bill._id+'/accounting',{data:{confirmed:true,invoice:String(invoice)}});assert.equal(raLink.id,String(invoice));assert.equal(raLink.kind,'SalesInvoice');
 await action('RA_BILL',{lines:[{point,quantity:1}]},409);
 const evidence=await attach('EXPENSE_EVIDENCE');const expense=await action('EXPENSE',{point,evidence:evidence._id,amount:'20',category:'Site',description:'Test direct site expense',vendor:'CI vendor',reference:'CI-EXP-1'});await approve(expense);
 const proof=await attach('PAYMENT_EVIDENCE');
 await action('PAYMENT',{direction:'OUT',amount:'21',reference:'CI-PAY-BAD',expense:expense._id,evidence:proof._id},409);
 const paymentData={action:'PAYMENT',requestKey:'ci-pay-once',direction:'OUT',amount:'20',reference:'CI-PAY-1',expense:expense._id,evidence:proof._id};
 const pay=await request(m,'post',base+'/actions',{data:paymentData});const retry=await request(m,'post',base+'/actions',{data:paymentData});assert.equal(pay._id,retry._id);
 const handoff=await request(m,'post',base+'/events/'+pay._id+'/accounting',{data:{confirmed:true,cashAccount:String(cashAccount),counterAccount:String(counterAccount)}});
 const repeated=await request(m,'post',base+'/events/'+pay._id+'/accounting',{data:{confirmed:true,cashAccount:String(cashAccount),counterAccount:String(counterAccount)}});assert.equal(handoff.id,repeated.id);
 // Exercise the existing statutory Accounts workflow using the actual authenticated route.
 const accountRequest=async(who,method,path,expected=200,data={})=>{const res=await who.c.request[method](api+'/api/accounts'+path,{headers:who.h,data});const raw=await res.text();assert.equal(res.status(),expected,path+': '+raw.slice(0,1200));return JSON.parse(raw).data;};
 const journalPath='/journals/'+handoff.id;
 await accountRequest(m,'post',journalPath+'/post',409);
 await accountRequest(f,'get',journalPath,404);
 const submitted=await accountRequest(m,'post',journalPath+'/submit');
 if(submitted.status==='PENDING_APPROVAL')await accountRequest(a,'post',journalPath+'/decision',200,{action:'APPROVE'});
 const posted=await accountRequest(a,'post',journalPath+'/post');assert.equal(posted.status,'POSTED');assert.equal(posted._id,handoff.id);assert.equal(String(posted.plant),String(national));assert.equal(posted.totalDebit,20);assert.equal(posted.totalCredit,20);
 await accountRequest(a,'post',journalPath+'/post',409);
 const linked=(await request(m,'get',base)).events.find(e=>e._id===pay._id);assert.equal(linked.accounting.status,'POSTED');

 
 await action('PAYMENT',{direction:'IN',amount:'100',reference:'CI-RECEIPT-1',evidence:proof._id});
 const report=await m.c.request.get(api+'/api/projects'+base+'/report',{headers:m.h});assert.equal(report.status(),200);const result=XLSX.read(await report.body());assert.ok(result.SheetNames.includes('Money flow'));assert.equal(result.Sheets['Project summary'].B1.v,'National Enterprises');
 const summary=await m.c.request.get(api+'/api/projects'+base+'/report.pdf',{headers:m.h});assert.equal(summary.status(),200);assert.equal((await summary.body()).subarray(0,5).toString(),'%PDF-');
 assert.equal((await f.c.request.get(api+'/api/projects'+base+'/report.pdf',{headers:f.h})).status(),403);
 const detail=await request(m,'get',base);assert.equal(detail.project.totalBilled,25000);assert.equal(detail.project.totalExpense,2000);assert.equal(detail.project.totalMaterial,3500);assert.equal(detail.project.cashOut,2000);assert.equal(detail.project.cashIn,10000);
 const secondPoint=project.points[1]._id;await action('EXECUTION',{point:secondPoint,quantity:1});
 await action('STATUS',{target:'TESTING'});await action('STATUS',{target:'COMPLETED'},409);
 for(const kind of ['TESTING','COMMISSIONING','COMPLETION_CERTIFICATE'])await docApprove(await attach(kind));
 await action('STATUS',{target:'COMPLETED'});
 const final=await action('RA_BILL',{lines:[{point:secondPoint,quantity:1}],discountKind:'FLAT',discountValue:'0',final:true});await approve(final);
 const close=await action('CLOSE',{reason:'Synthetic project fully measured and billed'});await approve(close);
 assert.equal((await request(m,'get',base)).project.status,'CLOSED');await action('EXECUTION',{point:secondPoint,quantity:1},409);
 await m.p.goto(web+'/projects');await m.p.getByRole('heading',{name:'CI National project'}).waitFor({timeout:30000});await m.p.getByRole('link').filter({hasText:'CI National project'}).click();await m.p.getByRole('heading',{name:'CI National project'}).waitFor({timeout:30000});
 await mongoose.connect(uri);assert.equal(await mongoose.connection.db.collection('items').countDocuments({plant:first}),1);const journal=await mongoose.connection.db.collection('journalentries').findOne({_id:new mongoose.Types.ObjectId(handoff.id)});assert.equal(journal.status,'POSTED');assert.equal(String(journal.plant),String(national));assert.equal(journal.totalDebit,20);assert.equal(journal.totalCredit,20);assert.equal(await mongoose.connection.db.collection('items').countDocuments({plant:national}),3);assert.equal(await mongoose.connection.db.collection('items').countDocuments({_id:firstItem,sku:'CI-FIRST-WORK'}),1);await mongoose.disconnect();
 console.log('National authenticated regression: Excel/PDF ingestion, exact subtotal and GST, existing master reuse, duplicate blocking, plant isolation, approvals, execution, FIFO issue and MIS, BG reminder and bell scoping, RA and cash idempotency, balanced Accounts draft and official posting, scanned PDF OCR, XLSX export, project navigation passed.');
 // Lot-wise comparison: edit the existing draft, record multiple names, freeze
 // the chosen terms at award, and verify the resulting real PO and printed PDF.
 const comparisonId=id(),lotItem1=id(),lotItem2=id(),lotTerms=id();
 await mongoose.connect(uri);
 const lotDb=mongoose.connection.db;
 await lotDb.collection('document_terms_templates').insertOne({_id:lotTerms,code:'LOT-CI',title:'Lot delivery',module:'PURCHASE_ORDER',isActive:true,isDefault:false,version:1,clauses:[{text:'Original lot delivery clause.'}]});
 await lotDb.collection('items').insertMany([lotItem1,lotItem2].map((item,i)=>({_id:item,plant:national,sku:'CI-LOT-'+i,name:'Lot test material '+i,type:'RAW',uom:unit,tax:gst,hsnSac:'8536',isProduct:false,isActive:true,preferredSupplier:projectSupplier})));
 await lotDb.collection('purchasecomparisons').insertOne({_id:comparisonId,plant:national,number:'CI-CMP-LOT',title:'Lot fixture',status:'DRAFT',gstPct:18,approvedByName:'Printed Original',vendors:[{key:'V1',name:'Synthetic project supplier',supplier:projectSupplier,supplierName:'Synthetic project supplier'}],lines:[{_id:id(),sno:'1',description:'Lot test material 0',item:lotItem1,quantity:2,uom:'NOS',quotes:[{vendor:'V1',rate:50}]},{_id:id(),sno:'2',description:'Alternate quoted configuration',item:lotItem1,quantity:3,uom:'NOS',quotes:[{vendor:'V1',rate:20}]}],createdAt:new Date(),updatedAt:new Date()});
 await mongoose.disconnect();
 const cmpPath='/api/procurement/comparisons/'+comparisonId;
 const cmpReq=async(who,method,suffix='',data,expected=200)=>{const r=await who.c.request[method](api+cmpPath+suffix,{headers:who.h,...(data?{data}:{})});const raw=await r.text();assert.equal(r.status(),expected,raw.slice(0,1200));return JSON.parse(raw).data;};
 await cmpReq(f,'get','',undefined,404);
 const legacyCmp=await cmpReq(m,'get');assert.deepEqual(legacyCmp.approvedByNames,['Printed Original']);
 await m.p.goto(web+'/purchase/comparisons/'+comparisonId);
 await m.p.getByRole('button',{name:'Edit',exact:true}).click();
 // The quote editor must keep each field and computed amount within its supplier card.
 const originalSize=m.p.viewportSize();
 const comparisonEditor=m.p.locator('.ce');
 await comparisonEditor.getByText('Suppliers and terms',{exact:false}).click();
 for(let i=0;i<3;i++)await comparisonEditor.getByRole('button',{name:'Add supplier'}).click();
 await comparisonEditor.getByText('Suppliers and terms',{exact:false}).click();
 const firstQuote=comparisonEditor.locator('.ce-bid').first();
 await firstQuote.getByLabel(/PO specification/).fill('Long model name for an electrical switch with contact kit');
 await firstQuote.getByLabel(/rate, line 1/).fill('12039.12');
 assert.equal(await firstQuote.locator('.ce-amount b').innerText(),'₹24,078.24');
 for(const width of [1435,1024,768,390]){
   await m.p.setViewportSize({width,height:900});
   await comparisonEditor.locator('.ce-line').first().scrollIntoViewIfNeeded();
   const fits=await comparisonEditor.locator('.ce-line').first().evaluate(line=>{
     const bids=[...line.querySelectorAll('.ce-bid')];
     return bids.length===4 && line.scrollWidth<=line.clientWidth+1 && bids.every(bid=>{
       const [model,rate,amount]=[...bid.querySelectorAll('input,.ce-amount')].map(x=>x.getBoundingClientRect());
       return model.height>0 && model.bottom<=rate.top && rate.bottom<=amount.top && bid.scrollWidth<=bid.clientWidth+1;
     });
   });
   assert.ok(fits,'Quote layout overflow at '+width);
 }
 await m.p.setViewportSize(originalSize || {width:1280,height:800});
 await comparisonEditor.getByLabel('Find line').fill('Alternate quoted');
 assert.equal(await comparisonEditor.locator('.ce-line').count(),1);
 await m.p.getByRole('button',{name:'Discard',exact:true}).click();
 await (await import('./comparisonScale.mjs')).comparisonScale(m.p, comparisonEditor);
 await m.p.getByRole('button',{name:'Edit',exact:true}).click();
 await m.p.getByLabel('Line 1 lot heading').fill('Lot 1 - Equipment');
 await m.p.getByLabel('Line 2 lot heading').fill('Lot 2 - Accessories');
 await m.p.getByRole('button',{name:'Add approver name'}).click();
 await m.p.getByLabel('Approver name 2').fill('Printed Second');
 await m.p.getByRole('button',{name:'Save changes'}).click();
 await m.p.getByRole('button',{name:'Edit',exact:true}).waitFor();
 const editedCmp=await cmpReq(m,'get');assert.deepEqual(editedCmp.approvedByNames,['Printed Original','Printed Second']);assert.deepEqual(editedCmp.lines.map(l=>l.lotHeading),['Lot 1 - Equipment','Lot 2 - Accessories']);assert.equal(editedCmp.totals.vendors.V1.basic,160);
 await m.p.locator('.cmp-lot-heading').getByText('Lot 1 - Equipment',{exact:true}).waitFor();
 await cmpReq(m,'post','/award',{vendor:'V1',termsTemplate:String(lotTerms),termsVersion:0},409);
 await m.p.getByRole('button',{name:'Award a supplier…'}).click();
 await m.p.getByLabel('Terms and conditions').selectOption(String(lotTerms));
 await m.p.getByRole('button',{name:'Submit for approval'}).click();
 await m.p.getByText('PO terms:',{exact:true}).waitFor();
 const submittedCmp=await cmpReq(m,'get');assert.equal(submittedCmp.award.termsSelection.version,1);assert.equal(submittedCmp.award.termsSelection.clauses[0].text,'Original lot delivery clause.');
 await cmpReq(a,'post','/decision',{decision:'APPROVE'});
 await mongoose.connect(uri);
 await mongoose.connection.db.collection('document_terms_templates').updateOne({_id:lotTerms},{$set:{version:2,clauses:[{text:'Changed later.'}]}});
 await mongoose.disconnect();
 await cmpReq(m,'post','/purchase-order',{warehouse:String(warehouse),termsTemplate:String(lotTerms),termsVersion:2},409);
 const awardPo=await cmpReq(m,'post','/purchase-order',{warehouse:String(warehouse)},201);
 const awardPoAgain=await cmpReq(m,'post','/purchase-order',{warehouse:String(warehouse)});assert.equal(awardPoAgain.purchaseOrder._id,awardPo.purchaseOrder._id);
 const awardedPoId=awardPo.purchaseOrder._id;
 const orderResponse=await m.c.request.get(api+'/api/workflow/purchase-orders/'+awardedPoId,{headers:m.h});assert.equal(orderResponse.status(),200);
 const awardOrder=(await orderResponse.json()).data;assert.deepEqual(awardOrder.lines.map(l=>l.lotHeading),['Lot 1 - Equipment','Lot 2 - Accessories']);assert.deepEqual(awardOrder.lines.map(l=>[l.quantity,l.rate]),[[2,50],[3,20]]);
 assert.notEqual(awardOrder.lines[0]._id,awardOrder.lines[1]._id);
 assert.equal(awardOrder.lines[1].description,'Alternate quoted configuration');
 assert.equal(awardOrder.subTotal,160);assert.equal(awardOrder.taxTotal,28.8);assert.equal(awardOrder.roundOff,0.2);assert.equal(awardOrder.grandTotal,189);assert.equal(awardOrder.termsVersion,1);assert.equal(awardOrder.terms[0].body,'Original lot delivery clause.');
 await m.p.goto(web+'/purchase/orders/'+awardedPoId);await m.p.getByText('Lot 1 - Equipment',{exact:true}).waitFor();await m.p.getByText('Lot 2 - Accessories',{exact:true}).waitFor();
 const orderPdf=await m.c.request.get(api+'/api/workflow/purchase-orders/'+awardedPoId+'/pdf',{headers:m.h});assert.equal(orderPdf.status(),200);
 const orderPdfBytes=await orderPdf.body();assert.equal(orderPdfBytes.subarray(0,5).toString(),'%PDF-');
 const orderPdfRead=await request(m,'post','/inspect',{multipart:{file:file('lot-order.pdf',orderPdfBytes,'application/pdf')}});
 const orderPdfText=orderPdfRead.sheets.flatMap(s=>s.rows).flat().join(' ');
 assert.match(orderPdfText,/Lot 1\s*-\s*Equipment/i);assert.match(orderPdfText,/Lot 2\s*-\s*Accessories/i);
 assert.equal(awardOrder.paymentTermDays ?? null,null);
 assert.match(orderPdfText,/Terms\s+and\s+Conditions/);
 assert.doesNotMatch(orderPdfText,/30\s+days\s+from\s+the\s+date|^Lot delivery\s|\sLot delivery\s+1\./);
 // Import a generated Word document into the selected template without modifying this PO.
 const {zipSync,strToU8}=await import('fflate');
 const para=t=>'<w:p><w:r><w:t>'+t+'</w:t></w:r></w:p>';
 const tableRows=['20%','70%','10%','100%'].map((v,i)=>'<w:tr><w:tc>'+para('Stage '+i)+'</w:tc><w:tc>'+para(v)+'</w:tc></w:tr>').join('');
 const wordXml='<w:document xmlns:w="urn:word"><w:body>'+para('Terms &amp; Conditions')+para('1. Payment Terms')+'<w:tbl>'+tableRows+'</w:tbl>'+para('2. Warranty</w:t><w:br/><w:t>Two years.')+para('Confirm acceptance.')+'</w:body></w:document>';
 await m.p.goto(web+'/admin/terms-templates?module=PURCHASE_ORDER');
 await m.p.getByRole('button',{name:/Lot delivery/}).click();
 await m.p.getByLabel('Import destination').selectOption(String(lotTerms));
 await m.p.locator('input[type=file][aria-label="Import terms"]').setInputFiles({name:'test.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',buffer:Buffer.from(zipSync({'word/document.xml':strToU8(wordXml)}))});
 await m.p.getByText(/3 clauses will replace/).waitFor();
 const importResult=m.p.waitForResponse(r=>r.request().method()==='PATCH' && r.url().endsWith('/settings/terms/'+lotTerms));
 await m.p.getByRole('button',{name:'Save new version'}).click();
 const templateResult=await importResult;
 assert.equal(templateResult.status(),200);
 const revised=(await templateResult.json()).data;
 assert.equal(revised.version,3);assert.equal(revised.title,'Lot delivery');assert.equal(revised.clauses.length,3);
 assert.match(revised.clauses[0].text,/20%.*70%.*10%.*100%/s);
 assert.equal(revised.clauses[2].text,'Confirm acceptance.');
 const frozenOrder=(await (await m.c.request.get(api+'/api/workflow/purchase-orders/'+awardedPoId,{headers:m.h})).json()).data;
 assert.equal(frozenOrder.terms[0].body,'Original lot delivery clause.');
 await m.p.goto(web+'/purchase/orders/'+awardedPoId);
 console.log('PO public heading, blank payment days and selected Word template replacement passed.');
 console.log('Authenticated lot comparison regression: draft edit, recorded approvers, plant scope, frozen award terms, PO round-off, idempotency, PO screen and PDF headings passed.');
 // Submit a synthetic PO, change its terms mid-approval and inspect the actual PDF.
 await mongoose.connect(uri);
 await mongoose.connection.db.collection('approvalpolicies').insertOne({
  module:'purchase',documentType:'PurchaseOrder',enabled:true,isActive:true,minAmount:189,maxAmount:189,
  appliesToUsers:[manager],steps:[{order:1,approverType:'USER',user:approver},{order:2,approverType:'USER',user:approver}]
 });
 await mongoose.disconnect();
 const poAction=async(who,action,data,status=200)=>{
  const result=await who.c.request.post(api+'/api/purchase/orders/'+awardedPoId+'/'+action,{headers:who.h,data});
  const raw=await result.text();assert.equal(result.status(),status,raw.slice(0,500));return JSON.parse(raw).data;
 };
 const submittedOrder=await poAction(m,'submit',{});
 assert.equal(submittedOrder.status,'PENDING_APPROVAL');
 const oldRequest=submittedOrder.approval.requestId;
 const reviewedOrder=await poAction(a,'decision',{action:'APPROVE',requestId:oldRequest});
 assert.equal(reviewedOrder.status,'PENDING_APPROVAL');
 const changeTerms={termsTemplate:String(materialTerms),termsVersion:3,expectedUpdatedAt:reviewedOrder.updatedAt,expectedRequest:oldRequest};
 await poAction(m,'terms',{...changeTerms,termsTemplate:String(serviceTerms),termsVersion:1},400);
 await poAction(m,'terms',{...changeTerms,termsVersion:2},409);
 await m.p.reload();
 await m.p.getByRole('button',{name:'Change T&C template'}).click();
 const changeDialog=m.p.getByRole('dialog',{name:'Change T&C template'});
 await changeDialog.getByRole('combobox').selectOption(String(materialTerms)+':3');
 await changeDialog.getByText('Deliver to site.',{exact:true}).waitFor();
 const restartButton=changeDialog.getByRole('button',{name:'Save and restart approval'});
 assert.ok(await restartButton.isDisabled());
 await changeDialog.getByRole('checkbox').check();
 const savedResponse=m.p.waitForResponse(r=>r.url().endsWith('/orders/'+awardedPoId+'/terms') && r.request().method()==='POST');
 await restartButton.click();
 const savedResult=await savedResponse;assert.equal(savedResult.status(),200,(await savedResult.text()).slice(0,500));
 await changeDialog.waitFor({state:'hidden'});
 const changedOrder=(await (await m.c.request.get(api+'/api/workflow/purchase-orders/'+awardedPoId,{headers:m.h})).json()).data;
 assert.equal(changedOrder.status,'PENDING_APPROVAL');assert.notEqual(changedOrder.approval.requestId,oldRequest);
 assert.equal(changedOrder.termsVersion,3);assert.equal(changedOrder.terms[0].body,'Deliver to site.');
 assert.equal(changedOrder.grandTotal,awardOrder.grandTotal);
 await poAction(a,'decision',{action:'APPROVE',requestId:oldRequest},409);
 await poAction(m,'terms',changeTerms,409);
 const updatedPdf=await m.c.request.get(api+'/api/workflow/purchase-orders/'+awardedPoId+'/pdf',{headers:m.h});
 assert.equal(updatedPdf.status(),200);
 const updatedRead=await request(m,'post','/inspect',{multipart:{file:file('updated-order.pdf',await updatedPdf.body(),'application/pdf')}});
 const updatedText=updatedRead.sheets.flatMap(s=>s.rows).flat().join(' ');
 assert.match(updatedText,/Deliver\s+to\s+site/i);assert.doesNotMatch(updatedText,/Original\s+lot\s+delivery/i);
 const reviewFile={number:changedOrder.number,supplier:changedOrder.supplier.code,subTotal:160,grandTotal:189,
  clauses:[{heading:'Payment',text:'Payment on acceptance.'}],
  lines:changedOrder.lines.map((l,i)=>({sku:l.item.sku,quantity:l.quantity,rate:l.rate,catalogueNo:'CAT-TEST-'+(i+1)}))};
 await m.p.getByRole('button',{name:'Edit terms & CAT numbers'}).click();
 const copyDialog=m.p.getByRole('dialog',{name:'Edit '+changedOrder.number});
 await copyDialog.locator('input[type=file]').setInputFiles({name:'review.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(reviewFile))});
 await copyDialog.getByText('CAT numbers · 2 of 2 lines').waitFor();
 await copyDialog.getByLabel(/I checked the clauses/).check();
 const copyResponse=m.p.waitForResponse(r=>r.url().endsWith('/orders/'+awardedPoId+'/terms')&&r.request().method()==='POST');
 await copyDialog.getByRole('button',{name:'Save and restart approval'}).click();
 const copyResult=await copyResponse;
 assert.equal(copyResult.status(),200,(await copyResult.text()).slice(0,500));
 const orderOnly=(await copyResult.json()).data;
 assert.equal(orderOnly._id,awardedPoId);assert.equal(orderOnly.grandTotal,189);
 assert.deepEqual(orderOnly.lines.map(l=>l.catalogueNo),['CAT-TEST-1','CAT-TEST-2']);
 const catPdf=await m.c.request.get(api+'/api/workflow/purchase-orders/'+awardedPoId+'/pdf',{headers:m.h});
 const orderCatRead=await request(m,'post','/inspect',{multipart:{file:file('cats.pdf',await catPdf.body(),'application/pdf')}});
 const catText=orderCatRead.sheets.flatMap(s=>s.rows).flat().join(' ');
 assert.match(catText,/CAT-TEST-1/);assert.match(catText,/CAT-TEST-2/);assert.match(catText,/Payment on acceptance/);
 console.log('Order-only terms, separate catalogue numbers and same PO ID verified.');
 const newDecision={action:'APPROVE',requestId:orderOnly.approval.requestId};
 assert.equal((await poAction(a,'decision',newDecision)).status,'PENDING_APPROVAL');
 assert.equal((await poAction(a,'decision',newDecision)).status,'APPROVED');
 await poAction(m,'terms',changeTerms,409);
 console.log('Pending PO terms replacement, restarted approval, locked final terms and PDF passed.');
 // Catalogue number comparison import: synthetic records only, including an
 // identical catalogue code in the OTHER plant. Verify literal identity and
 // transactional conflict rejection with real authenticated routes.
 const catGroup=id(), otherCat=id();
 await mongoose.connect(uri);
 const catDb=mongoose.connection.db;
 await catDb.collection('materialgroups').insertOne({_id:catGroup,code:'CATCI',name:'Catalogue CI materials',codePrefix:'RM',digits:4,isActive:true});
 await catDb.collection('items').insertOne({_id:otherCat,plant:first,sku:'CI-FIRST-CAT',name:'Lot test material 0',catalogueNo:'000125-A/7',catalogueMake:'ABB',type:'RAW',uom:unit,isProduct:false,isActive:true});
 await mongoose.disconnect();
 const comparisonImport=async(who,path,multipart,expected=200)=>{
   const r=await who.c.request.post(api+'/api/procurement/comparisons/import'+path,{headers:who.h,multipart});
   const raw=await r.text();assert.equal(r.status(),expected,raw.slice(0,1200));return JSON.parse(raw).data;
 };
 const catalogueWorkbook=(code,qty=2)=>{const w=XLSX.utils.book_new();XLSX.utils.book_append_sheet(w,XLSX.utils.aoa_to_sheet([
   ['Comparative sheet Catalogue fixture'],['','','','','','','Synthetic project supplier'],
   ['S.No','Description','Cat. No.','Make','Qty','UOM','Quoted price','Total'],
   ['1','Lot test material 0',code,'ABB',qty,'NOS',10,qty*10],
   ['2','Catalogue CI new relay','000007/B','Siemens',1,'NOS',11,11]
 ]),'Catalogue');return file('catalogue.xlsx',XLSX.write(w,{bookType:'xlsx',type:'buffer'}));};
 const catalogFile=catalogueWorkbook('000125-A/7');
 const cp=await comparisonImport(m,'/preview',{file:catalogFile});
 assert.equal(cp.sheets[0].lines[0].catalogueNo,'000125-A/7');
 assert.equal(String(cp.sheets[0].lines[0].item),String(lotItem1));assert.equal(cp.sheets[0].lines[0].saveCatalogue,true);
 const payloadFor=preview=>({sheets:preview.sheets.map(s=>({...s,include:true,lines:s.lines.map(l=>({...l,newItem:{...l.newItem,materialGroup:String(catGroup)}}))}))});
 const importedCat=await comparisonImport(m,'',{file:catalogFile,payload:JSON.stringify(payloadFor(cp))},201);
 assert.equal(importedCat.items.length,1);assert.equal(importedCat.catalogueUpdates.length,1);
 const catCmpId=importedCat.comparisons[0]._id;
 const catRead=await m.c.request.get(api+'/api/procurement/comparisons/'+catCmpId,{headers:m.h});
 const catDetail=(await catRead.json()).data;
 assert.equal(catDetail.lines[0].catalogueNo,'000125-A/7');assert.equal(catDetail.lines[0].itemInfo.catalogueNo,'000125-A/7');
 assert.equal(catDetail.lines[0].sourceRow,4);assert.equal(catDetail.lines[1].itemInfo.catalogueNo,'000007/B');
 await m.p.goto(web+'/purchase/comparisons/'+catCmpId);await m.p.getByText('Cat. no. 000125-A/7 · ABB',{exact:true}).waitFor();
 const repeatFile=catalogueWorkbook('000125-A/7',3);
 const repeatPreview=await comparisonImport(m,'/preview',{file:repeatFile});
 assert.equal(repeatPreview.sheets[0].lines[1].action,'EXISTING');
 const repeat=await comparisonImport(m,'',{file:repeatFile,payload:JSON.stringify(payloadFor(repeatPreview))},201);
 assert.equal(repeat.items.length,0);assert.equal(repeat.catalogueUpdates.length,0);
 const wrongFile=catalogueWorkbook('WRONG-CODE',4);
 const wrongPreview=await comparisonImport(m,'/preview',{file:wrongFile});
 assert.equal(wrongPreview.sheets[0].lines[0].item,null);
 const wrong=payloadFor(wrongPreview);Object.assign(wrong.sheets[0].lines[0],{action:'EXISTING',item:String(lotItem1),saveCatalogue:true});
 await comparisonImport(m,'',{file:wrongFile,payload:JSON.stringify(wrong)},409);
 const otherPreview=await comparisonImport(f,'/preview',{file:catalogFile});
 assert.equal(String(otherPreview.sheets[0].lines[0].item),String(otherCat));
 await mongoose.connect(uri);const finalCatDb=mongoose.connection.db;
 assert.equal((await finalCatDb.collection('items').findOne({_id:lotItem1})).catalogueNo,'000125-A/7');
 assert.equal(await finalCatDb.collection('items').countDocuments({plant:national,catalogueNo:'000007/B'}),1);
 assert.equal(await finalCatDb.collection('items').countDocuments({plant:national,catalogueNo:'WRONG-CODE'}),0);
 // Exit review must find the active login only within the HR manager's assigned plant.
 const hrSession=await signIn('hr-fixture');
 await finalCatDb.collection('hr_employees').insertMany([
   {_id:id(),code:'CI-EXIT-1',plant:national,status:'EXITED',user:viewerUser,exitDate:new Date()},
   {_id:id(),code:'CI-EXIT-2',plant:first,status:'EXITED',user:firstUser,exitDate:new Date()}
 ]);
 const reviewUrl=api+'/api/hr/access/users?status=EXIT_REVIEW';
 const exits=await hrSession.c.request.get(reviewUrl,{headers:hrSession.h});
 assert.equal(exits.status(),200,await exits.text());
 assert.deepEqual((await exits.json()).data.map(x=>[x.employee.code,x.employee.status,x.active]),[['CI-EXIT-1','EXITED',true]]);
 assert.equal((await viewer.c.request.get(reviewUrl,{headers:viewer.h})).status(),403);
 assert.equal((await finalCatDb.collection('users').findOne({_id:viewerUser})).isActive,true);
 const employeeId=(await finalCatDb.collection('hr_employees').findOne({user:viewerUser}))._id;
 await finalCatDb.collection('hr_leave_requests').insertOne({number:'CI-LEAVE-AGE',plant:national,employee:employeeId,
   typeCode:'CI',from:'2026-01-01',to:'2026-01-01',days:0.5,status:'PENDING',reason:'private leave details',
   createdAt:new Date(Date.now()-51*3600000)});
 const dashboard=await hrSession.c.request.get(api+'/api/hr/dashboard',{headers:hrSession.h});
 assert.equal(dashboard.status(),200,await dashboard.text());
 const pendingLeave=(await dashboard.json()).data.pendingLeave.items.find(l=>l.typeCode==='CI');
 assert.equal(pendingLeave.waitingDays,2);
 assert.equal('reason' in pendingLeave,false);
 await hrSession.c.close();
 console.log('HR exit review is permission gated, plant scoped and does not change access.');
 const {materialControls}=await import('./materialControls.mjs');
 const both={db:finalCatDb, api, web, approver, id, unit};
 await materialControls({...both, owner:m, other:f, manager, plant:national, code:'NILS', warehouse});
 await materialControls({...both, owner:f, other:m, manager:firstUser, plant:first, code:'NEMR', warehouse:otherWarehouse});
 assert.equal((await finalCatDb.collection('items').findOne({_id:otherCat})).catalogueNo,'000125-A/7');
 const {verifyPoRelease}=await import('./poRelease.mjs');
 await verifyPoRelease({db:finalCatDb,api,id,unit,plants:[
   {code:'NILS',name:'National CI Company',user:m,actor:manager,other:f,plant:national,item:existing},
   {code:'NEMR',name:'Manufacturing CI Company',user:f,actor:firstUser,other:m,plant:first,item:firstItem},
 ]});
 const {verifyApiCapacity}=await import('./apiCapacity.mjs');
 await verifyApiCapacity({db:finalCatDb,api,id,plants:[
   {code:'NILS',user:m,other:f,plant:national,item:existing,warehouse},
   {code:'NEMR',user:f,other:m,plant:first,item:firstItem,warehouse:otherWarehouse},
 ]});
 const {projectRequisitions}=await import('./projectRequisitions.mjs');
 await projectRequisitions({db:finalCatDb,id,api,web,national,manager,m,a,f,viewer,warehouse,projectSupplier,materialId,hash,signIn});
 await mongoose.disconnect();
 console.log('Catalogue comparison regression: literal identity, fill-only master update, reuse, conflict rejection, source row, authenticated comparison and plant isolation passed.');

}finally{await browser?.close();await mongoose.disconnect().catch(()=>{});for(const p of children)p.kill('SIGTERM');}





