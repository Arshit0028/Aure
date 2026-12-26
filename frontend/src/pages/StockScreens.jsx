import { Link } from 'react-router-dom';
import { useState } from 'react';
import { ArrowDownRight, ArrowUpRight, LayoutGrid, List } from 'lucide-react';
import { useResource } from '../api/hooks.js';
import { GroupTabs } from '../components/GroupTabs.jsx';
import { DataTable } from '../components/DataTable.jsx';
import { PageHeader, Panel, StatusPill, fmtDate, fmtDateTime, fmtMoney, fmtNum, EmptyState, TableSkeleton } from '../components/primitives.jsx';
import ItemCell from '../components/ItemCell.jsx';
import '../styles/easy-workspace.css';

/** The stock ledger: every movement, immutable, with the balance it produced. */
export function StockLedger() {
  const [query, setQuery] = useState({ page: 1, limit: 50 });
  const { data, meta, loading, refreshing, error, reload } = useResource('/inventory/ledger', query);
  const { data: warehouses } = useResource('/masters/warehouses', { limit: 50 });

  const columns = [
    { key: 'postedAt', header: 'Posted', mono: true, render: (r) => fmtDateTime(r.postedAt) },
    { key: 'item.name', header: 'Item', render: (r) => <ItemCell item={r.item} /> },
    { key: 'warehouse.code', header: 'Warehouse', mono: true },
    { key: 'batchNo', header: 'Batch', mono: true },
    { key: 'movementType', header: 'Movement', render: (r) => <StatusPill value={r.movementType} tone="neutral" /> },
    {
      key: 'signedQuantity', header: 'Quantity', align: 'right', mono: true,
      render: (r) => (
        <span style={{ color: r.direction === 'IN' ? 'var(--ok)' : 'var(--alert)' }}>
          {r.direction === 'IN' ? <ArrowDownRight size={12} style={{ verticalAlign: -1 }} /> : <ArrowUpRight size={12} style={{ verticalAlign: -1 }} />}
          {fmtNum(r.quantity, 3)}
        </span>
      )
    },
    { key: 'unitCost', header: 'Unit cost', align: 'right', mono: true, render: (r) => fmtMoney(r.unitCost) },
    { key: 'balanceAfter', header: 'Balance after', align: 'right', mono: true, render: (r) => fmtNum(r.balanceAfter, 3) },
    { key: 'referenceNumber', header: 'Reference', mono: true },
    { key: 'postedBy.name', header: 'By' }
  ];

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="Stock ledger"
        subtitle="Append-only. Corrections are posted as new movements, never as edits."
      />
      <DataTable
        columns={columns}
        rows={data || []}
        meta={meta}
        loading={loading}
        refreshing={refreshing}
        error={error}
        query={query}
        onQueryChange={setQuery}
        onReload={reload}
        searchPlaceholder="Reference, batch or serial"
        emptyTitle="No movements recorded"
        emptyBody="Post a goods receipt, issue or adjustment to see entries here."
        toolbar={
          <>
            <select className="select" style={{ width: 'auto', height: 32 }} value={query.warehouse || ''} onChange={(e) => setQuery({ ...query, warehouse: e.target.value || undefined, page: 1 })}>
              <option value="">All warehouses</option>
              {(warehouses || []).map((w) => <option key={w._id} value={w._id}>{w.code}</option>)}
            </select>
            <select className="select" style={{ width: 'auto', height: 32 }} value={query.direction || ''} onChange={(e) => setQuery({ ...query, direction: e.target.value || undefined, page: 1 })}>
              <option value="">In and out</option>
              <option value="IN">Receipts only</option>
              <option value="OUT">Issues only</option>
            </select>
            <input type="date" className="input" style={{ width: 'auto', height: 32 }} value={query.from || ''} onChange={(e) => setQuery({ ...query, from: e.target.value || undefined, page: 1 })} />
          </>
        }
      />
    </>
  );
}

