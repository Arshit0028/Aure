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

const html=await readFile(new URL('../dist/index.html',import.meta.url),'utf8');
const robots=await readFile(new URL('../dist/robots.txt',import.meta.url),'utf8');
const rules=robots.split(/\r?\n/).map(l=>l.trim()).filter(l=>l&&!l.startsWith('#'));
const allowed=['/$','/login$','/login/$','/login?','/assets/','/fonts/','/theme-init.js$','/nemr.jpg$','/favicon-32.png$','/apple-touch-icon.png$','/google0ecf06519f6b5fd1.html$','/api/auth/google/config$'];
assert.deepEqual(rules,['User-agent: *','Disallow: /',...allowed.map(x=>'Allow: '+x)],'only public login and its resources are crawlable');
assert.match(html,/<meta name="robots" content="noindex, nofollow"\s*\/>/);
console.log('Public login inspection and private indexing policy verified.');
