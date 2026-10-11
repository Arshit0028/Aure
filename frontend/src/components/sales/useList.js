import { useState, useEffect, useCallback, useRef } from 'react';

/**
 * List state for the sales index screens: filters, paging, debounced search and a reload
 * that survives StrictMode's double mount.
 *
 * The `mounted` ref is reset to true on every mount rather than only initialised, because
 * React 18's double-invoke otherwise leaves it false after the first cleanup and every later
 * response is silently discarded.
 */
export default function useList(fetcher, initial = {}) {
  const [params, setParams] = useState({ page: 1, limit: 25, ...initial });
  const [data, setData] = useState([]);
  const [meta, setMeta] = useState({ total: 0, page: 1, pages: 1 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async (override) => {
    const next = { ...params, ...override };
    try {
      setLoading(true);
      const res = await fetcher(next);
      if (!mounted.current) return;
      // A list endpoint that answers with something other than an array is a bug worth
      // seeing in the console, but it should not take the screen down with it.
      if (res.data != null && !Array.isArray(res.data)) {
        console.warn('[sales] expected a list but received:', res.data);
      }
      setData(Array.isArray(res.data) ? res.data : []);
      setMeta(res.meta || {});
      setError(null);
    } catch (err) {
      if (mounted.current) setError(err);
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [fetcher, params]);

  useEffect(() => {
    const timer = setTimeout(load, params.search ? 300 : 0);
    return () => clearTimeout(timer);
  }, [load, params.search]);

  const setFilter = (key, value) => setParams((p) => ({ ...p, [key]: value || undefined, page: 1 }));
  const setPage = (page) => setParams((p) => ({ ...p, page }));

  return { data, meta, loading, error, params, setFilter, setPage, reload: load };
}
