import { useCallback, useEffect, useRef, useState } from "react";
import { get } from "./client.js";
import { notify } from "../lib/notify.js";
import { onRealtime, isEditing } from "./realtime.js";

/** Fetches a collection or document and re-fetches when `params` change. */
export function useResource(
  url,
  params,
  { skip = false, notifyError = false, errorTitle, live = false } = {},
) {
  const [state, setState] = useState({
    data: null,
    meta: null,
    loading: !skip,
    error: null,
  });
  const key = JSON.stringify(params || {});
  const mounted = useRef(true);
  /* Only the newest request may write to state. Without this, a slow page-1
     response that lands after page-2 overwrites the page you're looking at. */
  const requestId = useRef(0);

  useEffect(() => {
    /* StrictMode mounts, unmounts and remounts in dev. The ref survives that
       cycle, so it must be set true on every mount — not just initialised
       true — or the second mount's fetches are dropped and loading never
       resolves. This is what left every list stuck on skeletons. */
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (skip || !url) return;
    const id = ++requestId.current;
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      /* Unchanged behaviour: a failed load shows the usual error toast (get used to ignore this third argument). */
      const { data, meta } = await get(url, params);
      if (mounted.current && id === requestId.current) {
        setState({ data, meta, loading: false, error: null });
      }
    } catch (err) {
      if (mounted.current && id === requestId.current) {
        setState({ data: null, meta: null, loading: false, error: err });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, key, skip, notifyError]);

  useEffect(() => {
    load();
  }, [load]);

  /* Quiet re-read for live updates: no skeleton, and a failed refresh keeps what is on screen. */
  const refresh = useCallback(async () => {
    if (skip || !url) return;
    const id = ++requestId.current;
    try {
      const { data, meta } = await get(url, params, { silent: true });
      if (mounted.current && id === requestId.current) setState({ data, meta, loading: false, error: null });
    } catch { /* keep the current data */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, key, skip]);

  useLive(live, refresh);

  return { ...state, reload: load };
}

/**
 * Re-runs `onChange` when records change on the server.
 *
 *   live = true                    any change the person can see
 *   live = ["WorkOrder", "purchase"]  only these entity types or modules
 *
 * Bursts are coalesced (one refresh per ~1.2 s), and nothing refreshes while
 * the person is typing in a field — it waits until they leave it, so a live
 * update never overwrites unsaved input.
 */
export function useLive(live, onChange) {
  const cb = useRef(onChange);
  cb.current = onChange;
  const key = Array.isArray(live) ? live.join(",") : String(Boolean(live));
  useEffect(() => {
    if (!live) return undefined;
    const wanted = Array.isArray(live) ? new Set(live) : null;
    let timer = null;
    let waitingForBlur = false;
    const fire = () => {
      timer = null;
      if (isEditing()) {
        if (!waitingForBlur) {
          waitingForBlur = true;
          document.addEventListener("focusout", () => { waitingForBlur = false; setTimeout(schedule, 50); }, { once: true });
        }
        return;
      }
      cb.current?.();
    };
    const schedule = () => { if (!timer) timer = setTimeout(fire, 1200); };
    const offChange = onRealtime("entity:changed", (e) => {
      if (!wanted || wanted.has(e?.entityType) || wanted.has(e?.module)) schedule();
    });
    const offResync = onRealtime("realtime:resync", schedule);
    return () => { offChange(); offResync(); if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

/** Wraps a mutation with busy state and toasts, so screens don't repeat the
 *  try/catch/notify dance:
 *
 *    const release = useAction(() => post(`/work-orders/${id}/release`), {
 *      success: 'Work order released',
 *      onDone: reload,
 *    });
 *    <button onClick={release.run} disabled={release.busy}>Release</button>
 */
export function useAction(fn, { success, onDone } = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(
    async (...args) => {
      setBusy(true);
      setError(null);
      try {
        const result = await fn(...args);
        if (success) notify.success(success);
        onDone?.(result);
        return result;
      } catch (err) {
        /* client.js already raised the error toast; keep the message locally so
         the form can show it inline too. */
        if (mounted.current) setError(err);
        return undefined;
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [fn, success, onDone],
  );

  return { run, busy, error };
}

export function useDebounced(value, delay = 300) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return v;
}
