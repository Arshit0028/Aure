import { useState } from 'react';
import { Plus, Trash2, Undo2 } from 'lucide-react';
import { useResource } from '../api/hooks.js';
import { post } from '../api/client.js';
import { DataTable } from '../components/DataTable.jsx';
import { PageHeader, Panel, StatusPill, Drawer, Field, Select, TextInput, TextArea, fmtDate, fmtMoney, TableSkeleton, EmptyState } from '../components/primitives.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';

/* -------------------------------- Journals -------------------------------- */

export function Journals() {
  const [query, setQuery] = useState({ page: 1, limit: 25 });
  const [composing, setComposing] = useState(false);
  const { data, meta, loading, error, reload } = useResource('/accounts/journals', query);
  const toast = useToast();
  const { can } = useAuth();

  const act = async (row, path, label) => {
    try {
      await post(path, {}, { headers: { 'Idempotency-Key': `${label}-${row._id}` } });
      toast.success(`${label} done`);
      reload();
    } catch (err) { toast.error(err); }
  };

  return (
    <>
      <PageHeader
        eyebrow="Finance"
        title="Journal entries"
        subtitle="Debits must equal credits before anything posts. Posted entries are corrected by reversal, never edited."
        actions={can('accounts.create') && <button className="btn btn-signal" onClick={() => setComposing(true)}><Plus size={15} /> New entry</button>}
      />

      <DataTable
        columns={[
          { key: 'number', header: 'Number', mono: true },
          { key: 'date', header: 'Date', mono: true, render: (r) => fmtDate(r.date) },
          { key: 'type', header: 'Type', render: (r) => <StatusPill value={r.type} tone="neutral" /> },
          { key: 'narration', header: 'Narration' },
          { key: 'referenceNumber', header: 'Reference', mono: true },
          { key: 'totalDebit', header: 'Debit', align: 'right', mono: true, render: (r) => fmtMoney(r.totalDebit) },
          { key: 'totalCredit', header: 'Credit', align: 'right', mono: true, render: (r) => fmtMoney(r.totalCredit) },
          { key: 'status', header: 'Status', render: (r) => <StatusPill value={r.status} /> },
          {
            key: '__act', header: '', align: 'right',
            render: (r) => (
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                {r.status === 'DRAFT' && can('accounts.post') && (
                  <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); act(r, `/accounts/journals/${r._id}/post`, 'Post'); }}>Post</button>
                )}
                {r.status === 'POSTED' && !r.reversedBy && can('accounts.post') && (
                  <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); act(r, `/accounts/journals/${r._id}/reverse`, 'Reverse'); }}>
                    <Undo2 size={13} /> Reverse
                  </button>
                )}
              </div>
            )
          }
        ]}
        rows={data || []}
        meta={meta}
        loading={loading}
        error={error}
        query={query}
        onQueryChange={setQuery}
        onReload={reload}
        emptyTitle="No journal entries"
      />

      <JournalComposer open={composing} onClose={() => setComposing(false)} onSaved={() => { setComposing(false); reload(); }} />
    </>
  );
}

