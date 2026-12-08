import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EVENTS } from '../../src/services/notifications/events.js';
import { EmailLog } from '../../src/models/salesCrm.js';

/*
 * Round 120 — every notification that sends a mail logs it in EmailLog first. The log's entityType list once held
 * only the sales documents, PurchaseOrder and User, so a mail about an approval, a material request, an RFQ, a work
 * order or a gate pass failed validation and never went out. Keep the two in step.
 */
test('every mailing notification event names an entity type the mail log accepts', () => {
  const allowed = new Set(EmailLog.schema.path('entityType').enumValues);
  const missing = Object.entries(EVENTS)
    .filter(([, e]) => !e.inAppOnly)
    .map(([key, e]) => [key, e.entityType])
    .filter(([, type]) => !allowed.has(type));
  assert.deepEqual(missing, []);
});
