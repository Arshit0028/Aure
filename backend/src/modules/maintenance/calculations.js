import dayjs from 'dayjs';
import { badRequest } from '../../utils/errors.js';

const periods = new Map([
  ['DAILY', 'day'], ['WEEKLY', 'week'], ['MONTHLY', 'month'],
  ['QUARTERLY', 'month'], ['YEARLY', 'year']
]);

export function nextDue(schedule, from) {
  const frequency = schedule.frequency ?? 'MONTHLY';
  const period = periods.get(frequency);
  if (!period) return undefined; // Operating hours require a meter reading.
  const count = Number(schedule.intervalValue || 1);
  return dayjs(from).add(frequency === 'QUARTERLY' ? 3 * count : count, period).toDate();
}

export function breakdownCost(spares, labour) {
  // A spare's cost is already the line cost. Form fields may contain numeric strings.
  const values = [labour, ...spares.map(line => line.cost)].map(v => Number(v ?? 0));
  if (values.some(v => !Number.isFinite(v))) throw badRequest('Enter numeric labour and spare costs.');
  return values.reduce((total, value) => total + value, 0);
}
