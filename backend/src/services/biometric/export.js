import XLSX from 'xlsx';
import { monthSummary, records, dayRegister } from './hrView.js';
import { savedMonth, MARKS } from './months.js';

/**
 * HR › Biometric › Excel (round 119): the month for one OnTime view — a summary sheet per person,
 * then every leave and half-day, then the day register of the chosen day. Same scope and legend as
 * the screens.
 */
const fmtTime = (d) => (d ? new Date(d).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }) : '');
const hrs = (m) => (m ? +(m / 60).toFixed(2) : 0);
const meaning = (x) => (x?.meaning ? `${x.meaning}${x.confirmed ? '' : ' (suggested)'}` : '');

export async function workbook({ month, day, company, department, q } = {}) {
  const [sum, rec] = await Promise.all([monthSummary({ month, company, department, q }), records({ month, kind: 'LEAVE_HALF', company, department, q })]);
  const reg = await dayRegister({ day: day || undefined, company, department, q });
  const wb = XLSX.utils.book_new();

  const s1 = [['Code', 'Name', 'Company', 'Department', 'Present (days)', 'Half days', 'Leave (days)', 'Absent (days)', 'Weekly off', 'Holidays', 'Not mapped', 'Late days', 'Late (min)', 'Overtime (h)', 'Worked (h, OnTime)', 'Days on site (punches)', 'Days with one punch', 'On site (h, punches)']];
  for (const r of sum.rows || []) {
    const o = r.ontime || {};
    s1.push([r.code, r.name, r.companyName || r.company, r.departmentName || r.department, o.present ?? '', o.halfDays ?? '', o.leave ?? '', o.absent ?? '', o.weeklyOff ?? '', o.holidays ?? '', o.unmapped ?? '', o.lateDays ?? '', o.lateMinutes ?? '', hrs(o.overtimeMinutes), hrs(o.workingMinutes), r.punches.daysOnSite, r.punches.daysOneP, hrs(r.punches.onSiteMinutes)]);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s1), `Summary ${sum.month || ''}`.slice(0, 31));

  const s2 = [['Date', 'Code', 'Name', 'Department', 'Counted as', 'Present', 'Leave', 'Absent', 'OnTime day status', 'Meaning', '1st half', 'Meaning', '2nd half', 'Meaning', 'In', 'Out', 'Late (min)']];
  for (const r of rec.rows || []) {
    s2.push([r.day, r.code, r.name, r.departmentName || r.department, r.kind, r.present, r.leave, r.absent, r.dayStatus ?? '', meaning(r.dayMeaning), r.firstHalf ?? '', meaning(r.firstHalfMeaning), r.secondHalf ?? '', meaning(r.secondHalfMeaning), fmtTime(r.inTime), fmtTime(r.outTime), r.lateMinutes ?? '']);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s2), 'Leave and half days');

  const s3 = [['Code', 'Name', 'Department', 'First in', 'Last out', 'On site (h)', 'Punches', 'Missing out', 'Canteen punches', 'Counted as', 'OnTime day status', 'Late (min)', 'Overtime (min)']];
  for (const r of reg.rows || []) {
    s3.push([r.code, r.name, r.departmentName || r.department, fmtTime(r.firstIn), fmtTime(r.lastOut), hrs(r.onSiteMinutes), r.punches, r.missingOut ? 'yes' : '', r.canteenPunches, r.kind, r.ontime?.dayStatus ?? '', r.ontime?.lateMinutes ?? '', r.ontime?.overtimeMinutes ?? '']);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s3), `Day ${reg.day || ''}`.slice(0, 31));

  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), filename: `biometric-${sum.month || 'month'}.xlsx` };
}

/**
 * A saved (closed) month, as kept (round 121): the summary per person, the muster roll (one column
 * per day: P, HD, HL, L, A, WO, H), and a sheet saying who closed it, when, from which OnTime data
 * and with which code meanings. A reopened month's last saved version is marked "not final".
 */
export async function savedWorkbook(month, { version, company, department, q } = {}) {
  const m = await savedMonth(month, { version, company, department, q });
  const h = m.header || {};
  const wb = XLSX.utils.book_new();
  const fmtDT = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

  const s1 = [['Code', 'Name', 'Company', 'Department', 'Present (days)', 'Half days', 'Leave (days)', 'Absent (days)', 'Weekly off', 'Holidays', 'Not counted', 'Days without OnTime row', 'Late days', 'Late (min)', 'Early out (min)', 'Overtime (h)', 'Worked (h, OnTime)', 'Days on site (punches)', 'Days with one punch', 'On site (h, punches)']];
  for (const r of m.rows) {
    const t = r.totals || {};
    s1.push([r.code, r.name || '', r.companyName || r.company || '', r.departmentName || r.department || '', t.present, t.halfDays, t.leave, t.absent, t.weeklyOff, t.holidays, t.ignored, t.noRow, t.lateDays, t.lateMinutes, t.earlyMinutes, hrs(t.overtimeMinutes), hrs(t.workingMinutes), r.punches?.daysOnSite ?? 0, r.punches?.daysOneP ?? 0, hrs(r.punches?.onSiteMinutes)]);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s1), 'Summary');

  const dayNums = Array.from({ length: m.days }, (_, i) => i + 1);
  const s2 = [['Code', 'Name', 'Department', ...dayNums.map(String), 'Present', 'Leave', 'Absent', 'WO', 'H']];
  for (const r of m.rows) {
    const t = r.totals || {};
    s2.push([r.code, r.name || '', r.departmentName || r.department || '', ...dayNums.map((d) => r.grid?.[d - 1] ?? ''), t.present, t.leave, t.absent, t.weeklyOff, t.holidays]);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s2), 'Muster roll');

  const s3 = [
    ['Month', m.month],
    ['Status', m.final ? 'Closed — final' : (m.latest ? `Reopened — this saved version is not final${h.reopenReason ? ` (${h.reopenReason})` : ''}` : 'An earlier saved version')],
    ['Version', m.version],
    ['Closed by', (h.history || []).find((x) => x.action === 'CLOSED' && x.version === m.version)?.byName || ''],
    ['Closed at', fmtDT((h.history || []).find((x) => x.action === 'CLOSED' && x.version === m.version)?.at)],
    ['OnTime data published', fmtDT(h.snapshot?.publishedAt)],
    ['People in this file', m.rows.length],
    [],
    ['Marks'], ...MARKS.map(([k, v]) => [k || '(blank)', v]),
    [],
    ['OnTime day code', 'Counted as'], ...((h.legendUsed?.day) || []).map((x) => [x.code, x.meaning]),
    [],
    ['OnTime half-day code', 'Counted as'], ...((h.legendUsed?.half) || []).map((x) => [x.code, x.meaning]),
    [],
    ['History'], ...(h.history || []).map((x) => [x.action === 'CLOSED' ? `Closed (version ${x.version})` : 'Reopened', fmtDT(x.at), x.byName || '', x.reason || '']),
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s3), 'About');

  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), filename: `attendance-${m.month}-v${m.version}${m.final ? '' : '-not-final'}.xlsx` };
}

export default { workbook, savedWorkbook };
