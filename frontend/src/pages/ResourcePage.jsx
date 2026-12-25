import GstinLookup from '../components/GstinLookup.jsx';
import { Link } from "react-router-dom";
import { useEffect, useMemo, useState } from 'react';
import { GroupTabs } from '../components/GroupTabs.jsx';
import { get } from '../api/client.js';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Pencil, Plus, Paperclip } from 'lucide-react';
import { useResource } from '../api/hooks.js';
import { post, patch, baseURL } from '../api/client.js';
import { sendSealed } from '../lib/passwordSeal.js';
import { DataTable } from '../components/DataTable.jsx';
import { Drawer, Field, PageHeader, Select, StatusPill, TextArea, TextInput, fmtDate, fmtMoney } from '../components/primitives.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { RESOURCES } from '../config/resources.jsx';
import UnitChangeDialog from '../components/UnitChangeDialog.jsx';
import { PoPaymentTermsTracker } from '../components/purchase/PoPaymentTermsPanel.jsx';

/** Renders any list screen described in config/resources.jsx. */
/* `above`: an optional panel between the page header and the list (e.g. what is waiting to be done). */
export default function ResourcePage({ resourceKey, above = null }) {
  const config = RESOURCES[resourceKey];
  /*
   * `defaultQuery` scopes a resource to a subset of its collection — the Item
   * Master to materials, for instance, which share a collection with products
   * but not a screen. It seeds the query rather than being merged on every
   * request so that a user's own filters still compose with it normally.
   */
  const [query, setQuery] = useState({ page: 1, limit: 25, ...(config.defaultQuery || {}) });
  const [creating, setCreating] = useState(false);
  /* `editable` resources open a row in the same drawer, loaded in full, to view or edit. */
  const [editing, setEditing] = useState(null);
  const { data, meta, loading, refreshing, error, reload } = useResource(config.url, query, { live: true });
  const navigate = useNavigate();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const { can } = useAuth();

  const canCreate = config.form && can(`${config.module}.create`, 'admin.create');
  const canEdit = config.form && can(`${config.module}.update`, 'admin.update');
  const openRecord = async (row) => {
    try {
      const { data: full } = await get(`${config.url}/${row._id}`, undefined, { silent: true });
      setEditing(full || row);
    } catch (err) { if (config.explicitEdit) toast.error(err); else setEditing(row); }
  };

  useEffect(() => {
    const id = searchParams.get("edit");
    if (!config.explicitEdit || !id || !canEdit) return;
    openRecord({ _id: id });
    const next = new URLSearchParams(searchParams);
    next.delete("edit");
    setSearchParams(next, { replace: true });
  }, [config, canEdit, searchParams]);

  const columns = useMemo(() => {
    const cols = [...config.columns];
    if (config.explicitEdit && canEdit) cols.push({ key: "__edit", header: "Actions", align: "right", render: row => (
      <button className="btn btn-sm" onClick={e => { e.stopPropagation(); openRecord(row); }}><Pencil size={13} /> Edit</button>
    ) });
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
  }, [config, can, canEdit, reload, toast]);

  return (
    <>
      <PageHeader
        eyebrow={config.eyebrow}
        title={config.title}
        subtitle={config.subtitle}
        actions={canCreate ? (
          <div className="btn-row">
            {config.headerExtra?.({ query, reload, can })}
            <button className="btn btn-signal" onClick={() => setCreating(true)}>
              <Plus size={15} /> New
            </button>
          </div>
        ) : config.createPath && can(...(config.createPermissions || [`${config.module}.create`]), 'admin.create') ? (
          /* Resources with their own editor (e.g. BOMs) open it instead of a form. */
          <Link className="btn btn-signal" to={config.createPath}>
            <Plus size={15} /> {config.createLabel || 'New'}
          </Link>
        ) : null}
      />

      {above}
      {resourceKey==="vendorBills" && can("accounts.read", "purchase.read") && <PoPaymentTermsTracker onCreated={reload} />}
      {resourceKey==="vendorBills" && can("accounts.read") && <AccountsInbox/>}

      {config.groupTabs && (
        <GroupTabs value={query.materialGroup} onChange={(g) => setQuery({ ...query, materialGroup: g || undefined, page: 1 })} />
      )}

      <DataTable
        searchPlaceholder={['purchaseOrders', 'servicePurchaseOrders'].includes(resourceKey) ? 'PO no., supplier name or code' : undefined}
        columns={columns}
        rows={data || []}
        meta={meta}
        loading={loading}
        refreshing={refreshing}
        error={error}
        query={query}
        onQueryChange={setQuery}
        onReload={reload}
        onRowClick={config.detailPath ? (row) => navigate(config.detailPath(row)) : config.editable && config.form ? openRecord : undefined}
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
      {config.form && config.editable && (
        <RecordDrawer
          open={Boolean(editing)}
          record={editing}
          readOnly={!canEdit}
          onClose={() => setEditing(null)}
          config={config}
          onSaved={() => { setEditing(null); reload(); }}
        />
      )}
    </>
  );
}

