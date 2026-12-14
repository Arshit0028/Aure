import crypto from 'node:crypto';
import { storePrivateBlob, removePrivateBlob, blobBytes } from './privateCloudStorage.js';
import mongoose from 'mongoose';
import {
  DocumentSettings,
  BrandAsset,
  BRAND_ASSET_KINDS,
  BRAND_ASSET_MAX_BYTES,
} from '../models/documentCentre.js';
import { recordAudit } from './audit.js';
import { badRequest } from '../utils/errors.js';
import { loadPlantLetterhead } from './plantDocuments.js';

/**
 * Company settings — identity, presentation and brand assets behind one API.
 *
 * Identity is written to `SalesCompanyProfile` (key DEFAULT), the record the
 * quotation and proforma PDFs already read. So a logo or GSTIN changed here
 * reaches every existing sales PDF without touching the sales renderer, and
 * there is no second letterhead to drift out of step with the first.
 *
 * The profile model is resolved lazily by name rather than imported. The sales
 * upgrade recompiles its models at boot, and a static import captured before
 * that holds a class whose added fields read as undefined (see gotchas).
 */

const profileModel = () => {
  const m = mongoose.models.SalesCompanyProfile || mongoose.models.CompanyProfile;
  if (!m) throw badRequest('No company profile model is registered. Is the sales module installed?');
  return m;
};

/** Fields the settings screen may write on the profile. Anything else is ignored. */
const PROFILE_FIELDS = [
  'legalName', 'tradeName', 'tagline',
  'gstin', 'pan', 'cin', 'tan', 'phone', 'email', 'website',
  'signatoryName', 'signatoryDesignation', 'pdfAccentColor',
];
const ADDRESS_FIELDS = ['line1', 'line2', 'city', 'state', 'stateCode', 'pincode', 'country'];
const BANK_FIELDS = ['label', 'bankName', 'branch', 'accountName', 'accountNumber', 'ifsc', 'swift', 'isDefault'];

const SETTINGS_FIELDS = [
  'headerLayout', 'showLogo', 'showGstin', 'showPan', 'showCin', 'showContact', 'headerNote',
  'accentColor', 'footerText', 'jurisdiction', 'showPageNumbers', 'invoiceCopies',
  'invoiceDeclaration', 'showBankOnInvoice', 'showSignature', 'showHsnSummary', 'titles',
];

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const pick = (src = {}, keys) =>
  Object.fromEntries(keys.filter((k) => src[k] !== undefined).map((k) => [k, src[k]]));

const publicAssetUrl = (kind) => {
  const base = (process.env.PUBLIC_API_URL || `http://localhost:${process.env.PORT || 4000}`).replace(/\/$/, '');
  return `${base}/api/settings/company/assets/${kind.toLowerCase()}`;
};

