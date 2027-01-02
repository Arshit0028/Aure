import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  ROLE_TEMPLATES,
  ALL_PERMISSIONS,
  expand,
  hasPermission,
} from '../../src/utils/permissions.js';
import {
  parseDecimalToMinor,
  minorToDecimalString,
  normalizeMoney,
  sumMinorUnits,
  sealFinanceSecret,
  unsealFinanceSecret,
  computeAuditHash,
  GENESIS_HASH,
  safeSpreadsheetCell,
} from '../../src/modules/finance/cryptoAndDecimal.js';
import { classifyToFinanceCategory } from '../../src/modules/finance/syncService.js';
import { extractGuaranteeDeterministic } from '../../src/modules/finance/aiExtract.js';
import {
  computeEffectiveStatus,
  evaluateObligationCompliance,
} from '../../src/modules/finance/obligationsService.js';
import {
  matchReminderBand,
  buildReminderDedupeKey,
} from '../../src/modules/finance/reminderEngine.js';
import { verifyFinanceSnapshot } from '../../src/modules/finance/reporting.js';
import {
  FinanceFolder,
  FinanceDocument,
  FinancialObligation,
  FinanceAuditLog,
} from '../../src/models/financePortal.js';

test('Finance Portal RBAC is strictly independent of Accounts with Maker-Checker separation', () => {
  assert.ok(ALL_PERMISSIONS.includes('finance.read'));
  assert.ok(ALL_PERMISSIONS.includes('finance.create'));
  assert.ok(ALL_PERMISSIONS.includes('finance.approve'));
  assert.ok(ALL_PERMISSIONS.includes('finance.export'));

  // Accounts roles NEVER automatically receive Finance Portal access
  for (const role of ['ACCOUNTS', 'ACCOUNTS_MANAGER', 'PROJECT_ACCOUNTS', 'SALES', 'PURCHASE', 'PRODUCTION_MANAGER']) {
    assert.equal(hasPermission(ROLE_TEMPLATES[role], 'finance.read'), false, `${role} must not have finance.read`);
    assert.equal(hasPermission(ROLE_TEMPLATES[role], 'finance.approve'), false, `${role} must not have finance.approve`);
  }

  // Admin has full access; Finance Portal roles enforce Maker-Checker split
  assert.equal(hasPermission(ROLE_TEMPLATES.ADMIN, 'finance.read'), true);
  assert.equal(hasPermission(ROLE_TEMPLATES.ADMIN, 'finance.approve'), true);

  assert.equal(hasPermission(ROLE_TEMPLATES.FINANCE_VIEWER, 'finance.read'), true);
  assert.equal(hasPermission(ROLE_TEMPLATES.FINANCE_VIEWER, 'finance.create'), false);

  const officer = expand(ROLE_TEMPLATES.FINANCE_OFFICER);
  assert.equal(officer.has('finance.create'), true);
  assert.equal(officer.has('finance.approve'), false, 'FINANCE_OFFICER (maker) must not self-approve');
  assert.equal(officer.has('accounts.read'), false, 'Finance Portal roles stay independent of Accounts');

  const manager = expand(ROLE_TEMPLATES.FINANCE_MANAGER);
  assert.equal(manager.has('finance.approve'), true);
  assert.equal(manager.has('finance.create'), false, 'FINANCE_MANAGER (checker) stays separated from create');
});

test('Decimal arithmetic prevents floating-point drift across currencies', () => {
  const a = parseDecimalToMinor('0.10', 2);
  const b = parseDecimalToMinor('0.20', 2);
  assert.equal(minorToDecimalString(a + b, 2), '0.30');

  const sumInr = sumMinorUnits([
    parseDecimalToMinor('25000000.55', 2),
    parseDecimalToMinor('14999999.45', 2),
    parseDecimalToMinor('0.01', 2),
  ], 'INR');
  assert.equal(sumInr.decimalString, '40000000.01');

  const jpy = normalizeMoney('150000', 'JPY');
  assert.equal(jpy.decimalString, '150000');
  const kwd = normalizeMoney('1250.375', 'KWD');
  assert.equal(kwd.decimalString, '1250.375');
  assert.throws(() => parseDecimalToMinor('not-a-number', 2));
});

