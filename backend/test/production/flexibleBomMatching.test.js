import test from 'node:test';
import assert from 'node:assert/strict';
import { materialNameKey, stockUnitKey, exactMaterialCandidates } from '../../src/services/bomIngest.js';

test('engineering descriptions match formatting differences without removing dimensions',()=>{
  assert.equal(materialNameKey('GI BOLT 3/8 X 6 INCH'),materialNameKey('GI bolt 3/8" x 6"'));
  assert.equal(materialNameKey('BI METALLIC CONNECTOR HV M12'),materialNameKey('BIMETALLIC CONNECTOR HV M-12'));
  assert.notEqual(materialNameKey('washer 1/2'),materialNameKey('washer 12'));
  assert.notEqual(materialNameKey('wire 1.2'),materialNameKey('wire 12'));
  assert.notEqual(materialNameKey('bolt 3/8 x 6'),materialNameKey('bolt 3/8 x 5'));
});
test('same material description resolves by explicit stock unit but no incompatible units are invented',()=>{
  const items=[{sku:'T-0064',name:'GI washer 1/2"',uom:{code:'KG'}},{sku:'TN-0007',name:'GI washer 1/2"',uom:{code:'NOS'}}];
  assert.equal(exactMaterialCandidates(items,'GI WASHER 1/2','KGS')[0].sku,'T-0064');
  assert.equal(exactMaterialCandidates(items,'GI WASHER 1/2','NOS')[0].sku,'TN-0007');
  assert.equal(exactMaterialCandidates(items,'GI WASHER 1/2','').length,2);
  assert.equal(stockUnitKey('litres'),'LTR');
  assert.notEqual(stockUnitKey('G'),stockUnitKey('KG'));
});
