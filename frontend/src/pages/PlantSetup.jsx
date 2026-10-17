import { useState } from 'react';
import { useResource } from '../api/hooks.js';
import { PageHeader, Panel } from '../components/primitives.jsx';
import { RecordDrawer } from './ResourcePage.jsx';
import PlantIsolationPanel from '../components/PlantIsolationPanel.jsx';
import { DataTable } from '../components/DataTable.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { Plus } from 'lucide-react';

/** Small master-data collections that share one screen. */
const SECTIONS = [
  {
    key: 'plants', title: 'Plants', url: '/admin/plants', module: 'admin',
    columns: [['code', 'Code'], ['name', 'Name'], ['city', 'City'], ['gstin', 'GSTIN']],
    form: [
      { name: 'code', label: 'Plant code', required: true },
      { name: 'name', label: 'Name', required: true },
      { name: 'gstin', label: 'GSTIN' },
      { name: 'city', label: 'City' },
      { name: 'state', label: 'State' }
    ]
  },
  {
    key: 'warehouses', title: 'Warehouses', url: '/admin/warehouses', module: 'admin',
    columns: [['code', 'Code'], ['name', 'Name'], ['type', 'Type']],
    form: [
      { name: 'code', label: 'Warehouse code', required: true },
      { name: 'name', label: 'Name', required: true },
      { name: 'type', label: 'Type', type: 'select', options: ['RAW', 'WIP', 'FG', 'SCRAP', 'QUARANTINE', 'GENERAL'] },
      { name: 'plant', label: 'Plant', type: 'lookup', source: '/admin/plants', labelKey: 'name' }
    ]
  },
  {
    key: 'departments', title: 'Departments', url: '/admin/departments', module: 'admin',
    columns: [['code', 'Code'], ['name', 'Name']],
    form: [{ name: 'code', label: 'Code', required: true }, { name: 'name', label: 'Name', required: true }]
  },
  {
    key: 'work-centers', title: 'Work centres', url: '/admin/work-centers', module: 'admin',
    columns: [['code', 'Code'], ['name', 'Name'], ['capacityHoursPerDay', 'Hours/day'], ['costPerHour', 'Cost/hour']],
    form: [
      { name: 'code', label: 'Code', required: true },
      { name: 'name', label: 'Name', required: true },
      { name: 'capacityHoursPerDay', label: 'Capacity hours per day', type: 'number' },
      { name: 'costPerHour', label: 'Cost per hour', type: 'number' }
    ]
  },
  {
    key: 'uoms', title: 'Units of measure', url: '/admin/uoms', module: 'admin',
    columns: [['code', 'Code'], ['name', 'Name'], ['decimals', 'Decimals'], ['conversionToBase', 'Factor to base']],
    form: [
      { name: 'code', label: 'Code', required: true },
      { name: 'name', label: 'Name' },
      { name: 'decimals', label: 'Decimal places', type: 'number' },
      /* 1 GM = 0.001 KG: base KG, factor 0.001. BOM lines in GM then convert to stock held in KG.
         Units with no shared base never convert — the BOM is refused rather than taken as 1:1. */
      { name: 'baseUom', label: 'Base unit (for conversion)', type: 'lookup', source: '/admin/uoms', labelKey: 'code' },
      { name: 'conversionToBase', label: 'How many base units one of this is', type: 'number' }
    ]
  },
  {
    key: 'taxes', title: 'Tax rates', url: '/admin/taxes', module: 'admin',
    columns: [['code', 'Code'], ['name', 'Name'], ['rate', 'Rate %'], ['type', 'Type']],
    form: [
      { name: 'code', label: 'Code', required: true },
      { name: 'name', label: 'Name' },
      { name: 'rate', label: 'Rate %', type: 'number', required: true },
      { name: 'type', label: 'Type', type: 'select', options: ['GST', 'IGST', 'VAT', 'NONE'] }
    ]
  },
  {
    key: 'number-series', title: 'Number series', url: '/admin/number-series', module: 'admin',
    columns: [['documentType', 'Document'], ['prefix', 'Prefix'], ['nextNumber', 'Next'], ['resetPolicy', 'Reset']],
    form: [
      { name: 'documentType', label: 'Document type', required: true },
      { name: 'prefix', label: 'Prefix' },
      { name: 'padding', label: 'Digits', type: 'number' },
      { name: 'resetPolicy', label: 'Reset', type: 'select', options: ['NEVER', 'YEARLY', 'MONTHLY'] }
    ]
  },
  {
    key: 'fiscal-periods', title: 'Fiscal periods', url: '/admin/fiscal-periods', module: 'admin',
    columns: [['name', 'Period'], ['startDate', 'From'], ['endDate', 'To'], ['isLocked', 'Locked']],
    form: [
      { name: 'name', label: 'Name', required: true },
      { name: 'startDate', label: 'Start', type: 'date', required: true },
      { name: 'endDate', label: 'End', type: 'date', required: true }
    ]
  }
];

export default function PlantSetup() {
  const [active, setActive] = useState(SECTIONS[0]);
  const [creating, setCreating] = useState(false);
  const { data, loading, reload } = useResource(active.url, { limit: 100 });
  const { can } = useAuth();

  return (
    <>
      <PageHeader
        eyebrow="Administration"
        title="Plant setup"
        subtitle="The master data every other module reuses."
        actions={can('admin.create') && <button className="btn btn-signal" onClick={() => setCreating(true)}><Plus size={15} /> New {active.title.toLowerCase().replace(/s$/, '')}</button>}
      />

      <div className="tabs" style={{ flexWrap: 'wrap' }}>
        {SECTIONS.map((s) => (
          <button key={s.key} className={`tab ${active.key === s.key ? 'active' : ''}`} onClick={() => setActive(s)}>{s.title}</button>
        ))}
      </div>

      {/* Plants: who works where, records without a plant, strict isolation. */}
      {active.key === 'plants' && <PlantIsolationPanel />}

      <DataTable
        columns={active.columns.map(([k, header]) => ({
          key: k, header,
          mono: ['code', 'documentType', 'prefix'].includes(k),
          render: (r) => {
            const v = r[k];
            if (typeof v === 'boolean') return v ? 'Yes' : 'No';
            if (k.endsWith('Date')) return v ? new Date(v).toLocaleDateString('en-IN') : '—';
            return v ?? '—';
          }
        }))}
        rows={data || []}
        loading={loading}
        onReload={reload}
        emptyTitle={`No ${active.title.toLowerCase()} yet`}
      />

      <RecordDrawer
        open={creating}
        onClose={() => setCreating(false)}
        config={{ url: active.url, title: active.title, eyebrow: 'Plant setup', form: active.form }}
        onSaved={() => { setCreating(false); reload(); }}
      />
    </>
  );
}
