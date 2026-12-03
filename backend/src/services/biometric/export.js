import XLSX from 'xlsx';
import { monthSummary, records, dayRegister } from './hrView.js';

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

export default { workbook };
