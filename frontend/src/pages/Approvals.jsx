import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Inbox, Clock } from 'lucide-react';
import { useResource } from '../api/hooks.js';
import { PageHeader, Panel, StatusPill, EmptyState, TableSkeleton, fmtDateTime, fmtMoney } from '../components/primitives.jsx';
import { ApprovalPanel } from '../components/ApprovalPanel.jsx';
import { useAuth } from '../context/AuthContext.jsx';

const DETAIL_ROUTE = {
  SalesOrder: (id) => `/sales/orders/${id}`,
  PurchaseOrder: (id) => `/purchase/orders/${id}`,
  StoreRequisition: (id) => `/inventory/requisitions/${id}`,
  MaterialRequest: (id) => `/purchase/requests/${id}`,
  WorkOrder: (id) => `/production/work-orders/${id}`,
  Bom: (id) => `/production/boms/${id}`,
  Grn: (id) => `/inventory/grns/${id}`
};

export default function Approvals() {
  const [tab, setTab] = useState('mine');
  const { can } = useAuth();
  const { data: mine, loading: loadingMine, reload: reloadMine } = useResource('/approvals/my-queue', null, { live: true });
  const { data: all, meta, loading: loadingAll, reload: reloadAll } = useResource('/approvals', { status: 'PENDING', limit: 50 }, { live: true });
  const { data: overdue } = useResource('/approvals/overdue');
  const [selected, setSelected] = useState(null);
  const navigate = useNavigate();

  const rows = tab === 'mine' ? mine : tab === 'overdue' ? overdue : all;
  const loading = tab === 'mine' ? loadingMine : loadingAll;
  const reload = () => { reloadMine(); reloadAll(); };

  return (
    <>
      <PageHeader
        eyebrow="Workflow"
        title="Approvals"
        subtitle="You see the requests you are named on as an approver (Setup › Approval configuration) and the ones you raised. Decisions are recorded against the document and the audit trail in the same request."
      />

      <div className="tabs">
        <button className={`tab ${tab === 'mine' ? 'active' : ''}`} onClick={() => setTab('mine')}>
          Waiting on you {mine?.length ? `(${mine.length})` : ''}
        </button>
        <button className={`tab ${tab === 'all' ? 'active' : ''}`} onClick={() => setTab('all')}>
          {can('admin.approve') ? 'All pending' : 'Involving you'} {meta?.total ? `(${meta.total})` : ''}
        </button>
        <button className={`tab ${tab === 'overdue' ? 'active' : ''}`} onClick={() => setTab('overdue')}>
          Past SLA {overdue?.length ? `(${overdue.length})` : ''}
        </button>
      </div>

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1.35fr) minmax(320px, 1fr)', alignItems: 'start' }}>
        <Panel padded={false}>
          {loading && <TableSkeleton />}
          {!loading && (!rows || rows.length === 0) && (
            <EmptyState
              title={tab === 'mine' ? 'Your queue is clear' : 'Nothing pending'}
              body={tab === 'mine' ? 'Documents routed to your role or name will land here.' : 'No approval requests are open right now.'}
            />
          )}
          {!loading && rows?.map((r, i) => (
            <motion.button
              key={r._id}
              onClick={() => setSelected(r)}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: Math.min(i * 0.02, 0.2) }}
              style={{
                width: '100%', textAlign: 'left', border: 0, borderBottom: '1px solid var(--line)',
                background: selected?._id === r._id ? 'var(--surface)' : 'transparent',
                padding: '12px 14px', cursor: 'pointer', display: 'block'
              }}
            >
              <div className="spread">
                <div className="row" style={{ gap: 8 }}>
                  <Inbox size={15} className="muted" />
                  <span className="cell-key">{r.entityNumber || r.entityType}</span>
                  <span className="muted" style={{ fontSize: 12 }}>{r.entityType}</span>
                </div>
                <StatusPill value={r.status} />
              </div>
              <div className="row" style={{ marginTop: 5, gap: 12 }}>
                <span className="mono-xs muted">
                  <Clock size={11} style={{ verticalAlign: -1 }} /> raised {fmtDateTime(r.createdAt)}
                </span>
                {r.amount > 0 && <span className="mono-xs">{fmtMoney(r.amount)}</span>}
                <span className="mono-xs muted">by {r.requestedBy?.name || '—'}</span>
                <span className="mono-xs muted" style={{ marginLeft: 'auto' }}>step {r.currentStep} of {r.steps?.length}</span>
              </div>
            </motion.button>
          ))}
        </Panel>

        <Panel
          title={selected ? selected.entityNumber || 'Approval' : 'Select a request'}
          actions={selected && DETAIL_ROUTE[selected.entityType] && (
            <button className="btn btn-sm" onClick={() => navigate(DETAIL_ROUTE[selected.entityType](selected.entityId))}>
              Open document
            </button>
          )}
        >
          {!selected && <EmptyState title="Nothing selected" body="Pick a request on the left to see its chain and act on it." />}
          {selected && <ApprovalPanel requestId={selected._id} onDecided={() => { reload(); setSelected(null); }} />}
        </Panel>
      </div>
    </>
  );
}
