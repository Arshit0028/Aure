import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {MODES} from '../src/tenancy/plantScope.js';
test('global number claims do not require a working plant; operational Work Orders remain plant scoped',()=>{
 const R=mongoose.models.NumberReservation||mongoose.model('NumberReservation',new mongoose.Schema({documentType:String,number:String}));
 assert.equal(MODES.get('NumberReservation'),'shared');
 assert.equal(R.schema.path('plant'),undefined);
 const W=mongoose.models.WorkOrder||mongoose.model('WorkOrder',new mongoose.Schema({number:String}));
 assert.ok(['plant','added'].includes(MODES.get('WorkOrder')));
 assert.ok(W.schema.path('plant'));
});
