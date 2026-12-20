import { bucketIndex, percentileUpperBound } from './performancePolicy.js';

export const intervalMs = 15 * 60 * 1000;
export const minimumSamples = 30;

// Only the current quarter-hour and two closed windows can influence a signal.
// Use the same histogram as the process totals. A quiet interval breaks a streak.
export function observe(windows, at, ms, failed, bounds) {
  const start = Math.floor(at / intervalMs) * intervalMs;
  if (windows[0]?.start !== start) {
    windows.unshift({ start, count: 0, errors: 0, max: 0, bins: Array(bounds.length + 1).fill(0) });
    if (windows.length > 3) windows.pop();
  }
  const w = windows[0];
  w.count++;
  if (failed) w.errors++;
  w.max = Math.max(ms, w.max);
  w.bins[bucketIndex(ms, bounds)]++;
}

export function assess(windows, at, since, route, bounds) {
  const boundary = Math.floor(at / intervalMs) * intervalMs;
  const read = route.startsWith('GET ');
  const background = /\/(?:export|import|inspect|print|pdf|reports?|download|upload|sync)(?:[./ -]|$)|\.pdf$/i.test(route);
  const targetMs = background ? null : read ? 800 : 2000;
  const closed = [2, 1].map(n => {
    const start = boundary - n * intervalMs;
    const w = windows.find(v => v.start === start);
    const eligible = start >= since && (w?.count || 0) >= minimumSamples;
    return { start: new Date(start).toISOString(), count: w?.count || 0, errors: w?.errors || 0,
      eligible, p95Ms: eligible ? percentileUpperBound(w.bins, bounds, 95, w.max) : null };
  });
  const warnings = [];
  if (closed.every(w => w.eligible)) {
    if (targetMs && closed.every(w => w.p95Ms > targetMs)) warnings.push('latency');
    if (closed.every(w => w.errors / w.count >= 0.005)) warnings.push('5xx');
  }
  return { targetMs, closed, warnings };
}
