// Keep commercial approval separate from confirmation. Some confirmed documents
// retain DRAFT/APPROVED in status, while older imports use execution statuses.
export function openSalesFilter() {
  return {
    deletedAt: null,
    status: { $nin: ['CANCELLED', 'CLOSED', 'VOID', 'REJECTED'] },
    $or: [
      { confirmedAt: { $ne: null } },
      { status: { $in: ['CONFIRMED', 'RELEASED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'DELIVERED'] } },
    ],
    // A paid or invoiced job may still need delivery, and vice versa.
    $nor: [{
      $or: [{ invoiceStatus: 'INVOICED' }, { billingStatus: 'BILLED' }],
      $and: [{ $or: [{ dispatchStatus: 'DISPATCHED' }, { deliveryStatus: 'DELIVERED' }, { status: 'DELIVERED' }] }],
    }],
  };
}

export const openWorkFilter = () => ({
  deletedAt: null, status: { $nin: ['CANCELLED', 'COMPLETED', 'CLOSED'] },
});

export const activeWorkFilter = () => ({
  deletedAt: null, status: { $in: ['RELEASED', 'PARTIAL', 'IN_PROGRESS'] },
});

export const openPurchaseFilter = () => ({
  deletedAt: null, status: { $in: ['PENDING_APPROVAL', 'APPROVED', 'RELEASED', 'PARTIAL'] },
});
