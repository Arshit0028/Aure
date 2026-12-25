import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { get, post, put } from '../../api/client.js';
import {
  RELEASE_CODES,
  MATERIAL_CODES_AVAILABLE,
  MATERIAL_CODES_SHORTAGE,
  FABRICATION_CODES,
  FINISH_PACK_CODES,
  STAGE_DEFS,
  TRACK_LABELS,
  stageLink,
  computeStageTrail,
} from './stageTrail.js';

export {
  RELEASE_CODES,
  MATERIAL_CODES_AVAILABLE,
  MATERIAL_CODES_SHORTAGE,
  FABRICATION_CODES,
  FINISH_PACK_CODES,
  STAGE_DEFS,
  TRACK_LABELS,
  stageLink,
  computeStageTrail,
};

export const INR = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });

export function errMsg(error) {
  return error?.response?.data?.error?.message || error?.message || 'Action could not be saved. Please retry.';
}

export function fmtDate(val) {
  if (!val) return '—';
  const s = String(val);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

const LAST_ORDER_KEY = 'nils.sop.order';
const readLastOrder = () => { try { return sessionStorage.getItem(LAST_ORDER_KEY) || ''; } catch { return ''; } };
const saveLastOrder = id => { try { if (id) sessionStorage.setItem(LAST_ORDER_KEY, id); } catch { /* ignore */ } };

/** Shared hook for any National SOP stage page. Loads order list + selected order SOP & mutations. */
export function useSopOrder() {
  const [params, setParams] = useSearchParams();
  const requestedId = params.get('order') || '';

  const [listData, setListData] = useState(null);
  const [listLoading, setListLoading] = useState(true);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const loadList = useCallback(async () => {
    setListLoading(true);
    try {
      const res = await get('/projects/sops', {}, { silent: true });
      setListData(res.data);
      setError('');
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  const rows = useMemo(() => listData?.rows || [], [listData]);

  const selectedId = useMemo(() => {
    if (requestedId && rows.some(r => r.salesOrderId === requestedId)) return requestedId;
    if (requestedId && !rows.length) return requestedId;
    const saved = readLastOrder();
    if (saved && rows.some(r => r.salesOrderId === saved)) return saved;
    return rows[0]?.salesOrderId || '';
  }, [requestedId, rows]);

  useEffect(() => {
    if (selectedId) saveLastOrder(selectedId);
  }, [selectedId]);

  const selectOrder = useCallback((nextId) => {
    if (nextId) saveLastOrder(nextId);
    setParams(prev => {
      const next = new URLSearchParams(prev);
      if (nextId) next.set('order', nextId);
      else next.delete('order');
      return next;
    }, { replace: true });
  }, [setParams]);

  const loadDetail = useCallback(async (orderId) => {
    if (!orderId) {
      setDetail(null);
      return;
    }
    setDetailLoading(true);
    try {
      const res = await get(`/projects/sops/${orderId}`, {}, { silent: true });
      setDetail(res.data);
      setError('');
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const refreshAll = useCallback(async () => {
    await Promise.all([loadList(), selectedId ? loadDetail(selectedId) : Promise.resolve()]);
  }, [loadList, loadDetail, selectedId]);

  const showToast = useCallback((msg) => {
    setToast(msg);
    setTimeout(() => setToast(prev => (prev === msg ? '' : prev)), 3600);
  }, []);

  const mutateSop = useCallback(async (payload, successMsg = 'Saved.') => {
    if (!selectedId) return null;
    setBusy(true);
    setError('');
    try {
      const res = await put(`/projects/sops/${selectedId}`, payload, { silent: true });
      setDetail(prev => (prev ? { ...prev, sop: res.data.sop, metrics: res.data.metrics } : prev));
      get('/projects/sops', {}, { silent: true }).then(r => setListData(r.data)).catch(() => {});
      if (successMsg) showToast(successMsg);
      return res.data;
    } catch (e) {
      setError(errMsg(e));
      return null;
    } finally {
      setBusy(false);
    }
  }, [selectedId, showToast]);

  const addWastage = useCallback(async (body) => {
    if (!selectedId) return null;
    setBusy(true);
    setError('');
    try {
      const res = await post(`/projects/sops/${selectedId}/wastage`, body, { silent: true });
      setDetail(prev => (prev ? { ...prev, sop: res.data.sop, metrics: res.data.metrics } : prev));
      showToast('Sheet wastage return receipt logged and Store notified.');
      return res.data;
    } catch (e) {
      setError(errMsg(e));
      return null;
    } finally {
      setBusy(false);
    }
  }, [selectedId, showToast]);

  const addDpr = useCallback(async (body) => {
    if (!selectedId) return null;
    setBusy(true);
    setError('');
    try {
      const res = await post(`/projects/sops/${selectedId}/dpr`, body, { silent: true });
      setDetail(prev => (prev ? { ...prev, sop: res.data.sop, metrics: res.data.metrics } : prev));
      showToast('Daily Production Report & Safety PPE logged.');
      return res.data;
    } catch (e) {
      setError(errMsg(e));
      return null;
    } finally {
      setBusy(false);
    }
  }, [selectedId, showToast]);

  const trail = useMemo(
    () => (detail ? computeStageTrail(detail.sop, detail.metrics) : null),
    [detail]
  );

  return {
    rows,
    kpis: listData?.kpis || {},
    catalogs: detail?.catalogs || listData?.catalogs || {},
    selectedId,
    selectOrder,
    detail,
    sop: detail?.sop || null,
    order: detail?.order || null,
    metrics: detail?.metrics || null,
    links: detail?.links || {},
    supervisors: detail?.supervisors || [],
    trail,
    loading: listLoading || (Boolean(selectedId) && !detail && detailLoading),
    busy,
    error,
    toast,
    mutateSop,
    addWastage,
    addDpr,
    refreshAll,
  };
}
