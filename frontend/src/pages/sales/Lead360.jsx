import { useState, useEffect } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { leadsApi, quotationsApi } from '../../api/salesApi.js';
import { ScheduleFollowUpDialog, CompleteFollowUpDialog, RescheduleDialog } from '../../components/sales/FollowUpDialogs.jsx';
import '../../styles/followups.css';
import LeadTimeline from '../../components/sales/LeadTimeline.jsx';
import BusinessDocuments from '../../components/BusinessDocuments.jsx';
import { useResource } from '../../api/hooks.js';
import { useAuth } from '../../context/AuthContext.jsx';
import {
  StatusChip, Can, useCan, money, compactMoney, day, dayTime, ago,
  Skeleton, ErrorNote, Empty, ReasonDialog
} from '../../components/sales/primitives.jsx';

/**
 * Lead 360 — the single source of truth.
 *
 * Everything descended from one enquiry, on one screen: the customer, every follow-up, every
 * quotation with its revisions, what was emailed and whether it was opened, what the customer
 * said, each accepted quotation with its own order, and each order's path through production,
 * store, dispatch and invoicing.
 *
 * The organising idea is the chain. A lead holds several quotations, each of which may go
 * through several revisions and may be accepted independently — so the left column is a list
 * of negotiations, not a list of documents, and each one carries the single action it is
 * waiting for. That is what makes "quotation → acceptance → order → production" a handful of
 * clicks from one place.
 */

