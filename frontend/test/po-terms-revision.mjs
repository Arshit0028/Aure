// Production browser regression with local fixtures. No network, accounts or live changes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
const tools = createRequire(process.env.AURE_BROWSER_TOOLS ? resolve(process.env.AURE_BROWSER_TOOLS, 'package.json') : import.meta.url);
const { chromium } = tools('playwright');
const dist = resolve(process.argv[2] || fileURLToPath(new URL('../dist', import.meta.url)));
const origin = 'http://127.0.0.1:4173';
const types = { '.js':'text/javascript', '.html':'text/html', '.css':'text/css', '.woff2':'font/woff2', '.webp':'image/webp' };
const plant = '100000000000000000000000', buyer = '200000000000000000000000', order = '300000000000000000000000';
const clauses = Array.from({ length:22 }, (_, i) => ({
  heading:['Material availability and quantity', 'Pre-dispatch confirmation'][i] || 'Inspection and delivery ' + (i + 1),
  body:'Quantities may vary with project requirements. The agreed unit prices and discounts remain fixed. Confirm the dispatch schedule in writing before shipping.'
}));
const lines = Array.from({ length:40 }, (_, i) => ({
  _id:'line' + i, sku:'P-' + i, description:'Control panel ' + (i + 1), quantity:2, ordered:2,
  uom:{code:'NOS'}, rate:750, taxRate:18, lineTotal:1770, accepted:0, pending:2, billed:0
}));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport:{ width:1434, height:814 } });
  const errors = [], posts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  page.setDefaultTimeout(30000);
  await page.addInitScript(id => {
    localStorage.setItem('ferp.access', 'local-fixture');
    localStorage.setItem('ferp.plant', id);
  }, plant);
  const po = { _id:order, number:'PO/TEST/19', status:'APPROVED', supplier:{ name:'Demo supplier' },
    approval:{ status:'APPROVED' }, date:'2026-12-01', expectedDate:'2027-01-15', terms:clauses, lines,
    subTotal:60000, taxTotal:10800, grandTotal:70800, receiptStatus:'NOT_RECEIVED', billingStatus:'NOT_BILLED' };
  const data = { current:{ clauses, title:'Supply terms', version:3, paymentTermDays:30 },
    base:{ number:po.number, termsRevisionNo:0 }, history:[], canPropose:true, canDecide:true };
  let user = buyer, positionReads = 0;
  const endpoint = '/purchase/orders/' + order + '/terms-revision';
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin || url.pathname.startsWith('/socket.io')) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const target = resolve(dist, extname(url.pathname) ? url.pathname.slice(1) : 'index.html');
      assert.ok(target.startsWith(dist + sep));
      return route.fulfill({ path:target, contentType:types[extname(target)] || 'application/octet-stream' });
    }
    const path = url.pathname.slice(4);
    if (path.endsWith('/position')) positionReads++;
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      posts.push({ path, body });
      if (path === endpoint) {
        data.pending = { requestId:'request1', requestedBy:buyer, requestedByName:'Buyer', reason:body.reason,
          before:data.current, proposed:{ clauses:body.clauses }, requestedAt:'2026-12-20' };
        data.canPropose = false;
      } else if (path === endpoint + '/decision') {
        data.history.push({ ...data.pending, status:'APPROVED', termsRevisionNo:1, decidedAt:'2026-12-21', decidedByName:'Manager' });
        data.current = data.pending.proposed;
        data.pending = null;
        data.canPropose = true;
        data.base.termsRevisionNo = po.termsRevisionNo = 1;
      }
    }
    const records = {
      '/auth/me':{ _id:user, name:'Test buyer', permissions:['purchase.read','purchase.update','purchase.approve'], roleCodes:['PURCHASE'] },
      '/plant-access/me':{ allPlants:false, plants:[{ _id:plant, name:'Demo', code:'NEMR001' }] },
      '/sales/whoami':{ salesPermissions:[] }, '/hr/me/onboarding':{ status:'COMPLETED' }, '/meta/direct':{}, '/access/me':{},
      ['/workflow/purchase-orders/' + order]:po, [endpoint]:data, [endpoint + '/decision']:data,
      ['/procurement/purchase-orders/' + order + '/position']:{ lines, totals:{ ordered:60000, accepted:0, pending:60000, shortClosed:0, balanced:true },
        receiptState:'OPEN', billingState:'NOT_BILLED' },
      '/settings/terms':[{ _id:'service', module:'SERVICE_PURCHASE_ORDER', title:'Service work', clauses:[{text:'Service terms'}] },
        { _id:'material', module:'PURCHASE_ORDER', title:'Material purchase', version:4, clauses:[{heading:'Test template',text:'Test clause'}] }],
    };
    if (path.endsWith('/amendments')) return route.fulfill({ status:403, json:{ error:{ message:'Financial history unavailable' } } });
    return route.fulfill({ json:{ data:records[path] || [], meta:null, error:null } });
  });
  const button = name => page.getByRole('button', { name, exact:typeof name === 'string' });
  const open = () => page.goto(origin + '/purchase/orders/' + order, { waitUntil:'domcontentloaded' });
  await open();
  await button('Revise T&C').waitFor();
  await button(/View details · 40 lines/).waitFor();
  assert.equal(positionReads,1);
  assert.equal(await page.locator('#po-receipt-detail tbody tr').count(),0);
  await button(/View details · 40 lines/).click();
  assert.equal(await page.locator('#po-receipt-detail tbody tr').count(),40);
  await button(/Hide details · 40 lines/).click();
  await button('Revise T&C').click();
  const text = page.getByRole('textbox',{name:'Clause text',exact:true});
  await text.waitFor();
  assert.ok((await text.boundingBox()).width > 520);
  assert.equal(await page.locator('dialog textarea').count(),1);
  await page.getByLabel('Copy clauses from template').waitFor();
  assert.equal(await page.locator('dialog option[value="service"]').count(),0);
  await page.getByLabel('Copy clauses from template').selectOption('material');
  assert.equal(await text.inputValue(),'Test clause');
  await button('Cancel').click();
  assert.equal(posts.length,0);
  await button('Revise T&C').click();
  await button('Next clause').click();
  await text.fill('Confirm dispatch two days before loading.');
  await button('Add clause').click();
  await button('Remove').click();
  await page.setViewportSize({ width:390, height:844 });
  await page.getByLabel('Go to clause').selectOption('1');
  assert.equal(await text.inputValue(),'Confirm dispatch two days before loading.');
  assert.ok((await text.boundingBox()).width > 315);
  assert.ok(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('Review changes').click();
  assert.equal(await page.locator('dialog .pot-pair').count(),1);
  await button('Show all clauses').click();
  assert.equal(await page.locator('dialog .pot-pair').count(),22);
  await button('Changes only').click();
  assert.equal(await button('Submit for approval').isDisabled(),true);
  await page.getByLabel(/Revision reason/).fill('Supplier confirmed updated notice.');
  await button('Submit for approval').click();
  await button('Review revision').click();
  assert.equal(await button('Approve revision').count(),0);
  assert.equal(posts.length,1);
  assert.equal(posts[0].path,endpoint);
  assert.equal(posts[0].body.clauses.length,22);
  assert.equal(posts[0].body.clauses[1].body,'Confirm dispatch two days before loading.');
  assert.deepEqual(Object.keys(posts[0].body).sort(),['base','clauses','reason']);
  user = '400000000000000000000000';
  await page.setViewportSize({ width:1434, height:814 });
  await open();
  await button('Review revision').click();
  await page.getByLabel(/Decision reason/).fill('Delivery changes verified.');
  await button('Approve revision').click();
  await button('History').click();
  assert.equal(posts[1].path,endpoint + '/decision');
  assert.equal(posts[1].body.action,'APPROVE');
  assert.equal(posts[1].body.requestId,'request1');
  await page.getByText('T1 · 22 clauses · On issued PDF').waitFor();
  await page.getByText('Confirm dispatch two days before loading.').waitFor();
  await page.getByRole('dialog').getByRole('button', {name:'Close', exact:true}).click();
  po.receiptStatus = 'PARTIAL';
  data.canPropose = false;
  await open();
  await button('View terms').waitFor();
  assert.equal(await button('Revise T&C').count(),0);
  await button('View terms').click();
  assert.equal(await page.locator('dialog .pot-pair').count(),22);
  assert.equal(posts.length,2);
  assert.deepEqual(errors,[]);
  console.log('Passed: 40 receipt lines, 22 clauses, mobile/desktop, proposal, separate reviewer, T1 and history.');
} finally { await browser.close(); }
