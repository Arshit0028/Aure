/* First, as in app.js: registers the plant-scope plugin before any model compiles. */
import '../tenancy/plantScope.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

/**
 * Diagnostic for the document centre drop. Tells "file missing" from "route
 * not mounted" from "data not configured", in that order.
 *
 *   node src/seed/checkBillingWiring.js
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const results = [];
const pass = (m) => results.push(['PASS', m]);
const fail = (m) => results.push(['FAIL', m]);
const warn = (m) => results.push(['WARN', m]);

async function main() {
  /* 1. Files */
  const files = [
    'models/documentCentre.js', 'models/plantDocuments.js', 'services/plantDocuments.js', 'services/plantNumbering.js',
    'services/fgAutoRelease.js', 'services/productionBooking.js', 'middleware/security.js',
    'modules/shopfloor/routes.js', 'modules/shopfloor/install.js',
    'services/pdf/commercialDocument.js', 'services/pdf/documentPdf.js', 'services/pdf/purchaseOrderPdf.js',
    'services/companySettings.js', 'services/termsLibrary.js',
    'tenancy/plantScope.js', 'models/userPlantAccess.js', 'modules/plantAccess/routes.js', 'seed/backfillPlant.js',
    'services/workOrderBilling.js', 'services/pdf/letterhead.js', 'services/pdf/taxInvoicePdf.js',
    'modules/billing/routes.js', 'modules/billing/install.js', 'modules/settings/routes.js',
  ];
  for (const f of files) (fs.existsSync(path.join(src, f)) ? pass : fail)(`file ${f}`);

  /* 2. Dependencies this drop imports from the existing code */
  const deps = [
    ['services/finishedGoods.js', ['default']],
    ['services/workOrderHandoff.js', ['attachInvoice']],
    ['services/ledgerService.js', ['postJournal']],
    ['services/numberSeries.js', ['nextNumber']],
    ['services/audit.js', ['recordAudit']],
    ['utils/errors.js', ['badRequest', 'conflict', 'notFound']],
    ['utils/http.js', ['asyncHandler', 'ok', 'created']],
    ['middleware/auth.js', ['authenticate', 'requirePermission']],
  ];
  for (const [f, names] of deps) {
    try {
      const m = await import(path.join(src, f));
      const missing = names.filter((n) => !(n in m));
      missing.length ? fail(`${f} does not export ${missing.join(', ')}`) : pass(`${f} exports ${names.join(', ')}`);
    } catch (e) { fail(`${f} failed to load: ${e.message}`); }
  }

  /* 3. App — registers models and routes */
  let app;
  try {
    const mod = await import(path.join(src, 'app.js'));
    /* app.js exports createApp(); older builds exported the app itself. */
    app = mod.default?._router ? mod.default : mod.app || (typeof mod.createApp === 'function' ? mod.createApp() : null);
    pass('app.js loads');
  } catch (e) { fail(`app.js failed to load: ${e.message}`); }

  if (app?._router) {
    const mounted = (p) => app._router.stack.some((l) => l.regexp && l.regexp.test(p));
    (mounted('/api/billing/work-orders/x/workbench') ? pass : fail)('/api/billing mounted (installDocumentCentre(app) in app.js)');
    (mounted('/api/settings/company') ? pass : fail)('/api/settings mounted');
    (mounted('/api/plant-access/me') ? pass : fail)('/api/plant-access mounted');
  }

  /* 4. Permission keys */
  try {
    const { ALL_PERMISSIONS } = await import(path.join(src, 'utils/permissions.js'));
    const used = ['accounts.read', 'accounts.post', 'production.read', 'inventory.read', 'inventory.post', 'sales.read', 'admin.read', 'admin.update', 'purchase.read'];
    const unknown = used.filter((k) => !ALL_PERMISSIONS.includes(k));
    unknown.length ? warn(`permission keys not in catalogue (routes will ignore them): ${unknown.join(', ')}`) : pass('all permission keys exist');
  } catch (e) { warn(`could not read permission catalogue: ${e.message}`); }

  /* 4b. Plant isolation */
  try {
    const t = await import(path.join(src, 'tenancy/plantScope.js'));
    const { scoped, missed } = t.scopedModels();
    missed.length
      ? fail(`plant isolation NOT applied to: ${missed.join(', ')} — tenancy/plantScope.js must be app.js's first import`)
      : pass(`plant isolation active on ${scoped.length} model(s): ${scoped.join(', ') || 'none have a plant field'}`);
    if (process.env.PLANT_SCOPE_STRICT !== 'true') warn('PLANT_SCOPE_STRICT is off — users with no plant assignment see every plant');
  } catch (e) { fail(`plant isolation module failed to load: ${e.message}`); }

  /* 5. Data */
  const { connectDb } = await import(path.join(src, 'config/db.js'));
  await connectDb();

  for (const m of ['WorkOrder', 'SalesOrder', 'SalesInvoice', 'Customer', 'Item', 'Account', 'Warehouse']) {
    (mongoose.models[m] ? pass : fail)(`model ${m} registered`);
  }
  const Profile = mongoose.models.SalesCompanyProfile || mongoose.models.CompanyProfile;
  const profile = Profile ? await Profile.findOne({ key: 'DEFAULT' }).lean() : null;
  if (!profile) fail('no company profile (key DEFAULT) — fill Admin › Company settings');
  else {
    pass(`company profile: ${profile.legalName}`);
    (profile.gstin || profile.address?.stateCode ? pass : fail)(`company GST state: ${profile.gstin || profile.address?.stateCode || 'MISSING'}`);
  }

  try {
    const { resolveAccounts } = await import(path.join(src, 'services/workOrderBilling.js'));
    const a = await resolveAccounts();
    pass(`ledger: AR ${a.receivable.code}, revenue ${a.revenue.code}, output tax ${a.outputTax.code}` +
      `${a.cgst ? `, CGST ${a.cgst.code}` : ''}${a.sgst ? `, SGST ${a.sgst.code}` : ''}${a.igst ? `, IGST ${a.igst.code}` : ''}`);
  } catch (e) { fail(`ledger accounts: ${e.message}`); }

  const Warehouse = mongoose.models.Warehouse;
  if (Warehouse) {
    for (const type of ['QUARANTINE', 'FG']) {
      (await Warehouse.exists({ type }) ? pass : fail)(`warehouse of type ${type}`);
    }
  }

  const NumberSeries = mongoose.models.NumberSeries;
  if (NumberSeries) {
    (await NumberSeries.exists({ documentType: 'SalesInvoice' }) ? pass : warn)('number series for SalesInvoice');
  }

  /* Plant documents: every active plant should have a complete profile. */
  try {
    const pd = await import(path.join(src, 'services/plantDocuments.js'));
    const plants = await pd.listPlants();
    if (!plants.length) warn('no plants in the Plant master');
    for (const p of plants) {
      const label = `${p.plant.code} — ${p.plant.name}`;
      if (!p.hasProfile) warn(`plant ${label}: no document profile (Setup › Plant documents)`);
      else (p.complete ? pass : fail)(`plant ${label}: ${p.complete ? `profile ready${p.gstin ? ` (${p.gstin})` : ''}` : `missing ${p.missing.join(', ')}`}`);
    }
    const num = await import(path.join(src, 'services/plantNumbering.js'));
    for (const p of plants.filter((x) => x.hasProfile)) {
      const st = await num.numberingStatus(p.plant._id);
      const inv = st.kinds.find((k) => k.kind === 'SALES_INVOICE');
      (inv?.configured ? pass : warn)(`plant ${p.plant.code}: invoice series ${inv?.configured ? `next ${inv.next}` : 'not set — uses the global series'}`);
    }
  } catch (e) { warn(`plant documents check skipped: ${e.message}`); }

  /* Users without a plant assignment, and records without a plant */
  try {
    const { UserPlantAccess } = await import(path.join(src, 'models/userPlantAccess.js'));
    const User = mongoose.models.User;
    if (User) {
      const assigned = new Set((await UserPlantAccess.find().select('user').lean()).map((a) => String(a.user)));
      const active = await User.find({ isActive: { $ne: false } }).select('name email').lean();
      const unassigned = active.filter((u) => !assigned.has(String(u._id)));
      (unassigned.length ? warn : pass)(`plant access: ${active.length - unassigned.length}/${active.length} active users assigned` +
        `${unassigned.length ? ` — unassigned: ${unassigned.slice(0, 8).map((u) => u.name || u.email).join(', ')}${unassigned.length > 8 ? '…' : ''}` : ''}`);
    }
    const t = await import(path.join(src, 'tenancy/plantScope.js'));
    for (const name of Object.keys(mongoose.models).filter((m) => ['plant', 'added'].includes(mongoose.models[m].schema.$plantScoped))) {
      const n = await mongoose.models[name].countDocuments({ $or: [{ plant: { $exists: false } }, { plant: null }] }).setOptions({ skipPlantScope: true });
      if (n) warn(`${name}: ${n} record(s) without a plant — restricted users cannot see them (node src/seed/backfillPlant.js)`);
    }
  } catch (e) { warn(`plant access check skipped: ${e.message}`); }

  const { DocumentTermsTemplate } = await import(path.join(src, 'models/documentCentre.js'));
  const tcount = await DocumentTermsTemplate.countDocuments({ isActive: true });
  (tcount ? pass : warn)(`terms templates: ${tcount} active${tcount ? '' : ' — run node src/seed/seedDocumentCentre.js'}`);

  /* 6. PDF */
  const { resolveFonts } = await import(path.join(src, 'services/pdf/letterhead.js'));
  const f = resolveFonts();
  (f.unicode ? pass : warn)(`PDF font: ${f.regular || 'Helvetica (no ₹ glyph — prints "Rs.")'}`);

  /* 7. Other PDF renderers still drawing their own header */
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]);
  const renderers = walk(src).filter((p) => p.endsWith('.js'))
    .filter((p) => /new PDFDocument|new PDFKit/.test(fs.readFileSync(p, 'utf8')))
    .filter((p) => !/services\/pdf\/letterhead\.js$/.test(p));
  for (const r of renderers) {
    const usesKit = /letterhead\.js/.test(fs.readFileSync(r, 'utf8'));
    (usesKit ? pass : warn)(`PDF renderer ${path.relative(src, r)} ${usesKit ? 'uses the shared letterhead' : 'draws its own header — switch to drawHeader()'}`);
  }

  await mongoose.disconnect();
}

main()
  .catch((e) => fail(`diagnostic crashed: ${e.stack || e.message}`))
  .finally(() => {
    for (const [s, m] of results) console.log(`${s === 'PASS' ? '✔' : s === 'WARN' ? '!' : '✘'} ${s.padEnd(4)} ${m}`);
    const bad = results.filter((r) => r[0] === 'FAIL').length;
    console.log(`\n${bad ? `${bad} failure(s)` : 'All checks passed'}`);
    process.exit(bad ? 1 : 0);
  });