/* --------------------------- Create / edit drawer -------------------------- */

/* A populated reference ({ _id, code, … }) becomes its id, which is what the selects and the API use. */
const formValues = (config, record) => {
  if (!record) return {};
  const v = {};
  for (const f of config.form) {
    const x = record[f.name];
    if ((config.changedFieldsOnly && f.createOnly) || x === undefined) continue;
    if (Array.isArray(x)) v[f.name] = x.map((e) => (e && typeof e === 'object' && e._id ? e._id : e));
    else v[f.name] = x && typeof x === 'object' && x._id ? x._id : x;
  }
  return v;
};

export function RecordDrawer({ open, onClose, config, record, onSaved, readOnly = false }) {
  const [values, setValues] = useState(() => formValues(config, record));
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  /* Opening another record (or a new one) starts from that record's values. */
  useEffect(() => { if (open) setValues(formValues(config, record)); }, [open, record, config]);

  const set = (name, value) => setValues((v) => ({ ...v, [name]: value }));
  /* Round 112: a new unit on an existing item is changed everywhere the item is used — the dialog
     shows where, then changes it; the rest of the form is saved after. */
  const [unitAsk, setUnitAsk] = useState(null);
  const unitBefore = String(record?.uom?._id || record?.uom || '');

  const save = async (unitDone = false) => {
    if (!unitDone && config.unitChange && record?._id && values.uom && String(values.uom) !== unitBefore) {
      setUnitAsk(String(values.uom));
      return;
    }
    setBusy(true);
    try {
      /* A form that sets a password (the user's starting password) sends it sealed (lib/passwordSeal.js). */
      const body = record?._id && config.changedFieldsOnly
        ? Object.fromEntries(Object.entries(values).filter(([key, val]) => config.form.some(f => f.name === key && !f.createOnly) && JSON.stringify(val) !== JSON.stringify(formValues(config, record)[key])))
        : values;
      if (record?._id && config.changedFieldsOnly && !Object.keys(body).length) { onSaved?.(); return; }
      const secretNames = config.sealPasswords ? (config.form || []).filter((f) => f.type === 'password' && body[f.name]).map((f) => f.name) : [];
      const write = (body) => (record?._id ? patch(`${config.url}/${record._id}`, body) : post(config.url, body));
      if (secretNames.length) {
        const rest = Object.fromEntries(Object.entries(body).filter(([k]) => !secretNames.includes(k)));
        await sendSealed(Object.fromEntries(secretNames.map((k) => [k, body[k]])), config.sealPasswords, (secret) => write({ ...rest, ...secret }), { base: baseURL });
      } else await write(body);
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
    <>
    <Drawer
      open={open}
      onClose={onClose}
      title={record ? `${readOnly ? '' : 'Edit '}${record.name || record.number || record.code || config.title.replace(/s$/, '').toLowerCase()}` : `New ${config.title.replace(/s$/, '').toLowerCase()}`}
      subtitle={record ? [record.sku || record.code, config.eyebrow].filter(Boolean).join(' · ') : config.eyebrow}
      footer={
        <>
          <button className="btn" onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>
          {!readOnly && <button className="btn btn-signal" onClick={() => save()} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>}
        </>
      }
    >
      {readOnly && <p className="muted" style={{ marginTop: 0 }}>View only — you do not have permission to change this.</p>}
      {record && config.recordExtra?.(record)}
      <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        {config.url==="/masters/suppliers"&&!readOnly&&<GstinLookup value={values.gstin} update={setValues} initial={record?.gstin}/>}
        <div className="field-row">
          {config.form.filter((f) => !(record?._id && f.createOnly)).map((f) => (
            <FormField key={f.name} field={{ ...f, locked: Boolean(record?._id && f.lockOnEdit) }} value={values[f.name]} values={values} onChange={(v) => set(f.name, v)} />
          ))}
        </div>
      </fieldset>
    </Drawer>
    {config.unitChange && (
      <UnitChangeDialog open={Boolean(unitAsk)} itemId={record?._id} toUom={unitAsk}
        onCancel={() => setUnitAsk(null)}
        onDone={(r) => {
          setUnitAsk(null);
          const n = r?.totals?.documents || 0;
          toast.success(r?.unchanged ? 'Unit unchanged' : `Unit changed ${r.from} → ${r.to}${n ? ` on ${n} document${n === 1 ? '' : 's'}` : ''}`);
          save(true);
        }} />
    )}
    </>
  );
}

function FormField({ field, value, values = {}, onChange }) {
  const { data: options } = useResource(
    ['lookup', 'multilookup'].includes(field.type) ? field.source : null,
    { limit: 200 },
    { skip: !['lookup', 'multilookup'].includes(field.type) }
  );
  const { data: permissionData } = useResource(field.type === 'permissions' ? '/admin/permissions' : null, null, { skip: field.type !== 'permissions' });

  if (field.type === 'itemCode') {
    if (field.locked) return <Field label={field.label} hint="The code is fixed once the item exists — documents and stock refer to it."><TextInput value={value ?? ''} disabled /></Field>;
    return <ItemCodeField field={field} value={value} group={values[field.groupField]} onChange={onChange} />;
  }

  if (field.type === 'boolean') {
    return (
      <Field label="" hint={field.hint}>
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
          options={(options || []).map((o) => ({ value: o._id, label: field.labelFormat ? field.labelFormat(o) : (o[field.labelKey] || o.name || o.code) }))}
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
                disabled={!selected.includes(o._id) && Boolean(field.optionDisabled?.(o, values))}
                onChange={(e) => onChange(e.target.checked ? [...selected, o._id] : selected.filter((x) => x !== o._id))}
              />
              {field.labelFormat ? field.labelFormat(o) : (o[field.labelKey] || o.name)}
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

/**
 * Item code: leave it blank and the server issues the next code in the chosen
 * group's series (shown here as a preview), or type one to keep it.
 */
function ItemCodeField({ field, value, group, onChange }) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    let live = true;
    setPreview(null);
    if (!group || value) return undefined;
    get('/masters/items/next-code', { group }, { silent: true }).then(({ data }) => { if (live) setPreview(data?.code || null); }).catch(() => {});
    return () => { live = false; };
  }, [group, value]);
  return (
    <Field label={field.label} hint={value ? 'Typed code — kept as entered.' : group ? `Leave blank: the next code in the group${preview ? `, ${preview},` : ''} is issued when you save.` : 'Pick a material group to have the code generated, or type one.'}>
      <TextInput value={value ?? ''} placeholder={preview ? `Auto: ${preview}` : 'Auto when a group is picked'} onChange={(e) => onChange(e.target.value.toUpperCase())} />
    </Field>
  );
}


function AccountsInbox(){
  const {data,error,loading}=useResource("/procurement/vendor-bills/inbox",undefined,{live:["VendorBill"]});
  if(error)return <div className="card" style={{padding:14,marginBottom:14}}><p role="alert" style={{margin:0}}>{error.message}</p></div>;
  if(loading)return null;
  if(!data?.length)return null;
  const varianceCount=data.filter(b=>b.match?.status==="EXCEPTION"||Math.abs(Number(b.match?.priceVariance||0))>0.005).length;
  return (
    <div className="card" style={{padding:16,marginBottom:16}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:12,flexWrap:"wrap",marginBottom:10}}>
        <div>
          <strong style={{fontSize:14}}>Forwarded to Accounts · {data.length} open bill{data.length===1?"":"s"} awaiting Finance review</strong>
          {varianceCount>0&&<div className="muted" style={{fontSize:12}}>{varianceCount} bill{varianceCount===1?"":"s"} with rate / match variance awaiting Finance acceptance.</div>}
        </div>
      </div>
      <div className="table-wrap">
        <table className="grid-table">
          <thead>
            <tr>
              <th>Bill</th>
              <th>PO &amp; Payment term</th>
              <th>Supplier &amp; Invoice</th>
              <th className="right">Total</th>
              <th className="right">Rate variance</th>
              <th>Match &amp; Evidence</th>
              <th>Forwarded</th>
              <th className="right">Action</th>
            </tr>
          </thead>
          <tbody>
            {data.map(b=>{
              const pv=Number(b.match?.priceVariance||0);
              const matchLabel=({MATCHED:"Matched",EXCEPTION:"Variance / Hold",OVERRIDDEN:"Accepted",NOT_CHECKED:"Pending"})[b.match?.status]||"—";
              const isPoTerm=b.billingMode==="PO_PAYMENT_TERM";
              return (
                <tr key={b._id}>
                  <td className="mono">
                    <Link to={`/purchase/bills/${b._id}`}><strong>{b.number}</strong></Link>
                    {b.dueDate&&<div className="muted" style={{fontSize:11}}>Due {fmtDate(b.dueDate)}</div>}
                  </td>
                  <td>
                    <div className="mono">{b.purchaseOrder?.number||"—"}</div>
                    {isPoTerm&&b.paymentTerm?.label&&(
                      <div style={{fontSize:11,marginTop:2}}>
                        <StatusPill value={b.paymentTerm.label} tone="info"/>
                      </div>
                    )}
                  </td>
                  <td>
                    <div>{b.supplier?.name||"—"}</div>
                    <div className="muted" style={{fontSize:12}}>Inv {b.supplierBillNo||"—"}{b.match?.varianceReason?` · ${b.match.varianceReason}`:""}</div>
                  </td>
                  <td className="right cell-num">{fmtMoney(b.grandTotal)}</td>
                  <td className="right cell-num" style={{color:pv>0.005?"var(--alert,#dc2626)":pv<-0.005?"var(--ok,#16a34a)":undefined,fontWeight:Math.abs(pv)>0.005?600:undefined}}>
                    {Math.abs(pv)>0.005?`${pv>0?"+":""}${fmtMoney(pv)}`:"—"}
                  </td>
                  <td>
                    <StatusPill value={matchLabel} tone={b.match?.status==="EXCEPTION"?"alert":b.match?.status==="MATCHED"||b.match?.status==="OVERRIDDEN"?"ok":"neutral"}/>
                    <div className="muted" style={{fontSize:11,marginTop:3,display:"inline-flex",alignItems:"center",gap:4}}>
                      <Paperclip size={11}/> {b.evidenceCount?`${b.evidenceCount} file${b.evidenceCount===1?"":"s"}`:"Attach evidence"}
                    </div>
                  </td>
                  <td style={{fontSize:12}}>
                    <div>{fmtDate(b.accountsSentAt)}</div>
                    <div className="muted">{b.accountsMailedAt?"Emailed Accounts":"In ERP inbox"}</div>
                  </td>
                  <td className="right">
                    <Link className="btn btn-sm btn-signal" to={`/purchase/bills/${b._id}`}>Review &amp; Pay</Link>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
