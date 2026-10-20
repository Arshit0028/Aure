import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { PageHeader, Panel } from "../../components/primitives.jsx";
import ProductPicker from "../../components/ProductPicker.jsx";
import WhereUsed from "../../components/WhereUsed.jsx";

/**
 * Production › Engineering › Where used: pick a product, see every work order built (or being
 * built) to each of its BOM versions — with the customer, lead, accepted quotation, sales order,
 * production batches and approvals behind it.
 */
export default function WhereUsedPage() {
  const [params, setParams] = useSearchParams();
  const [product, setProduct] = useState(params.get("item") ? { _id: params.get("item"), name: params.get("name") || "" } : null);
  return (
    <>
      <PageHeader eyebrow="Production · Engineering" title="BOM where used"
        subtitle="Every work order on a product's BOM versions, now or earlier — customer, lead, accepted quotation, sales order, production batches and approvals. A work order keeps the revision it was built to." />
      <Panel title="Product">
        <ProductPicker scope="bom" heading="Choose the product" label="Choose the product…"
          value={product ? `${product.name || ""}${product.sku ? ` — ${product.sku}` : ""}` : ""}
          onPick={(p) => { setProduct(p); setParams({ item: p._id, name: p.name }); }} />
      </Panel>
      {product && <Panel title="Where used"><WhereUsed query={{ item: product._id }} /></Panel>}
    </>
  );
}
