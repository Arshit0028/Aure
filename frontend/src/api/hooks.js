import { useCallback, useEffect, useRef, useState } from "react";
import { get } from "./client.js";
import { cachedGet } from "./sessionCache.js";
import { notify } from "../lib/notify.js";
import { onRealtime, isEditing } from "./realtime.js";

/** Fetches a collection or document and re-fetches when `params` change. */
export function useResource(
  url,
  params,
  { skip = false, notifyError = false, errorTitle, live = false, quiet = false, reportLiveError = false } = {},
) {
  const [state, setState] = useState({
    data: null,
    meta: null,
    loading: !skip,
    refreshing: false,
    error: null,
  });
  const key = JSON.stringify(params || {});
  /* What is on screen now — to tell a refresh of the same list from a different screen. */
  const shown = useRef({ url: null, key: null });
  const mounted = useRef(true);
  /* Only the newest request may write to state. Without this, a slow page-1
     response that lands after page-2 overwrites the page you're looking at. */
  const requestId = useRef(0);
  /* A live refresh never starts while a request is still out: it waits and runs once after it.
     Each refresh used to take a new request id, so on a busy plant (an update every second or
     two) every response arrived already superseded, and the dashboard tiles stayed skeletons. */
  const busy = useRef(false);
  const again = useRef(false);
  const refreshRef = useRef(null);
  const trailing = useRef(null);
  const settle = (id) => {
    if (id !== requestId.current) return;
    busy.current = false;
    if (again.current && mounted.current) { again.current = false; if (trailing.current !== null) clearTimeout(trailing.current); trailing.current = setTimeout(() => { trailing.current = null; if (mounted.current && id === requestId.current) refreshRef.current?.(); }, 0); }
  };

  useEffect(() => {
    /* StrictMode mounts, unmounts and remounts in dev. The ref survives that
       cycle, so it must be set true on every mount — not just initialised
       true — or the second mount's fetches are dropped and loading never
       resolves. This is what left every list stuck on skeletons. */
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestId.current += 1;
      busy.current = false; again.current = false;
      if (trailing.current !== null) clearTimeout(trailing.current);
      trailing.current = null;
    };
  }, []);

  /* `reload({ fresh: true })` asks the server to skip its own short cache and work the figures
     out now — what the refresh button on a dashboard means. A plain reload (and the click
     handler that passes an event) leaves the server's caching alone. */
  const load = useCallback(async (opts) => {
    if (!mounted.current || skip || !url) return;
    const fresh = opts?.fresh === true;
    const sendParams = fresh ? { ...(params || {}), refresh: 1 } : params;
    const id = ++requestId.current;
    busy.current = true;
    /*
     * No flashing: a reload, a new filter or the next page of the same list keeps what is on
     * screen (`refreshing`) and swaps the figures when they arrive, instead of blanking to a
     * skeleton first. A different address starts empty (`loading`), so one screen never draws
     * another screen's data.
     */
    const sameUrl = shown.current.url === url;
    const sameQuery = sameUrl && shown.current.key === key;
    setState((s) => (sameUrl && s.data != null && !(reportLiveError && s.error)
      ? { ...s, refreshing: true, error: null }
      : { data: null, meta: null, loading: true, refreshing: false, error: null }));
    try {
      /* Unchanged behaviour: a failed load shows the usual error toast (get used to ignore this third argument). */
      /* `quiet`: the screen shows the error itself, so no toast as well. */
      /* cachedGet: two screens asking for the same thing at the same moment share one request,
         and the session's own reads (who am I, what may I see) are not asked for again on every
         screen. Every list, document and dashboard still goes straight to the server. */
      const { data, meta } = await cachedGet(url, sendParams, quiet ? { silent: true } : undefined);
      if (mounted.current && id === requestId.current) {
        shown.current = { url, key };
        setState({ data, meta, loading: false, refreshing: false, error: null });
      }
    } catch (err) {
      if (mounted.current && id === requestId.current) {
        /* A failed reload of the same query keeps its rows; a failed new filter does not show the old filter's rows. */
        setState((s) => (sameQuery && s.data != null
          ? { ...s, loading: false, refreshing: false, error: err }
          : { data: null, meta: null, loading: false, refreshing: false, error: err }));
      }
    } finally {
      settle(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, key, skip, notifyError, quiet, reportLiveError]);

  useEffect(() => {
    load();
  }, [load]);

  /* Quiet re-read for live updates: no skeleton, and a failed refresh keeps what is on screen. */
  const refresh = useCallback(async () => {
    if (!mounted.current || skip || !url) return;
    if (busy.current) { again.current = true; return; }
    const id = ++requestId.current;
    busy.current = true;
    try {
      const { data, meta } = await get(url, params, { silent: true });
      if (mounted.current && id === requestId.current) { shown.current = { url, key }; setState({ data, meta, loading: false, refreshing: false, error: null }); }
    } catch (err) {
      /* Keep what is on screen — but a first load that never landed must not stay a skeleton. */
      if (mounted.current && id === requestId.current) setState((s) => (s.loading || reportLiveError ? { ...s, loading: false, refreshing: false, error: err } : s));
    } finally {
      settle(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, key, skip, reportLiveError]);
  refreshRef.current = refresh;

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
 *
 * Round 117: a tab nobody is looking at does not refresh at all — it refreshes
 * once when it is shown again. And each screen waits a little longer at random
 * (up to 0.8 s), so one change does not bring every open screen in the company
 * to the server in the same instant.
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
    let missedWhileHidden = false;
    let disposed = false;
    let blurTimer = null;
    const onBlur = () => { waitingForBlur = false; if (!disposed) blurTimer = setTimeout(() => { blurTimer = null; schedule(); }, 50); };
    const fire = () => {
      timer = null;
      if (disposed) return;
      if (document.hidden) { missedWhileHidden = true; return; }
      if (isEditing()) {
        if (!waitingForBlur) {
          waitingForBlur = true;
          document.addEventListener("focusout", onBlur, { once: true });
        }
        return;
      }
      cb.current?.();
    };
    const schedule = () => {
      if (disposed) return;
      if (document.hidden) { missedWhileHidden = true; return; }
      if (!timer) timer = setTimeout(fire, 1200 + Math.floor(Math.random() * 800));
    };
    const onVisible = () => {
      if (document.hidden || !missedWhileHidden) return;
      missedWhileHidden = false;
      schedule();
    };
    document.addEventListener("visibilitychange", onVisible);
    const offChange = onRealtime("entity:changed", (e) => {
      if (!wanted || wanted.has(e?.entityType) || wanted.has(e?.module)) schedule();
    });
    const offResync = onRealtime("realtime:resync", schedule);
    return () => { disposed = true; offChange(); offResync(); document.removeEventListener("visibilitychange", onVisible); document.removeEventListener("focusout", onBlur); if (timer !== null) clearTimeout(timer); if (blurTimer !== null) clearTimeout(blurTimer); };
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
