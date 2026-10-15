import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { installWebApp } from '../../src/web/serveWebApp.js';

const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/* A built web app as Vite writes it: index.html with one inline script, hashed assets. */
function fakeBuild() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webdist-'));
  made.push(dir);
  const inline = 'document.documentElement.dataset.theme="light";';
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html><head><script>${inline}</script><script type="module" src="/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>`);
  fs.writeFileSync(path.join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
  return { dir, hash: crypto.createHash('sha256').update(inline).digest('base64') };
}

async function serve(dir) {
  const app = express();
  app.get('/api/ping', (req, res) => res.json({ ok: true }));
  installWebApp(app, dir);
  app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

test('without WEB_DIST_DIR nothing is served and the API is untouched', async () => {
  assert.equal(installWebApp(express(), ''), null);
  assert.equal(installWebApp(express(), path.join(os.tmpdir(), 'no-such-build')), null);
});

test('screens get index.html with a hash-only script policy, never cached', async () => {
  const { dir, hash } = fakeBuild();
  const { base, close } = await serve(dir);
  try {
    for (const p of ['/', '/production/work-orders/123', '/index.html']) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), /text\/html/);
      assert.equal(r.headers.get('cache-control'), 'no-cache', p);
      const csp = r.headers.get('content-security-policy');
      assert.ok(csp.includes(`'sha256-${hash}'`), `${p}: inline script allowed by hash`);
      assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), `${p}: no unsafe-inline scripts`);
      assert.match(csp, /frame-ancestors 'self'/);
    }
  } finally { await close(); }
});

test('hashed assets are cached for a year; a missing one is a 404, not the page', async () => {
  const { dir } = fakeBuild();
  const { base, close } = await serve(dir);
  try {
    const ok = await fetch(`${base}/assets/index-abc123.js`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('cache-control'), /max-age=31536000.*immutable/);
    const gone = await fetch(`${base}/assets/old-release-999.js`);
    assert.equal(gone.status, 404);
    assert.doesNotMatch(gone.headers.get('content-type') || '', /html/);
  } finally { await close(); }
});

test('/api, /files, /socket.io and /health never fall back to the page', async () => {
  const { dir } = fakeBuild();
  const { base, close } = await serve(dir);
  try {
    assert.deepEqual(await (await fetch(`${base}/api/ping`)).json(), { ok: true });
    for (const p of ['/api/nope', '/files/local/x.pdf', '/socket.io/?EIO=4', '/health']) {
      const r = await fetch(base + p);
      assert.equal(r.status, 404, p);
      assert.doesNotMatch(r.headers.get('content-type') || '', /html/, p);
    }
  } finally { await close(); }
});
