// Run after a production build with the same Playwright installation used by
// project-integration.mjs. Only the browser contract is exercised here.
import { createRequire } from 'node:module';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const tools = createRequire(process.env.AURE_BROWSER_TOOLS ? resolve(process.env.AURE_BROWSER_TOOLS,'package.json') : import.meta.url);
const { chromium } = tools('playwright');
const origin='http://127.0.0.1:4173';
const dist=fileURLToPath(new URL('../dist',import.meta.url));
const types={'.js':'text/javascript','.html':'text/html','.css':'text/css','.woff2':'font/woff2'};
const plant='100000000000000000000000',user='200000000000000000000000';
const source={page:2,line:1,endLine:2,label:'Estimated tender value',value:'1.25 lakh',
  normalized:'125000',source:'Estimated tender value\n1.25 lakh',confidence:'Text match',name:'estimatedTenderValue'};
const job={id:'fixture',total:2,processed:2,failed:0,resumed:0,state:'finished'};
const records={
  '/auth/me':{_id:user,name:'Fixture',permissions:['projects.read','projects.import','projects.create','projects.export'],roleCodes:['ADMIN']},
  '/plant-access/me':{allPlants:false,plants:[{_id:plant,name:'National CI',code:'NILS'}]},
  '/meta/direct':{},'/hr/me/onboarding':{status:'COMPLETED'},'/access/me':{},'/sales/whoami':{salesPermissions:[]},
  '/projects/reader':job, '/projects/reader/fixture':job,
  '/projects/reader/fixture/report':{...job,failures:[],report:{summary:[source],dates:[],rows:[],issues:[],total:null,boqCount:0}},
  '/projects/reader/fixture/page/2':{image:'/9j/2Q==',lines:[{line:1,bbox:[.1,.1,.9,.2]},{line:2,bbox:[.1,.3,.9,.4]}]}
};
const browser=await chromium.launch();
try {
  const page=await browser.newPage({viewport:{width:1300,height:820}});
  const errors=[];
  let submitted=false;
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(id=>{localStorage.setItem('ferp.plant',id);localStorage.setItem('ferp.access','fixture');},plant);
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if (url.origin!==origin || url.pathname.startsWith('/socket.io')) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const target=resolve(dist,extname(url.pathname)?url.pathname.slice(1):'index.html');
      assert.ok(target.startsWith(dist+sep));
      return route.fulfill({path:target,contentType:types[extname(target)]||'application/octet-stream'});
    }
    if (url.pathname==='/api/projects/reader' && req.method()==='POST') {
      assert.match(req.postData(),/name="provider"\s+openai/);
      assert.match(req.postData(),/name="consent"\s+yes/);
      submitted=true;
    }
    return route.fulfill({json:{data:records[url.pathname.slice(4)]??[],meta:null,error:null}});
  });
  await page.goto(origin+'/projects/new?reader=pdf');
  const read=page.getByRole('button',{name:'Read full PDF'});
  await page.locator('.tr-reader input[type=file]').setInputFiles({name:'test.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7')});
  assert.equal(await read.isEnabled(),false);
  const check=page.locator('.tr-reader input[type=checkbox]');
  await check.check();
  await page.locator('.tr-controls select').selectOption('groq');
  assert.equal(await check.isChecked(),false);
  await page.locator('.tr-controls select').selectOption('openai');
  await check.check();
  await read.click();
  await page.getByRole('button',{name:source.label,exact:true}).click();
  assert.equal(submitted,true);
  await page.locator('dialog span[data-line="2"]').waitFor({state:'attached'});
  assert.equal(await page.locator('dialog span[data-line]').count(),2);
  await page.keyboard.press('Escape');
  await page.getByText('2 total · 2 processed · 0 failed · 0 reused').waitFor();
  assert.equal(await page.locator('.tr-results nav button').count(),5);
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
  assert.deepEqual(errors,[]);
  console.log('Reader consent, provider switch, upload, counts, tabs, line range and mobile layout passed.');

  // Multi-PDF Groq capabilities auto-select, award price, document pills, and missing annexures
  const multiPage=await browser.newPage({viewport:{width:1300,height:820}});
  const multiErrors=[];
  multiPage.on('pageerror',e=>multiErrors.push(e.message));
  await multiPage.addInitScript(id=>{localStorage.setItem('ferp.plant',id);localStorage.setItem('ferp.access','fixture');},plant);
  const multiJob={
    id:'multi-fixture',total:2,processed:2,failed:0,resumed:0,state:'finished',
    documents:[
      {index:1,name:'Award.pdf',pages:1,startPage:1,endPage:1,boqCount:0,subtotal:null,annexures:[]},
      {index:2,name:'Annexure-I.pdf',pages:1,startPage:2,endPage:2,boqCount:1,subtotal:'500',annexures:['I']}
    ]
  };
  const multiRecords={
    ...records,
    '/projects/reader/capabilities':{groq:true,openai:false},
    '/projects/reader':multiJob,
    '/projects/reader/multi-fixture':multiJob,
    '/projects/reader/multi-fixture/report':{
      ...multiJob,failures:[],
      report:{
        documents:multiJob.documents,
        annexures:{referenced:['I','II'],supplied:['I'],missing:['II'],count:1},
        summary:[
          {page:1,line:1,endLine:1,label:'Award price',value:'Rs. 500.00',normalized:'500',source:'Award price Rs. 500.00',confidence:'Text match',name:'awardPrice',docIndex:1,docName:'Award.pdf',localPage:1}
        ],
        dates:[],
        rows:[{kind:'annexure',number:1,start:'P1-L2',end:'P1-L2',cells:[{page:1,line:2,endLine:2,label:'Annexure',value:'Annexure I',normalized:null,source:'Annexure I',confidence:'Text match',name:'annexure',docIndex:1,docName:'Award.pdf',localPage:1}]}],
        issues:[],total:'500',boqCount:1
      }
    },
    '/projects/reader/multi-fixture/page/1':{image:'/9j/2Q==',lines:[{line:1,bbox:[.1,.1,.9,.2]}],documentName:'Award.pdf',localPage:1,documentPages:1}
  };
  let multiSubmitted=false;
  await multiPage.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if (url.origin!==origin || url.pathname.startsWith('/socket.io')) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const target=resolve(dist,extname(url.pathname)?url.pathname.slice(1):'index.html');
      assert.ok(target.startsWith(dist+sep));
      return route.fulfill({path:target,contentType:types[extname(target)]||'application/octet-stream'});
    }
    if (url.pathname==='/api/projects/reader' && req.method()==='POST') {
      assert.match(req.postData(),/name="provider"\s+groq/);
      assert.match(req.postData(),/Award\.pdf/);
      assert.match(req.postData(),/Annexure-I\.pdf/);
      multiSubmitted=true;
    }
    return route.fulfill({json:{data:multiRecords[url.pathname.slice(4)]??[],meta:null,error:null}});
  });
  await multiPage.goto(origin+'/projects/new?reader=pdf');
  await multiPage.waitForFunction(()=>document.querySelector('.tr-controls select')?.value==='groq');
  await multiPage.locator('.tr-reader input[type=file]').setInputFiles([
    {name:'Award.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7-a')},
    {name:'Annexure-I.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7-b')}
  ]);
  const pkgBtn=multiPage.getByRole('button',{name:'Read full package'});
  await multiPage.locator('.tr-reader input[type=checkbox]').check();
  await pkgBtn.click();
  await multiPage.getByText('Award.pdf · Annexure-I.pdf').waitFor();
  await multiPage.getByText('Missing annexure PDFs: Annexure II. Upload them in the same package to verify all prices.').waitFor();
  await multiPage.locator('.tr-doc-pills button').first().waitFor();
  await multiPage.getByRole('button',{name:'Award price',exact:true}).click();
  assert.equal(multiSubmitted,true);
  await multiPage.getByText(/Award\.pdf · Page.*of 2 \(Doc p\.1\/1\)/).waitFor();
  await multiPage.keyboard.press('Escape');
  await multiPage.setViewportSize({width:390,height:844});
  assert.ok(await multiPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
  assert.deepEqual(multiErrors,[]);
  console.log('Multi-PDF Groq capabilities auto-select, package pills, award price, missing annexures and mobile layout passed.');
} finally { await browser.close(); }
