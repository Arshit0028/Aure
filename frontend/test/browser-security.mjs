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
const env={...process.env,MONGO_URI:uri,NODE_ENV:'test',PORT:'4000',CLIENT_ORIGIN:web,JWT_ACCESS_SECRET:'isolated-ci-access-secret-never-production',JWT_REFRESH_SECRET:'isolated-ci-refresh-secret-never-production',PANEL_SHEET_RELOCATE:'off',ORDER_REMINDERS:'off',DISPATCH_REMINDERS:'off',VITE_API_BASE_URL:api+'/api',VITE_API_TARGET:api};
const children=[];
function start(cmd,args,cwd){const p=spawn(cmd,args,{cwd:new URL(cwd,root),env,stdio:'inherit'});children.push(p);return p;}
async function ready(url){for(let i=0;i<120;i++){try{const r=await fetch(url);if(r.ok)return;}catch{}await new Promise(r=>setTimeout(r,1000));}throw Error('Service did not become ready: '+url);}
let browser;
try{
 await mongoose.connect(uri);
 const db=mongoose.connection.db;
 assert.equal(db.databaseName,'aure_ci_browser');
 const role=new mongoose.Types.ObjectId(),adminRole=new mongoose.Types.ObjectId();
 const a=new mongoose.Types.ObjectId(),b=new mongoose.Types.ObjectId(),admin=new mongoose.Types.ObjectId();
 await db.collection('roles').insertMany([{_id:role,code:'SALES',name:'Synthetic sales',permissions:['sales.read'],isActive:true},{_id:adminRole,code:'ADMIN',name:'Synthetic administrator',permissions:['*'],isActive:true}]);
 const hash=await argon2.hash(password);
 await db.collection('users').insertMany([[a,'a'],[b,'b'],[admin,'admin']].map(([id,name])=>({_id:id,name:'CI '+name,email:name+'@example.test',passwordHash:hash,roles:[name==='admin'?adminRole:role],isActive:true})));
 await db.collection('employeevisibility').insertMany([{_id:a,levels:{sales:'OWN'},version:1},{_id:b,levels:{sales:'NONE'},version:1}]);
 await mongoose.disconnect();
 start(process.execPath,['src/index.js'],'backend/');
 start('npm',['run','dev','--','--host','localhost','--strictPort'],'frontend/');
 await ready(api+'/health');await ready(web);
 browser=await chromium.launch({headless:true});
 const context=await browser.newContext();
 const page=await context.newPage();
 await page.goto(web+'/login');
 await page.locator('input[autocomplete="username"]').fill('a@example.test');
 await page.locator('input[autocomplete="current-password"]').fill(password);
 await page.getByRole('button',{name:'Sign in to workspace'}).click();
 await page.waitForFunction(()=>!!localStorage.getItem('ferp.access'),{},{timeout:30000});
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
 response=await context.request.get(api+'/api/auth/me');assert.equal(response.status(),401);
 await context.close();
 console.log('Authenticated Chromium smoke: login, identity, explicit scope, forbidden policy reads/writes, anonymous denial passed.');
}finally{
 await browser?.close();
 for(const p of children)p.kill('SIGTERM');
 if(mongoose.connection.readyState)await mongoose.disconnect();
}
