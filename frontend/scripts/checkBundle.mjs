import { readFile, readdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../dist/', import.meta.url));
const html = await readFile(resolve(dist, 'index.html'), 'utf8');
const entries = new Set();
for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
  if (!/^<script\b/i.test(tag) && !/\brel=["']modulepreload["']/i.test(tag)) continue;
  const url = tag.match(/\b(?:src|href)=["']([^"']+)["']/i)?.[1];
  if (url && /^(?:\.\/|\/)?assets\/.*\.js(?:\?|$)/.test(url)) entries.add(new URL(url, 'https://build.invalid').pathname.slice(1));
}
if (!entries.size) throw Error('No Vite JavaScript entries found in index.html');
let gzip = 0;
for (const name of entries) {
  const bytes = gzipSync(await readFile(resolve(dist, name))).length;
  gzip += bytes;
  console.log(name, bytes, 'gzip bytes');
}
const count = (await readdir(resolve(dist, 'assets'))).filter(name => name.endsWith('.js')).length;
const budget = 190 * 1024;
console.log('Initial JS', gzip, 'of', budget, 'gzip bytes across', entries.size, 'initial chunks and', count, 'total JS chunks');
if (gzip > budget) throw Error(`Initial JavaScript exceeds ${budget / 1024} KiB gzip`);
