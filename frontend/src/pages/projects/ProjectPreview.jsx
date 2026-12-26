import { useRef, useState } from 'react';
import { ArrowUpFromLine, CheckCircle2, ChevronRight, FileText, FolderOpen, Info, Pencil, Scale, Sparkles, UploadCloud } from 'lucide-react';
import './preview.css';

const format = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const roleNames = {
  SCHEDULE: 'Priced BOQ schedule',
  AWARD: 'Award / LOA letter',
  FREE_SUPPLY: 'Free supply list',
  QUANTITY_LIST: 'Quantity list',
  REVIEW: 'Terms & reference',
};

export function TenderUpload({ onSelect, busy, progress, compact = false, replace = false }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);

  const select = fileList => {
    setOver(false);
    if (busy || !fileList?.length) return;
    const files = Array.from(fileList);
    const hasPdf = files.some(f => /\.pdf$/i.test(f.name));
    onSelect(files, hasPdf, hasPdf);
  };

  return (
    <div
      className={'tp-upload' + (compact ? ' compact' : '') + (over ? ' over' : '')}
      onDragOver={e => {
        e.preventDefault();
        if (!busy) setOver(true);
      }}
      onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOver(false);
      }}
      onDrop={e => {
        e.preventDefault();
        select(e.dataTransfer.files);
      }}
    >
      <input
        hidden
        ref={input}
        type="file"
        aria-label="Tender documents"
        multiple
        accept=".pdf,.xlsx,.xls,.csv"
        disabled={busy}
        onChange={e => {
          select(e.target.files);
          e.target.value = '';
        }}
      />
      {busy && progress !== null ? (
        <div role="status" className="tp-progress">
          <progress aria-label="Preparing preview" max="100" value={progress < 100 ? progress : undefined} />
          <strong>{progress < 100 ? 'Uploading tender files · ' + progress + '%' : 'AI is reading your tender package…'}</strong>
          <span>Extracting exact BOQ prices, scope parts, Terms &amp; Conditions, and Raw Material Plan…</span>
        </div>
      ) : (
        <>
          {!compact && (
            <>
              <span className="tp-icon"><UploadCloud size={34} /></span>
              <h2>Drop your tender files here</h2>
              <p>Upload the BOQ schedule, Award Letter / PO, and Annexure PDFs. AI prepares the complete project, raw material plan, and T&amp;C filter automatically.</p>
            </>
          )}
          <div className="tp-read-options">
            <button
              type="button"
              className="np-btn np-btn-primary"
              disabled={busy}
              onClick={() => input.current?.click()}
            >
              <ArrowUpFromLine size={16} />
              {compact ? (replace ? 'Replace files' : 'Add files') : 'Upload tender files (AI)'}
            </button>
          </div>
          <small>PDF, Excel or CSV · Up to 8 files · 32 MB each · 64 MB total · Zero manual review required</small>
        </>
      )}
    </div>
  );
}