async function loadSettings() {
  const existing = await DocumentSettings.findOne({ key: 'DEFAULT' }).lean();
  if (existing) return existing;
  /* Created on first read so every consumer can assume it exists. Upsert, so
     two concurrent first reads do not race into a duplicate-key error. */
  return DocumentSettings.findOneAndUpdate(
    { key: 'DEFAULT' },
    { $setOnInsert: { key: 'DEFAULT' } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
}

/** What the settings screen shows. Asset bytes are never sent — only whether each exists. */
export async function getCompanySettings() {
  const [profile, settings, assets] = await Promise.all([
    profileModel().findOne({ key: 'DEFAULT' }).lean(),
    loadSettings(),
    BrandAsset.find().select('kind mimeType fileName size updatedAt').lean(),
  ]);

  return {
    profile: profile || null,
    settings,
    assets: Object.fromEntries(
      BRAND_ASSET_KINDS.map((k) => {
        const a = assets.find((x) => x.kind === k);
        return [k, a ? { ...a, url: publicAssetUrl(k), version: a.updatedAt?.getTime?.() } : null];
      }),
    ),
  };
}

function validateProfile(p) {
  const problems = [];
  if (p.legalName !== undefined && !String(p.legalName).trim()) problems.push('Legal name cannot be blank.');
  if (p.gstin && !GSTIN_RE.test(String(p.gstin).toUpperCase())) problems.push('GSTIN is not in the 15-character GST format.');
  if (p.pan && !PAN_RE.test(String(p.pan).toUpperCase())) problems.push('PAN is not in the 10-character format.');
  if (p.address?.stateCode && !/^\d{2}$/.test(String(p.address.stateCode))) {
    problems.push('State code must be the two-digit GST state code (e.g. 02 for Himachal Pradesh).');
  }
  if (p.gstin && p.address?.stateCode && String(p.gstin).slice(0, 2) !== String(p.address.stateCode)) {
    problems.push(`GSTIN begins ${String(p.gstin).slice(0, 2)} but the state code is ${p.address.stateCode}. They must match.`);
  }
  for (const b of p.bankAccounts || []) {
    if (b.ifsc && !IFSC_RE.test(String(b.ifsc).toUpperCase())) problems.push(`IFSC "${b.ifsc}" is not valid.`);
  }
  if ((p.bankAccounts || []).filter((b) => b.isDefault).length > 1) problems.push('Only one bank account can be the default.');
  if (problems.length) throw badRequest(problems.join(' '), { problems });
}

export async function updateCompanySettings({ profile = {}, settings = {} }, actor) {
  const profileSet = pick(profile, PROFILE_FIELDS);
  if (profileSet.gstin) profileSet.gstin = String(profileSet.gstin).toUpperCase().trim();
  if (profileSet.pan) profileSet.pan = String(profileSet.pan).toUpperCase().trim();

  const candidate = { ...profileSet };
  if (profile.address) candidate.address = pick(profile.address, ADDRESS_FIELDS);
  if (Array.isArray(profile.bankAccounts)) {
    candidate.bankAccounts = profile.bankAccounts.map((b) => ({
      ...pick(b, BANK_FIELDS),
      ifsc: b.ifsc ? String(b.ifsc).toUpperCase().trim() : b.ifsc,
    }));
    if (candidate.bankAccounts.length && !candidate.bankAccounts.some((b) => b.isDefault)) {
      candidate.bankAccounts[0].isDefault = true;
    }
  }
  validateProfile(candidate);

  /* Dotted paths for the address so a partial address update does not wipe the rest. */
  const $set = { ...profileSet };
  for (const [k, v] of Object.entries(candidate.address || {})) $set[`address.${k}`] = v;
  if (candidate.bankAccounts) $set.bankAccounts = candidate.bankAccounts;

  const Profile = profileModel();
  if (Object.keys($set).length) {
    const exists = await Profile.exists({ key: 'DEFAULT' });
    if (!exists && !$set.legalName) throw badRequest('Set the legal name first — it is required to create the company profile.');
    await Profile.findOneAndUpdate({ key: 'DEFAULT' }, { $set, $setOnInsert: { key: 'DEFAULT' } }, {
      upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true,
    });
  }

  const settingsSet = pick(settings, SETTINGS_FIELDS);
  if (settingsSet.accentColor === '') delete settingsSet.accentColor;
  if (Object.keys(settingsSet).length) {
    await DocumentSettings.findOneAndUpdate(
      { key: 'DEFAULT' },
      { $set: { ...settingsSet, updatedBy: actor?._id } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    );
  }

  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'CompanySettings', entityNumber: 'DEFAULT', actor,
    message: `Company settings updated: ${[...Object.keys($set), ...Object.keys(settingsSet)].join(', ') || 'nothing'}`,
  });

  return getCompanySettings();
}

/* -------------------------------------------------------------------------- *
 * Brand assets
 * -------------------------------------------------------------------------- */

/** PDFKit renders PNG and JPEG only. Checked by magic bytes, not by the claimed type. */
function sniffImage(buf) {
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

export async function uploadBrandAsset({ kind, file, actor }) {
  const k = String(kind || '').toUpperCase();
  if (!BRAND_ASSET_KINDS.includes(k)) throw badRequest(`Unknown asset "${kind}". Use one of: ${BRAND_ASSET_KINDS.join(', ')}.`);
  if (!file?.buffer?.length) throw badRequest('No file was received. Attach a PNG or JPEG in the "file" field.');
  if (file.buffer.length > BRAND_ASSET_MAX_BYTES) throw badRequest('That image is over 1 MB. Export a smaller PNG or JPEG.');

  const mimeType = sniffImage(file.buffer);
  if (!mimeType) throw badRequest('Only PNG and JPEG images can be printed on PDFs. SVG and WebP are not supported by the renderer.');

  const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
  const cloudinaryBlob = await storePrivateBlob(file.buffer, 'company-brand', { fileName: file.originalname, mimeType });
  let asset;
  try {
    asset = await BrandAsset.findOneAndUpdate(
      { kind: k },
      { $set: { kind: k, mimeType, fileName: file.originalname, size: file.buffer.length, sha256, ...(cloudinaryBlob ? { cloudinaryBlob } : { data: file.buffer }), uploadedBy: actor?._id }, $unset: cloudinaryBlob ? { data: 1 } : { cloudinaryBlob: 1 } },
      { upsert: true, new: true },
    ).select('kind mimeType fileName size updatedAt').lean();
  } catch (error) { if (cloudinaryBlob) await removePrivateBlob(cloudinaryBlob).catch(() => {}); throw error; }

  /* Point the sales letterhead at the served asset, so the quotation and
     proforma PDFs pick the new logo/signature up with no change on their side. */
  const urlField = { LOGO: 'logoUrl', SIGNATURE: 'signatureImageUrl' }[k];
  if (urlField) {
    await profileModel().updateOne({ key: 'DEFAULT' }, { $set: { [urlField]: publicAssetUrl(k) } });
  }

  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'BrandAsset', entityNumber: k, actor,
    message: `${k.toLowerCase()} uploaded (${file.originalname || 'unnamed'}, ${Math.round(file.buffer.length / 1024)} KB)`,
  });

  return { ...asset, url: publicAssetUrl(k) };
}

