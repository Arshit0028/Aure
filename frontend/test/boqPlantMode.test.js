import test from 'node:test';
import assert from 'node:assert/strict';
import { boqPlantMode } from '../src/lib/boqPlantMode.js';

const nemr = { _id:'first', code:'NEMR001', name:'NEMR' };
const national = { _id:'second', code:'NILS002', name:'National Industries' };
const all = {allPlants:true, plants:[nemr,national]};

test('National selection exposes Civil Work BOQ only even for an administrator', () => {
  assert.equal(boqPlantMode(all,'second'),'civil');
});
test('first plant selection retains the original panel importer', () => {
  assert.equal(boqPlantMode(all,'first'),'panel');
});
test('single-plant employees need no dropdown selection', () => {
  assert.equal(boqPlantMode({allPlants:false,plants:[national]},null),'civil');
  assert.equal(boqPlantMode({allPlants:false,plants:[nemr]},null),'panel');
});
test('ambiguous and unauthorized plant selections never expose panel import', () => {
  assert.equal(boqPlantMode(all,null),'select');
  assert.equal(boqPlantMode({...all,allPlants:false},null),'select');
  assert.equal(boqPlantMode(all,'foreign'),'select');
  assert.equal(boqPlantMode({...all,selectedIgnored:'second'},'second'),'select');
  assert.equal(boqPlantMode({allPlants:false,plants:[]},null),'select');
  assert.equal(boqPlantMode(null,null),'loading');
});
test('non-National restricted multi-plant users retain panel import', () => {
  assert.equal(boqPlantMode({allPlants:false,plants:[nemr,{_id:'third',code:'PLANT3'}]},null),'panel');
});

test('renamed workspaces retain the original panel and civil paths by selected ID', () => {
  const renamed = { allPlants:true, plants:[{_id:'one',code:'NEMR'}, {_id:'two',code:'NILS'}] };
  assert.equal(boqPlantMode(renamed,'one'), 'panel');
  assert.equal(boqPlantMode(renamed,'two'), 'civil');
  assert.equal(boqPlantMode(renamed,null), 'select');
  assert.equal(boqPlantMode({...renamed,selectedIgnored:'one'},'two'), 'select');
});
