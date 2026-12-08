// Inquiry due dates are date-only UTC values from dateOrNull. Treat the deadline as end of that day in India.
export const deadlineAt = date => date ? new Date(new Date(date).getTime() + (24 * 60 - 330) * 60000) : null;
export function reminderPlan({ dueDate, reminder = {}, now = new Date(), settings }) {
  const due = deadlineAt(dueDate);
  if (!settings?.enabled || !due || Number.isNaN(+due) || +now < +due || +now - +due > settings.ignoreOlderThanDays * 86400000) return null;
  if (reminder.nextAt && +new Date(reminder.nextAt) > +now) return null;
  const count = Number(reminder.count || 0) + 1;
  if (count > settings.stopAfterReminders) return null;
  return { count, escalated: count > settings.escalateAfterReminders, lastAt: now, nextAt: new Date(+now + settings.repeatEveryHours * 3600000) };
}