export default function ProjectPreview({
  inspection,
  header,
  review = null,
  awardValue = '',
  awardTaxBasis = 'UNSPECIFIED',
  rows = [],
  autoRenumbered = 0,
  aiMaterialCount = 0,
  aiMaterialLoading = false,
  termsCount = 0,
  openFiles,
  edit,
  onSelectTab,
  showSource,
  busy = false,
}) {
  const sources = inspection.sources || [];
  const missing = inspection.missingAnnexures || [];
  const total = inspection.awardTotal;
  const breakdown = inspection.awardBreakdown;
  const awardParts = inspection.awardParts || [];
  const scopeSummary = inspection.scopeSummary || [];
  const parseNum = v => {
    const s = String(v ?? '').replace(/,/g, '').trim();
    return s !== '' && Number.isFinite(Number(s)) ? Number(s) : NaN;
  };
  const awardNum = parseNum(awardValue || breakdown?.combined || total);
  const effectiveBasis = awardTaxBasis && awardTaxBasis !== 'UNSPECIFIED' ? awardTaxBasis : (inspection.awardTaxBasis || 'UNSPECIFIED');
  const basisLabel = effectiveBasis === 'INCL_GST' ? 'Incl. GST' : effectiveBasis === 'EXCL_GST' ? 'Excl. GST' : 'From award / PO';

  const boqBasic = review && Number.isSafeInteger(review.total)
    ? review.total / 100
    : parseNum(inspection.declaredTotal);
  const boqTax = review?.taxComplete && Number.isSafeInteger(review.taxTotal)
    ? review.taxTotal / 100
    : parseNum(inspection.declaredTax);
  const boqTotalIncl = Number.isFinite(boqBasic) && Number.isFinite(boqTax) ? boqBasic + boqTax : NaN;
  const comparableBoq = effectiveBasis === 'EXCL_GST' ? boqBasic : (Number.isFinite(boqTotalIncl) ? boqTotalIncl : boqBasic);
  const unattachedScope = Number.isFinite(awardNum) && Number.isFinite(comparableBoq) && awardNum - comparableBoq > 0.01
    ? awardNum - comparableBoq
    : NaN;
  const title = header.name || header.tenderNo || header.awardNo || header.poNo || 'New Tender Project';

  return (
    <section className="tp-preview" aria-label="Project preview" data-testid="project-preview">
      <header className="tp-heading">
        <div className="tp-meta">
          <span className="tp-tag"><Sparkles size={12} /> AI Project Preview</span>
          {header.tenderNo && <span>{header.tenderNo}</span>}
          {header.awardNo && <span>Award {header.awardNo}</span>}
          {header.poNo && <span>PO {header.poNo}</span>}
        </div>
        <button type="button" onClick={edit} disabled={busy}>
          <Pencil size={14} /> Edit details
        </button>
      </header>

      <h1>{title}</h1>
      <p className="tp-client">
        {[header.clientName, header.site].filter(Boolean).join(' · ') || 'Click Edit details to update client or site.'}
      </p>

      <div className="tp-stats tp-stats-4">
        {Number.isFinite(awardNum) && (
          <div>
            <span>{breakdown?.items?.length ? 'Combined Award / PO value' : 'Award / PO value'}</span>
            <strong>{format.format(awardNum)}</strong>
            <small>
              {basisLabel}
              {breakdown?.items?.length
                ? ' · ' + breakdown.items.map(i => i.name.replace(/\.pdf$/i, '').slice(0, 24) + ' ' + format.format(i.amount)).join(' + ')
                : ''}
            </small>
          </div>
        )}
        <div>
          <span>BOQ Subtotal</span>
          <strong>{Number.isFinite(boqBasic) ? format.format(boqBasic) : '—'}</strong>
          <small>Excluding GST{Number.isFinite(boqTax) ? ' · GST ' + format.format(boqTax) : ''}</small>
        </div>
        {Number.isFinite(boqTotalIncl) && (
          <div>
            <span>BOQ Total (incl. GST)</span>
            <strong>{format.format(boqTotalIncl)}</strong>
            <small>{Number.isFinite(unattachedScope) ? 'Unattached annexure scope ' + format.format(unattachedScope) : 'Exact printed PDF total'}</small>
          </div>
        )}
        <div>
          <span>Extracted Package</span>
          <strong>{rows.length} {rows.length === 1 ? 'BOQ line' : 'BOQ lines'}</strong>
          <small>
            {aiMaterialLoading
              ? 'Generating AI raw materials…'
              : aiMaterialCount > 0
                ? `${aiMaterialCount} AI raw materials`
                : 'Ready to create'}
            {termsCount > 0 ? ` · ${termsCount} T&C clauses` : ''}
          </small>
        </div>
      </div>

      {scopeSummary.length > 0 && (
        <div className="tp-scope-panel" aria-label="Detected contract scope breakdown">
          <div className="tp-scope-head">
            <strong>Detected contract scope parts</strong>
            <small>Auto-traced from this tender&apos;s documents</small>
          </div>
          <div className="tp-scope-grid">
            {scopeSummary.map(s => (
              <div key={s.part} className={'tp-scope-card tp-scope-' + s.part.toLowerCase()}>
                <span className="tp-scope-badge">{s.label}</span>
                {s.awardPaise > 0 && <strong>{format.format(s.awardPaise / 100)}</strong>}
                {s.boqCount > 0 && (
                  <div className="tp-scope-sub">
                    {s.awardPaise > 0 ? 'BOQ attached: ' : ''}
                    <b>{format.format(s.boqBasicPaise / 100)}</b> · {s.boqCount} {s.boqCount === 1 ? 'line' : 'lines'}
                  </div>
                )}
                {!s.boqCount && s.awardPaise > 0 && <div className="tp-scope-sub">Awarded scope · BOQ not attached yet</div>}
                {s.annexures?.length > 0 && <small>{s.annexures.join(', ')}</small>}
              </div>
            ))}
          </div>
          {awardParts.length > 1 && (
            <div className="tp-award-parts">
              {awardParts.map((ap, i) => (
                <span key={i} className="tp-award-chip">
                  {ap.label}: <b>{format.format(Number(ap.amount))}</b>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {autoRenumbered > 0 && (
        <div className="tp-scan-summary" role="status">
          <CheckCircle2 size={18} aria-hidden="true" />
          <div>
            <strong>Preserved {autoRenumbered} repeated tender {autoRenumbered === 1 ? 'line' : 'lines'} with unique point codes</strong>
            <p>All {rows.length} BOQ lines were retained with zero data loss.</p>
          </div>
        </div>
      )}

      {Number.isFinite(unattachedScope) && (
        <div className="tp-note" role="status">
          <Info size={18} />
          <div>
            <strong>Award / PO value includes additional annexure scope ({format.format(unattachedScope)})</strong>
            <p>Full Award / PO value ({format.format(awardNum)}, {basisLabel}) will be saved on the project alongside the attached BOQ schedule ({format.format(comparableBoq)}).</p>
          </div>
        </div>
      )}

      {missing.length > 0 && (
        <div className="tp-note" role="status">
          <Info size={18} />
          <div>
            <strong>{missing.length === 1 ? 'Annexure ' : 'Annexures '}{missing.join(', ')} referenced in award letter</strong>
            <p>You can create the project now with the attached files and upload additional annexures anytime later.</p>
          </div>
        </div>
      )}

      <div className="tp-doc-head">
        <h2>Source documents ({sources.length})</h2>
        <button type="button" onClick={openFiles} disabled={busy}>
          <FolderOpen size={15} /> Manage files
        </button>
      </div>
      <div className="tp-doc-list">
        {sources.map(s => {
          const count = sources.length === 1 ? rows.length : rows.filter(r => r.source?.startsWith(s.id + ' / ')).length;
          const tcCount = inspection.termsSummary?.bySource?.[s.id] || 0;
          return (
            <button type="button" key={s.id} disabled={busy} onClick={() => showSource(s)} className="tp-source">
              <span className="tp-file"><FileText size={19} /></span>
              <span className="tp-label">
                <b>{s.name}</b>
                <small>
                  {roleNames[s.role] || 'Reference'} · {s.pages} {s.pages === 1 ? 'page / sheet' : 'pages / sheets'}
                  {tcCount > 0 ? ` · ${tcCount} T&C clauses` : ''}
                </small>
              </span>
              <span>
                {count
                  ? count + (count === 1 ? ' line' : ' lines')
                  : tcCount > 0
                    ? tcCount + ' T&Cs'
                    : 'Reference'}
              </span>
              <ChevronRight size={16} />
            </button>
          );
        })}
      </div>

      <footer>
        <span><CheckCircle2 size={16} /> Preview ready · Click Create project below to save everything in one step.</span>
        <div className="tp-footer-jumps">
          {termsCount > 0 && onSelectTab && (
            <button type="button" className="np-btn np-btn-secondary" onClick={() => onSelectTab('terms')} disabled={busy}>
              <Scale size={14} /> Terms &amp; Conditions ({termsCount})
            </button>
          )}
          {onSelectTab && (
            <button type="button" className="np-btn np-btn-secondary" onClick={() => onSelectTab('boq')} disabled={busy}>
              Preview BOQ
            </button>
          )}
        </div>
      </footer>
    </section>
  );
}
