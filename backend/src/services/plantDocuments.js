import crypto from 'node:crypto';
import { storePrivateBlob, removePrivateBlob, blobBytes } from './privateCloudStorage.js';
import mongoose from 'mongoose';
import {
  PlantDocumentProfile,
  PlantBrandAsset,
  REQUIRED_PROFILE_FIELDS,
  PLANT_ASSET_KINDS,
  PLANT_ASSET_MAX_BYTES,
} from '../models/plantDocuments.js';
import { DocumentSettings, BrandAsset } from '../models/documentCentre.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { allowedPlantIds, assertPlantAccess, withoutPlantScope } from '../tenancy/plantScope.js';
import { brandAsset, isNemr } from './pdf/officialBrand.js';
import { NATIONAL_CODES, isNationalCode } from '../tenancy/plantCodes.js';
import { cleanNarrative } from './pdf/quotationContent.js';

/**
 * Plant document profiles, and the one function every PDF renderer uses to
 * get its header: loadPlantLetterhead.
 *
 * ── Resolution is strict ──────────────────────────────────────────────────
 *
 *   document names a plant      → that plant's profile, complete, or refuse
 *   no plant, one plant set up  → that plant (a single-plant install needs no tagging)
 *   no plant, several set up    → refuse; the header cannot be guessed
 *   no plant profiles at all    → the legacy company profile (nothing breaks
 *                                 before plants are configured)
 *
 * "Refuse" is a 409 naming what is missing. Printing the wrong plant's GSTIN
 * on a tax invoice is a compliance failure; a refusal is a to-do.
 */

const PlantModel = () => mongoose.models.Plant || null;
const oid = (v) => (v && mongoose.isValidObjectId(String(v)) ? new mongoose.Types.ObjectId(String(v)) : null);
const get = (obj, path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);

const toBuffer = (d) => (Buffer.isBuffer(d) ? d : d?.buffer ? Buffer.from(d.buffer) : d ? Buffer.from(d) : null);

export function missingFields(profile) {
  if (!profile) return REQUIRED_PROFILE_FIELDS.map(([, label]) => label);
  return REQUIRED_PROFILE_FIELDS.filter(([path]) => !String(get(profile, path) ?? '').trim()).map(([, label]) => label);
}

async function plantLabel(plantId) {
  const P = PlantModel();
  const p = P ? await P.findById(plantId).select('code name').lean() : null;
  return p ? [p.code, p.name].filter(Boolean).join(' — ') : String(plantId);
}

/* -------------------------------------------------------------------------- *
 * Listing and editing
 * -------------------------------------------------------------------------- */

export async function listPlants() {
  const P = PlantModel();
  if (!P) throw badRequest('No Plant master is registered. Create plants under Setup › Plant setup first.');
  const [plants, profiles, assets] = await Promise.all([
    P.find({ isActive: { $ne: false } }).select('code name').sort({ code: 1 }).lean(),
    PlantDocumentProfile.find().lean(),
    PlantBrandAsset.find().select('plant kind').lean(),
  ]);
  const allowed = await allowedPlantIds();
  return plants.filter((p) => !allowed || allowed.includes(String(p._id))).map((p) => {
    const prof = profiles.find((x) => String(x.plant) === String(p._id)) || null;
    const missing = missingFields(prof);
    return {
      plant: { _id: p._id, code: p.code, name: p.name },
      hasProfile: Boolean(prof),
      isActive: prof?.isActive !== false,
      complete: Boolean(prof) && missing.length === 0,
      missing,
      gstin: prof?.gstin || null,
      version: prof?.version || null,
      assets: assets.filter((a) => String(a.plant) === String(p._id)).map((a) => a.kind),
    };
  });
}

function assetUrl(plantId, kind) {
  const base = (process.env.PUBLIC_API_URL || `http://localhost:${process.env.PORT || 4000}`).replace(/\/$/, '');
  return `${base}/api/settings/plants/${plantId}/assets/${kind.toLowerCase()}`;
}

export async function getProfile(plantId) {
  const id = oid(plantId);
  if (!id) throw notFound('Plant not found');
  await assertPlantAccess(id, 'Plant');
  const [profile, assets] = await Promise.all([
    PlantDocumentProfile.findOne({ plant: id }).lean(),
    PlantBrandAsset.find({ plant: id }).select('kind mimeType fileName size updatedAt').lean(),
  ]);
  return {
    plant: { _id: id, label: await plantLabel(id) },
    profile,
    missing: missingFields(profile),
    assets: Object.fromEntries(PLANT_ASSET_KINDS.map((k) => {
      const a = assets.find((x) => x.kind === k);
      return [k, a ? { ...a, url: assetUrl(id, k), version: a.updatedAt?.getTime?.() } : null];
    })),
  };
}

