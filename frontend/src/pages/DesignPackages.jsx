import { useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useResource } from '../api/hooks.js';
import { post } from '../api/client.js';
import { DataTable } from '../components/DataTable.jsx';
import { PageHeader, StatusPill, Drawer, Field, Select, TextInput, TextArea, fmtDate } from '../components/primitives.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';

export default function DesignPackages() {
  const [query, setQuery] = useState({ page: 1, limit: 25 });
  const selectedProduct=useLocation().state?.product;
  const [creating, setCreating] = useState(Boolean(selectedProduct));
  const [form, setForm] = useState({ title: selectedProduct?.name || '', item: selectedProduct?._id || '', workOrder: '', notes: '' });
  const { data, meta, loading, error, reload } = useResource('/design/packages', query);
  const { data: items } = useResource(creating ? '/masters/items' : null, { limit: 200, type: 'FG' }, { skip: !creating });
  const { data: workOrders } = useResource(creating ? '/production/work-orders' : null, { limit: 100 }, { skip: !creating });
  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();

  const create = async () => {
    try {
      const { data: pkg } = await post('/design/packages', {
        title: form.title,
        item: form.item || undefined,
        workOrder: form.workOrder || undefined,
        notes: form.notes
      });
      toast.success(`Design package ${pkg.code} created`);
      setCreating(false);
      navigate(`/design/packages/${pkg._id}`);
    } catch (err) { toast.error(err); }
  };

  return (
    <>
      <PageHeader
        eyebrow="Design engineering"
        title="Design packages"
        subtitle="Controlled drawings and revisions. Approved revisions freeze; a work order will not release without one."
        actions={can('design.create') && <button className="btn btn-signal" onClick={() => setCreating(true)}><Plus size={15} /> New package</button>}
      />

      <DataTable
        columns={[
          { key: 'code', header: 'Code', mono: true },
          { key: 'title', header: 'Title' },
          { key: 'item.sku', header: 'Item', mono: true },
          { key: 'customerName', header: 'Customer', render: (r) => (r.customerName ? <span>{r.customerName}{r.customerCode ? <span className="mono" style={{ opacity: 0.7 }}> · {r.customerCode}</span> : null}{r.salesOrderNumber ? <div className="mono" style={{ fontSize: 11, opacity: 0.7 }}>{r.salesOrderNumber}</div> : null}</span> : '—') },
          { key: 'workOrder.number', header: 'Work order', mono: true },
          { key: 'currentRevision.revisionNo', header: 'Current rev', mono: true },
          { key: 'currentRevision.effectiveDate', header: 'Effective', mono: true, render: (r) => fmtDate(r.currentRevision?.effectiveDate) },
          { key: 'status', header: 'Status', render: (r) => <StatusPill value={r.status} /> }
        ]}
        rows={data || []}
        meta={meta}
        loading={loading}
        error={error}
        query={query}
        onQueryChange={setQuery}
        onReload={reload}
        onRowClick={(row) => navigate(`/design/packages/${row._id}`)}
        emptyTitle="No design packages"
        emptyBody="Create one to attach controlled drawings to a work order."
      />

      <Drawer
        open={creating}
        onClose={() => setCreating(false)}
        title="New design package"
        subtitle="Design engineering"
        footer={
          <>
            <button className="btn" onClick={() => setCreating(false)}>Cancel</button>
            <button className="btn btn-signal" disabled={!form.title} onClick={create}>Create package</button>
          </>
        }
      >
        <Field label="Title" hint="What this package covers, in the plant's own words.">
          <TextInput value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Conveyor 1200mm — customer special" />
        </Field>
        <Field label="Product">
          <Select value={form.item} onChange={(e) => setForm({ ...form, item: e.target.value })} options={[...(selectedProduct&&!(items||[]).some(i=>i._id===selectedProduct._id)?[selectedProduct]:[]),...(items||[])].map((i) => ({ value: i._id, label: `${i.sku} — ${i.name}` }))} />
        </Field>
        <Field label="Work order" hint="Optional now; you can link it later, but before release.">
          <Select value={form.workOrder} onChange={(e) => setForm({ ...form, workOrder: e.target.value })} options={(workOrders || []).map((w) => ({ value: w._id, label: w.number }))} />
        </Field>
        <Field label="Notes"><TextArea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></Field>
      </Drawer>
    </>
  );
}
