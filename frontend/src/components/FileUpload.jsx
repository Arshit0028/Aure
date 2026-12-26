import { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Paperclip, Upload, FileText, Trash2, Download } from 'lucide-react';
import { upload as uploadFile, del } from '../api/client.js';
import { openFileAsset } from '../lib/openFileAsset.js';
import { useToast } from '../context/ToastContext.jsx';
import { fmtDateTime } from './primitives.jsx';

/**
 * Uploads through the API so Cloudinary credentials stay on the server.
 * For very large CAD files, swap to the signed direct-upload flow exposed at
 * GET /api/files/signature.
 */
export function FileUpload({ category = 'general', entityType, entityId, existing = [], onUploaded, canDelete = true }) {
  const inputRef = useRef();
  const uploading=useRef(false);
  const toast = useToast();
  const [progress, setProgress] = useState(null);
  const [openingId, setOpeningId] = useState(null);
  /*
   * Two shapes arrive here, and only one used to render.
   *
   * A FileAsset straight from /files has `secureUrl`, `originalName` and
   * `bytes`. A sub-document on a parent record — a design revision's
   * drawings[], a quotation's attachments[] — has `{ file, name, mimeType,
   * size }`, where `file` is either an id or a populated asset.
   *
   * The list read `f.secureUrl` and `f.originalName` directly, so the second
   * shape produced a link with no href and no text. The files were uploaded
   * and stored correctly; there was simply nothing to click. Normalising here
   * means every caller gets a working list whichever shape it holds.
   */
  const normalise = (f) => {
    const asset = f?.file && typeof f.file === "object" ? f.file : null;
    return {
      _id: f._id || asset?._id || f.file,
      fileId: asset?._id || (typeof f.file === "string" ? f.file : f._id),
      name: f.originalName || f.name || asset?.originalName || asset?.filename || "file",
      mimeType: f.mimeType || asset?.mimeType || null,
      url: f.secureUrl || f.url || asset?.secureUrl || null,
      bytes: f.bytes ?? f.size ?? asset?.bytes,
      createdAt: f.createdAt || f.uploadedAt || asset?.createdAt,
    };
  };

  const [files, setFiles] = useState(() => (existing || []).map(normalise));

  /*
   * Kept in step with the parent. `useState(existing)` captures the first
   * render only, so a list that arrived after a reload — which is every list
   * on a screen that fetches — never appeared. Keyed on the ids rather than
   * the array, or every parent render would reset it.
   */
  const existingKey = useMemo(
    () => (existing || []).map((f) => f?._id || f?.file).join("|"),
    [existing],
  );
  useEffect(() => {
    setFiles((existing || []).map(normalise));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingKey]);

  const handleFiles = async (list) => {
    if (!list?.length || uploading.current) return;
    const invalid=Array.from(list).find(f=>!f.size||f.size>25*1024*1024);
    if(invalid || list.length>10){
      toast.error(invalid ? `${invalid.name}: ${!invalid.size?"empty file — open and save it again":"larger than 25 MB — compress or split"}.` : "Choose up to 10 files per upload.");
      if(inputRef.current)inputRef.current.value="";
      return;
    }
    uploading.current=true;
    const form = new FormData();
    Array.from(list).forEach((f) => form.append('files', f));
    form.append('category', category);
    if (entityType) form.append('entityType', entityType);
    if (entityId) form.append('entityId', entityId);

    setProgress(0);
    try {
      const { data } = await uploadFile('/files', form, setProgress,{silent:true});
      setFiles((f) => [...data.map(normalise), ...f]);
      await onUploaded?.(data);
      toast.success(`${data.length} file${data.length > 1 ? 's' : ''} uploaded`);
    } catch (err) {
      toast.error(err);
    } finally {
      uploading.current=false;
      setProgress(null);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const remove = async (id) => {
    try {
      await del(`/files/${id}`);
      setFiles((f) => f.filter((x) => x._id !== id));
      toast.success('File removed');
    } catch (err) { toast.error(err); }
  };

  const handleOpen = async (f, { download = false } = {}) => {
    const key = `${f.fileId || f._id}:${download ? 'dl' : 'view'}`;
    setOpeningId(key);
    try {
      await openFileAsset(f, { download });
    } catch (err) {
      toast.error(err?.message || 'Could not open this file.');
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <div className="stack" style={{ gap: 10 }}>
      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); handleFiles(e.dataTransfer.files); }}
        style={{
          border: '1px dashed var(--line-strong)', borderRadius: 'var(--radius)',
          padding: 16, textAlign: 'center', background: 'var(--surface)'
        }}
      >
        <Upload size={18} className="muted" />
        <div style={{ marginTop: 6, fontSize: 13 }}>Drop files here, or</div>
        <button type="button" disabled={progress!=null} className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => inputRef.current?.click()}>
          <Paperclip size={14} /> Choose files
        </button>
        <input ref={inputRef} type="file" multiple hidden onChange={(e) => handleFiles(e.target.files)} />
        <div className="mono-xs muted" style={{ marginTop: 8 }}>PDF, images, CAD, spreadsheets · up to 25 MB each</div>
      </div>

      <AnimatePresence>
        {progress != null && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}>
            <div style={{ height: 4, background: 'var(--line)', borderRadius: 2, overflow: 'hidden' }}>
              <motion.div
                style={{ height: '100%', background: 'var(--signal)' }}
                animate={{ width: `${progress}%` }}
                transition={{ ease: 'easeOut', duration: 0.2 }}
              />
            </div>
            <div className="mono-xs muted" style={{ marginTop: 4 }}>Uploading {progress}%</div>
          </motion.div>
        )}
      </AnimatePresence>

      {files.length > 0 && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
          {files.map((f) => {
            const hasTarget = Boolean(f.fileId || f._id || f.url);
            const isBusy = openingId === `${f.fileId || f._id}:view` || openingId === `${f.fileId || f._id}:dl`;
            return (
            <li key={f._id} className="row" style={{ border: '1px solid var(--line)', borderRadius: 'var(--radius-sm)', padding: '7px 10px' }}>
              <FileText size={15} className="muted" />
              {hasTarget ? (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => handleOpen(f, { download: false })}
                  style={{ fontSize: 13, textDecoration: 'underline', background: 'none', border: 0, padding: 0, cursor: 'pointer', color: 'inherit', textAlign: 'left' }}
                >
                  {f.name}
                </button>
              ) : (
                /* Stored, but the URL did not come through — usually a parent
                   that returned the file as a bare id. Saying so beats a link
                   that goes nowhere. */
                <span style={{ fontSize: 13 }} title="Uploaded, but no link was returned for it">
                  {f.name} <span className="muted">(no preview)</span>
                </span>
              )}
              <span className="mono-xs muted">
                {f.bytes ? `${Math.round(f.bytes / 1024)} KB` : ''}
                {f.createdAt ? ` · ${fmtDateTime(f.createdAt)}` : ''}
              </span>
              {hasTarget && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={isBusy}
                  onClick={() => handleOpen(f, { download: true })}
                  title="Download"
                >
                  <Download size={14} />
                </button>
              )}
              {canDelete && (
                <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => remove(f.fileId || f._id)} title="Remove">
                  <Trash2 size={14} />
                </button>
              )}
            </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