export async function removeBrandAsset({ kind, actor }) {
  const k = String(kind || '').toUpperCase();
  if (!BRAND_ASSET_KINDS.includes(k)) throw badRequest(`Unknown asset "${kind}".`);
  await BrandAsset.deleteOne({ kind: k });
  const urlField = { LOGO: 'logoUrl', SIGNATURE: 'signatureImageUrl' }[k];
  if (urlField) await profileModel().updateOne({ key: 'DEFAULT' }, { $set: { [urlField]: '' } });
  await recordAudit({ action: 'DELETE', module: 'admin', entityType: 'BrandAsset', entityNumber: k, actor, message: `${k.toLowerCase()} removed` });
  return { removed: k };
}

export async function readBrandAsset(kind) {
  const k = String(kind || '').toUpperCase();
  if (!BRAND_ASSET_KINDS.includes(k)) return null;
  const asset = await BrandAsset.findOne({ kind: k }).lean();
  return asset ? { ...asset, data: await blobBytes(asset) } : null;
}

/**
 * Everything a PDF renderer needs to draw the letterhead, in one object.
 *
 * Renderers call this once per document and never touch the profile, the
 * settings or the assets directly — which is what lets one screen change the
 * header on every PDF.
 */
/**
 * The letterhead for a document. Plant-scoped and strict — see
 * plantDocuments.loadPlantLetterhead. Every renderer calls this with the plant
 * the document belongs to; the company profile is used only on an install with
 * no plant document profiles yet.
 *
 *   loadLetterhead({ plant: invoice.plant, documentLabel: invoice.number })
 */
export async function loadLetterhead({ plant, documentLabel } = {}) {
  return loadPlantLetterhead({ plant, documentLabel, legacy: loadCompanyLetterhead });
}

/** Company-wide letterhead (pre-plant behaviour). Used as the legacy fallback only. */
export async function loadCompanyLetterhead() {
  const [profile, settings, assets] = await Promise.all([
    profileModel().findOne({ key: 'DEFAULT' }).lean(),
    loadSettings(),
    BrandAsset.find().lean(),
  ]);
  const byKind = Object.fromEntries(await Promise.all(assets.map(async (a) => [a.kind, await blobBytes(a)])));
  const p = profile || {};
  return {
    company: {
      legalName: p.legalName || 'Company name not set — Admin › Company settings',
      tradeName: p.tradeName,
      tagline: p.tagline,
      address: p.address || {},
      gstin: p.gstin,
      pan: p.pan,
      cin: p.cin,
      tan: p.tan,
      phone: p.phone,
      email: p.email,
      website: p.website,
      signatoryName: p.signatoryName,
      signatoryDesignation: p.signatoryDesignation,
      bank: (p.bankAccounts || []).find((b) => b.isDefault) || (p.bankAccounts || [])[0] || null,
    },
    settings: {
      ...settings,
      accentColor: settings.accentColor || p.pdfAccentColor || '#4338CA',
      titles: settings.titles instanceof Map ? Object.fromEntries(settings.titles) : settings.titles || {},
    },
    logo: byKind.LOGO || null,
    signature: byKind.SIGNATURE || null,
    stamp: byKind.STAMP || null,
  };
}

export default {
  getCompanySettings,
  updateCompanySettings,
  uploadBrandAsset,
  removeBrandAsset,
  readBrandAsset,
  loadLetterhead,
  loadCompanyLetterhead,
};
