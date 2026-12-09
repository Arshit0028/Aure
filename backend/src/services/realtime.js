import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

/**
 * Live updates over Socket.IO.
 *
 * ── What travels, and what never does ─────────────────────────────────────
 *
 *   notification:new     a person's own notification row, to that person only
 *   notification:count   their unread count after it changed
 *   entity:changed       "WorkOrder WO/2026/00013 was updated" — type, id,
 *                        number, action and module. No figures, no fields.
 *
 * `entity:changed` deliberately carries nothing a screen could show. A screen
 * that hears it re-reads the record through the normal API, which applies the
 * caller's permissions and plant scope as always. So the socket can never show
 * anyone a record the API would have refused them; at worst it tells them a
 * record they cannot open was touched, and it only does that within modules
 * they can already read.
 *
 * ── Who hears what ────────────────────────────────────────────────────────
 *
 * The handshake carries the same access token as the API and is checked the
 * same way (signature, type, active user, password not changed since). Each
 * socket joins `user:<id>` and one `mod:<module>` room per module the person
 * holds `<module>.read` for. The connection is closed when the token expires;
 * the client reconnects with its refreshed token.
 *
 * Nothing here is required for the ERP to work. If the socket is down, the
 * bell falls back to polling and screens to manual refresh — exactly as
 * before.
 */

let io = null;
const MODULES = ['admin', 'sales', 'purchase', 'inventory', 'accounts', 'production', 'design', 'quality', 'maintenance', 'dispatch', 'reports', 'approvals', 'costing', 'hr', 'gate'];

/** Rooms a user may join. Pure. Tested. */
export function roomsFor(user) {
  const set = user?.permissionSet || new Set(user?.permissions || []);
  const rooms = [`user:${user._id}`];
  for (const m of MODULES) if (set.has(`${m}.read`)) rooms.push(`mod:${m}`);
  return rooms;
}

/** Module room an audited change is broadcast to. Unknown modules go to admins only. Pure. */
export function roomForModule(module) {
  return MODULES.includes(module) ? `mod:${module}` : 'mod:admin';
}

export async function attachRealtime(server, { origins = [] } = {}) {
  const { Server } = await import('socket.io');
  const { loadUserWithPermissions, issuedBeforePasswordChange } = await import('../middleware/auth.js');
  io = new Server(server, {
    path: '/socket.io',
    cors: { origin: origins.length ? origins : false, credentials: true },
    serveClient: false,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    maxHttpBufferSize: 1e4, // clients only ever send tiny control messages
  });

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('unauthorized'));
      const payload = jwt.verify(token, env.jwt.accessSecret);
      if (payload.typ !== 'access') return next(new Error('unauthorized'));
      const user = await loadUserWithPermissions(payload.sub);
      if (!user || issuedBeforePasswordChange(payload, user)) return next(new Error('unauthorized'));
      socket.data.userId = String(user._id);
      socket.data.rooms = roomsFor(user);
      socket.data.exp = payload.exp;
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    socket.join(socket.data.rooms);
    /* An expired token must not keep a live channel open. */
    const ms = socket.data.exp ? socket.data.exp * 1000 - Date.now() : 0;
    const timer = ms > 0 ? setTimeout(() => { socket.emit('session:expired'); socket.disconnect(true); }, Math.min(ms, 2 ** 31 - 1)) : null;
    socket.on('disconnect', () => timer && clearTimeout(timer));
  });

  logger.info('Realtime channel ready on /socket.io');
  return io;
}

export function emitToUser(userId, event, payload) {
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit(event, payload);
}

/**
 * Tells screens in a module that a record changed. Called from recordAudit,
 * so every audited write is covered. Inside a transaction it waits for the
 * session to end and only fires if the transaction committed — screens never
 * refetch a write that was rolled back.
 */
/** Module broadcasts are invalidation hints, not a record feed. */
export function entityChangeHint({module,entityType,action}) {
  return {module:module||'admin',entityType,action,at:Date.now()};
}
export function emitEntityChange({ module, entityType, action }, session = null) {
  if (!io || !entityType) return;
  afterCommit(session, () => io.to(roomForModule(module)).emit('entity:changed', entityChangeHint({module,entityType,action})));
}

/**
 * Runs `fn` once the write is durable: straight away outside a transaction,
 * after the session ends inside one — and not at all if it was rolled back.
 */
export function afterCommit(session, fn) {
  const run = () => { try { fn(); } catch (err) { logger.warn({ err }, '[realtime] after-commit hook failed'); } };
  if (session?.inTransaction?.()) {
    const attempt = session.$attempt;
    session.once('ended', () => {
      const state = session.transaction?.state;
      if (attempt !== session.$attempt) return; // registered by a retried attempt that never committed
      if (!state || /COMMITTED/.test(state)) run();
    });
  } else {
    setImmediate(run);
  }
}

export const realtimeReady = () => Boolean(io);

export default { attachRealtime, emitToUser, emitEntityChange, roomsFor, roomForModule, realtimeReady };
