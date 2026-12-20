import test from 'node:test';
import assert from 'node:assert/strict';
import { issuedBeforePasswordChange } from '../../src/middleware/auth.js';
import { listUsers } from '../../src/services/hrAccess.js';

test('deactivation invalidates old access even if the account is reactivated', () => {
  const user = { sessionsRevokedAt: new Date(10000) };
  assert.equal(issuedBeforePasswordChange({ iat: 10 }, user), true);
  assert.equal(issuedBeforePasswordChange({ iat: 11 }, user), false);
  assert.equal(issuedBeforePasswordChange({ iat: 10 }, {}), false);
});
test('exit status cannot be requested through a directory-only login', async () => {
  await assert.rejects(listUsers({ status: 'EXIT_REVIEW', lifecycle: true }), { status: 403 });
});
