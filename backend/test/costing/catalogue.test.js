import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogueFilter, pageOffset} from '../../src/modules/costing/catalogue.js';

test('catalogue is plant scoped, published, and searches literal punctuation without expanding user regexes',()=>{
  const filter=catalogueFilter('test',{q:'ABC.1-**',make:'A',category:'MCB'});
  assert.deepEqual([filter.active,filter.status,filter.plant,filter.make,filter.category],[true,'published','test','A','MCB']);
  assert.ok(filter.$or.find(e=>e.code).code.test('ABC1**'));
  assert.ok(!filter.$or.find(e=>e.display).display.test('ABCx1-'));
  assert.equal(catalogueFilter('test',{}).$or,undefined);
  for(const offset of ['no',-1,1.4,1000001])assert.throws(()=>pageOffset({offset}));
});
test('numeric and printed variants match with exact units',()=>{
  const filter=catalogueFilter('test',{rating:'630 A',poles:'3',kA:'7.5'});
  assert.ok(filter['attributes.rating'].$in.includes(630));
  assert.ok(filter['attributes.poles'].$in[1].test('3P'));
  assert.ok(!filter['attributes.poles'].$in[1].test('13P'));
  assert.ok(filter['attributes.kA'].$in[1].test('7.5 kA'));
  assert.ok(!filter['attributes.kA'].$in[1].test('705 kA'));
});
