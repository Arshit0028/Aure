import { io } from "socket.io-client";
import { accessToken, get } from "./client.js";

/**
 * The live channel.
 *
 * One Socket.IO connection per tab, opened with the same access token as the
 * API and re-opened whenever the token changes (refresh, sign-in, sign-out).
 * Socket.IO reconnects by itself with backoff after a network drop; when the
 * server refuses the token (expired), we wait for the API's own refresh to hand
 * us a new one rather than looping.
 *
 * Nothing on screen depends on it. If it never connects, the bell polls and
 * lists refresh when you ask, exactly as before.
 *
 * Events:
 *   notification:new    one of your notifications (full row)
 *   notification:count  your unread count changed
 *   entity:changed      a record changed somewhere you can read — re-read it
 */

const API = import.meta.env.VITE_API_BASE_URL || "/api";
/* A separate API host (VITE_API_BASE_URL=https://api.example.com/api) → connect there.
   VITE_REALTIME_URL sends only live updates straight to the API host (true websockets) while
   /api stays same-origin through the web host's rewrite (Vercel cannot proxy websockets). */
const ORIGIN = import.meta.env.VITE_REALTIME_URL || (/^https?:\/\//.test(API) ? new URL(API).origin : undefined);

let socket = null;
let token = null;
const listeners = new Map(); // event -> Set(fn)
const statusListeners = new Set();
let status = "offline";

function setStatus(s) {
  if (s === status) return;
  status = s;
  statusListeners.forEach((fn) => fn(s));
}

function bind(sock) {
  for (const [event, fns] of listeners) for (const fn of fns) sock.on(event, fn);
  sock.on("connect", () => setStatus("live"));
  sock.on("disconnect", () => setStatus("offline"));
  sock.on("connect_error", (err) => {
    setStatus("offline");
    /* A refused token will not get better by retrying: ask the API (which refreshes it) and reconnect on ferp:tokens. */
    if (String(err?.message) === "unauthorized") { sock.disconnect(); renewToken(); }
  });
  sock.on("session:expired", renewToken);
  sock.io.on("reconnect", () => {
    /* Anything missed while offline: screens and the bell re-read once. */
    (listeners.get("realtime:resync") || []).forEach((fn) => fn());
  });
}

let lastRenew = 0;
function renewToken() {
  if (Date.now() - lastRenew < 30_000) return;
  lastRenew = Date.now();
  get("/auth/me", undefined, { silent: true }).catch(() => {});
}

function connect() {
  const next = accessToken();
  if (next === token && socket) return;
  token = next;
  if (socket) { socket.removeAllListeners(); socket.io.removeAllListeners(); socket.disconnect(); socket = null; }
  if (!token) { setStatus("offline"); return; }
  socket = io(ORIGIN, {
    path: "/socket.io",
    auth: { token },
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 15000,
    randomizationFactor: 0.5,
  });
  bind(socket);
}

if (typeof window !== "undefined") {
  window.addEventListener("ferp:tokens", connect);
  /* After an expiry the server closes the socket; the next API refresh fires ferp:tokens. Coming
     back to a tab that slept also reconnects. */
  document.addEventListener("visibilitychange", () => { if (!document.hidden && socket && !socket.connected && token) socket.connect(); });
}

export function startRealtime() { connect(); }

/** Subscribe to an event. Returns the unsubscribe function. */
export function onRealtime(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  if (socket && !event.startsWith("realtime:")) socket.on(event, fn);
  return () => {
    listeners.get(event)?.delete(fn);
    if (socket) socket.off(event, fn);
  };
}

export function realtimeStatus() { return status; }
export function onRealtimeStatus(fn) { statusListeners.add(fn); return () => statusListeners.delete(fn); }

/**
 * True while the person is typing in a field. Live refreshes wait until they
 * leave it, so an update never lands under someone's cursor.
 */
export function isEditing() {
  const el = typeof document !== "undefined" ? document.activeElement : null;
  if (!el) return false;
  const tag = el.tagName;
  return el.isContentEditable || tag === "TEXTAREA" || tag === "SELECT" || (tag === "INPUT" && !["button", "submit", "checkbox", "radio", "reset"].includes(el.type));
}
