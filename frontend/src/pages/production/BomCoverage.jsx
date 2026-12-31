import DesignDraft from "./DesignDraft.jsx";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus, Search } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState } from "../../components/primitives.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { BOM_STATUSES, BomStatusPill, bomStateDetail } from "../../components/BomStatus.jsx";
import "../../styles/product-picker.css";

/**
 * BOM status by product: every product on the Product Master that is active and not retired
 * (and every finished-goods item, and anything that already has a BOM), with where its BOM
 * stands — Not created, Draft, Pending approval, Approved, Obsolete. The same list and rules
 * as the BOM editor's product picker (GET /product-catalog/filters?for=bom).
 */
export default function BomCoverage() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [group, setGroup] = useState("");
  const params = useMemo(() => ({ for: "bom", limit: 1000, bomStatus: status || undefined, q: q.trim() || undefined, group: group || undefined }), [status, q, group]);
  const { data, loading, refreshing } = useResource("/product-catalog/filters", params, { live: ["Bom", "Item"] });
  const [review, setReview] = useState(null);
  const { data: drafts } = useResource("/product-catalog/design-drafts", null, { skip: !(can("production.read") || can("design.read")) });
  const byProduct = useMemo(() => new Map((drafts || []).map(d => [d.item, d])), [drafts]);
  const rows = data?.products || [];
  const groups = data?.facets?.find((f) => f.key === "group")?.values || [];
  const mayCreate = can("production.create");

  const action = (p) => {
    const st = p.bom || {};
    if (st.open) return <Link className="btn btn--sm" to={`/production/boms/${st.open._id}`}>Open v{st.open.version}</Link>;
    if (st.approved) return <Link className="btn btn--sm btn--ghost" to={`/production/boms/${st.approved._id}`}>Open v{st.approved.version}</Link>;
    if (mayCreate) return <button type="button" className="btn btn--sm btn--primary" onClick={() => navigate("/production/boms/new", { state: { product: p } })}><Plus size={13} /> Create BOM</button>;
    return null;
  };

  return (
    <>
      {review && <DesignDraft key={review._id} product={review} close={() => setReview(null)} />}
      <PageHeader
        eyebrow="Production · Engineering"
        title="BOM status by product"
        subtitle="Every active product with where its bill of material stands. Retired products (discontinued, obsolete) are left out — no new BOM is started for them."
        actions={<Link className="btn btn--ghost" to="/production/boms">All BOMs</Link>}
      />
      <Panel padded={false}>
        <div className="pp-filters">
          <label className="pp-search"><Search size={14} aria-hidden="true" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Code or name" aria-label="Search products" />
          </label>
          {groups.length > 1 && (
            <label className="pp-facet"><span>Group</span>
              <select value={group} onChange={(e) => setGroup(e.target.value)}>
                <option value="">All groups</option>
                {groups.map((g) => <option key={g.value} value={g.value}>{g.value} ({g.count})</option>)}
              </select>
            </label>
          )}
        </div>
        {data?.bomCounts && (
          <div className="pp-chips" role="group" aria-label="BOM status">
            <button type="button" className={`pp-chip${status ? "" : " is-on"}`} onClick={() => setStatus("")}>All <b>{data.all}</b></button>
            {BOM_STATUSES.map(([k, label]) => (
              <button key={k} type="button" className={`pp-chip${status === k ? " is-on" : ""}`} onClick={() => setStatus(status === k ? "" : k)} disabled={!data.bomCounts[k] && status !== k}>
                {label} <b>{data.bomCounts[k] || 0}</b>
              </button>
            ))}
          </div>
        )}
        <div className="pp-results" aria-busy={loading || refreshing}>
          {loading && !data ? (
            <div className="stack">{[0, 1, 2, 3].map((i) => <Skeleton key={i} height={38} />)}</div>
          ) : !rows.length ? (
            <EmptyState title="Nothing here" body={status ? "No product has that BOM status with these filters." : "No product matches. Clear the search."} />
          ) : (
            <table className="pp-table bomcov-table">
              <thead><tr><th>Product</th><th>Group</th><th>BOM</th><th className="r" /></tr></thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p._id}>
                    <td><ItemCell name={p.name} sku={p.sku} /></td>
                    <td className="pp-muted">{p.group}</td>
                    <td>
                      <BomStatusPill state={p.bom} />
                      <div className="pp-muted">{bomStateDetail(p.bom)}</div>
                      {(p.isProduct === false || (p.isProduct && !p.isManufactured)) && (
                        <div className="pp-tags">
                          {p.isProduct === false && <span className="pp-tag">not on the Product Master</span>}
                          {p.isProduct && !p.isManufactured && <span className="pp-tag" title="Writing its BOM marks it 'Production builds'">Production builds: off</span>}
                        </div>
                      )}
                    </td>
                    <td className="r"><span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>{byProduct.has(p._id) && <button type="button" className="btn btn--sm" onClick={() => setReview(p)}>
                      {byProduct.get(p._id).warning ? "Winding conflict · Review" : byProduct.get(p._id).origin === "SOURCE" ? "Review sheet" : "Design template"}
                    </button>}{action(p)}<Link className="btn btn--sm btn--ghost" to={`/production/boms/products/${p._id}`} title="Which customer, which BOM, which work order">Customers &amp; WOs</Link></span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {data && data.total > rows.length && <p className="pp-muted">Showing {rows.length} of {data.total}. Narrow the search.</p>}
        </div>
      </Panel>
    </>
  );
}
