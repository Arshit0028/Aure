import test from 'node:test';
import assert from 'node:assert/strict';
import {serialPrefix,serialNumber,serialSeries,isLegacyGenerated,isUnissuedLegacy} from '../../src/services/productSerialNumber.js';
test('plant year month SO sequence and unit number in Indian calendar',()=>{
 const p=serialPrefix('nemr001','SO/2026/00010','2026-12-01T00:00:00Z');
 assert.equal(serialNumber(p,1),'NEMR001/2026/12/00010/0001');
 assert.equal(serialNumber(p,7),'NEMR001/2026/12/00010/0007');
 assert.equal(serialPrefix('NEMR001','SO/2026/00010','2026-11-30T19:00:00Z'),p);
 assert.notEqual(serialPrefix('NEMR002','SO/2026/00010','2026-12-01'),p);
});
test('existing series remains frozen and void numbers are not reused',()=>{
 const prefix='NEMR001/2026/12/00010';
 const rows=[{numberingVersion:2,serialPrefix:prefix,orderSequence:7,number:prefix+'/0007',state:'VOID'}];
 assert.deepEqual(serialSeries(rows,()=>{throw Error('must not regenerate')}),{prefix,last:7});
 assert.throws(()=>serialSeries([{...rows[0],number:'wrong'}],()=>prefix));
});
test('custom order numbers retain distinct identities; invalid inputs fail closed',()=>{
 assert.notEqual(serialPrefix('P1','ALT/2026/00010','2026-12-01'),serialPrefix('P1','SO/2026/00010','2026-12-01'));
 assert.throws(()=>serialPrefix('','SO/2026/00010','2026-12-01'));
 assert.throws(()=>serialPrefix('P1','SO/2026/00010',null));
});
test('only generated unissued allocations can be considered for migration',()=>{
 const row={number:'PS/SO/2026/00010/6b165dd2c637dfacc3f564ce/0001',salesOrderLine:'6b165dd2c637dfacc3f564ce',ordinal:1,state:'ALLOCATED'};
 assert.ok(isLegacyGenerated(row,'SO/2026/00010'));assert.ok(isUnissuedLegacy(row,'SO/2026/00010'));
 for(const patch of [{state:'ASSIGNED'},{workOrder:'w'},{shipment:'s'},{historicalEvidence:'physical plate'},{number:'MANUAL-123'},{previousNumber:'old'}])assert.equal(isUnissuedLegacy({...row,...patch},'SO/2026/00010'),false);
});

test('plant-scoped orders have legible serials distinct from legacy and cross-plant orders',()=>{
  const prefix=so=>serialPrefix('NEMR001',so,'2026-12-01');
  const scoped=prefix('SO/NEMR001/2026/00031');
  assert.equal(serialNumber(scoped,2),'NEMR001/2026/12/P-00031/0002');
  assert.notEqual(scoped,prefix('SO/2026/00031'));
  assert.notEqual(scoped,prefix('SO/NILS002/2026/00031'));
});
