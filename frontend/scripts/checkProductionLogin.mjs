import {readdir,readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const root=new URL('../dist/assets/',import.meta.url);
const names=(await readdir(root)).filter(n=>n.endsWith('.js'));
assert.ok(names.length,'production JS assets must exist');
for(const name of names){
 const js=await readFile(new URL(name,root),'utf8');
 for(const marker of ['VITE_SHOW_DEMO_LOGINS','DEMO ACCOUNTS','Seed password:','Admin@12345']){
  assert.ok(!js.includes(marker),'Production bundle contains a legacy demo-login marker: '+name);
 }
}
console.log('Production login bundle check passed: no legacy demo credentials or override.');
