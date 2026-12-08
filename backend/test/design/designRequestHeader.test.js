import test from 'node:test';
import assert from 'node:assert/strict';
import {cleanTechnicalHeader,missingDesignHeader,TECH_FIELDS} from '../../src/services/designRequestHeader.js';
test('all mandatory technical fields are checked, even on non-transformer enquiries',()=>{const i={customer:'c',number:'INQ/1',requiredBy:'2026-12-08',technicalHeader:cleanTechnicalHeader(Object.fromEntries(TECH_FIELDS.map(([k])=>[k,'specified'])))};assert.deepEqual(missingDesignHeader(i),[]);for(const [key,label] of TECH_FIELDS)assert.ok(missingDesignHeader({...i,technicalHeader:{...i.technicalHeader,[key]:' '}}).includes(label));assert.ok(missingDesignHeader({...i,requiredBy:'invalid'}).length);});
