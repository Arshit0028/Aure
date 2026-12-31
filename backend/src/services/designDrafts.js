// Review data lives outside Bom. Planning, reservations and shop-floor issue
// must only see approved revisions through the existing manufacturing workflow.
export function draftFilter(context, product) {
  if (!context?.working || !context.isLegacy || !product?.sku || !product._id) return null;
  if (String(context.working) !== String(context.legacy)) return null;
  if (product.plant && String(product.plant) !== String(context.working)) return null;
  if (!product.isProduct || product.isActive === false || product.productStatus !== 'ACTIVE') return null;
  return { plant: context.legacy, item: product._id, sku: product.sku, status: 'DESIGN_REVIEW' };
}

export function reviewSheets(draft) {
  const { sku, variant, source, warning, rows, digest } = draft;
  const suggestions = new Map((draft.links || []).map(link => [link.row, link.sku]));
  return {
    Review: [
      ['DESIGN REVIEW ONLY', 'Do not issue material from this workbook.'],
      ['Product', sku], ['Variant', variant], ['Source', source],
      ['Source SHA-256', digest || 'No source workbook'],
      ['Review', warning || 'Verify each specification, unit and quantity before matching stock.'],
      ['Next step', 'Resolve all flags. Import the checked Materials tab in the BOM editor and submit for approval.'],
    ],
    Materials: [
      ['Item Name', 'Quantity', 'Unit', 'Section', 'Row', 'Review note', 'Candidate SKU'],
      ...rows.map(([n, section, name, qty, unit, flag]) => [name, qty, unit, section, n, flag, suggestions.get(n) || '']),
    ],
  };
}