/* quotationContent was missing from this list (and from the schema), so the screen's text was
   dropped on every save while the save still said "Saved" and raised the version. */
const EDITABLE = ['legalName', 'tradeName', 'tagline', 'gstin', 'pan', 'cin', 'tan', 'phone', 'email', 'website',
  'signatoryName', 'signatoryDesignation', 'address', 'bankAccounts', 'presentation', 'invoice', 'titles', 'isActive', 'quotationContent'];

export async function saveProfile(plantId, body = {}, actor) {
  const id = oid(plantId);
  if (!id) throw notFound('Plant not found');
  await assertPlantAccess(id, 'Plant');
  const P = PlantModel();
  if (P && !(await P.exists({ _id: id }))) throw notFound('Plant not found');

  let doc = await PlantDocumentProfile.findOne({ plant: id });
  if (!doc) doc = new PlantDocumentProfile({ plant: id });

  for (const key of EDITABLE) {
    if (body[key] === undefined) continue;
    if (key === 'presentation' || key === 'invoice' || key === 'address') {
      doc.set(key, { ...(doc.get(key)?.toObject?.() || {}), ...body[key] });
    } else if (key === 'quotationContent') {
      let clean;
      try { clean = cleanNarrative(body.quotationContent); } catch (err) { throw badRequest(err.message); }
      doc.set('quotationContent', clean && Object.keys(clean).length ? clean : undefined);
    } else if (key === 'bankAccounts') {
      const banks = (body.bankAccounts || []).map((b) => ({ ...b }));
      if (banks.length && !banks.some((b) => b.isDefault)) banks[0].isDefault = true;
      doc.set('bankAccounts', banks);
    } else {
      doc.set(key, body[key] === '' ? undefined : body[key]);
    }
  }
  if (!doc.isNew) doc.version += 1;
  doc.updatedBy = actor?._id;

  try {
    await doc.save();
  } catch (err) {
    if (err?.name === 'ValidationError') {
      const problems = Object.values(err.errors).map((e) => e.message);
      throw badRequest(problems.join(' '), { problems });
    }
    throw err;
  }

  await recordAudit({
    action: doc.version === 1 ? 'CREATE' : 'UPDATE', module: 'admin', entityType: 'PlantDocumentProfile',
    entityId: doc._id, entityNumber: await plantLabel(id), actor,
    message: `Document profile v${doc.version} saved`,
  });
  return getProfile(id);
}

/**
 * Starts a plant's profile from the company defaults and company assets, so
 * setting up plant 2 is editing what differs, not retyping everything.
 * Refuses if the plant already has a profile — it never overwrites one.
 */
export async function initialiseFromCompany(plantId, actor) {
  const id = oid(plantId);
  if (!id) throw notFound('Plant not found');
  await assertPlantAccess(id, 'Plant');
  if (await PlantDocumentProfile.exists({ plant: id })) throw conflict('This plant already has a document profile.');
  if(await PlantModel()?.exists({_id:id,code:{$in:NATIONAL_CODES}}))throw conflict('National needs its own verified legal, GST, address and bank details. Create its own profile instead of copying the company defaults.');

  const Company = mongoose.models.SalesCompanyProfile || mongoose.models.CompanyProfile;
  const [c, s, companyAssets] = await Promise.all([
    Company ? Company.findOne({ key: 'DEFAULT' }).lean() : null,
    DocumentSettings.findOne({ key: 'DEFAULT' }).lean(),
    BrandAsset.find().lean(),
  ]);

  await PlantDocumentProfile.create({
    plant: id,
    legalName: c?.legalName, tradeName: c?.tradeName, tagline: c?.tagline,
    address: c?.address || {}, gstin: c?.gstin, pan: c?.pan, cin: c?.cin, tan: c?.tan,
    phone: c?.phone, email: c?.email, website: c?.website,
    signatoryName: c?.signatoryName, signatoryDesignation: c?.signatoryDesignation,
    bankAccounts: (c?.bankAccounts || []).map(({ label, accountName, bankName, branch, accountNumber, ifsc, swift, isDefault }) =>
      ({ label, accountName, bankName, branch, accountNumber, ifsc, swift, isDefault })),
    presentation: s ? {
      headerLayout: s.headerLayout, showLogo: s.showLogo, showGstin: s.showGstin, showPan: s.showPan, showCin: s.showCin,
      showContact: s.showContact, headerNote: s.headerNote, accentColor: s.accentColor || c?.pdfAccentColor || '#4338CA',
      footerText: s.footerText, jurisdiction: s.jurisdiction, showPageNumbers: s.showPageNumbers,
    } : {},
    invoice: s ? {
      copies: s.invoiceCopies, declaration: s.invoiceDeclaration, showBank: s.showBankOnInvoice,
      showSignature: s.showSignature, showHsnSummary: s.showHsnSummary,
    } : {},
    updatedBy: actor?._id,
  });

  for (const a of companyAssets) {
    await PlantBrandAsset.updateOne(
      { plant: id, kind: a.kind },
      { $setOnInsert: { plant: id, kind: a.kind, mimeType: a.mimeType, fileName: a.fileName, size: a.size, sha256: a.sha256, ...(a.cloudinaryBlob?.publicId ? { cloudinaryBlob: a.cloudinaryBlob } : { data: toBuffer(a.data) }), uploadedBy: actor?._id } },
      { upsert: true },
    );
  }

  await recordAudit({ action: 'CREATE', module: 'admin', entityType: 'PlantDocumentProfile', entityNumber: await plantLabel(id), actor, message: 'Initialised from company defaults' });
  return getProfile(id);
}