function JournalComposer({ open, onClose, onSaved }) {
  const { data: accounts } = useResource('/accounts/accounts', { limit: 200 });
  const [lines, setLines] = useState([{ account: '', debit: '', credit: '', narration: '' }, { account: '', debit: '', credit: '', narration: '' }]);
  const [head, setHead] = useState({ date: new Date().toISOString().slice(0, 10), type: 'JOURNAL', narration: '' });
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const debit = lines.reduce((s, l) => s + Number(l.debit || 0), 0);
  const credit = lines.reduce((s, l) => s + Number(l.credit || 0), 0);
  const difference = Number((debit - credit).toFixed(2));

  const setLine = (i, patch) => setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  const save = async () => {
    setBusy(true);
    try {
      const payload = {
        ...head,
        lines: lines
          .filter((l) => l.account && (Number(l.debit) > 0 || Number(l.credit) > 0))
          .map((l) => ({ account: l.account, debit: Number(l.debit || 0), credit: Number(l.credit || 0), narration: l.narration }))
      };
      await post('/accounts/journals', payload);
      toast.success('Draft journal saved');
      setLines([{ account: '', debit: '', credit: '', narration: '' }, { account: '', debit: '', credit: '', narration: '' }]);
      onSaved();
    } catch (err) { toast.error(err); } finally { setBusy(false); }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="New journal entry"
      subtitle="Saved as a draft; posting is a separate, permissioned step."
      width={720}
      footer={
        <>
          <span className={`mono-xs ${difference === 0 ? 'muted' : ''}`} style={{ marginRight: 'auto', color: difference === 0 ? undefined : 'var(--alert)' }}>
            {difference === 0 ? 'Balanced' : `Out of balance by ${fmtMoney(Math.abs(difference))}`}
          </span>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-signal" disabled={busy || difference !== 0 || debit === 0} onClick={save}>Save draft</button>
        </>
      }
    >
      <div className="field-row">
        <Field label="Date"><TextInput type="date" value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} /></Field>
        <Field label="Type">
          <Select value={head.type} onChange={(e) => setHead({ ...head, type: e.target.value })} options={['JOURNAL', 'CONTRA', 'INVENTORY', 'OPENING']} placeholder="Journal" />
        </Field>
      </div>
      <Field label="Narration"><TextArea value={head.narration} onChange={(e) => setHead({ ...head, narration: e.target.value })} /></Field>

      <div className="eyebrow" style={{ margin: '12px 0 6px' }}>Lines</div>
      <table className="grid-table">
        <thead><tr><th>Account</th><th className="right">Debit</th><th className="right">Credit</th><th /></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td>
                <select className="select" value={l.account} onChange={(e) => setLine(i, { account: e.target.value })}>
                  <option value="">Select account…</option>
                  {(accounts || []).map((a) => <option key={a._id} value={a._id}>{a.code} — {a.name}</option>)}
                </select>
              </td>
              <td className="right">
                <input className="input num-input" style={{ width: 110, height: 30 }} type="number" value={l.debit}
                  onChange={(e) => setLine(i, { debit: e.target.value, credit: '' })} />
              </td>
              <td className="right">
                <input className="input num-input" style={{ width: 110, height: 30 }} type="number" value={l.credit}
                  onChange={(e) => setLine(i, { credit: e.target.value, debit: '' })} />
              </td>
              <td>
                <button className="btn btn-ghost btn-sm" onClick={() => setLines((ls) => ls.filter((_, idx) => idx !== i))}><Trash2 size={13} /></button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => setLines((ls) => [...ls, { account: '', debit: '', credit: '', narration: '' }])}>
        <Plus size={13} /> Add line
      </button>
    </Drawer>
  );
}

/* ---------------------------- Financial reports ---------------------------- */

/* [key, label, which dates apply]: a period, an "as on" date, or today. */
const REPORT_TABS = [
  ['trial-balance', 'Trial balance', 'range'],
  ['profit-and-loss', 'Profit & loss', 'range'],
  ['balance-sheet', 'Balance sheet', 'asOn'],
  ['receivable-aging', 'Receivable ageing', 'today'],
  ['payable-aging', 'Payable ageing', 'today']
];
const BUCKETS = [['current', 'Not yet due'], ['d30', '1–30 days'], ['d60', '31–60 days'], ['d90', '61–90 days'], ['d90plus', 'Over 90 days']];

