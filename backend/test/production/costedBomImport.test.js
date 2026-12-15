import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { parseWorkbook } from '../../src/services/bomIngest.js';
import { parseTemplate } from '../../src/services/bomExcel.js';
import { attachedBomRates, priceMaterial } from '../../src/services/woCosting.js';

function xlsx(rows, name='Sheet2') {
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(rows),name);
  return XLSX.write(wb,{type:'buffer',bookType:'xlsx'});
}

test('costed transformer layout preserves rate, unnumbered materials, missing quantities; excludes zero and trailing reference list', () => {
  const p=parseWorkbook(xlsx([
    ['Product code','DT-0400-11KV-CU-OIL'],
    ['SR.No.','Item Name','Description','Qty','UNIT','Production Std Cost','Total Production Std Cost','Price List','Unit Price','Total','Item code'],
    ['Core Assembly Material'],
    [1,'CORE','CRGO',10,'KGS',180,1800,'',200,2000,'RM-CORE'],
    [2,'Tap changer','OLTC',0,'NOS',0,0],
    ['', '', 'EPOXY THINNER',1,'LTR',160,160],
    [3,'','EPOXY','','LTR',160,0],
    [null,null,null,null,'(RMC)','=',1960],
    [null,null,null,null,'LABOUR','=',10000],
    [69,'CON00000859','Red oxide primer',5,'LTR',250,1250]
  ]));
  assert.equal(p.costedSource,true);
  assert.equal(p.productSku,'DT-0400-11KV-CU-OIL');
  assert.equal(p.rows.length,3);
  assert.equal(p.skipped.length,1);
  assert.equal(p.rows[0]['Production Std Cost'],180);
  assert.equal(p.rows[0].UOM,'KG');
  assert.equal(p.rows[0]['Item code'],'RM-CORE');
  assert.equal(p.rows[1].Description,'EPOXY THINNER');
  assert.equal(p.rows[2].Qty,'');
});

test('costed layout marks inconsistent amount and missing price instead of silently guessing', () => {
  const p=parseWorkbook(xlsx([
    ['Item Name','Description','Qty','UNIT','Production Std Cost','Total Production Std Cost'],
    ['Core','CRGO',2,'KGS',180,300],
    ['Oil','Transformer oil',1,'LTR',0,0],
  ]));
  assert.equal(p.rows[0].__invalidAmount,true);
  assert.equal(p.rows[1].__invalidRate,true);
});

test('AURE template keeps held rows without SKU and rejects invalid rates during resolution', () => {
  const p=parseTemplate(xlsx([
    ['AURE BOM','v1'],['Kind','STANDARD'],['Product code','DT-TEST'],['Makes quantity',1],
    ['Item code','Item name (for reading)','Qty per unit','UOM','Rate (₹)'],
    ['RM-01','Copper',2,'KG',1450],['','Unmapped material',1,'NOS',50],['RM-02','Invalid rate',1,'NOS','x50']
  ],'BOM'));
  assert.equal(p.lines.length,3);
  assert.equal(p.lines[1].sku,'');
  assert.equal(p.lines[2].invalidRate,true);
});

test('attached approved BOM estimate is revision-specific and never replaces issued batch costs', () => {
  const bom={_id:'b',version:2,status:'APPROVED',components:[{item:'i',rate:1450}]};
  const rates=attachedBomRates({bom:'b',bomVersion:2},bom);
  assert.equal(rates.get('i'),1450);
  assert.equal(attachedBomRates({bom:'b',bomVersion:1},bom).size,0);
  assert.equal(attachedBomRates({bom:'b',bomVersion:2},{...bom,status:'DRAFT'}).size,0);
  const p=priceMaterial({required:10,issued:{qty:4,value:4800},toBuy:{rate:rates.get('i'),source:'Attached BOM standard rate (estimate)'}});
  assert.equal(p.value,13500);
  assert.equal(p.parts[0].value,4800);
  assert.equal(p.parts[1].value,8700);
});