test('AES-256-GCM at-rest encryption round-trips cleanly and rejects tampered ciphertext', () => {
  const secret = 'SBI Margin FDR #998123 · Branch Contact RM 9876543210';
  const sealed = sealFinanceSecret(secret);
  assert.ok(sealed.startsWith('fv1.'));
  assert.notEqual(sealed, secret);
  assert.equal(unsealFinanceSecret(sealed), secret);

  // Tamper with auth tag
  const parts = sealed.split('.');
  parts[2] = parts[2].slice(0, -2) + (parts[2].endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => unsealFinanceSecret(parts.join('.')));
});

test('Document auto-classifier routes Sales Order & Project uploads into the exact 7 finance folders', () => {
  assert.equal(classifyToFinanceCategory({ docType: 'ABG', title: 'SBI Advance Bank Guarantee' }).category, 'BANK_GUARANTEES');
  assert.equal(classifyToFinanceCategory({ kind: 'BG', fileName: 'PBG_10pct.pdf' }).category, 'BANK_GUARANTEES');
  assert.equal(classifyToFinanceCategory({ docType: 'CUSTOMER_PO', title: 'PO-4500' }).category, 'PURCHASE_ORDERS_CONTRACTS');
  assert.equal(classifyToFinanceCategory({ kind: 'AGREEMENT', title: 'Signed Contract' }).category, 'PURCHASE_ORDERS_CONTRACTS');
  assert.equal(classifyToFinanceCategory({ kind: 'PAYMENT_EVIDENCE', title: 'UTR Receipt' }).category, 'INVOICES_PAYMENTS');
  assert.equal(classifyToFinanceCategory({ docType: 'INSURANCE', title: 'Marine Policy' }).category, 'INSURANCE_SECURITIES');
  assert.equal(classifyToFinanceCategory({ docType: 'FINANCIAL_APPROVAL', title: 'Board Sanction' }).category, 'FINANCIAL_APPROVALS');
  assert.equal(classifyToFinanceCategory({ docType: 'CORRESPONDENCE', title: 'Client Notice' }).category, 'CORRESPONDENCE');
  assert.equal(classifyToFinanceCategory({ docType: 'DRAWING', title: 'GA Drawing Rev 1' }).category, 'OTHER_DOCUMENTS');
});

test('AI deterministic BG extractor never assumes missing fields and mandates human verification', () => {
  const sampleText = `
    PERFORMANCE BANK GUARANTEE
    Bank Guarantee No: SBI/2027/PBG-00421
    Issuing Bank: State Bank of India
    IFSC Code: SBIN0001234
    Beneficiary: Himachal Pradesh State Electricity Board Ltd
    Guarantee Amount: INR 45,50,000.00
    Date of Issue: 15/01/2027
    Date of Expiry: 14/01/2029
  `;
  const res = extractGuaranteeDeterministic(sampleText);
  assert.equal(res.requiresHumanVerification, true);
  assert.equal(res.fields.instrumentType, 'PBG');
  assert.equal(res.fields.guaranteeNumber, 'SBI/2027/PBG-00421');
  assert.equal(res.fields.issuingBank, 'State Bank of India');
  assert.equal(res.fields.issuingBankIfsc, 'SBIN0001234');
  assert.equal(res.fields.amount, '4550000.00');
  assert.equal(res.fields.currency, 'INR');
  assert.equal(res.fields.issueDate, '2027-01-15');
  assert.equal(res.fields.expiryDate, '2029-01-14');
  // Absent fields are explicitly null — never silently invented
  assert.equal(res.fields.claimExpiryDate, null);
  assert.equal(res.fields.renewalDueDate, null);

  // Sparse document flags missing required fields explicitly
  const sparse = extractGuaranteeDeterministic('Scan with only Bank Guarantee header');
  assert.ok(sparse.missingFields.includes('guaranteeNumber'));
  assert.ok(sparse.missingFields.includes('amount'));
  assert.ok(sparse.missingFields.includes('expiryDate'));
  assert.equal(sparse.fields.amount, null);
});

