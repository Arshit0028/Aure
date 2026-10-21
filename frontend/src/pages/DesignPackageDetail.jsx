import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Plus, Send, Lock, MessageSquarePlus } from 'lucide-react';
import { useResource } from '../api/hooks.js';
import { post } from '../api/client.js';
import { PageHeader, Panel, StatusPill, Skeleton, Modal, Field, TextInput, TextArea, fmtDate, fmtDateTime } from '../components/primitives.jsx';
import { ApprovalPanel } from '../components/ApprovalPanel.jsx';
import { FileUpload } from '../components/FileUpload.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import WhereUsed from '../components/WhereUsed.jsx';
import '../styles/design-package.css';

export default function DesignPackageDetail() {
  const { id } = useParams();
  const { data: pkg, loading, reload } = useResource(`/design/packages/${id}`);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [form, setForm] = useState({ changeReason: '', engineeringNotes: '', effectiveDate: '' });
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [activeId, setActiveId] = useState(null);
  const toast = useToast();
  const { can } = useAuth();

  if (loading || !pkg) return <Skeleton height={300} />;

  const revisions = pkg.revisions || [];
  const active = revisions.find((r) => r._id === activeId) || revisions[0];

  const addRevision = async () => {
    setBusy(true);
    try {
      await post(`/design/packages/${id}/revisions`, form);
      toast.success('Revision created');
      setRevisionOpen(false);
      setForm({ changeReason: '', engineeringNotes: '', effectiveDate: '' });
      reload();
    } catch (err) { toast.error(err); } finally { setBusy(false); }
  };

  const submitRevision = async () => {
    setBusy(true);
    try {
      await post(`/design/revisions/${active._id}/submit`);
      toast.success('Revision sent for approval');
      reload();
    } catch (err) { toast.error(err); } finally { setBusy(false); }
  };

  const addComment = async () => {
    if (!comment) return;
    try {
      await post(`/design/revisions/${active._id}/comment`, { text: comment });
      setComment('');
      reload();
    } catch (err) { toast.error(err); }
  };

  return (
    <>
      <PageHeader
        eyebrow="Design package"
        title={pkg.title}
        subtitle={`${pkg.code}${pkg.workOrder ? ` · linked to work order ${pkg.workOrder.number}` : ''}`}
        actions={
          <>
            <StatusPill value={pkg.status} />
            {can('design.create') && (
              <button className="btn btn-signal" onClick={() => setRevisionOpen(true)}><Plus size={14} /> New revision</button>
            )}
          </>
        }
      />

      <div className="grid dpkg-layout">
        <Panel title="Revisions" padded={false}>
          {revisions.length === 0 && <div className="empty">No revisions yet.</div>}
          {revisions.map((r) => (
            <button
              key={r._id}
              onClick={() => setActiveId(r._id)}
              style={{
                display: 'block', width: '100%', textAlign: 'left', border: 0,
                borderBottom: '1px solid var(--line)', padding: '11px 13px', cursor: 'pointer',
                background: active?._id === r._id ? 'var(--surface)' : 'transparent'
              }}
            >
              <div className="spread">
                <span className="cell-key">{r.revisionNo}</span>
                {r.frozenAt && <Lock size={12} className="muted" />}
              </div>
              <div style={{ marginTop: 4 }}><StatusPill value={r.status} /></div>
              <div className="mono-xs muted" style={{ marginTop: 4 }}>{fmtDate(r.createdAt)}</div>
            </button>
          ))}
        </Panel>

        {active ? (
          <motion.div key={active._id} className="stack" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
            <Panel
              title={`Revision ${active.revisionNo}`}
              actions={
                <>
                  <StatusPill value={active.status} />
                  {['DRAFT', 'CHANGES_REQUESTED', 'REJECTED'].includes(active.status) && can('design.create', 'design.update') && (
                    <button className="btn btn-signal btn-sm" disabled={busy} onClick={submitRevision}>
                      <Send size={13} /> Submit for approval
                    </button>
                  )}
                </>
              }
            >
              {active.frozenAt && (
                <div className="banner" style={{ marginBottom: 12 }}>
                  <Lock size={13} style={{ verticalAlign: -2 }} /> This revision was approved on {fmtDateTime(active.frozenAt)} and is frozen. Changes need a new revision.
                </div>
              )}
              <dl className="kv">
                <dt>Change reason</dt><dd>{active.changeReason || '—'}</dd>
                <dt>Engineering notes</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{active.engineeringNotes || '—'}</dd>
                <dt>Effective from</dt><dd>{fmtDate(active.effectiveDate)}</dd>
                <dt>Supersedes</dt><dd className="cell-num">{active.supersedes ? 'previous revision' : '—'}</dd>
              </dl>
            </Panel>

            <Panel title="Drawings, CAD and photos">
              {/*
                `onUploaded` is the part that was missing. FileUpload creates
                the FileAsset and stamps it with entityType DesignRevision, but
                nothing put it on `revision.drawings` — so `existing` was always
                empty and the panel carried a note telling the user to "attach
                them to the revision record", which was not a step the interface
                offered. The files went up and were effectively lost.
              */}
              <FileUpload
                category="designs"
                entityType="DesignRevision"
                entityId={active._id}
                existing={[...(active.drawings || []), ...(active.cadFiles || []), ...(active.photos || [])]}
                canDelete={!active.frozenAt}
                onUploaded={async (assets) => {
                  try {
                    await post(`/design/revisions/${active._id}/files`, {
                      files: (assets || []).map((a) => a._id).filter(Boolean),
                    });
                    reload();
                  } catch (err) {
                    toast.error(err.message || 'The files uploaded but did not attach to the revision');
                  }
                }}
              />
              {!active.frozenAt && (
                <div className="mono-xs muted" style={{ marginTop: 8 }}>
                  Files attach to {active.revisionNo} as soon as they upload. An approved revision
                  is frozen — create a new one to change its contents.
                </div>
              )}
            </Panel>

            <Panel title="Discussion">
              <div className="timeline" style={{ marginBottom: 12 }}>
                {(active.comments || []).map((c, i) => (
                  <div className="timeline-node" key={i}>
                    <span className={`timeline-dot ${c.type === 'APPROVAL' ? 'ok' : c.type === 'REJECTION' ? 'alert' : ''}`} />
                    <div className="spread">
                      <strong style={{ fontSize: 13 }}>{c.by?.name || c.byName || 'Someone'}</strong>
                      <span className="mono-xs muted">{fmtDateTime(c.at)}</span>
                    </div>
                    <div style={{ fontSize: 13 }}>{c.text}</div>
                  </div>
                ))}
                {(!active.comments || active.comments.length === 0) && <div className="muted" style={{ fontSize: 13 }}>No comments yet.</div>}
              </div>
              <div className="row">
                <input className="input" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Add a note for the reviewers" />
                <button className="btn btn-sm" onClick={addComment}><MessageSquarePlus size={14} /> Post</button>
              </div>
            </Panel>
          </motion.div>
        ) : (
          <Panel title="No revision selected"><div className="empty">Create the first revision to start the design record.</div></Panel>
        )}

        <div className="stack">
          <Panel title="Approval">
            {active ? (
              <ApprovalPanel
                requestId={active.approval?.requestId}
                decisionUrl={`/design/revisions/${active._id}/decision`}
                onDecided={reload}
              />
            ) : <div className="muted">Nothing to approve yet.</div>}
          </Panel>
          <Panel title="Package">
            <dl className="kv">
              <dt>Code</dt><dd className="cell-num">{pkg.code}</dd>
              <dt>Item</dt><dd>{pkg.item?.sku || '—'}</dd>
              <dt>Work order</dt><dd className="cell-num">{pkg.workOrder?.number || 'not linked'}</dd>
              <dt>Status</dt><dd><StatusPill value={pkg.status} /></dd>
            </dl>
          </Panel>
        </div>
      </div>

      {/* Every work order on this design's revisions, now or earlier, and what stands behind it. */}
      <div style={{ marginTop: 16 }}>
        <Panel title="Where used"><WhereUsed query={{ designPackage: id }} highlight={active?._id} /></Panel>
      </div>

      <Modal
        open={revisionOpen}
        onClose={() => setRevisionOpen(false)}
        title="New design revision"
        footer={
          <>
            <button className="btn" onClick={() => setRevisionOpen(false)}>Cancel</button>
            <button className="btn btn-signal" disabled={busy} onClick={addRevision}>Create revision</button>
          </>
        }
      >
        <Field label="Change reason" hint="Why this revision exists. Shown to every approver.">
          <TextInput value={form.changeReason} onChange={(e) => setForm({ ...form, changeReason: e.target.value })} placeholder="e.g. customer changed the belt width to 1400mm" />
        </Field>
        <Field label="Engineering notes">
          <TextArea value={form.engineeringNotes} onChange={(e) => setForm({ ...form, engineeringNotes: e.target.value })} />
        </Field>
        <Field label="Effective from">
          <TextInput type="date" value={form.effectiveDate} onChange={(e) => setForm({ ...form, effectiveDate: e.target.value })} />
        </Field>
      </Modal>
    </>
  );
}
