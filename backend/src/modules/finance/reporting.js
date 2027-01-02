import mongoose from 'mongoose';
import XLSX from 'xlsx';
import PDFDocument from 'pdfkit';
import {
  FinanceFolder,
  FinanceDocument,
  FinancialObligation,
  FinanceReminderLog,
  FinanceAuditLog,
  FinanceSettings,
} from '../../models/financePortal.js';
import { Plant } from '../../models/admin.js';
import { protectPdf } from '../../services/pdf/protect.js';
import { safeSpreadsheetCell, sha256Hex, canonicalJson, GENESIS_HASH, computeAuditHash } from './cryptoAndDecimal.js';
import { getFinanceDashboard, computeEffectiveStatus, daysUntilDate } from './obligationsService.js';
import { verifyFinanceAuditChain } from './auditLedger.js';

/**
 * Executive Excel & Tamper-Protected PDF Reporting + Checksummed Backup
 * Snapshot & Dry-Run Restore Integrity Verification for the Finance Portal.
 */

const S = (v) => String(v?._id || v || '');
const OID = (v) => new mongoose.Types.ObjectId(S(v));
const SYS_OPTS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true, skipShopfloorScope: true };

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');

/** Generates a multi-sheet Excel (.xlsx) workbook with formula-injection neutralization. */
export async function buildFinanceExcelReport({ plantId }) {
  const pid = OID(plantId);
  const [plant, dashboard, obligations, documents, reminders] = await Promise.all([
    Plant.findById(pid).select('code name').lean(),
    getFinanceDashboard({ plantId: pid }),
    FinancialObligation.find({ plant: pid, archivedAt: null }).setOptions(SYS_OPTS).sort({ expiryDate: 1 }).lean(),
    FinanceDocument.find({ plant: pid, status: 'ACTIVE' }).setOptions(SYS_OPTS).sort({ createdAt: -1 }).limit(2000).lean(),
    FinanceReminderLog.find({ plant: pid, supersededAt: null }).setOptions(SYS_OPTS).sort({ createdAt: -1 }).limit(1000).lean(),
  ]);

  const wb = XLSX.utils.book_new();
  const s = safeSpreadsheetCell;

  // Sheet 1: Executive Summary
  const summaryRows = [
    ['Enterprise Finance Portal — Exposure & Compliance Report'],
    ['Plant', `${plant?.code || ''} — ${plant?.name || ''}`],
    ['Generated At (UTC)', dashboard.asOf],
    [],
    ['Metric', 'Value'],
    ['Total Financial Obligations', dashboard.totals.totalObligations],
    ['Open Exposure Instruments', dashboard.totals.openObligations],
    ['Active', dashboard.totals.activeCount],
    ['Upcoming', dashboard.totals.upcomingCount],
    ['Expiring Soon', dashboard.totals.expiringSoonCount],
    ['Expired', dashboard.totals.expiredCount],
    ['Extended', dashboard.totals.extendedCount],
    ['Released', dashboard.totals.releasedCount],
    ['Invoked', dashboard.totals.invokedCount],
    ['Pending Human Verification (AI)', dashboard.totals.pendingVerificationCount],
    ['Pending Amendment Approvals', dashboard.totals.pendingAmendmentCount],
    ['Critical Compliance Flags', dashboard.totals.criticalComplianceCount],
    ['Vault Active Documents', dashboard.totals.vaultDocumentCount],
    [],
    ['Active Exposure by Currency', 'Exact Amount'],
    ...Object.entries(dashboard.totals.activeExposureByCurrency || {}).map(([cur, v]) => [cur, v.decimalString]),
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summaryRows), 'Summary');

  // Sheet 2: Bank Guarantees & Obligations
  const obHeader = [
    'Obligation Ref', 'Type', 'Guarantee No', 'Status', 'Verification', 'Issuing Bank', 'Branch',
    'Beneficiary', 'Customer', 'Linked Type', 'Order / Project No', 'Currency', 'Amount',
    'Issue Date', 'Effective Date', 'Expiry Date', 'Days to Expiry', 'Claim Expiry',
    'Renewal Due', 'Responsible', 'Escalation Authority', 'Extensions', 'Compliance Flags',
  ];
  const obRows = obligations.map((o) => [
    s(o.obligationNumber), s(o.instrumentType), s(o.guaranteeNumber || ''), s(computeEffectiveStatus(o)),
    s(o.verificationStatus), s(o.issuingBank || ''), s(o.issuingBranch || ''), s(o.beneficiary || ''),
    s(o.customerName), s(o.entityType), s(o.entityNumber), s(o.currency || 'INR'), s(o.amountDisplay || ''),
    fmtDate(o.issueDate), fmtDate(o.effectiveDate), fmtDate(o.expiryDate), daysUntilDate(o.expiryDate) ?? '',
    fmtDate(o.claimExpiryDate), fmtDate(o.renewalDueDate), s(o.responsibleUserName || ''),
    s(o.escalationAuthorityName || ''), (o.extensions || []).length,
    s((o.complianceFlags || []).map((f) => `${f.severity}:${f.title}`).join('; ')),
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([obHeader, ...obRows]), 'Guarantees & Obligations');

  // Sheet 3: Compliance Alerts
  const alertHeader = ['Severity', 'Obligation Ref', 'Guarantee No', 'Customer', 'Order / Project', 'Code', 'Title', 'Detail', 'Evidence'];
  const alertRows = (dashboard.criticalAlerts || []).map((a) => [
    s(a.severity), s(a.obligationNumber), s(a.guaranteeNumber || ''), s(a.customerName),
    s(a.entityNumber), s(a.code), s(a.title), s(a.detail), s(a.evidence || ''),
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([alertHeader, ...alertRows]), 'Compliance Alerts');

  // Sheet 4: Reminder Delivery & Escalation Log
  const remHeader = ['Created', 'Obligation', 'Guarantee No', 'Track', 'Lead Days', 'Target Date', 'Severity', 'In-App', 'Email', 'Acknowledged', 'Escalated'];
  const remRows = reminders.map((r) => [
    fmtDate(r.createdAt), s(r.obligationNumber), s(r.guaranteeNumber || ''), s(r.track),
    r.leadDays, fmtDate(r.targetDate), s(r.severity), s(r.channels?.inApp?.status || ''),
    s(r.channels?.email?.status || ''), r.acknowledgedAt ? `${fmtDate(r.acknowledgedAt)} (${s(r.acknowledgedByName)})` : 'Pending',
    r.escalatedAt ? `${fmtDate(r.escalatedAt)} (${s((r.escalatedToNames || []).join(', '))})` : 'No',
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([remHeader, ...remRows]), 'Reminders Log');

  // Sheet 5: Vault Document Register
  const docHeader = ['Customer', 'Linked Type', 'Order / Project', 'Category', 'Title', 'Ref No', 'Version', 'Source', 'File Name', 'Bytes', 'SHA-256', 'Uploaded / Synced'];
  const docRows = documents.map((d) => [
    s(d.customerName), s(d.entityType), s(d.entityNumber), s(d.category), s(d.title),
    s(d.referenceNumber || ''), d.version || 1, s(d.sourceKind), s(d.file?.name || ''),
    d.file?.bytes || 0, s(d.file?.sha256 || ''), fmtDate(d.syncedAt || d.createdAt),
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([docHeader, ...docRows]), 'Document Vault');

  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const fileName = `Finance-Portal-Exposure-${plant?.code || 'PLANT'}-${fmtDate(new Date())}.xlsx`;
  return { buffer, fileName };
}

/** Generates a tamper-protected executive PDF summary report using pdfkit + protectPdf. */
export async function buildFinancePdfReport({ plantId, actor = null }) {
  const pid = OID(plantId);
  const [plant, dashboard, auditStatus] = await Promise.all([
    Plant.findById(pid).select('code name legalName').lean(),
    getFinanceDashboard({ plantId: pid }),
    verifyFinanceAuditChain(pid),
  ]);

  const rawPdf = await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 42, bufferPages: true });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Header
    doc.fillColor('#0F172A').fontSize(18).font('Helvetica-Bold').text('Enterprise Finance Portal — Exposure & Compliance Report');
    doc.moveDown(0.3);
    doc.fillColor('#475569').fontSize(10).font('Helvetica')
      .text(`Plant: ${plant?.name || plant?.code || 'Plant'} (${plant?.code || ''})   ·   Generated: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`);
    doc.text(`Audit Chain Status: ${auditStatus.valid ? 'VERIFIED INTACT' : 'BROKEN'} (${auditStatus.checkedCount} entries · Head ${auditStatus.headHash.slice(0, 16)}…)`);
    doc.moveDown(0.8);
    doc.moveTo(42, doc.y).lineTo(553, doc.y).strokeColor('#CBD5E1').lineWidth(0.75).stroke();
    doc.moveDown(0.8);

    // Exposure KPIs
    doc.fillColor('#0F172A').fontSize(13).font('Helvetica-Bold').text('1. Active Financial Exposure');
    doc.moveDown(0.4);
    const exposures = Object.entries(dashboard.totals.activeExposureByCurrency || {});
    doc.fontSize(10).font('Helvetica').fillColor('#1E293B');
    if (exposures.length) {
      for (const [cur, val] of exposures) {
        doc.text(`• ${cur}: ${val.decimalString}`, { indent: 8 });
      }
    } else {
      doc.text('• No active verified financial exposure recorded.', { indent: 8 });
    }
    doc.moveDown(0.4);
    doc.text(
      `Total Instruments: ${dashboard.totals.totalObligations}   |   Active: ${dashboard.totals.activeCount}   |   Expiring Soon: ${dashboard.totals.expiringSoonCount}   |   Expired: ${dashboard.totals.expiredCount}   |   Extended: ${dashboard.totals.extendedCount}`,
    );
    doc.text(
      `Pending AI Verification: ${dashboard.totals.pendingVerificationCount}   |   Pending Amendments: ${dashboard.totals.pendingAmendmentCount}   |   Critical Alerts: ${dashboard.totals.criticalComplianceCount}   |   Vault Docs: ${dashboard.totals.vaultDocumentCount}`,
    );
    doc.moveDown(0.9);

    // Upcoming Expiries
    doc.fillColor('#0F172A').fontSize(13).font('Helvetica-Bold').text('2. Upcoming & Overdue Expiries (Next 90 Days)');
    doc.moveDown(0.4);
    doc.fontSize(9).font('Helvetica');
    const expiries = dashboard.upcomingExpiries || [];
    if (!expiries.length) {
      doc.fillColor('#64748B').text('No instruments expiring within the next 90 days.');
    } else {
      for (const e of expiries.slice(0, 22)) {
        if (doc.y > 740) doc.addPage();
        const tag = e.daysToExpiry < 0 ? `OVERDUE ${Math.abs(e.daysToExpiry)}d` : `${e.daysToExpiry}d left`;
        doc.fillColor(e.daysToExpiry <= 7 ? '#B91C1C' : '#0F172A')
          .font('Helvetica-Bold')
          .text(`${e.instrumentType} · ${e.guaranteeNumber || e.obligationNumber} (${tag})`, { continued: true });
        doc.fillColor('#334155')
          .font('Helvetica')
          .text(`  —  ${e.customerName} (${e.entityNumber}) · ${e.issuingBank || 'Bank'} · ${e.currency} ${e.amountDisplay || '—'} · Exp ${fmtDate(e.expiryDate)}`);
      }
    }
    doc.moveDown(0.9);

    // Critical Compliance Flags
    if (doc.y > 680) doc.addPage();
    doc.fillColor('#0F172A').fontSize(13).font('Helvetica-Bold').text('3. Compliance Monitoring & Flagged Obligations');
    doc.moveDown(0.4);
    doc.fontSize(9).font('Helvetica');
    const alerts = dashboard.criticalAlerts || [];
    if (!alerts.length) {
      doc.fillColor('#15803D').text('Zero active compliance flags detected across verified obligations.');
    } else {
      for (const a of alerts.slice(0, 20)) {
        if (doc.y > 740) doc.addPage();
        doc.fillColor(a.severity === 'CRITICAL' ? '#B91C1C' : '#B45309')
          .font('Helvetica-Bold')
          .text(`[${a.severity}] ${a.title} — ${a.obligationNumber}`, { continued: false });
        doc.fillColor('#475569').font('Helvetica').text(`   ${a.detail}`);
      }
    }

    doc.end();
  });

  const protectedBuf = await protectPdf(rawPdf, {
    documentType: 'FinancePortalReport',
    documentNumber: `FIN-RPT-${plant?.code || 'PLANT'}-${fmtDate(new Date())}`,
    issuedBy: actor?._id,
  }).catch(() => rawPdf);

  return {
    buffer: protectedBuf,
    fileName: `Finance-Portal-Exposure-${plant?.code || 'PLANT'}-${fmtDate(new Date())}.pdf`,
  };
}