export default function Lead360() {
  const { id } = useParams();
  const navigate = useNavigate();
  const can = useCan();
  /* Native (non-sales) permissions, e.g. whether the customer's ledger in Accounts may be opened. */
  const { can: canNative } = useAuth();
  const {data:designRequest,loading:designLoading,error:designError,reload:reloadDesign}=useResource(`/sales/inquiries/by-lead/${id}`,null,{live:['OrderInquiry']});

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(null);

  const load = async () => {
    try {
      setLoading(true);
      const res = await leadsApi.lead360(id);
      setData(res.data);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [id]);

  if (loading && !data) return <div className="page"><Skeleton rows={8} /></div>;
  if (error) return <div className="page"><ErrorNote error={error} onRetry={load} /></div>;
  if (!data) return null;

  const {
    lead, customer, quotationChains = [], awaitingOrder = [], proformas = [], orders = [],
    handoffs = [], shipments = [], invoices = [], followUps = [], emails = [], totals = {}, counts = {}
  } = data;

  const act = async (fn, message) => {
    setBusy(true);
    try {
      await fn();
      setDialog(null);
      await load();
      setFlash({ tone: 'good', message });
    } catch (err) {
      setFlash({ tone: 'bad', message: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page s-lead360">
      <header className="s-lead360__head">
        <div>
          <div className="s-lead360__crumb">
            <Link to="/sales/leads">Leads</Link> <span>/</span> <span className="mono">{lead.number}</span>
          </div>
          <h1>{lead.companyName || lead.title}</h1>
          <div className="s-lead360__sub">
            <StatusChip status={lead.stage} />
            {lead.priority && lead.priority !== 'NORMAL' && <StatusChip status={lead.priority} size="sm" />}
            <span>Owner: {lead.owner?.name || 'unassigned'}</span>
            {lead.source && <span>· via {lead.source.toLowerCase().replace(/_/g, ' ')}</span>}
            {lead.lastActivityAt && <span>· last activity {ago(lead.lastActivityAt)}</span>}
          </div>
        </div>

        <div className="s-lead360__actions">
          <Can any="sales.followup.create">
            <button className="btn btn--ghost" onClick={() => setDialog({ type: 'followup' })}>Log follow-up</button>
          </Can>
          <Can any={["sales.create","sales.update"]}>
            <Link className="btn" to={designRequest?.rows?.length===1?`/sales/inquiries/${designRequest.rows[0]._id}`:`/sales/inquiries/new?lead=${id}`}>{designRequest?.rows?.length?"Open Design inquiry":"Design inquiry"}</Link>
          </Can>
          <Can any="sales.quotation.create">
            <button className="btn btn--primary" onClick={() => navigate(`/sales/quotations/new?lead=${id}`)}>
              New quotation
            </button>
          </Can>
          <Can any="sales.lead.edit">
            <button className="btn btn--ghost" onClick={() => navigate(`/sales/leads/${id}/edit`)}>Edit</button>
          </Can>
        </div>
      </header>

      {flash && <div className={`s-flash s-flash--${flash.tone}`}>{flash.message}</div>}
      {designError&&<p role="alert">Design inquiry status could not be loaded. <button className="btn btn--sm" onClick={reloadDesign}>Retry</button></p>}
      {designRequest?.rows?.length>0&&<section className="s-nudge"><div><strong>Design inquiry</strong>{designRequest.rows.map(r=><p key={r._id}><Link to={`/sales/inquiries/${r._id}`}>{r.number} · {r.title}</Link> · <StatusChip status={r.status}/></p>)}</div></section>}
      {designLoading&&!designRequest&&<p className="s-muted">Checking existing Design inquiry…</p>}

      {/* Accepted quotations with no order yet are the one thing that should never wait. */}
      {awaitingOrder.length > 0 && (
        <div className="s-nudge s-nudge--good">
          <div>
            <strong>
              {awaitingOrder.length === 1
                ? `${awaitingOrder[0].accepted.number} is accepted and has no order`
                : `${awaitingOrder.length} accepted quotations have no order yet`}
            </strong>
            <p>The customer has committed. Punching the order releases the work to production and store.</p>
          </div>
          {awaitingOrder.length === 1 && can('sales.order.punch') && (
            <button
              className="btn btn--sm btn--primary"
              disabled={busy}
              /* The order screen on the quotation: the whole quotation or part of it, delivery address, charges. */
              onClick={() => navigate(`/sales/quotations/${awaitingOrder[0].accepted._id}`, { state: { placeOrder: true } })}
            >
              Create order
            </button>
          )}
        </div>
      )}

      <div className="s-stats">
        <Stat label="Quoted" value={compactMoney(totals.quotedValue)} sub={`${counts.quotations} quotation(s), ${counts.revisions} revision(s)`} />
        <Stat label="Accepted" value={compactMoney(totals.acceptedValue)} sub={`${counts.accepted} of ${counts.quotations}`} tone={counts.accepted ? 'good' : undefined} />
        <Stat label="Ordered" value={compactMoney(totals.orderedValue)} sub={`${counts.orders} order(s)`} />
        <Stat label="Invoiced" value={compactMoney(totals.invoicedValue)} sub={`${counts.invoices} invoice(s)`} />
        <Stat label="Follow-ups" value={counts.followUps} sub={lead.nextFollowUpAt ? `next ${day(lead.nextFollowUpAt)}` : 'none scheduled'} />
      </div>

      <div className="s-lead360__grid">
        <div className="s-lead360__docs">
          {/* ------------------------------ Customer ------------------------------ */}
          <Section title="Customer">
            {customer ? (
              <>
                <div className="s-doc__head">
                  {/* There is no customer detail page; the customer's ledger (open to Accounts) is the record to open. */}
                  {canNative('accounts.read')
                    ? <Link to={`/accounts/party-ledger?party=${customer._id}`} title="Open this customer's ledger">{customer.name}</Link>
                    : <strong>{customer.name}</strong>}
                  <span className="mono s-muted">{customer.code}</span>
                </div>
                <dl className="s-dl s-dl--inline">
                  {customer.gstin && <div><dt>GSTIN</dt><dd className="mono">{customer.gstin}</dd></div>}
                  {customer.email && <div><dt>Email</dt><dd><a href={`mailto:${customer.email}`}>{customer.email}</a></dd></div>}
                  {customer.phone && <div><dt>Phone</dt><dd>{customer.phone}</dd></div>}
                  {(customer.billingAddress || customer.city) && (
                    <div>
                      <dt>Address</dt>
                      <dd style={{ whiteSpace: 'pre-line' }}>
                        {[customer.billingAddress, [customer.city, [customer.state, customer.pincode].filter(Boolean).join(' ')].filter(Boolean).join(', ')].filter(Boolean).join('\n')}
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt>Credit</dt>
                    <dd>
                      {customer.creditHold
                        ? <span className="s-chip s-chip--bad s-chip--sm">on hold</span>
                        : money(customer.creditLimit || 0)}
                    </dd>
                  </div>
                </dl>
              </>
            ) : (
              <Empty
                title="No customer record"
                hint="A quotation needs one. Create it from this lead's details."
                action={can('sales.customer.create') && (
                  <button className="btn btn--primary btn--sm" disabled={busy}
                    onClick={() => act(() => leadsApi.convert(id, {}), 'Customer created.')}>
                    Create the customer
                  </button>
                )}
              />
            )}

            {(lead.contacts || []).length > 0 && (
              <dl className="s-dl">
                {lead.contacts.map((c, i) => (
                  <div key={i}>
                    <dt>{c.name}{c.isPrimary && <span className="s-chip s-chip--info s-chip--sm">primary</span>}</dt>
                    <dd>
                      {c.designation && <div className="s-muted">{c.designation}</div>}
                      {c.phone && <div>{c.phone}</div>}
                      {c.email && <div><a href={`mailto:${c.email}`}>{c.email}</a></div>}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </Section>

          {/* Enquiry, specifications and drawings the customer sent. They can be
              carried onto the sales order later without uploading them again. */}
          <BusinessDocuments entityType="Lead" entityId={id} />

          {/* ---------------------------- Quotation chains ------------------------ */}
          <Section
            title="Quotations"
            count={counts.quotations}
            action={(
              <Can any="sales.quotation.create">
                <Link className="btn btn--ghost btn--sm" to={`/sales/quotations/new?lead=${id}`}>Add</Link>
              </Can>
            )}
          >
            {quotationChains.length === 0 ? (
              <Empty title="No quotation yet" hint="Everything downstream starts here." />
            ) : quotationChains.map((chain) => (
              <ChainCard
                key={chain.root}
                chain={chain}
                can={can}
                busy={busy}
                onPunch={() => navigate(`/sales/quotations/${chain.accepted._id}`, { state: { placeOrder: true } })}
                onSend={() => setDialog({ type: 'send', quotation: chain.latest })}
              />
            ))}
          </Section>

          {/* ------------------------------- Orders ------------------------------- */}
          <Section title="Sales orders" count={counts.orders}>
            {orders.length === 0
              ? <p className="s-muted">No order punched yet.</p>
              : orders.map((o) => (
                <Link key={o._id} className="s-doc" to={`/sales/orders/${o._id}`}>
                  <div className="s-doc__head">
                    <span className="mono">{o.number}</span>
                    <StatusChip status={o.status} size="sm" />
                  </div>
                  <div className="s-doc__meta">
                    <span className="num">{money(o.grandTotal, o.currency)}</span>
                    {o.quotation?.number && <span>· from {o.quotation.number}</span>}
                  </div>
                  {/* The order's whole downstream life, in one row. */}
                  <div className="s-doc__chain">
                    <ChainStep label="Handoff" status={o.handoffStatus} />
                    <ChainStep label="Dispatch" status={o.dispatchStatus} />
                    <ChainStep label="Invoice" status={o.invoiceStatus} />
                  </div>
                </Link>
              ))}
          </Section>

          {proformas.length > 0 && (
            <Section title="Proforma invoices" count={proformas.length}>
              {proformas.map((p) => (
                <Link key={p._id} className="s-doc" to={`/sales/proforma/${p._id}`}>
                  <div className="s-doc__head">
                    <span className="mono">{p.number}</span>
                    <StatusChip status={p.status} size="sm" />
                  </div>
                  <div className="s-doc__meta">
                    <span className="num">{money(p.grandTotal)}</span>
                    {p.advanceAmount > 0 && <span>· advance {money(p.advanceReceived || 0)} of {money(p.advanceAmount)}</span>}
                  </div>
                </Link>
              ))}
            </Section>
          )}

          {handoffs.length > 0 && (
            <Section title="Production & store" count={counts.handoffs}>
              {handoffs.map((h) => (
                <Link key={h._id} className="s-doc" to={`/sales/handoffs/${h._id}`}>
                  <div className="s-doc__head">
                    <span className="mono">{h.number}</span>
                    <StatusChip status={h.status} size="sm" />
                  </div>
                  <div className="s-doc__meta">
                    <span>{h.target === 'PRODUCTION' ? 'Production' : 'Store'}</span>
                    <span>· {h.lines?.length || 0} line(s)</span>
                    {h.attachments?.length > 0 && <span>· {h.attachments.length} drawing(s)</span>}
                    {h.requiredBy && <span>· by {day(h.requiredBy)}</span>}
                  </div>
                </Link>
              ))}
            </Section>
          )}

          {shipments.length > 0 && (
            <Section title="Dispatch" count={counts.shipments}>
              {shipments.map((s) => (
                <div key={s._id} className="s-doc s-doc--flat">
                  <div className="s-doc__head">
                    <span className="mono">{s.number}</span>
                    <StatusChip status={s.status} size="sm" />
                  </div>
                  <div className="s-doc__meta">
                    {s.salesOrder?.number && <span className="mono">{s.salesOrder.number} ·</span>}
                    {s.transporter && <span>{s.transporter}</span>}
                    {s.vehicleNumber && <span className="mono">· {s.vehicleNumber}</span>}
                    <span>· {day(s.date)}</span>
                  </div>
                </div>
              ))}
            </Section>
          )}

          <Section title="Invoices" count={counts.invoices}>
            {invoices.length === 0
              ? <p className="s-muted">Nothing invoiced against this lead yet.</p>
              : invoices.map((inv) => (
                <Link key={inv._id} className="s-doc" to={`/sales/invoices/${inv._id}`}>
                  <div className="s-doc__head">
                    <span className="mono">{inv.number}</span>
                    <StatusChip status={inv.status} size="sm" />
                  </div>
                  <div className="s-doc__meta">
                    <span className="num">{money(inv.grandTotal)}</span>
                    <span>· {day(inv.date)}</span>
                  </div>
                </Link>
              ))}
          </Section>

          <Section
            title="Follow-ups"
            count={counts.followUps}
            action={(
              <Can any="sales.followup.create">
                <button className="btn btn--ghost btn--sm" onClick={() => setDialog({ type: 'followup' })}>Log one</button>
              </Can>
            )}
          >
            {followUps.length === 0 ? (
              <p className="s-muted">Nothing logged yet. Every call and email belongs here.</p>
            ) : followUps.map((f) => {
              const overdue = ['PLANNED', 'OVERDUE'].includes(f.status) && new Date(f.scheduledAt) < new Date();
              return (
                <div key={f._id} className="s-doc s-doc--flat">
                  <div className="s-doc__head">
                    <span>{f.subject}</span>
                    <StatusChip status={f.outcome && f.outcome !== 'PENDING' ? f.outcome : f.status} size="sm" />
                  </div>
                  <div className="s-doc__meta">
                    <span>{f.type?.toLowerCase().replace(/_/g, ' ')}</span>
                    <span className={overdue ? 's-late' : ''}>· {dayTime(f.completedAt || f.scheduledAt)}</span>
                    {overdue && <span className="s-chip s-chip--bad s-chip--sm">overdue</span>}
                    {['HIGH', 'URGENT'].includes(f.priority) && <span className="s-chip s-chip--warn s-chip--sm">{f.priority.toLowerCase()}</span>}
                    {f.owner?.name && <span>· {f.owner.name}</span>}
                    {['PLANNED', 'OVERDUE'].includes(f.status) && can('sales.followup.edit') && (
                      <>
                        <button className="btn btn--ghost btn--sm" onClick={() => setDialog({ type: 'complete', followUp: f })}>Mark done</button>
                        <button className="btn btn--ghost btn--sm" onClick={() => setDialog({ type: 'reschedule', followUp: f })}>Reschedule</button>
                      </>
                    )}
                  </div>
                  {f.notes && <p className="s-muted">{f.notes}</p>}
                  {f.completionNotes && <p className="s-muted">{f.completionNotes}</p>}
                  {f.nextAction && <p className="s-muted">Next: {f.nextAction}</p>}
                </div>
              );
            })}
          </Section>

          {emails.length > 0 && (
            <Section title="Emails sent" count={counts.emails}>
              {emails.slice(0, 8).map((e) => (
                <div key={e._id} className="s-doc s-doc--flat">
                  <div className="s-doc__head">
                    <span>{e.subject}</span>
                    <StatusChip status={e.status} size="sm" />
                  </div>
                  <div className="s-doc__meta">
                    <span>to {e.to?.join(', ')}</span>
                    <span>· {dayTime(e.sentAt || e.createdAt)}</span>
                    {e.openCount > 0
                      ? <span className="s-chip s-chip--good s-chip--sm">opened {e.openCount}×</span>
                      : <span className="s-chip s-chip--neutral s-chip--sm">not opened</span>}
                  </div>
                </div>
              ))}
            </Section>
          )}
        </div>

        <div className="s-lead360__timeline">
          <div className="card">
            <div className="card__head"><h2>Activity</h2></div>
            <div className="card__body"><LeadTimeline leadId={id} /></div>
          </div>
        </div>
      </div>

      {dialog?.type === 'followup' && (
        <ScheduleFollowUpDialog lead={{ ...lead, _id: id }} allowLog onClose={() => setDialog(null)}
          onDone={async () => { setDialog(null); await load(); }} />
      )}
      {dialog?.type === 'reschedule' && (
        <RescheduleDialog followUp={dialog.followUp} onClose={() => setDialog(null)}
          onDone={async () => { setDialog(null); await load(); }} />
      )}
      {dialog?.type === 'complete' && (
        <CompleteFollowUpDialog followUp={dialog.followUp} onClose={() => setDialog(null)}
          onDone={async () => { setDialog(null); await load(); }} />
      )}
      {dialog?.type === 'send' && (
        <SendFromLeadDialog quotation={dialog.quotation} lead={lead} customer={customer}
          onClose={() => setDialog(null)} onDone={async () => { setDialog(null); await load(); }} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Pieces
 * ------------------------------------------------------------------ */

/**
 * One negotiation: its current revision, how many there have been, whether it was accepted,
 * and the single action it is waiting for.
 */
function ChainCard({ chain, can, busy, onPunch, onSend }) {
  const q = chain.latest;
  const accepted = chain.accepted;

  return (
    <div className={`s-chain ${accepted ? 's-chain--accepted' : ''}`}>
      <Link className="s-chain__main" to={`/sales/quotations/${q._id}`}>
        <div className="s-doc__head">
          <span className="mono">{q.number}</span>
          <StatusChip status={q.status} size="sm" />
          {q.customerDecision !== 'PENDING' && <StatusChip status={q.customerDecision} size="sm" />}
        </div>
        <div className="s-doc__meta">
          <span className="num">{money(q.grandTotal, q.currency)}</span>
          {chain.revisionCount > 1 && <span>· {chain.revisionCount} revisions</span>}
          {q.sentAt
            ? <span>· sent {day(q.sentAt)}{q.openCount > 0 ? ', opened' : ', unopened'}</span>
            : <span>· not sent</span>}
        </div>
        {accepted && accepted.revisionNo !== q.revisionNo && (
          <div className="s-muted">Accepted at revision {accepted.revisionNo}</div>
        )}
      </Link>

      <div className="s-chain__action">
        {chain.order ? (
          <Link className="s-chain__order" to={`/sales/orders/${chain.order._id}`}>
            <span className="mono">{chain.order.number}</span>
            <StatusChip status={chain.order.status} size="sm" />
          </Link>
        ) : chain.nextAction === 'PUNCH_ORDER' && can('sales.order.punch') ? (
          <button className="btn btn--success btn--sm" disabled={busy} onClick={onPunch}>Create order</button>
        ) : chain.nextAction === 'SEND' && can('sales.quotation.send') ? (
          <button className="btn btn--primary btn--sm" onClick={onSend}>Send</button>
        ) : chain.nextAction === 'REVISE' ? (
          <Link className="btn btn--ghost btn--sm" to={`/sales/quotations/${q._id}`}>Revise</Link>
        ) : chain.nextAction === 'AWAIT_RESPONSE' ? (
          <span className="s-muted">awaiting reply</span>
        ) : null}
      </div>
    </div>
  );
}

/** One leg of an order's downstream journey. */
function ChainStep({ label, status }) {
  const done = ['DONE', 'DISPATCHED', 'INVOICED', 'COMPLETED'].includes(status);
  const started = status && !['PENDING', 'NOT_DISPATCHED', 'NOT_INVOICED', 'NOT_REQUIRED'].includes(status);

  return (
    <span className={`s-step-pill ${done ? 's-step-pill--done' : started ? 's-step-pill--active' : ''}`}>
      {label}
    </span>
  );
}

function Stat({ label, value, sub, tone }) {
  return (
    <div className={`s-stat ${tone ? `s-stat--${tone}` : ''}`}>
      <div className="s-stat__label">{label}</div>
      <div className="s-stat__value num">{value}</div>
      {sub && <div className="s-stat__sub">{sub}</div>}
    </div>
  );
}

function Section({ title, count, action, children }) {
  return (
    <section className="card s-section">
      <div className="card__head">
        <h2>{title}{count !== undefined && <span className="s-section__count">{count}</span>}</h2>
        {action}
      </div>
      <div className="card__body">{children}</div>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Dialogs — kept here because the point of this screen is not leaving it
 * ------------------------------------------------------------------ */

function SendFromLeadDialog({ quotation, lead, customer, onClose, onDone }) {
  const primary = (lead?.contacts || []).find((c) => c.isPrimary) || (lead?.contacts || [])[0];
  const [to, setTo] = useState(primary?.email || customer?.email || '');
  const [subject, setSubject] = useState(`Quotation ${quotation.number}${quotation.revisionNo ? ` — Revision ${quotation.revisionNo}` : ''}`);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal s-modal--wide" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title">Email {quotation.number}</h3>
        <ErrorNote error={error} />
        <form onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            await quotationsApi.send(quotation._id, {
              to: to.split(',').map((s) => s.trim()).filter(Boolean), subject, body: body || undefined
            });
            await onDone();
          } catch (err) { setError(err); } finally { setBusy(false); }
        }}>
          <label className="s-field"><span>To</span><input value={to} onChange={(e) => setTo(e.target.value)} required /></label>
          <label className="s-field"><span>Subject</span><input value={subject} onChange={(e) => setSubject(e.target.value)} required /></label>
          <label className="s-field">
            <span>Message</span>
            <textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)}
              placeholder="Leave blank to use the standard covering note." />
          </label>
          <div className="s-send__summary">
            <strong>What goes out</strong>
            <ul>
              <li>The quotation PDF with its annexures merged in, on your letterhead</li>
              <li>Accept, request-changes and decline buttons that record the answer here</li>
              <li>Open and click tracking</li>
            </ul>
          </div>
          {!quotation.isLocked && <p className="s-muted">Sending locks this revision. Later changes become a new one.</p>}
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={busy}>{busy ? 'Sending…' : 'Send'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
