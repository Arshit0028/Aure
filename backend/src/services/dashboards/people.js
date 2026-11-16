import { r2, r1, pct, kpi, drill, notice, previous, delta, words, fold, find, agg, count, list, S, isId, oid } from './kit.js';
import { employees, attendance, leaves, machines, tickets, pmSchedules, mroIssues, maintenanceLogs, gatePasses, audit, logins, people, ymd } from './drills.js';
import { countOf, sumOf, groupOf, sample, trendOf } from './common.js';
import { ledgerNet, accountsOf } from './finance.js';

/**
 * People and plant: HR & Payroll, Maintenance, Assets, Reports.
 */

const step = (key, label, count, d, { value = null, hint = null, tone = null } = {}) => ({ key, label, count, value, tone: tone || (count ? null : 'muted'), hint, drill: d });
const oidOf = (v) => (isId(v) ? oid(v) : null);
const OPEN_T = ['OPEN', 'ASSIGNED', 'IN_PROGRESS'];
const named = async (model, ids) => new Map((ids.length ? await find(model, { _id: { $in: ids } }, { select: 'name code', limit: 200 }) : []).map((d) => [S(d._id), d.name || d.code]));

/* ======================================================================= HR & Payroll */

const hr = {
  id: 'hr', title: 'HR & payroll', subtitle: 'Headcount, joining and exits, attendance and leave', group: 'People & plant', icon: 'UserRound',
  perms: ['hr.read'], filters: ['department'],
  drills: { employees, attendance, leaves },
  async build(ctx) {
    const today = ymd(ctx.period.now);
    const kpis = await ctx.safe('kpis', async () => {
      const [head, joined, exited, notice_, onboarding, pending, onLeave, marks, probation] = await Promise.all([
        countOf(ctx, employees, { view: 'all' }), countOf(ctx, employees, { view: 'joined' }), countOf(ctx, employees, { view: 'exited' }), countOf(ctx, employees, { view: 'notice' }),
        countOf(ctx, employees, { view: 'onboarding' }), countOf(ctx, leaves, { view: 'pending' }), countOf(ctx, leaves, { view: 'today' }),
        find('AttendanceDay', { day: today }, { select: 'status', limit: 5000 }), countOf(ctx, employees, { view: 'probation' }),
      ]);
      const present = marks.filter((m) => ['PRESENT', 'ON_DUTY', 'HALF_DAY'].includes(m.status)).length;
      const kp = [
        kpi('headcount', 'Headcount', head, { sub: `${notice_} on notice`, drill: drill('employees', { view: 'all' }) }),
        kpi('joined', 'Joined', joined, { sub: 'in the period', tone: 'good', drill: drill('employees', { view: 'joined' }) }),
        kpi('exited', 'Left', exited, { sub: head ? `attrition ${pct(exited, head + exited)}%` : 'in the period', tone: exited ? 'warn' : null, drill: drill('employees', { view: 'exited' }) }),
        kpi('attendance', 'Present today', pct(present, head), { format: 'pct', sub: `${present} of ${head} · ${marks.length} marked`, tone: marks.length ? null : 'warn', drill: drill('attendance', { view: 'today' }) }),
        kpi('leave', 'On leave today', onLeave, { drill: drill('leaves', { view: 'today' }) }),
        kpi('pending', 'Leave to decide', pending, { tone: pending ? 'warn' : null, drill: drill('leaves', { view: 'pending' }) }),
        kpi('onboarding', 'Joining details pending', onboarding, { tone: onboarding ? 'warn' : null, drill: drill('employees', { view: 'onboarding' }) }),
        kpi('probation', 'Probation ending (30 days)', probation, { drill: drill('employees', { view: 'probation' }) }),
      ];
      if (ctx.has('accounts.read')) {
        const wages = (await accountsOf({ code: { $in: ['5100'] } })).map((a) => a._id);
        const w = await ledgerNet(wages, ctx.period.from, ctx.period.to);
        kp.push(kpi('wages', 'Labour cost booked', w.net, { format: 'money', sub: 'ledger: direct labour', hint: 'Payroll runs are not recorded in the ERP; this is the direct-labour expense booked in the ledger.' }));
      }
      return kp;
    });
    const flow = await ctx.safe('flow', async () => {
      const rows = await agg('Employee', [{ $match: { status: { $ne: 'EXITED' }, ...(ctx.filters.department ? { department: oidOf(ctx.filters.department) } : {}) } }, { $group: { _id: { $ifNull: ['$onboarding.status', 'NONE'] }, n: { $sum: 1 } } }]);
      const by = new Map(rows.map((r) => [r._id || 'NONE', r.n]));
      const [exited, notice_] = await Promise.all([countOf(ctx, employees, { view: 'exited' }), countOf(ctx, employees, { view: 'notice' })]);
      return { title: 'Joining to exit', hint: 'Employees at each step of joining now; on notice now; left in the period.', steps: [
        step('pending', 'Details pending', (by.get('DETAILS_PENDING') || 0) + (by.get('RETURNED') || 0), drill('employees', { view: 'onboarding' })),
        step('submitted', 'Submitted', by.get('SUBMITTED') || 0, drill('employees', { view: 'onboarding' })),
        step('verified', 'On the rolls', (by.get('VERIFIED') || 0) + (by.get('NONE') || 0) + (by.get('') || 0), drill('employees', { view: 'all' })),
        step('notice', 'On notice', notice_, drill('employees', { view: 'notice' })),
        step('exited', 'Left', exited, drill('employees', { view: 'exited' })),
      ] };
    });
    const dep = ctx.filters.department ? { department: oidOf(ctx.filters.department) } : {};
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Joiners and leavers each month', format: 'count',
      series: [
        { key: 'joined', label: 'Joined', model: 'Employee', match: dep, date: 'dateOfJoining', drill: drill('employees', { view: 'joined' }) },
        { key: 'left', label: 'Left', model: 'Employee', match: { status: 'EXITED', ...dep }, date: 'exitDate', drill: drill('employees', { view: 'exited' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('department', async () => {
        const rows = await groupOf(ctx, employees, { view: 'all' }, 'department');
        const names = await named('Department', rows.map((r) => r.key).filter((k) => k !== 'NONE'));
        return { key: 'department', title: 'Headcount by department', format: 'count', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'No department', value: r.value, drill: drill('employees', { view: 'all', department: r.key }) })), 8) };
      }),
      ctx.safe('type', async () => {
        const rows = await groupOf(ctx, employees, { view: 'all' }, 'employmentType');
        return { key: 'type', title: 'Headcount by employment type', format: 'count', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('employees', { view: 'all', type: r.key }) })) };
      }),
      ctx.safe('today', async () => {
        const rows = await agg('AttendanceDay', [{ $match: { day: today } }, { $group: { _id: '$status', n: { $sum: 1 } } }, { $sort: { n: -1 } }]);
        if (!rows.length) return null;
        return { key: 'today', title: 'Attendance today', format: 'count', kind: 'donut', items: rows.map((r) => ({ key: r._id, label: words(r._id), value: r.n, drill: drill('attendance', { view: 'today', status: r._id }) })) };
      }),
      ctx.safe('leaveType', async () => {
        const rows = await groupOf(ctx, leaves, { view: 'all' }, 'typeCode', '$days');
        if (!rows.length) return null;
        return { key: 'leaveType', title: 'Leave days in the period by type', format: 'qty', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: r.key, value: r.value, count: r.count, drill: drill('leaves', { view: 'all', type: r.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('pending', () => sample(ctx, 'leaves', leaves, { view: 'pending', title: 'Leave waiting for a decision', columns: ['number', 'emp', 'type', 'from', 'days'], sort: { from: 1 }, empty: 'No leave request is pending.' })),
      ctx.safe('onboarding', () => sample(ctx, 'employees', employees, { view: 'onboarding', title: 'Delayed: joining details pending', columns: ['code', 'name', 'dept', 'joined'], empty: 'Everyone\'s joining details are complete.' })),
      ctx.safe('recent', () => sample(ctx, 'employees', employees, { view: 'joined', title: 'Recent joiners', columns: ['code', 'name', 'dept', 'designation', 'joined'], sort: { dateOfJoining: -1 }, empty: 'Nobody joined in the period.' })),
      ctx.safe('probation', () => sample(ctx, 'employees', employees, { view: 'probation', title: 'Probation ending within 30 days', kind: 'alerts', columns: ['code', 'name', 'dept', 'joined'], empty: 'No probation ends this month.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const head = await countOf(ctx, employees, { view: 'all' });
      const marked = await count('AttendanceDay', { day: today });
      return [
        notice('leave requests waiting for a decision', { tone: 'warn', count: await countOf(ctx, leaves, { view: 'pending' }), drill: drill('leaves', { view: 'pending' }) }),
        notice('employees with joining details pending', { tone: 'warn', count: await countOf(ctx, employees, { view: 'onboarding' }), drill: drill('employees', { view: 'onboarding' }) }),
        notice('employees not yet marked today', { tone: 'info', count: Math.max(0, head - marked), link: '/hr/attendance' }),
        notice('probations ending within 30 days', { tone: 'info', count: await countOf(ctx, employees, { view: 'probation' }), drill: drill('employees', { view: 'probation' }) }),
      ];
    });

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [trend, breakdowns, lists, attention] = await Promise.all([p_trend, p_breakdowns, p_lists, p_attention]);

    return { kpis, flow, trend, breakdowns, lists, attention,
      notes: ['Payroll runs (salary, PF, ESI) are not recorded in the ERP, so payroll figures are not shown here. Ledger accounts for salaries and PF / ESI payable exist in Finance.'] };
  },
};

/* ======================================================================= Maintenance */

const maintenance = {
  id: 'maintenance', title: 'Maintenance', subtitle: 'Machine availability, breakdowns, preventive maintenance and spend', group: 'People & plant', icon: 'Wrench',
  perms: ['maintenance.read'], filters: ['machine'],
  drills: { machines, tickets, pmSchedules, mroIssues, maintenanceLogs },
  async build(ctx) {
    const prev = previous(ctx);
    const P = ctx.period;
    const mf = ctx.filters.machine ? { machine: oidOf(ctx.filters.machine) } : {};
    const p_kpis = ctx.safe('kpis', async () => {
      const [all, down, open, pmDue, pmOver, reported, reportedP, resolved, spend, tCost] = await Promise.all([
        countOf(ctx, machines, { view: 'all' }), countOf(ctx, machines, { view: 'down' }), countOf(ctx, tickets, { view: 'open' }), countOf(ctx, machines, { view: 'pmDue' }), countOf(ctx, machines, { view: 'pmOverdue' }),
        countOf(ctx, tickets, { view: 'all' }), countOf(prev, tickets, { view: 'all' }),
        agg('BreakdownTicket', [{ $match: { status: { $in: ['RESOLVED', 'CLOSED'] }, resolvedAt: { $gte: P.from, $lt: P.to }, ...mf } }, { $group: { _id: null, n: { $sum: 1 }, hrs: { $sum: { $divide: [{ $subtract: ['$resolvedAt', '$reportedAt'] }, 3600e3] } }, down: { $sum: { $ifNull: ['$downtimeMinutes', 0] } } } }]),
        sumOf(ctx, mroIssues, { view: 'all' }, '$totalValue'), sumOf(ctx, tickets, { view: 'all' }, { $ifNull: ['$cost', 0] }),
      ]);
      const r = resolved[0] || {};
      return [
        kpi('available', 'Machine availability', pct(all - down, all), { format: 'pct', sub: `${all - down} of ${all} machines not down`, tone: down ? 'warn' : 'good', drill: drill('machines', { view: 'all' }) }),
        kpi('down', 'Machines down', down, { tone: down ? 'alert' : 'good', sub: 'breakdown or under maintenance', drill: drill('machines', { view: 'down' }) }),
        kpi('open', 'Open breakdowns', open, { tone: open ? 'warn' : 'good', drill: drill('tickets', { view: 'open' }) }),
        kpi('reported', 'Breakdowns reported', reported, { delta: delta(ctx, reported, reportedP, 'down'), drill: drill('tickets', { view: 'all' }) }),
        kpi('mttr', 'Mean time to repair', r.n ? r1(r.hrs / r.n) : null, { format: 'hours', sub: `${r.n || 0} resolved in the period`, drill: drill('tickets', { view: 'resolved' }) }),
        kpi('downtime', 'Breakdown downtime', r2(r.down || 0), { format: 'minutes', sub: 'on tickets resolved in the period', drill: drill('tickets', { view: 'resolved' }) }),
        kpi('pm', 'Preventive due (7 days)', pmDue, { tone: pmOver ? 'alert' : pmDue ? 'warn' : 'good', sub: `${pmOver} overdue`, drill: drill('machines', { view: 'pmDue' }) }),
        kpi('spend', 'Maintenance spend', r2(spend.value + tCost.value), { format: 'money', sub: `MRO issues ${fmt(spend.value)} · tickets ${fmt(tCost.value)}`, drill: drill('mroIssues', { view: 'all' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const rows = await agg('BreakdownTicket', [{ $match: { status: { $in: OPEN_T }, ...mf } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
      const by = new Map(rows.map((r) => [r._id, r.n]));
      const done = await countOf(ctx, tickets, { view: 'resolved' });
      return { title: 'Breakdown handling', hint: 'Open tickets at each step now; resolved in the period.', steps: [
        step('OPEN', 'Reported', by.get('OPEN') || 0, drill('tickets', { view: 'open', status: 'OPEN' })),
        step('ASSIGNED', 'Assigned', by.get('ASSIGNED') || 0, drill('tickets', { view: 'open', status: 'ASSIGNED' })),
        step('IN_PROGRESS', 'In progress', by.get('IN_PROGRESS') || 0, drill('tickets', { view: 'open', status: 'IN_PROGRESS' })),
        step('RESOLVED', 'Resolved', done, drill('tickets', { view: 'resolved' })),
      ] };
    });
    const p_planActual = ctx.safe('planActual', async () => {
      const months = P.months.slice(-6);
      const [plan, done] = await Promise.all([
        agg('MaintenanceSchedule', [{ $match: { nextDueAt: { $gte: months[0].start, $lt: months.at(-1).end }, ...mf } }, { $group: { _id: { $dateToString: { date: '$nextDueAt', format: '%Y-%m', timezone: 'Asia/Kolkata' } }, n: { $sum: 1 } } }]),
        agg('MaintenanceLog', [{ $match: { type: 'PREVENTIVE', performedAt: { $gte: months[0].start, $lt: months.at(-1).end }, ...mf } }, { $group: { _id: { $dateToString: { date: '$performedAt', format: '%Y-%m', timezone: 'Asia/Kolkata' } }, n: { $sum: 1 } } }]),
      ]);
      const p = new Map(plan.map((r) => [r._id, r.n])); const d = new Map(done.map((r) => [r._id, r.n]));
      return { title: 'Preventive maintenance due vs done', hint: 'Due: plans with their next due date in the month. Done: preventive maintenance logged in the month.', format: 'count', planLabel: 'Due', actualLabel: 'Done',
        rows: months.map((m) => ({ key: m.key, label: m.label, plan: p.get(m.key) || 0, actual: d.get(m.key) || 0, drill: drill('maintenanceLogs', { view: 'preventive', month: m.key }) })) };
    });
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Breakdowns reported and resolved each month', format: 'count',
      series: [
        { key: 'reported', label: 'Reported', model: 'BreakdownTicket', match: mf, date: 'reportedAt', drill: drill('tickets', { view: 'all' }) },
        { key: 'resolved', label: 'Resolved', model: 'BreakdownTicket', match: { status: { $in: ['RESOLVED', 'CLOSED'] }, ...mf }, date: 'resolvedAt', drill: drill('tickets', { view: 'resolved' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('status', async () => {
        const rows = await groupOf(ctx, machines, { view: 'all' }, 'status');
        return { key: 'status', title: 'Machines by status', format: 'count', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('machines', { view: 'all', status: r.key }) })) };
      }),
      ctx.safe('severity', async () => {
        const rows = await groupOf(ctx, tickets, { view: 'all' }, 'severity');
        if (!rows.length) return null;
        return { key: 'severity', title: 'Breakdowns by severity', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('tickets', { view: 'all', severity: r.key }) })) };
      }),
      ctx.safe('purpose', async () => {
        const rows = await groupOf(ctx, mroIssues, { view: 'all' }, 'purpose', '$totalValue');
        if (!rows.length) return null;
        return { key: 'purpose', title: 'MRO spend by purpose', format: 'money', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, count: r.count, drill: drill('mroIssues', { view: 'all', purpose: r.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, planActual, trend, breakdowns] = await Promise.all([
      p_kpis, p_flow, p_planActual, p_trend, p_breakdowns,
    ]);

    const lists = (await Promise.all([
      ctx.safe('open', () => sample(ctx, 'tickets', tickets, { view: 'open', title: 'Open breakdowns', columns: ['number', 'machine', 'severity', 'symptom', 'reported', 'with'], sort: { reportedAt: 1 }, empty: 'No breakdown is open.' })),
      ctx.safe('pm', () => sample(ctx, 'machines', machines, { view: 'pmOverdue', title: 'Delayed: preventive maintenance overdue', columns: ['code', 'name', 'wc', 'last', 'next'], sort: { nextMaintenanceAt: 1 }, empty: 'No preventive maintenance is overdue.' })),
      ctx.safe('recent', () => sample(ctx, 'mroIssues', mroIssues, { view: 'all', title: 'Recent maintenance issues from stores', columns: ['number', 'date', 'purpose', 'machine', 'value'], sort: { date: -1 }, empty: 'Nothing issued for maintenance in the period.' })),
      ctx.safe('lineDown', () => sample(ctx, 'tickets', tickets, { view: 'lineDown', title: 'Critical: line-down and high breakdowns', kind: 'alerts', columns: ['number', 'machine', 'symptom', 'reported'], empty: 'No line-down breakdown is open.' })),
    ])).filter(Boolean);
    const attention = await ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3] = await Promise.all([
        countOf(ctx, machines, { view: 'down' }),
        countOf(ctx, tickets, { view: 'lineDown' }),
        countOf(ctx, machines, { view: 'pmOverdue' }),
        countOf(ctx, machines, { view: 'noPlan' }),
      ]);
      return [
      notice('machines down now', { tone: 'alert', count: _c0, drill: drill('machines', { view: 'down' }) }),
      notice('open line-down or high breakdowns', { tone: 'alert', count: _c1, drill: drill('tickets', { view: 'lineDown' }) }),
      notice('machines with preventive maintenance overdue', { tone: 'warn', count: _c2, drill: drill('machines', { view: 'pmOverdue' }) }),
      notice('machines with no maintenance date planned', { tone: 'info', count: _c3, drill: drill('machines', { view: 'noPlan' }) }),
    ];
    });
    return { kpis, flow, planActual, trend, breakdowns, lists, attention };
  },
};

/* ======================================================================= Assets */

const FIXED = ['1500', '1510', '1520', '1530'];
const assets = {
  id: 'assets', title: 'Assets', subtitle: 'Machines, fixed assets, depreciation and returnable material', group: 'People & plant', icon: 'Building',
  perms: ['maintenance.read', 'accounts.read'], filters: [],
  drills: { machines, gatePasses, mroIssues, tickets },
  async build(ctx) {
    const finance = ctx.has('accounts.read');
    const fixedAcc = finance ? await accountsOf({ code: { $in: FIXED } }) : [];
    const p_kpis = ctx.safe('kpis', async () => {
      const [all, down, noPlan, rgp, rgpOver, rgpVal] = await Promise.all([
        countOf(ctx, machines, { view: 'all' }), countOf(ctx, machines, { view: 'down' }), countOf(ctx, machines, { view: 'noPlan' }),
        countOf(ctx, gatePasses, { view: 'open' }), countOf(ctx, gatePasses, { view: 'overdue' }), sumOf(ctx, gatePasses, { view: 'open' }, { $ifNull: ['$totalValue', 0] }),
      ]);
      const out = [
        kpi('machines', 'Machines', all, { sub: `${down} down now`, tone: down ? 'warn' : null, drill: drill('machines', { view: 'all' }) }),
        kpi('noPlan', 'No maintenance plan', noPlan, { tone: noPlan ? 'warn' : 'good', sub: 'machines with no next maintenance date', drill: drill('machines', { view: 'noPlan' }) }),
        kpi('rgp', 'Returnable material out', rgp, { sub: `worth ${fmt(rgpVal.value)}`, drill: drill('gatePasses', { view: 'open' }) }),
        kpi('rgpOver', 'Returns overdue', rgpOver, { tone: rgpOver ? 'alert' : 'good', drill: drill('gatePasses', { view: 'overdue' }) }),
      ];
      if (finance) {
        const [gross, dep] = await Promise.all([ledgerNet(fixedAcc.map((a) => a._id)), ledgerNet((await accountsOf({ code: '5900' })).map((a) => a._id), ctx.period.from, ctx.period.to)]);
        out.unshift(kpi('fixed', 'Fixed assets (book)', gross.net, { format: 'money', sub: 'plant, furniture, vehicles, computers', link: '/accounts/chart', hint: 'Balance of the fixed-asset ledger accounts.' }));
        out.push(kpi('depreciation', 'Depreciation booked', dep.net, { format: 'money', sub: 'in the period', link: '/accounts/journals' }));
      }
      return out;
    });
    const p_flow = ctx.safe('flow', async () => {
      const [out, partial, back] = await Promise.all([
        count('GatePass', { type: 'RGP', returnStatus: 'PENDING', status: { $ne: 'CANCELLED' } }), count('GatePass', { type: 'RGP', returnStatus: 'PARTIAL', status: { $ne: 'CANCELLED' } }),
        countOf(ctx, gatePasses, { view: 'all' }),
      ]);
      return { title: 'Returnable material', hint: 'Returnable gate passes out now, part-returned, and all in the period.', steps: [
        step('out', 'Out', out, drill('gatePasses', { view: 'open', ret: 'PENDING' })),
        step('partial', 'Part returned', partial, drill('gatePasses', { view: 'open', ret: 'PARTIAL' })),
        step('period', 'Gate passes in the period', back, drill('gatePasses', { view: 'all' })),
      ] };
    });
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Maintenance issues from stores each month (value)', format: 'money',
      series: [{ key: 'mro', label: 'MRO issues', model: 'MroIssue', match: { status: { $ne: 'CANCELLED' } }, date: 'date', value: { $ifNull: ['$totalValue', 0] }, drill: drill('mroIssues', { view: 'all' }) }],
    }));
    const p_breakdowns = Promise.all([
      finance && ctx.safe('classes', async () => {
        const items = await Promise.all(fixedAcc.map(async (a) => ({ key: a.code, label: a.name, value: (await ledgerNet([a._id])).net, drill: null })));
        return { key: 'classes', title: 'Fixed assets by class (book value)', format: 'money', kind: 'donut', items: items.filter((i) => i.value) };
      }),
      ctx.safe('wc', async () => {
        const rows = await groupOf(ctx, machines, { view: 'all' }, 'workCenter');
        const names = await named('WorkCenter', rows.map((r) => r.key).filter((k) => k !== 'NONE'));
        return { key: 'wc', title: 'Machines by work centre', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'No work centre', value: r.value, drill: r.key !== 'NONE' ? drill('machines', { view: 'all', workCenter: r.key }) : null })) };
      }),
      ctx.safe('reason', async () => {
        const rows = await groupOf(ctx, gatePasses, { view: 'all' }, 'reason');
        if (!rows.length) return null;
        return { key: 'reason', title: 'Gate passes by reason', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('gatePasses', { view: 'all', reason: r.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('machines', () => sample(ctx, 'machines', machines, { view: 'all', title: 'Machine register', columns: ['code', 'name', 'wc', 'status', 'installed', 'next'], limit: 8 })),
      ctx.safe('overdue', () => sample(ctx, 'gatePasses', gatePasses, { view: 'overdue', title: 'Delayed: returnable material overdue', columns: ['number', 'reason', 'party', 'expected', 'value'], sort: { expectedReturnDate: 1 }, empty: 'Nothing overdue.' })),
      ctx.safe('recent', () => sample(ctx, 'gatePasses', gatePasses, { view: 'all', title: 'Recent gate passes', columns: ['number', 'type', 'reason', 'party', 'date', 'ret'], sort: { date: -1 } })),
      ctx.safe('down', () => sample(ctx, 'machines', machines, { view: 'down', title: 'Critical: machines down', kind: 'alerts', columns: ['code', 'name', 'status', 'open'], empty: 'No machine is down.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2] = await Promise.all([
        countOf(ctx, gatePasses, { view: 'overdue' }),
        countOf(ctx, machines, { view: 'noPlan' }),
        countOf(ctx, machines, { view: 'down' }),
      ]);
      return [
      notice('returnable material overdue', { tone: 'alert', count: _c0, drill: drill('gatePasses', { view: 'overdue' }) }),
      notice('machines with no maintenance plan', { tone: 'warn', count: _c1, drill: drill('machines', { view: 'noPlan' }) }),
      notice('machines down now', { tone: 'alert', count: _c2, drill: drill('machines', { view: 'down' }) }),
    ];
    });

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, trend, breakdowns, lists, attention] = await Promise.all([
      p_kpis, p_flow, p_trend, p_breakdowns, p_lists, p_attention,
    ]);

    return { kpis, flow, trend, breakdowns, lists, attention,
      notes: ['There is no fixed-asset register (asset tags, locations, depreciation schedules) in the ERP yet. Book values are read from the fixed-asset ledger accounts and machines from the machine master.'] };
  },
};

/* ======================================================================= Reports */

const REPORTS = [
  { name: 'Reports centre', to: '/reports', perm: 'reports.read' }, { name: 'Financial reports', to: '/accounts/reports', perm: 'accounts.read' },
  { name: 'Receivable ageing', to: '/accounts/receivable-aging', perm: 'accounts.read' }, { name: 'Payable ageing', to: '/accounts/payable-aging', perm: 'accounts.read' },
  { name: 'Profitability by order', to: '/accounts/profitability', perm: 'profit.read' }, { name: 'Stock ledger', to: '/inventory/ledger', perm: 'inventory.read' },
  { name: 'Low stock', to: '/inventory/low-stock', perm: 'inventory.read' }, { name: 'Where used', to: '/production/where-used', perm: 'production.read' },
  { name: 'Activity log', to: '/admin/audit', perm: 'admin.read' },
];
const FRESH = [
  ['Sales orders', 'SalesOrder'], ['Tax invoices', 'SalesInvoice'], ['Receipts', 'CustomerReceipt'], ['Purchase orders', 'PurchaseOrder'], ['GRNs', 'Grn'],
  ['Work orders', 'WorkOrder'], ['Production bookings', 'ProductionEntry'], ['Inspections', 'Inspection'], ['Shipments', 'Shipment'], ['Journal entries', 'JournalEntry'], ['Stock ledger', 'StockLedgerEntry'],
];
const reports = {
  id: 'reports', title: 'Reports & activity', subtitle: 'Exports, activity across the ERP and how fresh the data is', group: 'Management', icon: 'BarChart3',
  perms: ['reports.read', 'admin.read'], filters: [],
  drills: { audit, logins, people },
  async build(ctx) {
    const P = ctx.period;
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_kpis = ctx.safe('kpis', async () => {
      const [exports, activity, denied, overrides, actors, signins, failed] = await Promise.all([
        countOf(ctx, audit, { view: 'exports' }), countOf(ctx, audit, { view: 'all' }), countOf(ctx, audit, { view: 'denied' }), countOf(ctx, audit, { view: 'overrides' }),
        agg('AuditEvent', [{ $match: { createdAt: { $gte: P.from, $lt: P.to }, action: { $nin: ['LOGIN', 'LOGOUT'] }, actor: { $ne: null } } }, { $group: { _id: '$actor' } }, { $count: 'n' }]),
        ctx.has('admin.read') ? countOf(ctx, logins, { view: 'all' }) : null, ctx.has('admin.read') ? countOf(ctx, logins, { view: 'failed' }) : null,
      ]);
      return [
        kpi('activity', 'Transactions recorded', activity, { sub: 'created, changed, approved, posted', drill: drill('audit', { view: 'all' }) }),
        kpi('users', 'Active users', actors[0]?.n || 0, { sub: 'recorded at least one action', drill: drill('people', { view: 'all' }) }),
        kpi('exports', 'Exports and downloads', exports, { drill: drill('audit', { view: 'exports' }) }),
        kpi('overrides', 'Overrides', overrides, { tone: overrides ? 'warn' : null, sub: 'controls overridden with a reason', drill: drill('audit', { view: 'overrides' }) }),
        kpi('denied', 'Refused requests', denied, { tone: denied ? 'warn' : null, sub: 'outside the person\'s role', drill: drill('audit', { view: 'denied' }) }),
        signins == null ? null : kpi('signins', 'Sign-ins', signins, { sub: `${failed} failed`, tone: failed ? 'warn' : null, drill: drill('logins', { view: 'all' }) }),
      ];
    });
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Activity each month', format: 'count',
      series: [
        { key: 'created', label: 'Created', model: 'AuditEvent', match: { action: 'CREATE' }, date: 'createdAt', drill: drill('audit', { view: 'all', action: 'CREATE' }) },
        { key: 'approved', label: 'Approved', model: 'AuditEvent', match: { action: 'APPROVE' }, date: 'createdAt', drill: drill('audit', { view: 'all', action: 'APPROVE' }) },
        { key: 'posted', label: 'Posted', model: 'AuditEvent', match: { action: 'POST' }, date: 'createdAt', drill: drill('audit', { view: 'all', action: 'POST' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('module', async () => {
        const rows = await groupOf(ctx, audit, { view: 'all' }, 'module');
        return { key: 'module', title: 'Activity by module', format: 'count', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: words(r.key) || 'Other', value: r.value, drill: r.key !== 'NONE' ? drill('audit', { view: 'all', module: r.key }) : null })), 8) };
      }),
      ctx.safe('action', async () => {
        const rows = await groupOf(ctx, audit, { view: 'all' }, 'action');
        return { key: 'action', title: 'Activity by action', format: 'count', kind: 'donut', items: fold(rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('audit', { view: 'all', action: r.key }) })), 7) };
      }),
      ctx.safe('people', async () => {
        const rows = await agg('AuditEvent', [{ $match: { createdAt: { $gte: P.from, $lt: P.to }, action: { $nin: ['LOGIN', 'LOGOUT'] } } }, { $group: { _id: '$actorName', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 20 }]);
        return { key: 'people', title: 'Most active people', format: 'count', kind: 'bars', items: fold(rows.map((r) => ({ key: String(r._id || 'NONE'), label: r._id || 'System', value: r.n })), 8) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const [kpis, trend, breakdowns] = await Promise.all([p_kpis, p_trend, p_breakdowns]);
    const catalogue = list('catalogue', 'Reports you can open', {
      columns: [{ key: 'name', label: 'Report', format: 'text' }],
      rows: REPORTS.filter((r) => ctx.has(r.perm)).map((r) => ({ name: r.name, _link: r.to })), empty: 'No report is part of your role.' });
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_fresh = ctx.safe('fresh', async () => {
      const rows = await Promise.all(FRESH.map(async ([label, model]) => {
        const [last] = await find(model, {}, { select: 'updatedAt', sort: { updatedAt: -1 }, limit: 1 });
        return { name: label, last: last?.updatedAt || null, records: await count(model, {}), _link: null };
      }));
      return list('fresh', 'Data freshness', { columns: [{ key: 'name', label: 'Records', format: 'text' }, { key: 'records', label: 'Count', format: 'count' }, { key: 'last', label: 'Last changed', format: 'datetime' }], rows, hint: 'When each kind of record last changed, in the plants you can see.' });
    });
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2] = await Promise.all([
        countOf(ctx, audit, { view: 'denied' }),
        countOf(ctx, audit, { view: 'overrides' }),
        countOf(ctx, logins, { view: 'failed' }),
      ]);
      return [
      notice('requests refused in the period', { tone: 'info', count: _c0, drill: drill('audit', { view: 'denied' }) }),
      notice('controls overridden in the period', { tone: 'warn', count: _c1, drill: drill('audit', { view: 'overrides' }) }),
      ctx.has('admin.read') ? notice('failed sign-ins in the period', { tone: 'warn', count: _c2, drill: drill('logins', { view: 'failed' }) }) : null,
      ].filter(Boolean);
    });
    const [fresh, attention] = await Promise.all([p_fresh, p_attention]);
    const lists = (await Promise.all([
      Promise.resolve(catalogue), Promise.resolve(fresh),
      ctx.safe('exports', () => sample(ctx, 'audit', audit, { view: 'exports', title: 'Recent exports', columns: ['at', 'who', 'doc', 'message'], empty: 'Nothing exported in the period.' })),
      ctx.safe('denied', () => sample(ctx, 'audit', audit, { view: 'denied', title: 'Refused requests', kind: 'alerts', columns: ['at', 'who', 'module', 'message'], empty: 'Nothing refused in the period.' })),
    ])).filter(Boolean);
    return { kpis, trend, breakdowns, lists, attention };
  },
};

function fmt(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1e7) return `₹${Math.round(n / 1e5) / 100} Cr`;
  if (Math.abs(n) >= 1e5) return `₹${Math.round(n / 1e3) / 100} L`;
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}

export default [hr, maintenance, assets, reports];
