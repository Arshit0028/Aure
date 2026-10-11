import mongoose from 'mongoose';
import { CompanyProfile, TermsTemplate } from '../models/salesCrm.js';
import { SALES_ROLE_PRESETS } from '../config/salesPermissions.js';
import { registerNumberSeries, registerPermissions } from '../salesV2.install.js';
import { pickField, safeUpsert, sanitize, describeSchema } from './schemaSafe.js';

/**
 * Seeds everything the sales v2 module needs to be usable on first boot: the letterhead
 * profile, terms templates, number series, permission catalogue, the seven roles and the
 * configurable approval policies.
 *
 * Safe to re-run. Existing records are left alone rather than overwritten, because a live
 * deployment will have edited the company profile and the terms by hand.
 */

async function seedCompanyProfile() {
  const existing = await CompanyProfile.findOne({});
  if (existing) return { profile: existing, created: false };

  /*
   * Field names here follow models/salesCrm.js exactly. The PDF renderer reads legalName,
   * tradeName, address.*, signatoryName and pdfAccentColor directly off this document, so a
   * mismatch shows up as a blank letterhead rather than an error.
   */
  const profile = await CompanyProfile.create({
    key: 'DEFAULT',
    legalName: process.env.COMPANY_NAME || 'Acme Precision Engineering Private Limited',
    tradeName: process.env.COMPANY_TRADE_NAME || 'Acme Precision',
    tagline: 'Precision components, delivered on time',
    logoUrl: process.env.COMPANY_LOGO_URL || '',
    address: {
      line1: 'Plot 14, MIDC Industrial Area',
      line2: 'Bhosari',
      city: 'Pune',
      state: 'Maharashtra',
      stateCode: process.env.COMPANY_STATE_CODE || '27',
      pincode: '411019',
      country: 'India'
    },
    gstin: process.env.COMPANY_GSTIN || '27AACCA1234A1Z5',
    pan: 'AACCA1234A',
    cin: 'U29299PN2010PTC012345',
    phone: '+91 20 4000 1234',
    email: process.env.SMTP_FROM || 'sales@acme-precision.example',
    website: 'https://acme-precision.example',
    signatoryName: 'R. Deshmukh',
    signatoryDesignation: 'Head of Sales',
    signatureImageUrl: '',
    pdfAccentColor: '#B45309',
    defaultAdvancePercent: 30,
    emailSignature: 'Sales Desk',
    bankAccounts: [{
      label: 'Primary — Current Account',
      bankName: 'HDFC Bank',
      branch: 'MIDC Bhosari',
      accountName: 'Acme Precision Engineering Private Limited',
      accountNumber: '50200012345678',
      ifsc: 'HDFC0000123',
      swift: 'HDFCINBB',
      isDefault: true
    }]
  });

  console.log('[sales-v2 seed] Company profile created with placeholder details.');
  console.log('[sales-v2 seed] Edit it before sending anything — it is the letterhead on every PDF.');
  return { profile, created: true };
}