/* -------------------------------------------------------------------------- *
 * Assets
 * -------------------------------------------------------------------------- */

function sniffImage(buf) {
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

export async function uploadAsset(plantId, kind, file, actor) {
  const id = oid(plantId);
  const k = String(kind || '').toUpperCase();
  if (!id) throw notFound('Plant not found');
  if (!PLANT_ASSET_KINDS.includes(k)) throw badRequest(`Unknown asset "${kind}". Use logo, signature or stamp.`);
  await assertPlantAccess(id, 'Plant');
  if (!file?.buffer?.length) throw badRequest('No file received. Attach a PNG or JPEG in the "file" field.');
  if (file.buffer.length > PLANT_ASSET_MAX_BYTES) throw badRequest('That image is over 1 MB.');
  const mimeType = sniffImage(file.buffer);
  if (!mimeType) throw badRequest('Only PNG and JPEG can be printed on PDFs.');

  const cloudinaryBlob = await storePrivateBlob(file.buffer, 'plant-brand', { fileName: file.originalname, mimeType });
  try { await PlantBrandAsset.updateOne(
    { plant: id, kind: k },
    { $set: { mimeType, fileName: file.originalname, size: file.buffer.length, sha256: crypto.createHash('sha256').update(file.buffer).digest('hex'), ...(cloudinaryBlob ? { cloudinaryBlob } : { data: file.buffer }), uploadedBy: actor?._id },
      $unset: cloudinaryBlob ? { data: 1 } : { cloudinaryBlob: 1 },
      /* Named explicitly: a new asset is created for THIS plant, whatever the uploader's home plant is. */
      $setOnInsert: { plant: id, kind: k } },
    { upsert: true },
  ); } catch (error) { if (cloudinaryBlob) await removePrivateBlob(cloudinaryBlob).catch(() => {}); throw error; }
  await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'PlantBrandAsset', entityNumber: `${await plantLabel(id)} / ${k}`, actor, message: `${k.toLowerCase()} uploaded` });
  return getProfile(id);
}

export async function removeAsset(plantId, kind, actor) {
  const id = oid(plantId);
  const k = String(kind || '').toUpperCase();
  if (!id || !PLANT_ASSET_KINDS.includes(k)) throw notFound('Asset not found');
  await assertPlantAccess(id, 'Plant');
  await PlantBrandAsset.deleteOne({ plant: id, kind: k });
  await recordAudit({ action: 'DELETE', module: 'admin', entityType: 'PlantBrandAsset', entityNumber: `${await plantLabel(id)} / ${k}`, actor, message: `${k.toLowerCase()} removed` });
  return getProfile(id);
}

export async function readAsset(plantId, kind) {
  const id = oid(plantId);
  const k = String(kind || '').toUpperCase();
  if (!id || !PLANT_ASSET_KINDS.includes(k)) return null;
  const asset = await PlantBrandAsset.findOne({ plant: id, kind: k }).lean();
  return asset ? { ...asset, data: await blobBytes(asset) } : null;
}

/* -------------------------------------------------------------------------- *
 * Resolution — the only way a renderer gets a header
 * -------------------------------------------------------------------------- */

/**
 * Which plant a document belongs to, from whatever the document carries.
 * Pass every candidate you have; the first that is set wins.
 */
export const pickPlant = (...candidates) => {
  for (const c of candidates) {
    const v = c && typeof c === 'object' && c._id ? c._id : c;
    if (v && mongoose.isValidObjectId(String(v))) return String(v);
  }
  return null;
};

