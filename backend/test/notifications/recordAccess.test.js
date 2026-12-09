import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recordMatchesScope} from '../../src/services/notifications/recordAccess.js';
test('individual notification scope uses current owner, legacy author, shared records and team',()=>{
 assert.equal(recordMatchesScope({owner:'b',createdBy:'a'},'a'),false);
 assert.equal(recordMatchesScope({owner:null,createdBy:'a'},'a'),true);
 assert.equal(recordMatchesScope({owner:'b',sharedWith:['a']},'a'),true);
 assert.equal(recordMatchesScope({owner:'b'},'a',['b']),true);
 assert.equal(recordMatchesScope({owner:'c'},'a',['b']),false);
 assert.equal(recordMatchesScope(null,'a'),false);
});
