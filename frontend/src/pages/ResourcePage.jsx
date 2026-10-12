import { Link } from "react-router-dom";
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useResource } from '../api/hooks.js';
import { post, patch } from '../api/client.js';
import { DataTable } from '../components/DataTable.jsx';
import { Drawer, Field, PageHeader, Select, TextArea, TextInput } from '../components/primitives.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { RESOURCES } from '../config/resources.jsx';

/** Renders any list screen described in config/resources.jsx. */
export default function ResourcePage({ resourceKey }) {
  const config = RESOURCES[resourceKey];
  /*
   * `defaultQuery` scopes a resource to a subset of its collection — the Item
   * Master to materials, for instance, which share a collection with products
   * but not a screen. It seeds the query rather than being merged on every
   * request so that a user's own filters still compose with it normally.
   */
  const [query, setQuery] = useState({ page: 1, limit: 25, ...(config.defaultQuery || {}) });
  const [creating, setCreating] = useState(false);
  const { data, meta, loading, error, reload } = useResource(config.url, query, { live: true });
  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();

  const canCreate = config.form && can(`${config.module}.create`, 'admin.create');

  const columns = useMemo(() => {
    const cols = [...config.columns];
    if (config.actions?.length) {
      cols.push({
        key: '__actions',
        header: '',
        align: 'right',
        render: (row) => (
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            {config.actions
              .filter((a) => (!a.when || a.when(row)) && (!a.permission || can(a.permission)))
              .map((a) => (
                <button
                  key={a.label}
                  className="btn btn-sm"
                  onClick={async (e) => {
                    e.stopPropagation();
                    try {
                      await post(a.path(row), {});
                      toast.success(`${a.label} done`);
                      reload();
                    } catch (err) { toast.error(err); }
                  }}
                >
                  {a.label}
                </button>
              ))}
          </div>
        )
      });
    }
    return cols;
  }, [config, can, reload, toast]);

  return (
    <>
      <PageHeader
        eyebrow={config.eyebrow}
        title={config.title}
        subtitle={config.subtitle}
        actions={canCreate ? (
          <button className="btn btn-signal" onClick={() => setCreating(true)}>
            <Plus size={15} /> New
          </button>
        ) : config.createPath && can(`${config.module}.create`, 'admin.create') ? (
          /* Resources with their own editor (e.g. BOMs) open it instead of a form. */
          <Link className="btn btn-signal" to={config.createPath}>
            <Plus size={15} /> {config.createLabel || 'New'}
          </Link>
        ) : null}
      />

      <DataTable
        columns={columns}
        rows={data || []}
        meta={meta}
        loading={loading}
        error={error}
        query={query}
        onQueryChange={setQuery}
        onReload={reload}
        onRowClick={config.detailPath ? (row) => navigate(config.detailPath(row)) : undefined}
        emptyTitle={`No ${config.title.toLowerCase()} yet`}
        emptyBody={canCreate ? 'Create the first one to get started.' : 'Records will appear here once they are created.'}
        toolbar={config.filters?.map((f) => (
          <select
            key={f.key}
            className="select"
            style={{ width: 'auto', height: 32 }}
            value={query[f.key] || ''}
            onChange={(e) => setQuery({ ...query, [f.key]: e.target.value || undefined, page: 1 })}
          >
            <option value="">All {f.label.toLowerCase()}</option>
            {f.options.map((o) => <option key={o} value={o}>{String(o).replace(/_/g, ' ')}</option>)}
          </select>
        ))}
      />

      {config.form && (
        <RecordDrawer
          open={creating}
          onClose={() => setCreating(false)}
          config={config}
          onSaved={() => { setCreating(false); reload(); }}
        />
      )}
    </>
  );
}

/* --------------------------- Create / edit drawer -------------------------- */

