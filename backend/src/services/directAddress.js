/**
 * Where this server can be reached directly (round 118) — the origin the browser sends saves,
 * uploads and the live channel to when the web app is on another host that forwards /api here
 * (Vercel ends a forwarded request at 120 s and cannot carry WebSockets).
 *
 *   PUBLIC_API_URL       names it (any URL; only its origin is used)
 *   RENDER_EXTERNAL_URL  set by Render on every web service — used when PUBLIC_API_URL is not
 *   DIRECT_API=off       null: everything stays on the forwarding host
 */
export function directAddress(env = process.env) {
  if (String(env.DIRECT_API || 'on').toLowerCase() === 'off') return null;
  const raw = env.PUBLIC_API_URL || env.RENDER_EXTERNAL_URL || '';
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password) return null;
    return u.protocol === 'https:' || (env.NODE_ENV !== 'production' && u.protocol === 'http:') ? u.origin : null;
  } catch {
    return null;
  }
}

export default { directAddress };
