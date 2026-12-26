import { useMemo, useState } from 'react';
import { FileText, Scale, Search, ExternalLink } from 'lucide-react';

export const TC_CATEGORY_META = {
  PAYMENT: { label: 'Payment Terms', tone: 'blue' },
  DELIVERY: { label: 'Delivery & Completion', tone: 'teal' },
  BG_SECURITY: { label: 'BG, PBG & Security', tone: 'indigo' },
  LD_PENALTY: { label: 'LD & Penalties', tone: 'amber' },
  TAXES_GST: { label: 'Taxes, GST & Price Basis', tone: 'emerald' },
  WARRANTY_DLP: { label: 'Warranty & DLP', tone: 'violet' },
  INSPECTION_QC: { label: 'Inspection & Testing', tone: 'cyan' },
  SCOPE_RESPONSIBILITY: { label: 'Scope, Free Issue & Safety', tone: 'slate' },
  GENERAL: { label: 'General Conditions', tone: 'neutral' },
};

const CATEGORY_ORDER = Object.keys(TC_CATEGORY_META);

export default function TermsAndConditionsPanel({ terms = [], sources = [], onOpenPage = null }) {
  const [pdfFilter, setPdfFilter] = useState('');
  const [catFilter, setCatFilter] = useState('');
  const [query, setQuery] = useState('');

  const list = useMemo(() => (Array.isArray(terms) ? terms : []), [terms]);

  const docGroups = useMemo(() => {
    const map = new Map();
    for (const src of sources || []) {
      const id = src.id || src.sourceId || src.name;
      if (id && !map.has(id)) {
        map.set(id, { id, name: src.name || id, count: 0 });
      }
    }
    for (const t of list) {
      const id = t.sourceId || t.sourceName || 'DOC';
      if (!map.has(id)) {
        map.set(id, { id, name: t.sourceName || id, count: 0 });
      }
      map.get(id).count += 1;
    }
    return [...map.values()].filter(d => d.count > 0);
  }, [list, sources]);

  const categoryCounts = useMemo(() => {
    const counts = new Map();
    for (const t of list) {
      if (pdfFilter && (t.sourceId || t.sourceName || 'DOC') !== pdfFilter) continue;
      const cat = t.category || 'GENERAL';
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    return CATEGORY_ORDER
      .filter(k => (counts.get(k) || 0) > 0)
      .map(k => ({ key: k, label: TC_CATEGORY_META[k].label, tone: TC_CATEGORY_META[k].tone, count: counts.get(k) }));
  }, [list, pdfFilter]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return list.filter(t => {
      if (pdfFilter && (t.sourceId || t.sourceName || 'DOC') !== pdfFilter) return false;
      if (catFilter && (t.category || 'GENERAL') !== catFilter) return false;
      if (q) {
        const hay = `${t.clauseNo || ''} ${t.title || ''} ${t.text || ''} ${t.sourceName || ''} ${t.annexure || ''} ${TC_CATEGORY_META[t.category]?.label || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [list, pdfFilter, catFilter, query]);

  const hasFilter = Boolean(pdfFilter || catFilter || query.trim());

  if (!list.length) {
    return (
      <div className="tp-tc-empty" role="status">
        <Scale size={28} />
        <h3>No commercial Terms &amp; Conditions clauses detected</h3>
        <p>
          Upload the tender Award Letter (LOA), Purchase Order, or T&amp;C PDF pages alongside the BOQ schedule.
          All Payment Terms, LD, BG/PBG, Delivery, Warranty, and GST clauses are automatically separated here from BOQ line items.
        </p>
      </div>
    );
  }

  return (
    <div className="tp-tc-panel" aria-label="Terms and Conditions filter">
      <div className="tp-filter-bar">
        {docGroups.length > 0 && (
          <div className="tp-filter-row">
            <div className="tp-filter-pills" role="group" aria-label="Filter T&C by PDF document">
              <button
                type="button"
                className={'tp-filter-pill' + (!pdfFilter ? ' is-active' : '')}
                onClick={() => setPdfFilter('')}
              >
                All PDFs <small>({list.length})</small>
              </button>
              {docGroups.map(doc => (
                <button
                  type="button"
                  key={doc.id}
                  className={'tp-filter-pill' + (pdfFilter === doc.id ? ' is-active' : '')}
                  onClick={() => setPdfFilter(pdfFilter === doc.id ? '' : doc.id)}
                >
                  <FileText size={13} />
                  {doc.name.replace(/\.[^.]+$/, '')} <small>({doc.count})</small>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="tp-filter-row">
          <div className="tp-filter-pills" role="group" aria-label="Filter T&C by clause category">
            <button
              type="button"
              className={'tp-filter-pill' + (!catFilter ? ' is-active' : '')}
              onClick={() => setCatFilter('')}
            >
              All clauses <small>({categoryCounts.reduce((s, c) => s + c.count, 0)})</small>
            </button>
            {categoryCounts.map(cat => (
              <button
                type="button"
                key={cat.key}
                className={'tp-filter-pill' + (catFilter === cat.key ? ' is-active' : '')}
                onClick={() => setCatFilter(catFilter === cat.key ? '' : cat.key)}
              >
                {cat.label} <small>({cat.count})</small>
              </button>
            ))}
          </div>
          <div className="tp-tc-search-wrap">
            <Search size={14} aria-hidden="true" />
            <input
              className="tp-filter-search"
              aria-label="Search Terms and Conditions"
              placeholder="Search payment, LD, BG, warranty, GST…"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </div>
        </div>

        {hasFilter && (
          <div className="tp-filter-summary">
            <span>
              Showing <b>{filtered.length}</b> of {list.length} T&amp;C {list.length === 1 ? 'clause' : 'clauses'}
            </span>
            <button
              type="button"
              className="tp-source-link"
              onClick={() => {
                setPdfFilter('');
                setCatFilter('');
                setQuery('');
              }}
            >
              Clear T&amp;C filters
            </button>
          </div>
        )}
      </div>

      {filtered.length === 0 ? (
        <p className="tp-tc-no-match">No Terms &amp; Conditions clauses match this filter.</p>
      ) : (
        <div className="tp-tc-grid">
          {filtered.map((item, idx) => {
            const meta = TC_CATEGORY_META[item.category] || TC_CATEGORY_META.GENERAL;
            return (
              <article key={item.id || idx} className="tp-tc-card">
                <header className="tp-tc-card-head">
                  <div className="tp-tc-badges">
                    <span className={'tp-tc-badge tp-tc-tone-' + meta.tone}>{meta.label}</span>
                    {item.clauseNo && <span className="tp-tc-clause-no">Clause {item.clauseNo}</span>}
                    {item.annexure && <span className="tp-annex-badge">{item.annexure}</span>}
                  </div>
                  <div className="tp-tc-source">
                    <span>
                      {(item.sourceName || item.sourceId || '').replace(/\.[^.]+$/, '')}
                      {item.page ? ` · ${item.page.replace(/^S\d+\s*\/\s*/, '')}` : ''}
                    </span>
                    {onOpenPage && item.page && /page\s+\d+/i.test(item.page) && (
                      <button
                        type="button"
                        className="tp-source-link"
                        onClick={() => onOpenPage({ source: item.page })}
                      >
                        <ExternalLink size={12} /> Open page
                      </button>
                    )}
                  </div>
                </header>
                {item.title && <h4>{item.title}</h4>}
                <p>{item.text}</p>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
