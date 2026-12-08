import {useState,useEffect} from 'react';
import {useAuth} from '../../context/AuthContext.jsx';
import EmployeePerformance from './EmployeePerformance.jsx';
import { Link } from 'react-router-dom';
import { salesApi } from '../../api/salesApi.js';
import { StatusChip, compactMoney, money, Skeleton, ErrorNote } from '../../components/sales/primitives.jsx';
import ProfileCard from '../../components/ProfileCard.jsx';
import UpcomingHolidays from '../../components/UpcomingHolidays.jsx';

/**
 * Sales dashboard.
 *
 * Every number here is scoped server-side to what the caller may see, so a salesperson's
 * "pipeline" is theirs and a manager's is the team's. The action queue sits above the charts
 * on purpose — what needs doing today matters more than what happened last quarter.
 */

const STAGES = ['NEW', 'QUALIFIED', 'NEGOTIATION', 'WON', 'LOST'];

export default function SalesDashboard() {
  const [days,setDays]=useState(30);
  const {roleCodes}=useAuth();
  const [showPerformance,setShowPerformance]=useState(false);
  const canPerformance=(roleCodes||[]).some(r=>['ADMIN','SALES_MANAGER'].includes(r));
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    try {
      setLoading(true);
      const res = await salesApi.dashboard({ days });
      setData(res.data);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [days]);

  if (loading && !data) return <div className="page"><Skeleton rows={6} /></div>;
  if (error) return <div className="page"><ErrorNote error={error} onRetry={load} /></div>;
  if (!data) return null;

  const queue = data.actionQueue || {};
  const maxMonth = Math.max(...(data.monthly || []).map((m) => m.value), 1);

  return (
    <div className="page s-dash">
      <header className="s-dash__head">
        <div>
          <h1>Sales</h1>
          <p className="s-muted">Last {days} days</p>
        </div>
        <div className="s-dash__range">
          {[7, 30, 90, 365].map((d) => (
            <button key={d} className={`btn btn--sm ${days === d ? 'btn--primary' : 'btn--ghost'}`} onClick={() => setDays(d)}>
              {d === 365 ? '1y' : `${d}d`}
            </button>
          ))}
        </div>
      </header>

      {canPerformance&&<section className="card" style={{marginBottom:16}}><div className="card__head"><h2>Employee performance</h2><button className="btn btn--sm" onClick={()=>setShowPerformance(v=>!v)} aria-expanded={showPerformance}>{showPerformance?'Hide report':'Open report'}</button></div>{showPerformance&&<EmployeePerformance days={days}/>}</section>}
      <div className="ms-split">
      <div className="ms-main">
      {/* ------------------------------ Action queue ------------------------------ */}
      <section className="s-queue">
        <QueueTile
          label="Awaiting customer reply" value={queue.awaitingResponse} to="/sales/quotations?customerDecision=PENDING&status=SENT"
          tone={queue.awaitingResponse ? 'info' : undefined}
        />
        <QueueTile
          label="Overdue follow-ups" value={queue.overdueFollowUps} to="/sales/followups?due=overdue"
          tone={queue.overdueFollowUps ? 'bad' : undefined}
        />
        <QueueTile
          label="Quotations expiring this week" value={queue.quotationsExpiringThisWeek}
          to="/sales/quotations?expiringInDays=7" tone={queue.quotationsExpiringThisWeek ? 'warn' : undefined}
        />
        <QueueTile
          label="Orders awaiting handoff" value={queue.ordersAwaitingHandoff}
          to="/sales/orders?awaitingHandoff=true" tone={queue.ordersAwaitingHandoff ? 'warn' : undefined}
        />
        <QueueTile label="Unpaid proformas" value={queue.unpaidProformas} to="/sales/proforma?unpaid=true" />
      </section>

      {/* --------------------------------- Headline -------------------------------- */}
      <section className="s-dash__kpis">
        <Kpi
          label="Open pipeline"
          value={compactMoney(data.pipeline?.value)}
          sub={`${data.pipeline?.count || 0} quotation${data.pipeline?.count === 1 ? '' : 's'} awaiting a decision`}
        />
        <Kpi
          label="Win rate"
          value={data.winRate === null ? '—' : `${data.winRate}%`}
          sub="of quotations that reached the customer"
          tone={data.winRate >= 40 ? 'good' : data.winRate !== null && data.winRate < 20 ? 'bad' : undefined}
        />
        <Kpi
          label="Orders booked"
          value={compactMoney(sumValue(data.orders, ['CONFIRMED', 'IN_PRODUCTION', 'DISPATCHED', 'COMPLETED']))}
          sub={`${sumCount(data.orders, ['CONFIRMED', 'IN_PRODUCTION', 'DISPATCHED', 'COMPLETED'])} confirmed`}
        />
        <Kpi
          label="Email open rate"
          value={`${data.email?.openRate ?? 0}%`}
          sub={`${data.email?.opened ?? 0} of ${data.email?.sent ?? 0} opened`}
        />
      </section>

      <div className="s-dash__grid">
        {/* --------------------------------- Funnel --------------------------------- */}
        <section className="card">
          <div className="card__head"><h2>Lead funnel</h2></div>
          <div className="card__body">
            {STAGES.map((stage) => {
              const row = data.funnel?.[stage] || { count: 0, value: 0 };
              const total = Object.values(data.funnel || {}).reduce((s, r) => s + r.count, 0) || 1;
              return (
                <div key={stage} className="s-bar">
                  <div className="s-bar__label">
                    <StatusChip status={stage} size="sm" />
                    <span className="num">{row.count}</span>
                  </div>
                  <div className="s-bar__track">
                    <div className={`s-bar__fill s-bar__fill--${stage.toLowerCase()}`} style={{ width: `${(row.count / total) * 100}%` }} />
                  </div>
                  <span className="s-bar__value num">{compactMoney(row.value)}</span>
                </div>
              );
            })}
          </div>
        </section>

        {/* ------------------------------- Quotations ------------------------------- */}
        <section className="card">
          <div className="card__head"><h2>Quotations by state</h2></div>
          <div className="card__body">
            <table className="s-table s-table--compact">
              <tbody>
                {Object.entries(data.quotations || {}).map(([status, row]) => (
                  <tr key={status}>
                    <td><StatusChip status={status} size="sm" /></td>
                    <td className="right num">{row.count}</td>
                    <td className="right num">{compactMoney(row.value)}</td>
                  </tr>
                ))}
                {Object.keys(data.quotations || {}).length === 0 && (
                  <tr><td colSpan={3} className="s-muted">Nothing quoted in this window.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* --------------------------------- Monthly -------------------------------- */}
        <section className="card s-dash__wide">
          <div className="card__head"><h2>Order value by month</h2></div>
          <div className="card__body">
            <div className="s-spark">
              {(data.monthly || []).map((m) => (
                <div key={`${m.year}-${m.month}`} className="s-spark__col" title={`${money(m.value)} across ${m.count} order(s)`}>
                  <div className="s-spark__bar" style={{ height: `${Math.max((m.value / maxMonth) * 100, 2)}%` }} />
                  <span className="s-spark__label">
                    {new Date(m.year, m.month - 1).toLocaleDateString('en-IN', { month: 'short' })}
                  </span>
                </div>
              ))}
              {!(data.monthly || []).length && <p className="s-muted">No orders in the last twelve months.</p>}
            </div>
          </div>
        </section>

        {/* ------------------------------- Lost reasons ------------------------------ */}
        <section className="card">
          <div className="card__head"><h2>Why we lost</h2></div>
          <div className="card__body">
            {(data.lostReasons || []).length === 0 ? (
              <p className="s-muted">Nothing marked lost in this window.</p>
            ) : (
              <ul className="s-reasons">
                {data.lostReasons.map((r) => (
                  <li key={r.reason}>
                    <span>{r.reason.toLowerCase().replace(/_/g, ' ')}</span>
                    <span className="num">{r.count}</span>
                    <span className="s-muted num">{compactMoney(r.value)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
      </div>
      {/* The person's corner: profile, and the coming holidays directly under it. */}
      <aside className="ms-aside" aria-label="My space"><ProfileCard /><UpcomingHolidays limit={5} /></aside>
      </div>
    </div>
  );
}

const sumValue = (group, keys) => keys.reduce((s, k) => s + (group?.[k]?.value || 0), 0);
const sumCount = (group, keys) => keys.reduce((s, k) => s + (group?.[k]?.count || 0), 0);

function QueueTile({ label, value, to, tone }) {
  const empty = !value;
  return (
    <Link to={to} className={`s-queue__tile ${tone ? `s-queue__tile--${tone}` : ''} ${empty ? 's-queue__tile--empty' : ''}`}>
      <span className="s-queue__value num">{value ?? 0}</span>
      <span className="s-queue__label">{label}</span>
    </Link>
  );
}

function Kpi({ label, value, sub, tone }) {
  return (
    <div className={`s-stat ${tone ? `s-stat--${tone}` : ''}`}>
      <div className="s-stat__label">{label}</div>
      <div className="s-stat__value num">{value}</div>
      {sub && <div className="s-stat__sub">{sub}</div>}
    </div>
  );
}