async function shape(profile, assets, plant) {
  const p = profile;
  const pres = p.presentation || {};
  const inv = p.invoice || {};
  const byKind = Object.fromEntries(await Promise.all(assets.map(async (a) => [a.kind, await blobBytes(a)])));
  return {
    plant,
    profileVersion: p.version,
    company: {
      legalName: p.legalName, tradeName: p.tradeName, tagline: p.tagline,
      address: p.address || {}, gstin: p.gstin, pan: p.pan, cin: p.cin, tan: p.tan,
      phone: p.phone, email: p.email, website: p.website,
      signatoryName: p.signatoryName, signatoryDesignation: p.signatoryDesignation,
      bank: (p.bankAccounts || []).find((b) => b.isDefault) || (p.bankAccounts || [])[0] || null,
    },
    settings: {
      headerLayout: pres.headerLayout, showLogo: pres.showLogo, showGstin: pres.showGstin, showPan: pres.showPan,
      showCin: pres.showCin, showContact: pres.showContact, headerNote: pres.headerNote,
      accentColor: pres.accentColor || '#4338CA', footerText: pres.footerText, jurisdiction: pres.jurisdiction,
      showPageNumbers: pres.showPageNumbers,
      invoiceCopies: inv.copies, invoiceDeclaration: inv.declaration, showBankOnInvoice: inv.showBank,
      showSignature: inv.showSignature, showHsnSummary: inv.showHsnSummary,
      titles: p.titles instanceof Map ? Object.fromEntries(p.titles) : p.titles || {},
    },
    /* The plant's narrative text and which documents print each block (pdf/quotationContent.js). */
    quotationContent: p.quotationContent || {},
    logo: isNationalCode(plant.code) ? brandAsset('logo',plant.code) : byKind.LOGO || null,
    signature: byKind.SIGNATURE || null,
    stamp: byKind.STAMP || null,
  };
}

/**
 * The letterhead for a plant, strictly.
 *
 * @param {object}  opts
 * @param {string}  opts.plant        plant id the document belongs to (may be null)
 * @param {Function} opts.legacy      async () => letterhead from the company profile,
 *                                    used only when no plant profile exists at all
 * @param {string}  opts.documentLabel e.g. "INV/2026/00003" — named in refusals
 */
export async function loadPlantLetterhead(opts = {}) {
  /* Which plant heads a document depends on the document, never on who is
     printing it — so the lookup runs unscoped. Access to the document itself
     was checked when it was loaded. */
  return withoutPlantScope(() => resolveLetterhead(opts));
}

async function resolveLetterhead({ plant, legacy, documentLabel } = {}) {
  const what = documentLabel ? `${documentLabel}: ` : '';

  const linkedPlant = oid(plant);
  let plantId = linkedPlant;
  if (!plantId) {
    const active = await PlantDocumentProfile.find({ isActive: true }).select('plant').lean();
    if (active.length === 0) {
      if (legacy) return legacy();
      throw conflict(`${what}no plant document profile exists. Set one up under Setup › Plant documents.`);
    }
    if (active.length > 1) {
      throw conflict(
        `${what}this document is not linked to a plant, and ${active.length} plants have document profiles. ` +
        'The header cannot be chosen — record the plant on the work order / order / PO first.',
      );
    }
    plantId = active[0].plant;
  }

  // Most documents already identify the plant. Fetch its inputs together
  // and only look for other active profiles when legacy fallback is possible.
  const [profile, assets, record] = await Promise.all([
    PlantDocumentProfile.findOne({ plant: plantId }).lean(),
    PlantBrandAsset.find({ plant: plantId }).lean(),
    PlantModel()?.findById(plantId).select('code name').lean(),
  ]);
  const code=record?.code;
  const label=record?[record.code,record.name].filter(Boolean).join(' — '):String(plantId);
  if (!profile) {
    if (linkedPlant && legacy && !isNationalCode(code) && !(await PlantDocumentProfile.exists({ isActive: true }))) return legacy();
    throw conflict(`${what}plant ${label} has no document profile. Set it up under Setup › Plant documents.`);
  }
  if (profile.isActive === false) throw conflict(`${what}plant ${label}'s document profile is inactive.`);
  if(isNationalCode(code)&&isNemr(profile.legalName))throw conflict(`${what}National's document profile contains the NEMR legal name. Verify National's independent details before printing.`);
  const missing = missingFields(profile);
  if (missing.length) throw conflict(`${what}plant ${label}'s document profile is incomplete: ${missing.join(', ')}.`);

  return shape(profile, assets, { _id: plantId, label, code });
}

export default {
  listPlants, getProfile, saveProfile, initialiseFromCompany,
  uploadAsset, removeAsset, readAsset, loadPlantLetterhead, pickPlant, missingFields,
};
