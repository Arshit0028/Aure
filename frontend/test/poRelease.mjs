import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const ocr = createRequire(new URL('../../backend/ocr/package.json', import.meta.url));
const { getDocument } = await import(ocr.resolve('pdfjs-dist/legacy/build/pdf.mjs'));

async function readPages(bytes) {
  const task = getDocument({data: new Uint8Array(bytes), verbosity:0, isEvalSupported:false});
  try {
    const pdf = await task.promise;
    assert.ok(pdf.numPages > 1);
    assert.ok(await pdf.getPermissions(), 'Issued PO must be protected');
    const pages = [];
    for (let page = 1; page <= pdf.numPages; page++) {
      const content = await (await pdf.getPage(page)).getTextContent();
      pages.push(content.items.map(i => i.str).join('').replace(/\s+/g, ''));
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

// Entirely synthetic. Run only inside the temporary two-plant integration database.
export async function verifyPoRelease({db, api, id, unit, plants}) {
  assert.equal(db.databaseName, 'aure_ci_projects');
  assert.equal(api, 'http://localhost:4001');
  const orders = db.collection('purchaseorders');
  const profiles = db.collection('plant_document_profiles');
  const sample = await profiles.findOne({plant:plants[0].plant});
  const { _id, ...fields } = sample;
  await profiles.insertOne({...fields,plant:plants[1].plant,legalName:plants[1].name, gstin:'02BBBBB0000B1Z5'});
  for (const {code, name, user, actor, other, plant, item} of plants) {
    const lines = Array.from({length:88}, (_,i) => ({
      _id:id(), item, uom:unit, quantity:1, rate:100, taxRate:18, taxAmount:18, lineTotal:118,
      description:'Synthetic industrial component '+(i+1), hsnSac:'850110',
      lotHeading:'Lot '+(1+Math.floor(i/11)), catalogueNo:'CAT-'+code+'-'+(1000+i),
    }));
    const base = {
      plant, date:new Date('2026-06-01'), status:'APPROVED', approvedAt:new Date('2026-06-02'),
      lines, subTotal:8800, taxTotal:1584, igst:1584, grandTotal:10384,
      terms:Array.from({length:22}, (_,i) => ({heading:'Test clause '+(i+1),body:'Follow the approved specifications for '+code+'.'})),
    };
    const docs = Array.from({length:12}, (_,i) => ({...base, _id:id(), number:'CI-PO-'+code+'-'+(100+i)}));
    const draft = {...base, _id:id(), number:'CI-DRAFT-'+code, status:'PENDING_APPROVAL', approvedAt:null};
    await orders.insertMany([...docs, draft]);
    const endpoint = po => api+'/api/workflow/purchase-orders/'+po._id+'/pdf';
    const download = async (po, inline=false) => {
      const begin = performance.now();
      const response = await user.c.request.get(endpoint(po)+(inline?'?inline=true':''), {headers:user.h});
      if (response.status() !== 200) assert.fail((await response.text()).slice(0,250));
      const bytes = await response.body();
      const ms = performance.now()-begin;
      assert.ok(response.headers()['content-disposition'].startsWith(inline?'inline':'attachment'));
      assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
      await response.dispose();
      return {bytes,ms};
    };
    const verify = async ({bytes}, po, pending=false) => {
      const pages = await readPages(bytes);
      const text = pages.join('');
      const issue = await db.collection('document_issues').findOne({
        number:po.number, plant, issuedBy:actor, channel:'DOWNLOAD',
        sha256:createHash('sha256').update(bytes).digest('hex'),
      });
      assert.equal(issue?.pages,pages.length);
      for (const page of pages) {
        assert.ok(page.includes(name.replace(/\s/g,'')), 'Correct buying plant on every page');
        assert.ok(page.includes(issue.issueId), 'Individual verification ID on each page');
        assert.equal(page.includes('NOTAPPROVED'),pending);
      }
      assert.ok(lines.every(l => text.includes(l.catalogueNo)));
      assert.ok(text.includes('10,384.00') && text.includes('TermsandConditions'));
      assert.ok(!text.includes('30daysfromthedate'));
      return issue.issueId;
    };
    const before = await download(draft,true);
    await verify(before,draft,true);
    assert.equal((await orders.findOne({_id:draft._id})).pdfDownloadCount || 0,0);
    const times = {fresh:[],repeat:[]};
    for (const po of docs) {
      const a = await download(po);
      const b = await download(po,true);
      times.fresh.push(a.ms);
      times.repeat.push(b.ms);
      assert.notDeepEqual(a.bytes,b.bytes);
      if (po===docs[0]) assert.notEqual(await verify(a,po),await verify(b,po));
    }
    const first = docs[0];
    const refused = await other.c.request.get(endpoint(first), {headers:other.h});
    assert.ok([403,404].includes(refused.status()), 'Cross-plant download must be denied even with a warm layout');
    const concurrent = await Promise.all(Array.from({length:4}, () => download(first)));
    assert.equal(new Set(await Promise.all(concurrent.map(d => verify(d,first)))).size,4);
    assert.equal((await orders.findOne({_id:first._id})).pdfDownloadCount,6);
    assert.equal(await db.collection('auditevents').countDocuments({entityId:first._id,action:'EXPORT'}),6);
    assert.equal(await db.collection('document_issues').countDocuments({number:first.number}),6);
    const summary = values => {
      const sorted = values.slice().sort((a,b)=>a-b);
      return {count:values.length, p50Ms:Math.round(sorted[Math.ceil(sorted.length/2)-1]), maxMs:Math.round(sorted.at(-1))};
    };
    console.log('Protected PO downloads',JSON.stringify({code, fresh:summary(times.fresh),repeat:summary(times.repeat),parallel4:summary(concurrent.map(d=>d.ms))}));
  }
}
