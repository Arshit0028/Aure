import test from 'node:test';
import assert from 'node:assert/strict';
import {netIssuedMovements} from '../../src/services/woIssueValuation.js';
const refs=[{_id:'a',referenceType:'MaterialIssue',workOrder:'wo1'},{_id:'b',referenceType:'StoreRequisition',workOrder:'wo1'},{_id:'c',referenceType:'MaterialIssue',workOrder:'wo2'}];
const row=(id,ref,type,qty,rate,direction='OUT')=>({_id:id,referenceId:ref,referenceType:type,item:'copper',quantity:qty,unitCost:rate,value:qty*rate,direction});
test('actual cost is exact WO issues less returns, across both document types',()=>{
 const a=row('1','a','MaterialIssue',6,500),b=row('2','b','StoreRequisition',4,650),ret=row('3','a','MaterialIssue',1,500,'IN'),other=row('4','c','MaterialIssue',4,900),bad=row('5','a','StoreRequisition',100,1);
 const v=netIssuedMovements(['wo1','wo2'],refs,[a,b,ret,other,b,bad]);
 assert.equal(v.get('wo1').get('copper').qty,9);assert.equal(v.get('wo1').get('copper').value,5100);assert.equal(v.get('wo2').get('copper').value,3600);assert.equal(v.get('wo1').get('copper').movements.length,3);
});
test('posted ledger value is authoritative over rounded rates',()=>{const e={...row('1','a','MaterialIssue',3,10.3333),value:30.99};assert.equal(netIssuedMovements(['wo1'],refs,[e]).get('wo1').get('copper').value,30.99);});
test('invalid ledger values require reconciliation',()=>assert.throws(()=>netIssuedMovements(['wo1'],refs,[{...row('1','a','MaterialIssue',1,2),value:-5}])));