test('Obligation status & compliance engine avoids false alerts on unverified drafts and released guarantees', () => {
  const now = new Date('2027-06-15T06:00:00Z');

  // Verified expired BG without release -> CRITICAL compliance flag
  const expiredVerified = {
    obligationNumber: 'FIN/OB/2027/00001',
    status: 'ACTIVE',
    verificationStatus: 'VERIFIED',
    isAuthoritative: true,
    expiryDate: new Date('2027-06-01T00:00:00Z'),
    claimExpiryDate: new Date('2027-06-25T00:00:00Z'),
    originalDocument: new mongoose.Types.ObjectId(),
  };
  assert.equal(computeEffectiveStatus(expiredVerified, now), 'EXPIRED');
  const flags = evaluateObligationCompliance(expiredVerified, now);
  assert.ok(flags.some((f) => f.code === 'EXPIRED_WITHOUT_RELEASE_OR_EXTENSION' && f.severity === 'CRITICAL'));
  assert.ok(flags.some((f) => f.code === 'CLAIM_WINDOW_CRITICAL'));

  // Released BG -> ZERO false compliance flags
  assert.deepEqual(evaluateObligationCompliance({ ...expiredVerified, status: 'RELEASED' }, now), []);

  // Fresh unverified AI draft -> NEVER emits false expired/contract violation alerts
  const aiDraft = {
    ...expiredVerified,
    verificationStatus: 'UNVERIFIED_AI_DRAFT',
    isAuthoritative: false,
    createdAt: now,
  };
  assert.deepEqual(evaluateObligationCompliance(aiDraft, now), []);
});

test('Reminder lead-day schedule covers 90/60/30/15/7/3/1 + overdue and recalculates cleanly by scheduleVersion', () => {
  assert.equal(matchReminderBand(95)?.bandDays, undefined);
  assert.equal(matchReminderBand(90).bandDays, 90);
  assert.equal(matchReminderBand(58).bandDays, 60);
  assert.equal(matchReminderBand(29).bandDays, 30);
  assert.equal(matchReminderBand(14).bandDays, 15);
  assert.equal(matchReminderBand(7).bandDays, 7);
  assert.equal(matchReminderBand(3).bandDays, 3);
  assert.equal(matchReminderBand(1).bandDays, 1);
  assert.equal(matchReminderBand(0).bandDays, 0);
  assert.equal(matchReminderBand(-4).bandDays, -1);

  const v1 = buildReminderDedupeKey('507f1f77bcf86cd799439011', 1, 'EXPIRY', 30);
  const v2 = buildReminderDedupeKey('507f1f77bcf86cd799439011', 2, 'EXPIRY', 30);
  assert.notEqual(v1, v2, 'Approved extension bumps scheduleVersion to recalculate fresh reminders');
});