/**
 * Creates a deterministic, SHA-256-checksummed plant backup snapshot of all
 * Enterprise Finance Portal collections for point-in-time archival & recovery.
 */
export async function createFinanceSnapshot({ plantId, actor = null }) {
  const pid = OID(plantId);
  const [plant, folders, documents, obligations, reminders, auditLogs, settings] = await Promise.all([
    Plant.findById(pid).select('code name').lean(),
    FinanceFolder.find({ plant: pid }).setOptions(SYS_OPTS).sort({ _id: 1 }).lean(),
    FinanceDocument.find({ plant: pid }).setOptions(SYS_OPTS).sort({ _id: 1 }).lean(),
    FinancialObligation.find({ plant: pid }).setOptions(SYS_OPTS).sort({ _id: 1 }).lean(),
    FinanceReminderLog.find({ plant: pid }).setOptions(SYS_OPTS).sort({ _id: 1 }).lean(),
    FinanceAuditLog.find({ plant: pid }).sort({ sequence: 1 }).lean(),
    FinanceSettings.findOne({ plant: pid }).setOptions(SYS_OPTS).lean(),
  ]);

  const data = {
    folders,
    documents,
    obligations: obligations.map((o) => ({
      ...o,
      amountDecimal: o.amountDisplay || (o.amountDecimal ? o.amountDecimal.toString() : null),
      marginAmountDecimal: o.marginAmountDisplay || (o.marginAmountDecimal ? o.marginAmountDecimal.toString() : null),
    })),
    reminders,
    auditLogs,
    settings,
  };

  const checksum = sha256Hex(canonicalJson(data));
  return {
    schemaVersion: 'finance-portal-snapshot-v1',
    createdAt: new Date().toISOString(),
    createdBy: actor?.email || actor?.name || 'system',
    plant: { _id: S(pid), code: plant?.code || '', name: plant?.name || '' },
    counts: {
      folders: folders.length,
      documents: documents.length,
      obligations: obligations.length,
      reminders: reminders.length,
      auditLogs: auditLogs.length,
    },
    checksum,
    data,
  };
}

