import { useState } from "react";
import { Link } from "react-router-dom";

const SIZE = 8;

export default function OrderTasks({ rows, costing = false, mayCost, children }) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [missing, setMissing] = useState(false);
  const query = search.trim().toLowerCase();
  const result = rows.filter(w => (!missing || !w.bom) && [
    w.workOrder.number, w.item?.name, w.item?.sku, w.bom?.number, w.package?.ref, w.designNo,
  ].some(v => v && String(v).toLowerCase().includes(query)));
  const current = Math.min(page, Math.max(0, Math.ceil(result.length / SIZE) - 1));
  const first = current * SIZE;
  const shown = result.slice(first, first + SIZE);
  if (!rows.length) return <p className="twr-empty">No work orders yet.</p>;
  if (costing && !mayCost) return <p className="twr-empty">Work order estimates are available to the costing team.</p>;
  return <>
    <div className="design-toolbar">
      <input type="search" className="input" value={search} aria-label="Find work order, product or BOM"
        placeholder="Work order, product or BOM" onChange={e => { setSearch(e.target.value); setPage(0); }} />
      <button className="btn btn--sm" type="button" aria-pressed={missing}
        onClick={() => { setMissing(!missing); setPage(0); }}>
        {missing ? "Show all" : "Missing BOM"} · {missing ? rows.length : rows.filter(w => !w.bom).length}
      </button>
    </div>
    {!shown.length ? <p role="status">No matching work orders. <button type="button" className="btn btn--sm"
      onClick={() => { setMissing(false); setSearch(""); setPage(0); }}>Clear filters</button></p> :
      <div className="design-rows"><table className="twr-table">
        <thead><tr><th>Work order</th><th>BOM</th>{!costing && <><th>Revision</th><th>Drawings</th></>}<th>Actions</th></tr></thead>
        <tbody>{shown.map(w => <tr key={w.workOrder._id}>
          <td data-label="Work order"><b>{w.workOrder.number}</b><div className="twr-muted twr-small">{w.item?.name}</div>
            {w.package?._id && <Link className="twr-small mono" to={`/engineering/packages/${w.package._id}`}>{w.package.ref}</Link>}
          </td>
          <td data-label="BOM">{w.bom ? <>{w.bom.number}<div className="twr-small">v{w.bom.version} · {w.bom.status}</div></> : "Not attached"}</td>
          {!costing && <>
            <td data-label="Revision">{w.designNo || "—"}{w.designNo && <small>{w.designForOrder ? " · Order" : " · Library"}</small>}
              {w.revision && <div className="twr-small">{w.revision.revisionNo} · {w.revision.status}</div>}</td>
            <td data-label="Drawings">{w.drawings?.length ? <div className="twr-links">
              {w.drawings.map((f, i) => f.url ? <a key={i} href={f.url} target="_blank" rel="noreferrer">{f.name}</a> : <span key={i}>{f.name}</span>)}
            </div> : "None"}</td>
          </>}
          <td data-label="Actions"><div className="dw-release">
            {children?.(w)}
            {mayCost && <Link className="btn btn--sm" aria-label={`Cost sheet for ${w.workOrder.number}`} to={`/costing/work-orders/${w.workOrder._id}`}>Cost sheet</Link>}
          </div></td>
        </tr>)}</tbody>
      </table></div>}
    {!!result.length && <div className="design-pager">
      <span aria-live="polite">{first + 1}–{first + shown.length} of {result.length} work orders</span>
      {result.length > SIZE && <div>
        <button type="button" className="btn btn--sm" disabled={!current} onClick={() => setPage(current - 1)}>Previous</button>
        <button type="button" className="btn btn--sm" disabled={first + SIZE >= result.length} onClick={() => setPage(current + 1)}>Next</button>
      </div>}
    </div>}
  </>;
}
