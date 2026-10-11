/* =============================================================================
   Notification bus. The API layer publishes here; ToastProvider subscribes.

   Why not call useToast from client.js? Because client.js is not a React
   module — interceptors run outside the component tree. A five-line pub/sub
   keeps the dependency pointing the right way: UI depends on the bus, the bus
   depends on nothing.
   ============================================================================= */

const listeners = new Set();

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify(toast) {
  listeners.forEach((fn) => fn(toast));
}

notify.success = (title, body) => notify({ tone: "ok", title, body });
notify.error = (title, body) => notify({ tone: "risk", title, body });
notify.warn = (title, body) => notify({ tone: "warn", title, body });
notify.info = (title, body) => notify({ tone: "info", title, body });

/* Default success lines per HTTP verb, used when a mutation doesn't say
   otherwise. Deliberately generic — the caller can always pass a better one
   via config.notify, or silence it with config.silent. */
export const VERB_MESSAGES = {
  post: "Saved",
  patch: "Updated",
  put: "Updated",
  delete: "Deleted",
};