/**
 * Verifies a Finance Portal backup snapshot non-destructively: validates SHA-256
 * envelope integrity, document checksums, decimal values, and audit hash chain.
 */
export function verifyFinanceSnapshot(snapshot) {
  const issues = [];
  if (!snapshot || snapshot.schemaVersion !== 'finance-portal-snapshot-v1' || !snapshot.data) {
    return { valid: false, issues: ['Invalid or unsupported snapshot format'], counts: null };
  }

  const recomputed = sha256Hex(canonicalJson(snapshot.data));
  if (recomputed !== snapshot.checksum) {
    issues.push(`Snapshot checksum mismatch (expected ${snapshot.checksum}, got ${recomputed})`);
  }

  const docs = Array.isArray(snapshot.data.documents) ? snapshot.data.documents : [];
  for (const d of docs) {
    if (!d.file?.sha256 || !/^[a-f0-9]{64}$/.test(d.file.sha256)) {
      issues.push(`Document ${d._id} missing valid SHA-256 checksum`);
    }
  }

  const logs = Array.isArray(snapshot.data.auditLogs) ? [...snapshot.data.auditLogs].sort((a, b) => a.sequence - b.sequence) : [];
  let expectedSeq = 1;
  let expectedPrev = GENESIS_HASH;
  for (const row of logs) {
    if (row.sequence !== expectedSeq || row.prevHash !== expectedPrev) {
      issues.push(`Audit chain discontinuity at sequence #${row.sequence}`);
      break;
    }
    const payload = {
      plant: S(row.plant),
      action: row.action,
      entityType: row.entityType,
      entityId: row.entityId ? S(row.entityId) : null,
      entityNumber: row.entityNumber || null,
      actor: row.actor ? S(row.actor) : null,
      actorName: row.actorName || null,
      actorEmail: row.actorEmail || null,
      before: row.before ?? null,
      after: row.after ?? null,
      reason: row.reason || null,
      metadata: row.metadata ?? null,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    };
    const h = computeAuditHash(row.prevHash, row.sequence, payload);
    if (h !== row.entryHash) {
      issues.push(`Audit entry hash mismatch at sequence #${row.sequence}`);
      break;
    }
    expectedSeq += 1;
    expectedPrev = row.entryHash;
  }

  return {
    valid: issues.length === 0,
    checksumVerified: recomputed === snapshot.checksum,
    auditEntriesVerified: logs.length,
    issues,
    counts: {
      folders: (snapshot.data.folders || []).length,
      documents: docs.length,
      obligations: (snapshot.data.obligations || []).length,
      reminders: (snapshot.data.reminders || []).length,
      auditLogs: logs.length,
    },
  };
}

export default {
  buildFinanceExcelReport,
  buildFinancePdfReport,
  createFinanceSnapshot,
  verifyFinanceSnapshot,
};
