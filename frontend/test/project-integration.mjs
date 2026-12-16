// Real authenticated HTTP + Chromium, entirely disposable MongoDB replica set.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const requireBackend=createRequire(new URL('../../backend/package.json',import.meta.url));
const {chromium}=createRequire(process.env.AURE_BROWSER_TOOLS+'/package.json')('playwright');
const mongoose=requireBackend('mongoose'),argon2=requireBackend('argon2'),XLSX=requireBackend('xlsx'),PDFDocument=requireBackend('pdfkit');
const uri='mongodb://127.0.0.1:27017/aure_ci_projects?replicaSet=rs0&directConnection=true';
const web='http://localhost:5174',api='http://localhost:4001',password='SyntheticProjectOnly42!';
const root=new URL('../../',import.meta.url),children=[];
const env={...process.env,MONGO_URI:uri,NODE_ENV:'test',PORT:'4001',CLIENT_ORIGIN:web,JWT_ACCESS_SECRET:'isolated-ci-access-secret-never-production',JWT_REFRESH_SECRET:'isolated-ci-refresh-secret-never-production',NATIONAL_CATALOG_ISOLATION:'true',ORDER_REMINDERS:'off',DISPATCH_REMINDERS:'off',WARRANTY_REMINDERS:'off',PROJECT_BG_REMINDERS:'off',VITE_API_BASE_URL:api+'/api',VITE_API_TARGET:api};
function start(cmd,args,cwd){const p=spawn(cmd,args,{cwd:new URL(cwd,root),env,stdio:'inherit'});children.push(p);}
async function ready(url){for(let i=0;i<120;i++){try{if((await fetch(url)).ok)return;}catch{}await new Promise(r=>setTimeout(r,1000));}throw Error('Service not ready '+url);}
const id=()=>new mongoose.Types.ObjectId();
const file=(name,buffer,mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')=>({name,buffer,mimeType});
let browser;
try{
 await mongoose.connect(uri);const db=mongoose.connection.db;assert.equal(db.databaseName,'aure_ci_projects');
 const national=id(),first=id(),manager=id(),approver=id(),firstUser=id(),role=id(),unit=id(),gst=id(),existing=id(),firstItem=id();
 await db.collection('plants').insertMany([{_id:national,code:'NILS002',name:'National CI',isActive:true},{_id:first,code:'NEMR001',name:'Manufacturing CI',isActive:true}]);
 await db.collection('roles').insertOne({_id:role,code:'ADMIN',name:'Synthetic admin',permissions:['*'],isActive:true});
 const hash=await argon2.hash(password);
 await db.collection('users').insertMany([[manager,'manager'],[approver,'approver'],[firstUser,'first']].map(([uid,n])=>({_id:uid,name:n,email:n+'@example.test',passwordHash:hash,roles:[role],isActive:true})));
 await db.collection('user_plant_access').insertMany([{user:manager,allPlants:true,plants:[national,first],defaultPlant:national,version:1},{user:approver,allPlants:false,plants:[national],defaultPlant:national,version:1},{user:firstUser,allPlants:false,plants:[first],defaultPlant:first,version:1}]);
 await db.collection('uoms').insertOne({_id:unit,code:'NOS',name:'Numbers',isActive:true,decimals:0});
 await db.collection('taxes').insertOne({_id:gst,code:'CI-GST18',name:'GST 18%',type:'GST',rate:18,isActive:true});
 await db.collection('items').insertMany([{_id:existing,plant:national,sku:'CI-NATIONAL-WORK',name:'Install test fixture',type:'SERVICE',uom:unit,isActive:true,isProduct:true,isSaleable:true,productStatus:'ACTIVE',isManufactured:false,isSerialTracked:false},{_id:firstItem,plant:first,sku:'CI-FIRST-WORK',name:'Install test fixture',type:'SERVICE',uom:unit,isActive:true,isProduct:true,isSaleable:true,productStatus:'ACTIVE'}]);
 await db.collection('items').createIndex({sku:1},{unique:true});
 await mongoose.disconnect();
 start(process.execPath,['src/index.js'],'backend/');start('npm',['run','dev','--','--host','localhost','--strictPort','--port','5174'],'frontend/');await ready(api+'/health');await ready(web);
 browser=await chromium.launch({headless:true});
 async function signIn(n){const c=await browser.newContext(),p=await c.newPage();await p.goto(web+'/login');await p.locator('input[autocomplete="username"]').fill(n+'@example.test');await p.locator('input[autocomplete="current-password"]').fill(password);await p.getByRole('button',{name:'Sign in to workspace'}).click();await p.waitForFunction(()=>!!localStorage.getItem('ferp.access'),{},{timeout:30000});return {c,p,h:{Authorization:'Bearer '+await p.evaluate(()=>localStorage.getItem('ferp.access')),'X-Plant':String(n==='first'?first:national)}};}
 const m=await signIn('manager'),a=await signIn('approver'),f=await signIn('first');
 await m.p.goto(web+'/projects');await m.p.getByRole('heading',{name:'Choose your workspace'}).waitFor();await m.p.getByRole('button',{name:/National CI/}).click();await m.p.getByRole('heading',{name:'Projects',exact:true}).waitFor({timeout:30000});
 const browserRail=m.p.getByRole('navigation',{name:'Authorized modules'});await browserRail.getByRole('button',{name:'Projects',exact:true}).waitFor();
 // Explicit plant is authoritative even for an admin.
 const request=async (who,method,path,options={},expected=200)=>{const r=await who.c.request[method](api+'/api/projects'+path,{headers:who.h,...options});const body=await r.text();assert.equal(r.status(),expected,method+' '+path+': '+body.slice(0,1200));return JSON.parse(body).data;};
 const denied=await f.c.request.get(api+'/api/projects',{headers:f.h});assert.equal(denied.status(),403);
 const forged=await f.c.request.get(api+'/api/projects',{headers:{...f.h,'X-Plant':String(national)}});assert.equal(forged.status(),403);
 const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Arbitrary tender schedule'],['Ref','Activity / Supply','Measure','Count','Price','Total'],['A1','Install test fixture','NOS',2,125,250],['A2','Supply new test fixture','NOS',1,100,100],['M1','Test fixing','NOS',4,'','']]),'Schedule Q');
 const bytes=XLSX.write(wb,{bookType:'xlsx',type:'buffer'}),annexure=file('schedule.xlsx',bytes);
 const inspection=await request(m,'post','/inspect',{multipart:{file:annexure}});assert.equal(inspection.sheets[0].rows[2][4],125);
 const pdf=await new Promise((resolve,reject)=>{const p=new PDFDocument(),parts=[];p.on('data',x=>parts.push(x));p.on('end',()=>resolve(Buffer.concat(parts)));p.on('error',reject);p.text('CI Test BOQ');p.text('A1    Install test fixture    NOS    2    125    250');p.end();});
 const pdfResult=await request(m,'post','/inspect',{multipart:{file:file('test.pdf',pdf,'application/pdf'),consent:'false'}});assert.ok(pdfResult.sheets?.some(s=>s.rows.some(r=>r.join(' ').includes('Install test fixture'))),'real local PDF text extraction');
 const rows=[{point:'A1',description:'Install test fixture',uom:'NOS',quantity:2,rate:125,amount:250,gst:18,kind:'WORK',source:'Schedule Q row 3'},{point:'A2',description:'Supply new test fixture',uom:'NOS',quantity:1,rate:100,amount:100,gst:18,kind:'PRODUCT',source:'Schedule Q row 4'},{point:'M1',parent:'A1',description:'Test fixing',uom:'NOS',quantity:4,kind:'MATERIAL',source:'Schedule Q row 5'}];
 const review=await request(m,'post','/review',{data:{rows,sourceHash:inspection.sourceHash}});assert.equal(review.ready,true,JSON.stringify(review.rows));assert.equal(review.rows[0].item.id,String(existing));assert.equal(review.newCount,2);assert.equal(review.total,35000);assert.equal(review.taxTotal,6300);
 const data={name:'CI National project',clientName:'CI tender customer',awardNo:'CI-NT-001',schedule:'A',rows,token:review.token,declaredTotal:'350.00',declaredTax:'63.00',confirmed:true};
 const submit=(payload,expected)=>request(m,'post','',{multipart:{file:annexure,payload:JSON.stringify(payload)}},expected);
 await submit({...data,declaredTotal:'349.99'},409);
 const project=await submit(data,201);assert.equal(String(project.plant),String(national));assert.equal(project.points.length,2);
 // Re-review after creation; same schedule is still blocked with fresh token.
 const nextReview=await request(m,'post','/review',{data:{rows,sourceHash:inspection.sourceHash}});assert.equal(nextReview.newCount,0);await submit({...data,token:nextReview.token},409);
 const base='/'+project._id,point=project.points[0]._id;
 const action=(name,data={},expected=200)=>request(m,'post',base+'/actions',{data:{action:name,requestKey:id().toString(),...data}},expected);
 const approve=(event,who=a,expected=200)=>request(who,'post',base+'/events/'+event._id+'/decision',{data:{decision:'APPROVE'}},expected);
 const attach=async(kind,extra={})=>request(m,'post',base+'/documents',{multipart:{file:file(kind+'.pdf',pdf,'application/pdf'),payload:JSON.stringify({kind,...extra})}},201);
 const docApprove=async(doc)=>{await request(m,'post',base+'/documents/'+doc._id+'/submit');await request(m,'post',base+'/documents/'+doc._id+'/decision',{data:{action:'APPROVE'}},403);await request(a,'post',base+'/documents/'+doc._id+'/decision',{data:{action:'APPROVE'}});};
 await action('STATUS',{target:'AWARDED'});await action('STATUS',{target:'IN_PROGRESS'},409);
 for(const kind of ['PO','AGREEMENT'])await docApprove(await attach(kind));
 await action('STATUS',{target:'IN_PROGRESS'});
 await action('EXECUTION',{point,quantity:3},409);await action('EXECUTION',{point,quantity:2});
 const bill=await action('RA_BILL',{lines:[{point,quantity:2}],discountKind:'FLAT',discountValue:'0'});
 await approve(bill,m,403);await approve(bill);await action('RA_BILL',{lines:[{point,quantity:1}]},409);
 const evidence=await attach('EXPENSE_EVIDENCE');const expense=await action('EXPENSE',{point,evidence:evidence._id,amount:'20',category:'Site',description:'Test direct site expense',vendor:'CI vendor',reference:'CI-EXP-1'});await approve(expense);
 const proof=await attach('PAYMENT_EVIDENCE');
 await action('PAYMENT',{direction:'OUT',amount:'21',reference:'CI-PAY-BAD',expense:expense._id,evidence:proof._id},409);
 const paymentData={action:'PAYMENT',requestKey:'ci-pay-once',direction:'OUT',amount:'20',reference:'CI-PAY-1',expense:expense._id,evidence:proof._id};
 const pay=await request(m,'post',base+'/actions',{data:paymentData});const retry=await request(m,'post',base+'/actions',{data:paymentData});assert.equal(pay._id,retry._id);
 await action('PAYMENT',{direction:'IN',amount:'100',reference:'CI-RECEIPT-1',evidence:proof._id});
 const report=await m.c.request.get(api+'/api/projects'+base+'/report',{headers:m.h});assert.equal(report.status(),200);const result=XLSX.read(await report.body());assert.ok(result.SheetNames.includes('Money flow'));
 const detail=await request(m,'get',base);assert.equal(detail.project.totalBilled,25000);assert.equal(detail.project.totalExpense,2000);assert.equal(detail.project.cashOut,2000);assert.equal(detail.project.cashIn,10000);
 await m.p.goto(web+'/projects');await m.p.getByRole('heading',{name:'CI National project'}).waitFor({timeout:30000});await m.p.getByRole('link').filter({hasText:'CI National project'}).click();await m.p.getByRole('heading',{name:'CI National project'}).waitFor({timeout:30000});
 await mongoose.connect(uri);assert.equal(await mongoose.connection.db.collection('items').countDocuments({plant:first}),1);assert.equal(await mongoose.connection.db.collection('items').countDocuments({plant:national}),3);assert.equal(await mongoose.connection.db.collection('items').countDocuments({_id:firstItem,sku:'CI-FIRST-WORK'}),1);await mongoose.disconnect();
 console.log('National authenticated regression: Excel/PDF ingestion, exact subtotal and GST, existing master reuse, duplicate blocking, plant isolation, approvals, execution, RA and cash idempotency, XLSX export, project navigation passed.');
}finally{await browser?.close();await mongoose.disconnect().catch(()=>{});for(const p of children)p.kill('SIGTERM');}
