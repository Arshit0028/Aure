import {conflict,badRequest} from '../../utils/errors.js';

const key=value=>String(value?._id??value??'');
export function fromMatch(match) {
  if (!match?.active || !['MATCHED','APPROVED'].includes(match.status) || match.vendorBill)
    throw conflict('This match is on hold, cancelled or already linked. Refresh the order.');
  const lines=[];
  for (const item of match.lines) {
    let allocated=0;
    for (const a of item.allocations || []) {
      if (!a.grn || !a.grnLine || !Number.isFinite(a.qty) || a.qty<=0) throw conflict('Incomplete receipt allocation.');
      allocated+=a.qty;
      lines.push({grn:a.grn,grnLine:a.grnLine,quantity:a.qty,rate:item.rate,
        purchaseOrderLine:item.purchaseOrderLine,item:item.item,taxRate:item.taxRate});
    }
    if (!Number.isFinite(item.qty) || Math.abs(allocated-item.qty)>0.0005)
      throw conflict('The matched quantity is not fully allocated to posted receipts.');
  }
  return {purchaseOrder:match.purchaseOrder,supplierBillNo:match.invoiceNo,supplierBillDate:match.invoiceDate,
    invoiceTotal:match.invoiceTotal,freight:match.freight,otherCharges:match.otherCharges,
    remarks:'From '+match.number+' · '+(match.approval?.reason||match.remarks||''),lines};
}

export function checkLines(lines) {
  const seen=new Set();
  if(!Array.isArray(lines)||!lines.length) throw badRequest('Choose a receipt.');
  for(const line of lines) {
    const k=key(line.grn)+'/'+key(line.grnLine);
    if(seen.has(k)) throw conflict('A receipt line can only appear once on a bill.');
    seen.add(k);
    if(!Number.isFinite(Number(line.quantity)) || Number(line.quantity)<0.001 ||
       (line.rate!=null && (!Number.isFinite(Number(line.rate)) || Number(line.rate)<0)))
      throw badRequest('Check receipt quantity and rate.');
  }
}
export function verifyAllocation(line,gl,pl) {
  if (!pl || key(pl.item)!==key(gl.item) ||
      (gl.purchaseOrderLine && key(pl._id)!==key(gl.purchaseOrderLine)) ||
      key(line.purchaseOrderLine)!==key(pl._id) || key(line.item)!==key(pl.item))
    throw conflict('The invoice match and receipt no longer refer to the same PO line.');
  if(Number(line.taxRate)!==Number(pl.taxRate||0)) throw conflict('Invoice GST differs from the PO snapshot. Ask Accounts to reconcile it before billing.');
}