async function seedTermsTemplates() {
  const templates = [
    {
      code: 'STANDARD',
      name: 'Standard commercial terms',
      isDefault: true,
      paymentTerms: '30% advance along with purchase order, balance 70% against proforma invoice before dispatch.',
      deliveryTerms: '4–6 weeks from receipt of technically and commercially clear order.',
      warrantyTerms: '12 months from date of dispatch against manufacturing defects.',
      clauses: [
        { heading: 'Validity', body: 'This quotation is valid for 30 days from the date of issue unless withdrawn earlier in writing.', sortOrder: 1 },
        { heading: 'Taxes', body: 'GST is charged extra at the prevailing rate as shown. Any statutory change will be to your account.', sortOrder: 2 },
        { heading: 'Freight & insurance', body: 'Ex-works our Pune facility unless stated otherwise. Freight and transit insurance are to your account.', sortOrder: 3 },
        { heading: 'Packing', body: 'Standard export-worthy packing is included. Special packing will be quoted separately.', sortOrder: 4 },
        { heading: 'Tolerance', body: 'Quantity tolerance of plus or minus 5% is acceptable on manufactured items and will be invoiced at actuals.', sortOrder: 5 },
        { heading: 'Cancellation', body: 'Orders cancelled after material procurement will attract charges for work completed and material committed.', sortOrder: 6 },
        { heading: 'Force majeure', body: 'We are not liable for delay or non-performance caused by events beyond our reasonable control.', sortOrder: 7 },
        { heading: 'Jurisdiction', body: 'All disputes are subject to the exclusive jurisdiction of the courts at Pune.', sortOrder: 8 }
      ]
    },
    {
      code: 'EXPORT',
      name: 'Export terms (FOB)',
      paymentTerms: '50% advance by wire transfer, balance against scanned bill of lading.',
      deliveryTerms: 'FOB Nhava Sheva, 6–8 weeks from receipt of advance.',
      warrantyTerms: '12 months from date of bill of lading.',
      clauses: [
        { heading: 'Incoterms', body: 'FOB Nhava Sheva as per Incoterms 2020 unless agreed otherwise in writing.', sortOrder: 1 },
        { heading: 'Currency', body: 'All amounts are in USD. Exchange rate variation beyond 3% will be shared equally.', sortOrder: 2 },
        { heading: 'Documentation', body: 'Commercial invoice, packing list, certificate of origin and inspection certificate are included.', sortOrder: 3 },
        { heading: 'Jurisdiction', body: 'Disputes are subject to arbitration in Mumbai under the Arbitration and Conciliation Act, 1996.', sortOrder: 4 }
      ]
    }
  ];

  let created = 0;
  for (const t of templates) {
    const result = await TermsTemplate.updateOne({ code: t.code }, { $setOnInsert: t }, { upsert: true });
    if (result.upsertedCount) created += 1;
  }
  return created;
}

/**
 * Roles are deliberately not seeded.
 *
 * This application defines its roles in utils/permissions.js and writes them from its own
 * seed with `findOneAndUpdate`, which replaces the permissions array wholesale. Anything
 * this module added would be silently erased on the next `npm run seed`, and the module
 * does not need it to: sales permissions resolve to the native `<module>.<action>` keys
 * those roles already carry. See config/salesPermissions.js.
 */
async function seedRoles() {
  return { created: 0, updated: 0, skipped: true };
}

/**
 * Approval policies are not seeded.
 *
 * This workflow has no approval gate: sales creates, revises and sends quotations under RBAC
 * alone. What protects the document is immutability on send or acceptance, plus a full record
 * of what changed between revisions. Any ApprovalPolicy rows your own seed creates for other
 * modules are untouched.
 */
async function seedApprovalPolicies() {
  return 0;
}

export async function seedSalesV2({ verbose = true } = {}) {
  const log = (...args) => verbose && console.log('[sales-v2 seed]', ...args);

  const series = await registerNumberSeries();
  log(`number series: ${series} added`);

  // No permission catalogue to write: sales permissions resolve to native ones.
  const permissions = 0;
  log('permissions: none needed — this module maps onto the existing <module>.<action> keys');

  const roles = await seedRoles();
  log('roles: not touched — the application seed owns them');

  const policies = await seedApprovalPolicies();
  log('approval policies: none — this workflow has no approval gate');

  const { created: profileCreated } = await seedCompanyProfile();
  log(`company profile: ${profileCreated ? 'created' : 'already present, left alone'}`);

  const terms = await seedTermsTemplates();
  log(`terms templates: ${terms} added`);

  return { series, permissions, roles, policies, profileCreated, terms };
}

export default seedSalesV2;

/* Allow `node src/seed/salesV2Seed.js` directly. */
if (process.argv[1]?.endsWith('salesV2Seed.js')) {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/factory-erp';
  await mongoose.connect(uri);
  await import('../models/index.js').catch(() => console.warn('[sales-v2 seed] models/index.js not found — relying on lazy compilation.'));
  await import('../models/salesCrm.js');
  const applySalesUpgrade = (await import('../models/salesUpgrade.js')).default;
  applySalesUpgrade();
  await seedSalesV2();
  await mongoose.disconnect();
  console.log('[sales-v2 seed] done');
}
