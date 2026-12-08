import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Round 121 — notifications are bell and push only. The ERP has no company mailbox: a mail leaves only when a person
 * presses Send, from their own Gmail (services/google/gmail.js). Nothing on the notification path may hand anything
 * to a mail sender, so an event added later (main's OrderInquiry.statusChanged, say) can never mail on its own.
 *
 * This replaces round 120's check that every mailing notification named a document type the mail log accepts:
 * since round 121 no notification mails, so that list no longer applies to them.
 */
const services = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/services');
const files = [
  'notificationCentre.js', 'notificationStore.js', 'salesNotifications.js', 'push/fcm.js',
  ...fs.readdirSync(path.join(services, 'notifications')).filter((f) => f.endsWith('.js')).map((f) => `notifications/${f}`),
];
const MAIL = /(from\s+|import\(\s*)['"][^'"]*(salesEmail|\/mail\/|google\/gmail|nodemailer)[^'"]*['"]/;

test('notifications send no mail: nothing on the notification path imports a mail sender', () => {
  assert.ok(files.length >= 8, `expected the notification files, found ${files.length}`);
  const offenders = files.filter((f) => MAIL.test(fs.readFileSync(path.join(services, f), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('the check itself sees a mail import (it would fail if one were added)', () => {
  for (const line of [
    "import { sendDocumentEmail } from './salesEmail.js';",
    "import { sendMail } from '../mail/mailCentre.js';",
    "const { gmailTransport } = await import('../google/gmail.js');",
    "import nodemailer from 'nodemailer';",
  ]) assert.ok(MAIL.test(line), line);
  assert.ok(!MAIL.test("import { writeNotifications } from './notificationStore.js';"));
});
