// These aliases identify known plant roles, never a user's authorization.
// Documents and stock remain linked to the actual Plant ObjectId.
export const NATIONAL_CODES = Object.freeze(['NILS', 'NILS002']);
export const NEMR_CODES = Object.freeze(['NEMR', 'NEMR001']);
export const isNationalCode = code => NATIONAL_CODES.includes(code);
export const isNemrCode = code => NEMR_CODES.includes(code);

export function resolveWorkspaceIds(plants) {
  function resolve(codes) {
    const owners = plants.filter(p => p.isActive !== false && codes.includes(p.code));
    if (owners.length > 1) throw Object.assign(
      new Error('Multiple active plants match ' + codes.join(' or ') + '. Verify plant ownership in Setup.'),
      { status: 409, statusCode: 409, code: 'PLANT_CODE_CONFLICT', expose: true },
    );
    return owners[0]?._id;
  }
  return { national: resolve(NATIONAL_CODES), nemr: resolve(NEMR_CODES) };
}

// Only operational series use the current display code. Special civil SKUs,
// mail configuration keys and issued document numbers are durable identifiers.
export function previousNumberSegment(segment) {
  const [code, suffix] = segment.split('/');
  const previous = code === NATIONAL_CODES[0] ? NATIONAL_CODES[1]
    : code === NEMR_CODES[0] ? NEMR_CODES[1] : null;
  return previous && (!suffix || suffix === 'DIRECT') ? previous + (suffix ? '/DIRECT' : '') : null;
}
