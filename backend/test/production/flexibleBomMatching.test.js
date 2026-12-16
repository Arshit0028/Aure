import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { materialNameKey, stockUnitKey, exactMaterialCandidates, inspectBomLayout, parseWorkbook } from '../../src/services/bomIngest.js';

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

test('custom Excel layout maps selected columns and material range without mandatory headers',()=>{
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([
    ['Company heading'],['Unfamiliar A','Unfamiliar B','Unfamiliar C','Unfamiliar D'],
    ['T-0064',2,'KG',110],['T-0064',3,'KG',110],['Grand total',5,'',550]
  ]),'Custom');
  const file=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});
  const layout=inspectBomLayout(file,'Custom');
  assert.equal(layout.lastRow,5);
  assert.deepEqual(layout.columns,['A','B','C','D']);
  const p=parseWorkbook(file,{sheet:'Custom',mapping:{startRow:3,endRow:4,columns:{sku:'A',quantity:'B',uom:'C',rate:'D'}}});
  assert.equal(p.rows.length,2);
  assert.equal(p.rows[0].__row,3);
  assert.equal(p.rows[1].__raw.B,3);
  assert.throws(()=>parseWorkbook(file,{sheet:'Custom',mapping:{startRow:3,endRow:4,columns:{sku:'A',quantity:'A'}}}),/distinct/);
});

test('suggested mapping preserves family and specification and stops before cost summary',()=>{
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([
    ['Transformer 800 KVA'],['SR.No.','Item Name','Description','Qty','UNIT','Production Std Cost','Total Production Std Cost'],
    [1,'MS Channel','Size 150 x 75',80,'KG',85,6800],
    [null,null,null,null,'RMC','=',6800],[null,null,null,null,'LABOUR','=',1000]
  ]),'Sheet2');
  const file=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});
  const result=inspectBomLayout(file,'Sheet2').suggested;
  assert.equal(result.startRow,3);
  assert.equal(result.endRow,3);
  assert.equal(result.columns.name,'B');
  assert.equal(result.columns.name2,'C');
  assert.equal(result.columns.rate,'F');
  assert.equal(result.columns.quantity,'D');
});
