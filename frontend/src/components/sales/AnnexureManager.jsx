import { useState } from 'react';
import { quotationsApi, attachmentsApi } from '../../api/salesApi.js';
import { StatusChip, ErrorNote } from './primitives.jsx';

/**
 * Annexure management: upload, order, include or exclude, preview the merged result.
 *
 * The order is a commercial decision, not a preference — a general arrangement drawing goes
 * before the detail sheets, the GTP before the test certificates — so it is explicit and
 * saved, rather than whatever order the files happened to be uploaded in.
 *
 * Reordering is done with buttons rather than drag-and-drop on purpose: this list is usually
 * four to eight items, the whole thing works from a keyboard, and there is nothing to learn.
 */

const KINDS = [
  ['ANNEXURE', 'Annexure'],
  ['DRAWING', 'Drawing'],
  ['GTP', 'GTP'],
  ['SPECIFICATION', 'Specification'],
  ['OTHER', 'Other']
];

const size = (bytes) => {
  if (!bytes) return '';
  const kb = bytes / 1024;
  return kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.round(kb)} KB`;
};

export default function AnnexureManager({ quotation, annexures, locked, canEdit, onChange }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [uploading, setUploading] = useState(false);

  const files = annexures?.annexures || [];

  const act = async (fn) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onChange();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const move = (index, direction) => {
    const next = [...files];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    act(() => quotationsApi.orderAnnexures(quotation._id, next.map((f) => f._id)));
  };

  /**
   * Upload goes through the application's own file endpoint first, then the returned id is
   * registered against the quotation. Keeping those separate means this module never becomes
   * a second place that knows how files are stored.
   */
  const upload = async (event) => {
    const chosen = [...event.target.files];
    if (!chosen.length) return;

    setUploading(true);
    setError(null);
    try {
      for (const file of chosen) {
        const form = new FormData();
        form.append('file', file);
        form.append('category', 'quotations');

        const res = await fetch('/api/files', { method: 'POST', body: form, credentials: 'include' });
        if (!res.ok) throw new Error(`${file.name} could not be uploaded.`);

        const body = await res.json();
        const stored = body?.data ?? body;

        await attachmentsApi.add('Quotation', quotation._id, {
          file: stored._id || stored.id,
          name: file.name,
          mimeType: file.type,
          size: file.size,
          kind: /\.(dwg|dxf)$/i.test(file.name) ? 'DRAWING' : 'ANNEXURE',
          includeInPdf: /pdf|png|jpe?g/i.test(file.type)
        });
      }
      await onChange();
    } catch (err) {
      setError(err);
    } finally {
      setUploading(false);
      event.target.value = '';
    }
  };

  return (
    <div className="s-annexures">
      <ErrorNote error={error} />

      {locked && (
        <p className="s-muted">
          This revision is locked, so its annexures are fixed — they are part of what the
          customer received. Raise a revision to change them.
        </p>
      )}

      {files.length === 0 ? (
        <p className="s-muted">
          No annexures yet. Drawings, GTPs and specifications added here are merged into the
          quotation PDF, in this order.
        </p>
      ) : (
        <ol className="s-annexures__list">
          {files.map((f, i) => (
            <li key={f._id} className={`s-annexure ${f.included ? '' : 's-annexure--excluded'}`}>
              <span className="s-annexure__pos">{i + 1}</span>

              <div className="s-annexure__body">
                <div className="s-annexure__head">
                  <a href={attachmentsApi.downloadUrl(f.file || f._id)} target="_blank" rel="noreferrer">{f.name}</a>
                  <StatusChip status={f.kind || 'ANNEXURE'} size="sm" />
                </div>
                <div className="s-annexure__meta">
                  <span>{size(f.size)}</span>
                  {f.mergeable
                    ? <span>· merged into the PDF</span>
                    : <span className="s-late">· {f.note || 'sent separately'}</span>}
                </div>
              </div>

              {canEdit && !locked && (
                <div className="s-annexure__actions">
                  <button className="btn btn--ghost btn--sm" disabled={busy || i === 0} onClick={() => move(i, -1)} title="Move up">↑</button>
                  <button className="btn btn--ghost btn--sm" disabled={busy || i === files.length - 1} onClick={() => move(i, 1)} title="Move down">↓</button>
                  <label className="s-check">
                    <input
                      type="checkbox"
                      checked={f.included}
                      disabled={busy || !f.mergeable}
                      onChange={(e) => act(() => attachmentsApi.update('Quotation', quotation._id, f._id, { includeInPdf: e.target.checked }))}
                    />
                    include
                  </label>
                  <button
                    className="btn btn--ghost btn--sm"
                    disabled={busy}
                    onClick={() => act(() => attachmentsApi.remove('Quotation', quotation._id, f._id))}
                    title="Remove"
                  >
                    ×
                  </button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}

      <div className="s-annexures__foot">
        {canEdit && !locked && (
          <label className="btn btn--ghost btn--sm">
            {uploading ? 'Uploading…' : 'Add files'}
            <input
              type="file"
              multiple
              hidden
              disabled={uploading}
              accept=".pdf,.png,.jpg,.jpeg,.dwg,.dxf,.doc,.docx,.xls,.xlsx"
              onChange={upload}
            />
          </label>
        )}

        <a className="btn btn--ghost btn--sm" href={quotationsApi.previewUrl(quotation._id)} target="_blank" rel="noreferrer">
          Preview merged PDF
        </a>

        {annexures && (
          <span className="s-muted">
            {annexures.mergeableCount} merged
            {annexures.separateCount > 0 && `, ${annexures.separateCount} sent separately`}
          </span>
        )}
      </div>
    </div>
  );
}