test('Backup snapshot verifier validates intact snapshots and detects tampering in data or audit chain', () => {
  const plantId = new mongoose.Types.ObjectId().toString();
  const createdAt = '2027-01-01T10:00:00.000Z';
  const payload = {
    plant: plantId,
    action: 'CREATE',
    entityType: 'FinancialObligation',
    entityId: null,
    entityNumber: 'FIN/OB/2027/00001',
    actor: null,
    actorName: 'Admin',
    actorEmail: 'admin@nemrgroup.com',
    before: null,
    after: { amountDisplay: '500000.00' },
    reason: 'Initial BG',
    metadata: null,
    createdAt,
  };
  const entryHash = computeAuditHash(GENESIS_HASH, 1, payload);
  const data = {
    folders: [],
    documents: [{ _id: '1', file: { sha256: 'a'.repeat(64) } }],
    obligations: [{ _id: '2', amountDecimal: '500000.00' }],
    reminders: [],
    auditLogs: [{ sequence: 1, prevHash: GENESIS_HASH, entryHash, ...payload }],
    settings: null,
  };
  const snapshot = {
    schemaVersion: 'finance-portal-snapshot-v1',
    checksum: computeAuditHash('', 0, {}).length === 64 ? '' : '',
    data,
  };
  // Compute real snapshot checksum via canonicalJson + sha256Hex
  return import('../../src/modules/finance/cryptoAndDecimal.js').then(({ sha256Hex, canonicalJson }) => {
    snapshot.checksum = sha256Hex(canonicalJson(data));
    const ok = verifyFinanceSnapshot(snapshot);
    assert.equal(ok.valid, true);
    assert.equal(ok.auditEntriesVerified, 1);

    // Tamper obligation amount
    const tampered = structuredClone(snapshot);
    tampered.data.obligations[0].amountDecimal = '999999.00';
    const bad1 = verifyFinanceSnapshot(tampered);
    assert.equal(bad1.valid, false);
    assert.equal(bad1.checksumVerified, false);

    // Tamper audit entry and recompute outer checksum — hash chain still catches it!
    const tamperedAudit = structuredClone(snapshot);
    tamperedAudit.data.auditLogs[0].reason = 'Altered history';
    tamperedAudit.checksum = sha256Hex(canonicalJson(tamperedAudit.data));
    const bad2 = verifyFinanceSnapshot(tamperedAudit);
    assert.equal(bad2.valid, false);
    assert.ok(bad2.issues.some((i) => /hash mismatch/i.test(i)));
  });
});

test('Routine hard deletion is blocked by Finance Mongoose schema guards and spreadsheet formula injection is neutralized', async () => {
  for (const Model of [FinanceFolder, FinanceDocument, FinancialObligation, FinanceAuditLog]) {
    await assert.rejects(
      () => Model.deleteOne({ _id: new mongoose.Types.ObjectId() }),
      (e) => ['FINANCE_DELETE_FORBIDDEN', 'FINANCE_AUDIT_IMMUTABLE'].includes(e.code),
    );
  }
  assert.equal(safeSpreadsheetCell('=SUM(A1:A5)'), "'=SUM(A1:A5)");
  assert.equal(safeSpreadsheetCell('+cmd|calc'), "'+cmd|calc");
  assert.equal(safeSpreadsheetCell('SBI Bank'), 'SBI Bank');
});

test('SalesOrder BusinessDocuments exposes ABG/PBG/Bank Guarantee & Finance doc types mapped to Finance Portal folders', async () => {
  const { ENTITIES } = await import('../../src/services/documents/businessDocuments.js');
  const { DOC_TYPES } = await import('../../src/models/businessDocument.js');
  const soTypes = ENTITIES.SalesOrder.docTypes;
  for (const key of ['ABG', 'PBG', 'BANK_GUARANTEE', 'CONTRACT_AGREEMENT', 'INVOICE_COPY', 'PAYMENT_PROOF', 'INSURANCE', 'FINANCIAL_APPROVAL']) {
    assert.ok(soTypes.includes(key), `SalesOrder docTypes should include ${key}`);
    assert.ok(DOC_TYPES[key], `DOC_TYPES should define label for ${key}`);
  }
  assert.equal(classifyToFinanceCategory({ docType: 'ABG' }).category, 'BANK_GUARANTEES');
  assert.equal(classifyToFinanceCategory({ docType: 'PBG' }).category, 'BANK_GUARANTEES');
  assert.equal(classifyToFinanceCategory({ docType: 'BANK_GUARANTEE' }).category, 'BANK_GUARANTEES');
  assert.equal(classifyToFinanceCategory({ docType: 'PAYMENT_PROOF' }).category, 'INVOICES_PAYMENTS');
  assert.equal(classifyToFinanceCategory({ docType: 'INSURANCE' }).category, 'INSURANCE_SECURITIES');
  assert.equal(classifyToFinanceCategory({ docType: 'FINANCIAL_APPROVAL' }).category, 'FINANCIAL_APPROVALS');
});

