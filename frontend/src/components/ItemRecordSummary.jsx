import { useEffect, useState } from "react";
import { get } from "../api/client.js";
import { fmtMoney, fmtNum } from "./primitives.jsx";

/**
 * Top of the Item master drawer: where the item stands, from live records —
 * stock (on hand / free across usable stores), GST, approved suppliers, costs.
 */
export default function ItemRecordSummary({ item }) {
  const [stock, setStock] = useState(null);
  useEffect(() => {
    let live = true;
    setStock(null);
    if (item?._id) get(`/masters/items/${item._id}/availability`, undefined, { silent: true }).then((r) => { if (live) setStock(r.data); }).catch(() => {});
    return () => { live = false; };
  }, [item?._id]);
  if (!item) return null;
  const suppliers = new Set([...(item.approvedSuppliers || []).map((a) => String(a.supplier?._id || a.supplier)), ...(item.preferredSupplier ? [String(item.preferredSupplier?._id || item.preferredSupplier)] : [])]).size;
  return (
    <dl className="item-summary">
      <div><dt>On hand</dt><dd>{stock ? fmtNum(stock.quantity, 3) : "…"}</dd></div>
      <div><dt>Free</dt><dd>{stock ? fmtNum(stock.free, 3) : "…"}</dd></div>
      <div><dt>GST</dt><dd className={item.tax ? "" : "is-missing"}>{item.tax ? `${item.tax.rate ?? "—"}%` : "not set"}</dd></div>
      <div><dt>Approved suppliers</dt><dd>{suppliers || "none"}</dd></div>
      <div><dt>Avg cost</dt><dd>{fmtMoney(item.movingAverageCost || 0)}</dd></div>
      <div><dt>Last bought</dt><dd>{item.lastPurchaseRate ? fmtMoney(item.lastPurchaseRate) : "—"}</dd></div>
    </dl>
  );
}