export function FinancialReports() {
  const [tab, setTab] = useState('trial-balance');
  const [range, setRange] = useState({ from: '', to: '' });
  const dates = REPORT_TABS.find(([k]) => k === tab)[2];
  const params = dates === 'range' ? { from: range.from || undefined, to: range.to || undefined } : dates === 'asOn' ? { to: range.to || undefined } : {};

  return (
    <>
      <PageHeader eyebrow="Finance" title="Financial reports" subtitle="Computed from posted journal entries only." />

      <div className="tabs">
        {REPORT_TABS.map(([k, label]) => (
          <button key={k} className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>

      <div className="row" style={{ marginBottom: 12, alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {dates === 'range' && (
          <>
            <input type="date" className="input" style={{ width: 'auto' }} value={range.from} max={range.to || undefined} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" />
            <span className="muted">to</span>
            <input type="date" className="input" style={{ width: 'auto' }} value={range.to} min={range.from || undefined} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" />
            <span className="muted" style={{ fontSize: 12 }}>{range.from || range.to ? 'Both days included (India time).' : 'All posted entries to date.'}</span>
          </>
        )}
        {dates === 'asOn' && (
          <>
            <span className="muted">As on</span>
            <input type="date" className="input" style={{ width: 'auto' }} value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="As on" />
            {!range.to && <span className="muted" style={{ fontSize: 12 }}>Today.</span>}
          </>
        )}
        {dates === 'today' && <span className="muted">As on today: open documents by due date, and money received or paid that is not yet set against one.</span>}
      </div>

      <Panel padded={false}>
        {/* Keyed by tab: each report loads its own data, so a tab never draws another tab's figures. */}
        <ReportBody key={tab} tab={tab} params={params} />
      </Panel>
    </>
  );
}

function ReportBody({ tab, params }) {
  const { data, loading, error } = useResource(`/accounts/reports/${tab}`, params);
  if (loading && !data) return <TableSkeleton />;
  if (error) return <EmptyState title="This report could not be produced" body={error?.response?.data?.error?.message || error.message} />;
  if (!data) return <EmptyState title="Nothing to show" />;

  if (tab === 'trial-balance') return (
    <>
      <table className="grid-table">
        <thead><tr><th>Code</th><th>Account</th><th>Type</th><th className="right">Debit</th><th className="right">Credit</th></tr></thead>
        <tbody>
          {(data.rows || []).map((r) => (
            <tr key={r._id}>
              <td className="cell-num">{r.code}</td>
              <td>{r.name}</td>
              <td><StatusPill value={r.type} tone="neutral" /></td>
              <td className="right cell-num">{fmtMoney(r.debit)}</td>
              <td className="right cell-num">{fmtMoney(r.credit)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!data.rows?.length && <EmptyState title="No posted entries in this period" />}
      <div className="panel-foot spread">
        <span className={data.balanced ? 'muted' : ''} style={{ color: data.balanced ? undefined : 'var(--alert)' }}>
          {data.balanced ? 'The ledger is in balance.' : 'The ledger is out of balance — investigate before closing the period.'}
        </span>
        <span className="cell-num"><strong>{fmtMoney(data.totals?.debit)}</strong> / <strong>{fmtMoney(data.totals?.credit)}</strong></span>
      </div>
    </>
  );

  if (tab === 'profit-and-loss') return (
    <div className="panel-body grid grid-2">
      <div>
        <div className="eyebrow" style={{ marginBottom: 8 }}>Income</div>
        {(data.income || []).map((r) => <div className="spread" key={r._id}><span>{r.code} · {r.name}</span><span className="cell-num">{fmtMoney(r.amount)}</span></div>)}
        {!data.income?.length && <div className="muted">No income posted in this period.</div>}
        <div className="spread" style={{ borderTop: '1px solid var(--line)', marginTop: 8, paddingTop: 8 }}>
          <strong>Total income</strong><strong className="cell-num">{fmtMoney(data.totalIncome)}</strong>
        </div>
      </div>
      <div>
        <div className="eyebrow" style={{ marginBottom: 8 }}>Expense</div>
        {(data.expense || []).map((r) => <div className="spread" key={r._id}><span>{r.code} · {r.name}</span><span className="cell-num">{fmtMoney(r.amount)}</span></div>)}
        {!data.expense?.length && <div className="muted">No expense posted in this period.</div>}
        <div className="spread" style={{ borderTop: '1px solid var(--line)', marginTop: 8, paddingTop: 8 }}>
          <strong>Total expense</strong><strong className="cell-num">{fmtMoney(data.totalExpense)}</strong>
        </div>
        <div className="spread" style={{ marginTop: 14 }}>
          <strong>Net {data.netProfit >= 0 ? 'profit' : 'loss'}</strong>
          <strong className="cell-num" style={{ color: data.netProfit >= 0 ? 'var(--ok)' : 'var(--alert)' }}>{fmtMoney(Math.abs(data.netProfit || 0))}</strong>
        </div>
      </div>
    </div>
  );

  if (tab === 'balance-sheet') return (
    <div className="panel-body grid grid-2">
      <div>
        <div className="eyebrow" style={{ marginBottom: 8 }}>Assets</div>
        {(data.assets || []).map((r) => <div className="spread" key={r._id}><span>{r.code} · {r.name}</span><span className="cell-num">{fmtMoney(r.amount)}</span></div>)}
        <div className="spread" style={{ borderTop: '1px solid var(--line)', marginTop: 8, paddingTop: 8 }}>
          <strong>Total assets</strong><strong className="cell-num">{fmtMoney(data.totalAssets)}</strong>
        </div>
      </div>
      <div>
        <div className="eyebrow" style={{ marginBottom: 8 }}>Liabilities and equity</div>
        {[...(data.liabilities || []), ...(data.equity || [])].map((r) => <div className="spread" key={r._id}><span>{r.code} · {r.name}</span><span className="cell-num">{fmtMoney(r.amount)}</span></div>)}
        <div className="spread"><span>Profit to date (retained earnings)</span><span className="cell-num">{fmtMoney(data.retainedEarnings)}</span></div>
        <div className="spread" style={{ borderTop: '1px solid var(--line)', marginTop: 8, paddingTop: 8 }}>
          <strong>Total</strong><strong className="cell-num">{fmtMoney(data.totalLiabilitiesAndEquity)}</strong>
        </div>
        {!data.balanced && <div className="banner alert" style={{ marginTop: 10 }}>Assets do not equal liabilities and equity.</div>}
      </div>
    </div>
  );

  /* Receivable / payable ageing */
  const receivable = tab === 'receivable-aging';
  const party = receivable ? 'Customer' : 'Supplier';
  const advances = data.advances?.rows || [];
  return (
    <>
      <div className="panel-body grid grid-3">
        {BUCKETS.map(([bucket, label]) => (
          <div key={bucket} className="kpi tone-neutral" style={{ cursor: 'default' }}>
            <div className="kpi-label">{label}</div>
            <div className="kpi-value" style={{ fontSize: 20 }}>{fmtMoney(data.buckets?.[bucket] || 0)}</div>
          </div>
        ))}
      </div>
      <table className="grid-table">
        <thead><tr><th>{receivable ? 'Invoice' : 'Bill'}</th><th>{party}</th><th>Date</th><th>Due</th><th className="right">Days overdue</th><th className="right">Outstanding</th></tr></thead>
        <tbody>
          {(data.rows || []).map((r) => (
            <tr key={r.number}>
              <td className="cell-key">{r.number}</td>
              <td>{r.party?.name}</td>
              <td className="cell-num">{fmtDate(r.date)}</td>
              <td className="cell-num">{fmtDate(r.dueDate)}</td>
              <td className="right cell-num" style={{ color: r.daysOverdue > 0 ? 'var(--alert)' : undefined }}>{r.daysOverdue}</td>
              <td className="right cell-num">{fmtMoney(r.outstanding)}</td>
            </tr>
          ))}
          {!data.rows?.length && <tr><td colSpan={6} className="muted">No open {receivable ? 'invoices' : 'bills'}.</td></tr>}
        </tbody>
      </table>
      {advances.length > 0 && (
        <>
          <div className="panel-body" style={{ paddingBottom: 4 }}>
            <div className="eyebrow">{receivable ? 'Received, not yet set against an invoice' : 'Paid, not yet set against a bill'}</div>
          </div>
          <table className="grid-table">
            <thead><tr><th>{receivable ? 'Receipt' : 'Payment'}</th><th>{party}</th><th>Date</th><th>{receivable ? 'Against' : ''}</th><th className="right">Not yet applied</th></tr></thead>
            <tbody>
              {advances.map((r) => (
                <tr key={r.number}>
                  <td className="cell-key">{r.number}</td>
                  <td>{r.party?.name}</td>
                  <td className="cell-num">{fmtDate(r.date)}</td>
                  <td>{receivable ? (r.salesOrderNumber ? `Advance · ${r.salesOrderNumber}` : r.purpose === 'ON_ACCOUNT' ? 'On account' : r.purpose === 'ADVANCE' ? 'Advance' : 'Remainder') : ''}</td>
                  <td className="right cell-num">{fmtMoney(r.unapplied)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {receivable && data.customerAdvances && (data.customerAdvances.rows?.length > 0 || data.customerAdvances.ledger?.balance) ? (
        <>
          <div className="panel-body" style={{ paddingBottom: 4 }}>
            <div className="eyebrow">Advances from customers (2600) — received against accepted quotations, a liability until invoiced; not deducted above</div>
          </div>
          <table className="grid-table">
            <thead><tr><th>Receipt</th><th>Customer</th><th>Date</th><th>Against</th><th className="right">Held</th></tr></thead>
            <tbody>
              {(data.customerAdvances.rows || []).map((r) => (
                <tr key={r.number}>
                  <td className="cell-key">{r.number}</td>
                  <td>{r.party?.name}</td>
                  <td className="cell-num">{fmtDate(r.date)}</td>
                  <td>{[r.quotationNumber, r.salesOrderNumber].filter(Boolean).join(' · ') || 'Advance'}</td>
                  <td className="right cell-num">{fmtMoney(r.unapplied)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="panel-foot" style={{ color: data.customerAdvances.difference ? 'var(--alert)' : 'var(--ok)' }}>
            {data.customerAdvances.ledger
              ? (data.customerAdvances.difference
                ? `Ledger ${data.customerAdvances.ledger.code} shows ${fmtMoney(data.customerAdvances.ledger.balance)}; these receipts hold ${fmtMoney(data.customerAdvances.total)} — ${fmtMoney(data.customerAdvances.difference)} comes from elsewhere.`
                : `Held ${fmtMoney(data.customerAdvances.total)} — ties to ledger ${data.customerAdvances.ledger.code} ${data.customerAdvances.ledger.name}.`)
              : `Held ${fmtMoney(data.customerAdvances.total)}.`}
          </div>
        </>
      ) : null}
      <div className="panel-foot spread" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span className="cell-num">
          Open {receivable ? 'invoices' : 'bills'} {fmtMoney(data.total)} − not yet applied {fmtMoney(data.advances?.total || 0)} = <strong>{fmtMoney(data.net ?? data.total)}</strong>
          {data.net < 0 && <span className="muted"> ({receivable ? 'customers have paid this much more than they owe' : 'we have paid suppliers this much ahead of their bills'})</span>}
        </span>
        {data.ledger ? (
          <span style={{ color: data.difference ? 'var(--alert)' : 'var(--ok)' }}>
            {data.difference
              ? `Ledger ${data.ledger.code} ${data.ledger.name} shows ${fmtMoney(data.ledger.balance)} — ${fmtMoney(data.difference)} not explained by these documents (opening balance or manual journal).`
              : `Ties to ledger ${data.ledger.code} ${data.ledger.name}: ${fmtMoney(data.ledger.balance)}.`}
          </span>
        ) : <span className="muted">Account {receivable ? '1200' : '2000'} is not in the chart yet (Chart of accounts › Standard accounts).</span>}
      </div>
    </>
  );
}
