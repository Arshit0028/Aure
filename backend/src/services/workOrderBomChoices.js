// Candidate materials only. No ratings, quantities or rates are inherited from the 11/0.433 kV reference.
const candidates = [
  'RM-TRF-0083',
  'RM-TRF-0084',
  'RM-TRF-0121',
  'RM-TRF-0127',
  'RM-TRF-0162',
  'RM-TRF-0203',
  'RM-TRF-0237',
  'RM-TRF-0241',
  'RM-TRF-0246',
  'RM-TRF-0248',
  'RM-TRF-0249',
  'RM-TRF-0250',
  'RM-TRF-0252',
  'RM-TRF-0254',
  'RM-TRF-0255',
  'RM-TRF-0256',
  'RM-TRF-0261',
  'RM-TRF-0265',
  'RM-TRF-0270',
  'RM-TRF-0272',
  'RM-TRF-0276',
  'RM-TRF-0279',
  'RM-TRF-0281',
  'RM-TRF-0284',
  'RM-TRF-0289',
  'RM-TRF-0292',
  'RM-TRF-0295',
  'RM-TRF-0296',
  'RM-TRF-0298',
  'RM-TRF-0301',
  'RM-TRF-0303',
  'RM-TRF-0308',
  'RM-TRF-0311',
  'RM-TRF-0312',
  'RM-TRF-0313',
  'RM-TRF-0315',
  'RM-TRF-0321',
  'RM-TRF-0322',
  'RM-TRF-0324',
  'RM-TRF-0327',
  'RM-TRF-0328',
  'RM-TRF-0330',
  'RM-TRF-0331',
  'RM-TRF-0333',
  'RM-TRF-0335',
  'RM-TRF-0336',
  'RM-TRF-0338',
  'RM-TRF-0341',
  'RM-TRF-0344',
  'RM-TRF-0348',
  'RM-TRF-0351',
  'RM-TRF-0353',
  'RM-TRF-0352',
  'RM-TRF-0358',
  'RM-TRF-0357',
  'RM-TRF-0360',
  'RM-TRF-0364',
  'RM-TRF-0368',
  'RM-TRF-0374',
  'RM-TRF-0375',
  'RM-TRF-0380',
  'RM-TRF-0382',
  'RM-TRF-0403',
  'T-0001',
  'T-0030',
  'T-0042',
  'T-0048',
  'T-0054',
  'T-0056',
  'T-0064',
  'T-0069',
  'T-0091',
  'T-0106',
  'T-0107',
  'T-0120',
  'T-0121',
  'T-0165',
  'T-0168',
  'T-0176',
  'T-0217',
  'T-0228',
  'T-0238',
  'T-0257',
  'T-0270',
  'T-0277',
  'TN-0032',
];

export const transformerSku = 'DT-0630-11KV-800V-CU-OIL-ID';

export function reviewTemplate(plant, sku) {
  if (plant !== 'NEMR' || sku !== transformerSku) return null;
  return {
    skus: candidates,
    notes: '630 kVA • 11/0.800 kV • three-phase outdoor inverter duty • copper • oil. Design review only. Verify every material, dimension and quantity against the winding schedule and drawings. Add HV and LV conductors and formers, bushings and fittings, six-step seven-position off-circuit tap changer (confirm tap range and polarity), insulation coordination and protection hardware. Confirm tank, oil fill, cooling and test requirements before submission.',
  };
}

export function attachmentProblem(wo, bom, sku) {
  if (!bom || bom.status !== 'APPROVED' || bom.isActive === false || bom.kind === 'ENGINEERING')
    return 'Choose an active, approved manufacturing BOM.';
  if (String(bom.item) !== String(wo.item?._id || wo.item) ||
      (bom.plant && String(bom.plant) !== String(wo.plant)) ||
      (bom.customer && String(bom.customer) !== String(wo.customer?._id || wo.customer)) ||
      (bom.orderPackage && String(bom.orderPackage) !== String(wo.orderPackage)))
    return 'This BOM belongs to another product, plant, customer or order package.';
  if (!bom.components?.length) return 'This BOM has no materials.';
  if (sku === transformerSku && bom.components.length === 1)
    return 'A single component cannot cover this transformer. Create a complete revision for Design approval.';
  return null;
}

export function productMismatch(wo, sku) {
  return wo.number === 'WO/NEMR/2026/00018' && sku !== transformerSku;
}
