// Exercise the optimized production graph without any network connection or account.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
const tools = createRequire(process.env.AURE_BROWSER_TOOLS ? resolve(process.env.AURE_BROWSER_TOOLS, 'package.json') : import.meta.url);
const { chromium } = tools('playwright');
const dist = resolve(process.argv[2] || fileURLToPath(new URL('../dist', import.meta.url)));
const origin = 'http://127.0.0.1:4173';
const browser = await chromium.launch();
const types = { '.js':'text/javascript', '.html':'text/html', '.css':'text/css', '.woff2':'font/woff2', '.webp':'image/webp' };
const plant = '100000000000000000000000';
const user = '200000000000000000000000';
const header = ['/auth/me', '/sales/whoami', '/hr/me/onboarding', '/plant-access/me'];
try {
  for (const scenario of ['desk', 'newAssignment', 'admin', 'deskOverride', 'unassigned', 'projects', 'ledger', 'login']) {
    const path = ({ projects:'/projects', ledger:'/inventory/ledger', login:'/login', deskOverride:'/?view=desk' })[scenario] || '/';
    const first = scenario === 'newAssignment';
    const management = scenario === 'admin' || scenario === 'deskOverride';
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const requests = [], errors = [], assets = [], scoped = [];
    let documents = 0;
    const national = path === '/projects';
    const gate = Promise.withResolvers();
    const observed = Promise.withResolvers();
    page.setDefaultTimeout(60000);
    page.on('pageerror', e => errors.push(e.message));
    if (path !== '/login') await page.addInitScript(id => {
      localStorage.setItem('ferp.access', 'local-fixture');
      if (id) localStorage.setItem('ferp.plant', id);
    }, first ? null : plant);
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin || url.pathname.startsWith('/socket.io')) return route.abort();
      if (!url.pathname.startsWith('/api/')) {
        if (route.request().isNavigationRequest()) documents++;
        assets.push(url.pathname);
        const file = extname(url.pathname) ? url.pathname.slice(1) : 'index.html';
        const target = resolve(dist, file);
        assert.ok(target.startsWith(dist + sep));
        return route.fulfill({ path: target, contentType: types[extname(target)] || 'application/octet-stream' });
      }
      const p = url.pathname.slice(4);
      requests.push(p + url.search);
      if (!header.includes(p) && p !== '/meta/direct') scoped.push(route.request().headers()['x-plant']);
      if (header.every(key => requests.includes(key))) observed.resolve();
      if (header.includes(p)) await gate.promise;
      const records = {
        '/auth/me': { id:user, name:'Demo User', permissions:national ? ['projects.read'] : management ? ['inventory.read','admin.read'] : ['inventory.read'], roleCodes:['STORE'] },
        '/plant-access/me': { allPlants:false, plants:scenario === 'unassigned' ? [] : [{ _id:plant, name:'Demo', code:national?'NILS002':'NEMR001' }] },
        '/sales/whoami': { salesPermissions:[] },
        '/hr/me/onboarding': { status:'COMPLETED' },
        '/projects': { rows:[], count:0, page:1, limit:30 },
        '/meta/direct': {}, '/access/me': {}, '/auth/google/config': { enabled:false },
      };
      if (p === '/inventory/ledger') records[p] = Array.from({ length: 300 }, (_, i) => ({
        _id:'row'+i, item:{name:'Stock item '+i,sku:'SKU'+i}, warehouse:{code:'A'},
        postedAt:'2026-01-01', signedQuantity:1, direction:'IN', movementType:'OPENING',
      }));
      return route.fulfill({ json:{ data:records[p] || [], meta:null, error:null } });
    });
    await page.goto(origin+path, { waitUntil:'domcontentloaded' });
    if (path !== '/login') {
      await page.locator('.workspace-start').waitFor();
      let timer;
      try {
        await Promise.race([observed.promise, new Promise((_,reject) => {
          timer = setTimeout(() => reject(Error('Parallel gates missing '+requests)), 30000);
        })]);
        assert.equal(await page.locator('nav a').count(), 0);
        assert.ok(requests.every(p => header.includes(p)), requests.join(','));
      } finally { clearTimeout(timer); gate.resolve(); }
      if (scenario === 'unassigned') {
        await page.getByText(/no active plant assignment/).waitFor();
        assert.equal(await page.locator('nav a').count(), 0);
        assert.deepEqual(scoped, []);
        assert.deepEqual(errors, []);
        await page.close();
        continue;
      }
      await page.locator('.ms-shell').waitFor();
      assert.equal(requests.filter(p => p === '/plant-access/me').length, 1);
    }
    if (scenario === 'admin') {
      await page.locator('.mgd').first().waitFor();
      await page.waitForTimeout(500);
      assert.ok(requests.includes('/dashboard/overview'));
      assert.ok(!requests.includes('/dashboard/kpis'));
      assert.ok(assets.some(p => p.includes('/AdminDashboard-')));
    } else if (path.startsWith('/?') || path === '/') {
      await page.getByText(/Good (morning|afternoon|evening)/).first().waitFor();
      await page.waitForTimeout(1500);
      assert.equal(requests.filter(p => p === '/plant-access/me').length,1);
      assert.ok(requests.includes('/dashboard/kpis'));
      assert.ok(!assets.some(p => p.includes('/AdminDashboard-') || p.includes('/charts-')));
      assert.ok(scoped.length > 0 && scoped.every(id => id === plant), JSON.stringify(scoped));
    } else if (national) {
      await page.getByText('No projects found').waitFor();
      const search = page.getByPlaceholder('Search project, client or award');
      const response = page.waitForResponse(r => r.url().includes('q=copper'));
      // Deliver a burst in the page. Two driver round-trips can exceed the
      // 300 ms debounce by themselves when CI is compiling other modules.
      await search.evaluate(async input => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        for (const term of ['co', 'copper']) {
          set.call(input, term);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await Promise.resolve();
        }
      });
      await response;
      assert.equal(requests.filter(p => p.startsWith('/projects?')).length, 2, requests.join(', '));
      assert.ok(requests.some(p => p.includes('view=cards')));
      assert.ok(!requests.includes('/dashboard/kpis'));
      const renewed = page.waitForResponse(r => r.url().includes('q=copper'));
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('ferp:tokens')));
      await renewed;
      await page.getByText('No projects found').waitFor();
    } else if (path === '/inventory/ledger') {
      await page.getByText('Stock item 0', {exact:true}).first().waitFor();
      const count = await page.locator('tbody tr[data-index]').count();
      assert.ok(count > 0 && count < 100);
      console.log('Mounted ledger rows', count, 'of 300');
      await page.locator('.table-wrap').first().evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.locator('tr[data-index="299"]').waitFor({ state:'attached' });
    } else {
      await page.locator('input[type="password"]').waitFor();
      await page.waitForTimeout(500);
      assert.deepEqual(requests,['/auth/google/config']);
      assert.ok(!assets.some(path => /\/(workspace-icons|modules|ModuleShell|RequirePermission)-/.test(path)),
        'Login should not load the protected navigation catalogue');
    }
    assert.deepEqual(errors, []);
    assert.equal(documents, 1, scenario + ' reloaded the document');
    console.log(scenario,requests.length,requests.join(' '));
    await page.close();
  }
} finally { await browser.close(); }
