import { lazy, memo, Suspense, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Search, RotateCw, X } from 'lucide-react';
import { EmptyState, TableSkeleton } from './primitives.jsx';

const VirtualRows = lazy(() => import('./VirtualRows.jsx'));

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
  const page = meta?.page || 1;
  const pages = meta?.pages || 1;

  return (
    <section className="panel" aria-busy={loading || refreshing}>
      {/* A refresh, search or next page keeps the rows on screen; this slim bar says new ones are coming. */}
      {refreshing && !loading && <div className="table-refresh" role="progressbar" aria-label="Updating" />}
      <div className="table-toolbar">
        {onQueryChange && (
          <TableSearch query={query} onQueryChange={onQueryChange} searchPlaceholder={searchPlaceholder} />
        )}
        {toolbar}
        {onReload && (
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={onReload} title="Refresh" aria-label="Refresh">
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
        <Results rows={rows} columns={columns} onRowClick={onRowClick} />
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

// Refresh indicators and drawer changes can reuse the current page.
const Results = memo(function Results({ rows, columns, onRowClick }) {
  const scroll = useRef(null);
  const large = rows.length > 100;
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

  const renderRow = (row, i, measure) => (
    <tr
      ref={measure} data-index={i} aria-rowindex={i + 2}
      key={row._id || row.id || i}
      className={onRowClick ? 'clickable' : ''}
      onClick={() => onRowClick?.(row)}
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
    </tr>
  );

  return (
    <div ref={scroll} className="table-wrap" style={large ? { maxHeight: 'min(76dvh, 840px)' } : undefined}>
      <table aria-rowcount={rows.length + 1} className={`grid-table${stackable ? ' grid-table--stack' : ''}`}>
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
          {large ? (
            <Suspense fallback={<tr><td colSpan={columns.length}>Preparing rows…</td></tr>}>
              <VirtualRows rows={rows} columns={columns} scroll={scroll} renderRow={renderRow} />
            </Suspense>
          ) : rows.map((row, i) => renderRow(row, i))}
        </tbody>
      </table>
    </div>
  );
});

// Keep keystrokes local. Only committing a query should re-render the results.
function TableSearch({ query, onQueryChange, searchPlaceholder }) {
  const [term, setTerm] = useState(query.q || '');
  const timer = useRef();
  const latest = useRef();
  useEffect(() => { latest.current = { query, onQueryChange }; }, [query, onQueryChange]);
  useEffect(() => {
    setTerm(query.q || '');
    return () => clearTimeout(timer.current);
  }, [query.q]);

  const submitSearch = (e) => {
    e.preventDefault();
    clearTimeout(timer.current);
    onQueryChange?.({ ...query, q: term || undefined, page: 1 });
  };

  const clearSearch = () => {
    clearTimeout(timer.current);
    setTerm('');
    if (query.q) onQueryChange?.({ ...query, q: undefined, page: 1 });
  };

  return (
    <form onSubmit={submitSearch} className="table-search-form">
      <div className="table-search-box">
        <Search size={14} className="muted" style={{ flex: 'none' }} />
        <input
          value={term}
          onChange={(e) => {
            const next = e.target.value;
            setTerm(next);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => {
              const current = latest.current;
              if ((current.query.q || '') !== next) {
                current.onQueryChange?.({ ...current.query, q: next || undefined, page: 1 });
              }
            }, 300);
          }}
          placeholder={searchPlaceholder}
        />
        {term && (
          <button type="button" className="table-search-clear" onClick={clearSearch} aria-label="Clear search">
            <X size={13} />
          </button>
        )}
      </div>
      <button className="btn btn-sm" type="submit">Search</button>
    </form>
  );
}

function pick(obj, path) {
  return path.split('.').reduce((a, k) => (a == null ? a : a[k]), obj);
}
