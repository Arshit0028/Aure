import { useState } from 'react';
import { motion } from 'framer-motion';
import { ChevronLeft, ChevronRight, Search, RotateCw } from 'lucide-react';
import { EmptyState, TableSkeleton } from './primitives.jsx';

/**
 * Server-paginated table. Columns declare their own accessor and alignment so
 * every list screen in the product lines up the same way.
 */
export function DataTable({
  columns,
  rows = [],
  meta,
  loading,
  refreshing = false,
  error,
  onRowClick,
  onQueryChange,
  query = {},
  toolbar,
  emptyTitle = 'Nothing here yet',
  emptyBody,
  onReload,
  searchPlaceholder = 'Search…'
}) {
  const [term, setTerm] = useState(query.q || '');
  const page = meta?.page || 1;
  const pages = meta?.pages || 1;

  /* A phone cannot show eight columns. Where the columns have plain-text headers
     we hand every cell its own label and the stylesheet stacks the row into a
     labelled card (.grid-table--stack). A table whose headers are elements — an
     icon, a checkbox — keeps its columns and scrolls sideways instead, which
     reads better than a stack of unlabelled values. One unlabelled column is
     tolerated: it is almost always the row's actions. */
  const labels = columns.map((c) =>
    typeof c.header === 'string' || typeof c.header === 'number' ? String(c.header) : ''
  );
  const stackable = labels.filter(Boolean).length >= columns.length - 1;

  const submitSearch = (e) => {
    e.preventDefault();
    onQueryChange?.({ ...query, q: term || undefined, page: 1 });
  };

  return (
    <section className="panel" aria-busy={loading || refreshing}>
      {/* A refresh, search or next page keeps the rows on screen; this slim bar says new ones are coming. */}
      {refreshing && !loading && <div className="table-refresh" role="progressbar" aria-label="Updating" />}
      <div className="table-toolbar">
        {onQueryChange && (
          <form onSubmit={submitSearch} className="row" style={{ gap: 6 }}>
            <div className="row" style={{ gap: 6, border: '1px solid var(--line-strong)', borderRadius: 'var(--radius-sm)', padding: '0 8px', height: 32 }}>
              <Search size={14} className="muted" />
              <input
                value={term}
                onChange={(e) => setTerm(e.target.value)}
                placeholder={searchPlaceholder}
                style={{ border: 0, outline: 'none', height: 30, width: 200, background: 'transparent' }}
              />
            </div>
            <button className="btn btn-sm" type="submit">Search</button>
          </form>
        )}
        {toolbar}
        {onReload && (
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={onReload} title="Refresh">
            <RotateCw size={14} />
          </button>
        )}
      </div>

      {loading && <TableSkeleton cols={Math.min(columns.length, 6)} />}

      {!loading && error && (
        <EmptyState title="This list could not load" body={error.message} action={onReload && <button className="btn btn-sm" onClick={onReload}>Try again</button>} />
      )}

      {!loading && !error && rows.length === 0 && <EmptyState title={emptyTitle} body={emptyBody} />}

      {!loading && !error && rows.length > 0 && (
        <div className="table-wrap">
          <table className={`grid-table${stackable ? ' grid-table--stack' : ''}`}>
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.key} className={c.align === 'right' ? 'right' : ''} style={c.width ? { width: c.width } : undefined}>
                    {c.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <motion.tr
                  key={row._id || row.id || i}
                  className={onRowClick ? 'clickable' : ''}
                  onClick={() => onRowClick?.(row)}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ duration: 0.18, delay: Math.min(i * 0.012, 0.2) }}
                >
                  {columns.map((c, ci) => (
                    <td
                      key={c.key}
                      data-label={stackable ? labels[ci] || undefined : undefined}
                      className={`${c.align === 'right' ? 'right' : ''} ${c.mono ? 'cell-num' : ''}`}
                    >
                      {c.render ? c.render(row) : pick(row, c.key) ?? <span className="muted">—</span>}
                    </td>
                  ))}
                </motion.tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {meta && pages > 1 && (
        <div className="pager">
          <span>
            Page <span className="num">{page}</span> of <span className="num">{pages}</span>
            {meta.total != null && <> · <span className="num">{meta.total}</span> records</>}
          </span>
          <div className="row" style={{ marginLeft: 'auto', gap: 6 }}>
            <button className="btn btn-sm" disabled={page <= 1} onClick={() => onQueryChange?.({ ...query, page: page - 1 })}>
              <ChevronLeft size={14} /> Previous
            </button>
            <button className="btn btn-sm" disabled={page >= pages} onClick={() => onQueryChange?.({ ...query, page: page + 1 })}>
              Next <ChevronRight size={14} />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function pick(obj, path) {
  return path.split('.').reduce((a, k) => (a == null ? a : a[k]), obj);
}
