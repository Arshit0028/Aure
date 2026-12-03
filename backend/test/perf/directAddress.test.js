import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directAddress } from '../../src/services/directAddress.js';

/* Round 118 — the address the browser uses to reach this server without the web host's forwarding. */
test('PUBLIC_API_URL names it; only its origin is used', () => {
  assert.equal(directAddress({ PUBLIC_API_URL: 'https://api.example.com/api/', RENDER_EXTERNAL_URL: 'https://x.onrender.com' }), 'https://api.example.com');
});
test('on Render, RENDER_EXTERNAL_URL is used by itself', () => {
  assert.equal(directAddress({ RENDER_EXTERNAL_URL: 'https://erp-qhwk.onrender.com' }), 'https://erp-qhwk.onrender.com');
});
test('nothing set, DIRECT_API=off, or not a web address → none (everything stays on the forwarding host)', () => {
  assert.equal(directAddress({}), null);
  assert.equal(directAddress({ DIRECT_API: 'off', RENDER_EXTERNAL_URL: 'https://erp-qhwk.onrender.com' }), null);
  assert.equal(directAddress({ PUBLIC_API_URL: 'not a url' }), null);
  assert.equal(directAddress({ PUBLIC_API_URL: 'ftp://files.example.com' }), null);
});