/* The batch view: each batch in each store, FIFO order. Also shown inside Stock on hand (embedded). */
export function StockBalances({ embedded = false } = {}) {
  const [warehouse, setWarehouse] = useState('');
  const [group, setGroup] = useState('');
  const [q, setQ] = useState({ page: 1, limit: 100 });
  const [inUseOnly, setInUseOnly] = useState(false);
  const { data, meta, loading, refreshing, error, reload } = useResource('/inventory/balances', {
    ...q, warehouse: warehouse || undefined, group: group || undefined, inUse: inUseOnly || undefined,
  }, { live: ['StockLedgerEntry', 'Grn', 'MaterialIssue', 'StoreRequisition', 'inventory'] });
  const { data: warehouses } = useResource('/masters/warehouses', { limit: 50 });
  const totalValue = meta?.totalValue ?? 0;

  return (
    <>
      {embedded
        ? <p className="muted" style={{ margin: '0 0 8px', fontSize: 13 }}>{`${meta?.batchCount || 0} batch balances${group ? ' in this group' : ''} · ${fmtMoney(totalValue)} at moving average`}</p>
        : <PageHeader
          eyebrow="Store"
          title="Stock by batch"
          subtitle={`${meta?.batchCount || 0} item-warehouse balances${group ? ' in this group' : ''} · ${fmtMoney(totalValue)} at moving average`}
        />}
      <GroupTabs value={group} onChange={(g) => { setGroup(g || ''); setQ((x) => ({ ...x, page: 1 })); }} />
      <DataTable
        columns={[
          { key: 'item.name', header: 'Item', render: (r) => <ItemCell item={r.item} /> },
          { key: 'item.materialGroup.code', header: 'Group', render: (r) => r.item?.materialGroup ? <span className="grp-tag"><b>{r.item.materialGroup.code}</b></span> : <span className="muted">—</span> },
          { key: 'warehouse.code', header: 'Warehouse', mono: true },
          { key: 'batchNo', header: 'Batch (FIFO)', render: (r) => (
            <span className="batch-cell">
              <span className="mono-xs">{r.batchNo || 'unbatched'}</span>
              {r.fifo?.issuingNow
                ? <span className="pill pill--ok" title="The next issue of this item from this store draws from this batch first">In use · issue first</span>
                : r.fifo ? <span className="pill pill--neutral" title="Issued after the batches before it are used up">Next {r.fifo.rank} of {r.fifo.of}</span> : null}
              {r.receivedAt && <span className="muted cr-small">received {fmtDate(r.receivedAt)}{r.lastIssuedAt ? ` · last issued ${fmtDate(r.lastIssuedAt)}` : ''}</span>}
            </span>
          ) },
          { key: 'quantity', header: 'On hand', align: 'right', mono: true, render: (r) => fmtNum(r.quantity, 3) },
          { key: 'reserved', header: 'Reserved', align: 'right', mono: true, render: (r) => fmtNum(r.reserved, 3) },
          { key: 'free', header: 'Free', align: 'right', mono: true, render: (r) => fmtNum((r.quantity || 0) - (r.reserved || 0), 3) },
          { key: 'avgCost', header: 'Avg cost', align: 'right', mono: true, render: (r) => fmtMoney(r.avgCost) },
          { key: 'valuation', header: 'Value', align: 'right', mono: true, render: (r) => fmtMoney(r.valuation) },
          { key: 'lastMovementAt', header: 'Last moved', mono: true, render: (r) => fmtDate(r.lastMovementAt) }
        ]}
        rows={data || []}
        meta={meta} refreshing={refreshing} error={error}
        query={q}
        onQueryChange={setQ}
        loading={loading}
        onReload={reload}
        emptyTitle="No stock on hand"
        emptyBody="Post an opening balance or a goods receipt to build the picture."
        toolbar={<>
          <select className="select" style={{ width: 'auto', height: 32 }} value={warehouse} onChange={(e) => { setWarehouse(e.target.value); setQ(x => ({ ...x, page: 1 })); }}>
            <option value="">All warehouses</option>
            {(warehouses || []).map((w) => <option key={w._id} value={w._id}>{w.code} — {w.name}</option>)}
          </select>
          <label className="row" style={{ gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={inUseOnly} onChange={(e) => { setInUseOnly(e.target.checked); setQ((x) => ({ ...x, page: 1 })); }} />
            Batches in use only
          </label>
        </>}
      />
    </>
  );
}

export function LowStock() {
  const [query, setQuery] = useState({ page: 1, limit: 50 });
  const { data, meta, loading, refreshing, error, reload } = useResource('/inventory/low-stock', query);
  return (
    <>
      <PageHeader eyebrow="Store" title="Low stock" subtitle="Items at or below their reorder level or minimum." />
      <DataTable
        columns={[
          { key: 'name', header: 'Item', render: (r) => <ItemCell name={r.name} sku={r.sku} /> },
          { key: 'type', header: 'Type', render: (r) => <StatusPill value={r.type} /> },
          { key: 'onHand', header: 'On hand', align: 'right', mono: true, render: (r) => fmtNum(r.onHand, 2) },
          { key: 'reorderLevel', header: 'Reorder at', align: 'right', mono: true },
          { key: 'minStock', header: 'Minimum', align: 'right', mono: true }
        ]}
        rows={data || []} meta={meta} query={query} onQueryChange={setQuery}
        refreshing={refreshing} error={error}
        loading={loading}
        onReload={reload}
        emptyTitle="Nothing is running low"
        emptyBody="Every item with a reorder level is above it."
      />
    </>
  );
}

export function ReorderSuggestions() {
  const [query, setQuery] = useState({ page: 1, limit: 50 });
  const { data, meta, loading, refreshing, error, reload } = useResource('/purchase/reorder-suggestions', query);
  return (
    <>
      <PageHeader eyebrow="Purchase" title="Reorder suggestions" subtitle="Driven by reorder levels against current stock. Nothing is ordered automatically." />
      <DataTable
        columns={[
          { key: 'item.name', header: 'Item', render: (r) => <ItemCell item={r.item} /> },
          { key: 'onHand', header: 'On hand', align: 'right', mono: true, render: (r) => fmtNum(r.onHand, 2) },
          { key: 'reorderLevel', header: 'Reorder at', align: 'right', mono: true },
          { key: 'suggestedQty', header: 'Suggested', align: 'right', mono: true, render: (r) => fmtNum(r.suggestedQty, 2) },
          { key: 'leadTimeDays', header: 'Lead time', align: 'right', mono: true },
          { key: 'preferredSupplier.name', header: 'Preferred supplier' }
        ]}
        rows={data || []} meta={meta} query={query} onQueryChange={setQuery}
        refreshing={refreshing} error={error}
        loading={loading}
        onReload={reload}
        emptyTitle="No reorders suggested"
      />
    </>
  );
}

/** MRP netting: demand from sales and released work orders against free stock. */
export function MrpPlanner() {
  const [viewMode, setViewMode] = useState('cards');
  const { data, loading, refreshing, error, reload } = useResource(
    '/production/mrp/suggestions', undefined, { reportLiveError: true },
  );

  if (loading) return <><PageHeader eyebrow="Production" title="MRP planner" /><Panel padded={false}><TableSkeleton /></Panel></>;

  // The shared hook keeps its last result on a failed refresh. Stale rows
  // and an unverified empty plan must never be presented as current demand.
  const verified = !error && Array.isArray(data);
  const rows = verified ? data : [];
  const buy = rows.filter((r) => r.action === 'BUY');
  const make = rows.filter((r) => r.action === 'MAKE');

  return (
    <>
      <PageHeader
        eyebrow="Production"
        title="MRP planner"
        subtitle="Net requirement from open sales orders and released work orders. Suggestions only — a planner decides."
        actions={<>
          <div className="prod-view-toggle" role="group" aria-label="View layout">
            <button type="button" className={viewMode === 'cards' ? 'is-on' : ''} onClick={() => setViewMode('cards')}><LayoutGrid size={13} /> Cards</button>
            <button type="button" className={viewMode === 'list' ? 'is-on' : ''} onClick={() => setViewMode('list')}><List size={13} /> Table</button>
          </div>
          <button className="btn" disabled={refreshing} onClick={reload}>{refreshing ? "Recalculating…" : "Recalculate"}</button>
          <Link className="btn btn--primary" to="/production/mrp/coverage">Review supply coverage</Link>
        </>}
      />

      {!verified && <p role="alert">Unable to verify current shortages. Recalculate before using these suggestions.</p>}
      {verified && !refreshing && rows.length === 0 && (
        <Panel><EmptyState title="Nothing is short" body="Free stock covers every open demand right now." /></Panel>
      )}

      {rows.length > 0 && (
        <div className="stack" style={{ gap: 14 }}>
          <Panel title={`Buy — ${buy.length} item${buy.length === 1 ? '' : 's'}`} padded={false}>
            <SuggestionList rows={buy} action="Buy" viewMode={viewMode} />
          </Panel>
          <Panel title={`Make — ${make.length} item${make.length === 1 ? '' : 's'}`} padded={false}>
            <SuggestionList rows={make} action="Make" viewMode={viewMode} />
          </Panel>
        </div>
      )}
    </>
  );
}

function SuggestionList({ rows, action, viewMode }) {
  if (!rows.length) return <div className="empty">Nothing in this bucket.</div>;
  if (viewMode === 'cards') {
    return (
      <div className="prod-card-grid">
        {rows.map((r) => (
          <article key={r.item.id} className="prod-card">
            <div className="prod-card__head">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 650, fontSize: 14, overflowWrap: 'anywhere' }}>{r.item?.name || '—'}</div>
                <div className="mono-xs muted">{r.item?.sku}</div>
              </div>
              <StatusPill value={action} tone={action === 'Buy' ? 'warn' : 'info'} />
            </div>

            <div className="prod-card__metrics prod-card__metrics--4">
              <div className="prod-card__metric"><small>Required</small><strong>{fmtNum(r.required, 2)}</strong></div>
              <div className="prod-card__metric"><small>Free</small><strong>{fmtNum(r.free, 2)}</strong></div>
              <div className="prod-card__metric"><small>Shortage</small><strong style={{ color: 'var(--alert)' }}>{fmtNum(r.shortage, 2)}</strong></div>
              <div className="prod-card__metric"><small>Suggested</small><strong>{fmtNum(r.suggestedQty, 2)}</strong></div>
            </div>

            {r.sources?.length > 0 && (
              <div style={{ display: 'grid', gap: 4 }}>
                <span className="muted" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.03em' }}>Driven by</span>
                <div className="prod-card__chips">
                  {r.sources.slice(0, 4).map((s) => (
                    <span key={s} className="prod-card__chip">{s}</span>
                  ))}
                  {r.sources.length > 4 && <span className="prod-card__chip">+{r.sources.length - 4} more</span>}
                </div>
              </div>
            )}
          </article>
        ))}
      </div>
    );
  }
  return (
    <div className="table-wrap">
      <table className="grid-table">
        <thead>
          <tr>
            <th>Item</th>
            <th className="right">Required</th>
            <th className="right">Free</th>
            <th className="right">Shortage</th>
            <th className="right">Suggested</th>
            <th>Driven by</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.item.id}>
              <td><ItemCell item={r.item} /></td>
              <td className="right cell-num">{fmtNum(r.required, 2)}</td>
              <td className="right cell-num">{fmtNum(r.free, 2)}</td>
              <td className="right cell-num" style={{ color: 'var(--alert)' }}>{fmtNum(r.shortage, 2)}</td>
              <td className="right cell-num">{fmtNum(r.suggestedQty, 2)}</td>
              <td className="mono-xs muted">{r.sources.slice(0, 2).join(', ')}{r.sources.length > 2 ? ` +${r.sources.length - 2}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