export function RecordDrawer({ open, onClose, config, record, onSaved }) {
  const [values, setValues] = useState(record || {});
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const set = (name, value) => setValues((v) => ({ ...v, [name]: value }));

  const save = async () => {
    setBusy(true);
    try {
      if (record?._id) await patch(`${config.url}/${record._id}`, values);
      else await post(config.url, values);
      toast.success(`${config.title.replace(/s$/, '')} saved`);
      setValues({});
      onSaved?.();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={record ? `Edit ${config.title.replace(/s$/, '').toLowerCase()}` : `New ${config.title.replace(/s$/, '').toLowerCase()}`}
      subtitle={config.eyebrow}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-signal" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        </>
      }
    >
      <div className="field-row">
        {config.form.map((f) => (
          <FormField key={f.name} field={f} value={values[f.name]} onChange={(v) => set(f.name, v)} />
        ))}
      </div>
    </Drawer>
  );
}

function FormField({ field, value, onChange }) {
  const { data: options } = useResource(
    ['lookup', 'multilookup'].includes(field.type) ? field.source : null,
    { limit: 200 },
    { skip: !['lookup', 'multilookup'].includes(field.type) }
  );
  const { data: permissionData } = useResource(field.type === 'permissions' ? '/admin/permissions' : null, null, { skip: field.type !== 'permissions' });

  if (field.type === 'boolean') {
    return (
      <Field label="">
        <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
          <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
          <span style={{ fontSize: 13 }}>{field.label}</span>
        </label>
      </Field>
    );
  }

  if (field.type === 'select') {
    return (
      <Field label={field.label} hint={field.hint}>
        <Select value={value || ''} onChange={(e) => onChange(e.target.value)} options={field.options.map((o) => ({ value: o, label: String(o).replace(/_/g, ' ') }))} />
      </Field>
    );
  }

  if (field.type === 'lookup') {
    return (
      <Field label={field.label} hint={field.hint}>
        <Select
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          options={(options || []).map((o) => ({ value: o._id, label: o[field.labelKey] || o.name || o.code }))}
        />
      </Field>
    );
  }

  if (field.type === 'multilookup') {
    const selected = Array.isArray(value) ? value : [];
    return (
      <Field label={field.label} hint={field.hint}>
        <div style={{ display: 'grid', gap: 4, maxHeight: 180, overflowY: 'auto', border: '1px solid var(--line-strong)', borderRadius: 'var(--radius-sm)', padding: 8 }}>
          {(options || []).map((o) => (
            <label key={o._id} className="row" style={{ gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={selected.includes(o._id)}
                onChange={(e) => onChange(e.target.checked ? [...selected, o._id] : selected.filter((x) => x !== o._id))}
              />
              {o[field.labelKey] || o.name}
            </label>
          ))}
        </div>
      </Field>
    );
  }

  if (field.type === 'permissions') {
    const selected = Array.isArray(value) ? value : [];
    const all = permissionData?.permissions || [];
    const byModule = all.reduce((acc, p) => {
      const [m] = p.split('.');
      (acc[m] = acc[m] || []).push(p);
      return acc;
    }, {});
    return (
      <Field label={field.label} hint="Tick the actions this role may perform. The server checks these on every request.">
        <div style={{ maxHeight: 300, overflowY: 'auto', border: '1px solid var(--line-strong)', borderRadius: 'var(--radius-sm)', padding: 10 }}>
          {Object.entries(byModule).map(([mod, perms]) => (
            <div key={mod} style={{ marginBottom: 10 }}>
              <div className="eyebrow" style={{ marginBottom: 4 }}>{mod}</div>
              <div className="row" style={{ gap: 10 }}>
                {perms.map((p) => (
                  <label key={p} className="row" style={{ gap: 4, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={selected.includes(p)}
                      onChange={(e) => onChange(e.target.checked ? [...selected, p] : selected.filter((x) => x !== p))}
                    />
                    {p.split('.')[1]}
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Field>
    );
  }

  if (field.type === 'textarea') {
    return (
      <Field label={field.label} hint={field.hint}>
        <TextArea value={value || ''} onChange={(e) => onChange(e.target.value)} />
      </Field>
    );
  }

  return (
    <Field label={field.label} hint={field.hint}>
      <TextInput
        type={field.type || 'text'}
        numeric={field.type === 'number'}
        value={value ?? ''}
        onChange={(e) => onChange(field.type === 'number' ? Number(e.target.value) : e.target.value)}
        required={field.required}
      />
    </Field>
  );
}
