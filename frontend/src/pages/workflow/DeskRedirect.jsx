import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "../../context/AuthContext.jsx";

/**
 * The old Plant flow lists (/workflow/requisitions, /workflow/rfqs) — round 65. Plant flow tracks
 * the work order queue only; purchase requisitions and RFQs are worked on their own desks. A link
 * kept from before opens the person's own desk: Purchase, else the store's, else the read-only list.
 */
export default function DeskRedirect({ kind, fallback }) {
  const { can } = useAuth();
  const { search } = useLocation();
  const purchase = can("purchase.read");
  const store = can("inventory.create", "inventory.update");
  if (kind === "requisitions") {
    if (store && !can("purchase.approve", "purchase.update", "purchase.create")) return <Navigate to={`/inventory/purchase-requisitions${search}`} replace />;
    if (purchase) return <Navigate to={`/purchase/requests${search}`} replace />;
    if (store) return <Navigate to={`/inventory/purchase-requisitions${search}`} replace />;
  }
  if (kind === "rfqs" && purchase) return <Navigate to={`/purchase/rfqs${search}`} replace />;
  return fallback;
}
