import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { preserveInsertManySession, insertManySession } from '../../src/tenancy/insertManyContext.js';
import { readWorkbook } from '../../src/services/pdf/annexureMerge.js';

test('secure Mongoose insertMany pre hooks receive documents and the precise transaction session', async () => {
  const schema = new mongoose.Schema({ name: String });
  const seen = [];
  schema.pre('insertMany', async function(docs) {
    const session = insertManySession();
    await new Promise(resolve => setImmediate(resolve));
    seen.push([docs[0].name, session, insertManySession()]);
    if (docs[0].name === 'deny') throw new Error('denied by scope');
  });
  const Model = preserveInsertManySession(mongoose.model('DependencyMigrationProbe', schema));
  // No real database writes: retain Mongoose validation and middleware, stub only the driver call.
  let writes = 0;
  Model.collection.insertMany = async (docs, options) => {
    writes++;
    assert.ok(options.session);
    return { acknowledged: true, insertedCount: docs.length, insertedIds: Object.fromEntries(docs.map((d,i)=>[i,d._id])) };
  };
  const a = { id: 'a' }, b = { id: 'b' };
  await Promise.all([Model.insertMany([{name:'one'}],{session:a}),Model.insertMany([{name:'two'}],{session:b})]);
  assert.deepEqual(seen.find(r=>r[0]==='one'), ['one',a,a]);
  assert.deepEqual(seen.find(r=>r[0]==='two'), ['two',b,b]);
  await assert.rejects(()=>Model.insertMany([{name:'deny'}],{session:a}),/denied by scope/);
  assert.equal(writes,2);
  assert.equal(insertManySession(),null);
  mongoose.deleteModel('DependencyMigrationProbe');
});

test('quotation annexure: visible sheets, cached formulas, sparse columns, dates and hyperlinks remain readable',async()=>{
  const wb=XLSX.utils.book_new();
  const ws=XLSX.utils.aoa_to_sheet([['Title',null,'Amount'],[],['Formula',null,25],['Date',null,new Date(2026,0,2)],['Link',null,'Example']]);
  ws.C3.f='5*5';ws.C5.l={Target:'https://example.test'};
  XLSX.utils.book_append_sheet(wb,ws,'Visible');
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['private']]),'Hidden');
  XLSX.utils.book_set_sheet_visibility(wb,'Hidden',1);
  const out=await readWorkbook(XLSX.write(wb,{type:'buffer',bookType:'xlsx'}));
  assert.equal(out.length,1);
  assert.equal(out[0].name,'Visible');
  assert.deepEqual(out[0].rows[0],['Title','','Amount']);
  assert.deepEqual(out[0].rows[1],['Formula','','25']);
  assert.equal(out[0].rows[2][2],new Date(2026,0,2).toLocaleDateString('en-IN'));
  assert.deepEqual(out[0].rows[3],['Link','','Example']);
});
test('quotation annexures report the row limit without scanning empty ranges',async()=>{
  const wb=XLSX.utils.book_new();
  const ws=XLSX.utils.aoa_to_sheet(Array.from({length:302},(_,i)=>[i+1]));
  XLSX.utils.book_append_sheet(wb,ws,'Long');
  const result=await readWorkbook(XLSX.write(wb,{type:'buffer',bookType:'xlsx'}));
  assert.equal(result[0].rows.length,300);
  assert.equal(result[0].truncated,true);
});
