import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import { Search, X, PackageSearch } from "lucide-react";
import { get } from "../api/client.js";
import { fmtMoney } from "./primitives.jsx";
import ItemCell from "./ItemCell.jsx";

/**
 * Searchable item picker over the ITEM MASTER (raw materials and stock items,
 * GET /masters/materials, which the server keeps to the Item Master) — never the
 * Product Master.
 *
 *   type to search SKU or description (debounced, server-side, 20 at a time)
 *   ↑ / ↓ to move, Enter to pick, Esc to close, × to clear
 *   shows SKU, description, UOM, average cost and type
 *   `exclude` hides items already on other lines
 *
 * The list is drawn in a portal at the input's position, so it is never cut
 * off by a modal's or table's scrolling edge.
 *
 * onChange receives the full item ({ _id, sku, name, uom, movingAverageCost, … })
 * or null when cleared.
 *
 * `supplier` ({ _id, name }): only the items approved for (mapped to) that supplier —
 * what a purchase order to it may carry (GET /procurement/suppliers/:id/orderable-items).
 * The item then also carries `mapping` ({ lastRate, supplierItemCode, leadTimeDays }).
 * `itemType` ("SERVICE"), with `supplier`: only that supplier's service items (a service PO).
 * `includeProducts`: finished products too (a gate pass can send a product out on approval
 * or to an exhibition); by default only the item master's non-product items.
 */
/* "Coat Chem Industries'", "Steel Traders India's" */
const possessive = (name) => (/s$/i.test(String(name || "")) ? `${name}'` : `${name}'s`);

export default function ItemPicker({ value, onChange, exclude = [], placeholder, autoFocus = false, invalid = false, supplier = null, itemType = null, includeProducts = false }) {
  const supplierId = supplier?._id || null;
  placeholder ||= supplierId ? `Search ${possessive(supplier.name || "the supplier")} approved ${itemType === "SERVICE" ? "services" : "items"}…` : "Search item master by SKU, name or Cat. no.…";
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const reqId = useRef(0);
  const listId = useId();

  const label = value ? (value.name ? `${value.name} — ${value.sku}` : value.sku || "") : "";

  /* Results come 30 at a time; scrolling to the end of the list loads the next 30. */
  const [group, setGroup] = useState("");
  const [groups, setGroups] = useState([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  /* Supplier mode: how many items the supplier is approved for at all (0 → say how to fix it). */
  const [approvedItems, setApprovedItems] = useState(null);
  const [failed, setFailed] = useState(null);
  const PAGE = 30;

  const search = useCallback(async (text, grp, pg = 1) => {
    const id = ++reqId.current;
    setBusy(true);
    try {
      const { data, meta } = supplierId
        ? await get(`/procurement/suppliers/${supplierId}/orderable-items`, { q: text || undefined, materialGroup: grp || undefined, type: itemType || undefined, limit: PAGE, page: pg }, { silent: true })
        : await get(includeProducts ? "/masters/items" : "/masters/materials", { q: text || undefined, isActive: "true", materialGroup: grp && grp !== "none" ? grp : undefined, limit: PAGE, page: pg, sort: "sku" }, { silent: true });
      if (id !== reqId.current) return;
      const list = Array.isArray(data) ? data : [];
      setRows((prev) => (pg === 1 ? list : [...prev, ...list.filter((x) => !prev.some((p) => p._id === x._id))]));
      setTotal(meta?.total ?? list.length);
      if (supplierId && pg === 1) { setGroups(meta?.groups || []); setApprovedItems(meta?.approvedItems ?? null); }
      setFailed(null);
      setPage(pg);
      if (pg === 1) setActive(0);
    } catch (e) {
      /* Shown, not swallowed: "No match" for a refused or failed search sent people looking for items that exist. */
      if (id === reqId.current && pg === 1) { setRows([]); setTotal(0); setFailed(e?.message || "The search failed."); }
    } finally {
      if (id === reqId.current) setBusy(false);
    }
  }, [supplierId, itemType, includeProducts]);

  /* A different supplier is a different list: start again. */
  useEffect(() => { setRows([]); setTotal(0); setGroup(""); setGroups([]); setApprovedItems(null); }, [supplierId, itemType]);

  /* Debounced search while open; a new search or group starts from the first page. */
  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(() => search(q.trim(), group, 1), 220);
    return () => clearTimeout(t);
  }, [q, group, open, search]);

  /* Group chips, loaded once when the list first opens (in supplier mode they come with the search). */
  useEffect(() => {
    if (!open || groups.length || supplierId) return;
    get("/masters/material-groups/summary", undefined, { silent: true }).then(({ data }) => setGroups(data?.groups || [])).catch(() => {});
  }, [open, groups.length, supplierId]);

  const loadMore = () => { if (!busy && rows.length < total) search(q.trim(), group, page + 1); };

  const place = useCallback(() => {
    const r = inputRef.current?.getBoundingClientRect();
    if (r) {
      const width = Math.min(Math.max(r.width, 480), window.innerWidth - 16);
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
      setRect({ left, top: r.bottom + 4, width, up: window.innerHeight - r.bottom < 300 ? r.top : null });
    }
  }, []);
  useLayoutEffect(() => {
    if (!open) return undefined;
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open, place]);

  /* Close on outside click. */
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => {
      if (inputRef.current?.parentElement?.contains(e.target) || listRef.current?.contains(e.target)) return;
      setOpen(false); setQ("");
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  const shown = rows.filter((r) => !exclude.includes(String(r._id)) || String(r._id) === String(value?._id));

  const pick = (item) => {
    onChange?.(item);
    setOpen(false);
    setQ("");
    inputRef.current?.blur();
  };

  const onKey = (e) => {
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) { setOpen(true); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, shown.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); if (shown[active]) pick(shown[active]); }
    else if (e.key === "Escape") { setOpen(false); setQ(""); }
  };

  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <div className={`ip${invalid ? " is-invalid" : ""}`}>
      <Search size={14} className="ip__icon" aria-hidden="true" />
      <input
        ref={inputRef}
        className="input ip__input"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoFocus={autoFocus}
        placeholder={value ? label : placeholder}
        value={open ? q : label}
        onFocus={() => { setOpen(true); setQ(""); }}
        onChange={(e) => { setQ(e.target.value); if (!open) setOpen(true); }}
        onKeyDown={onKey}
        title={label || undefined}
      />
      {value && !open && (
        <button type="button" className="ip__clear" aria-label="Clear item" onClick={() => onChange?.(null)}><X size={13} /></button>
      )}
      {open && rect && createPortal(
        <motion.div ref={listRef} id={listId} role="listbox" className="ip__list"
          initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.14 }}
          onScroll={(e) => { const el = e.currentTarget; if (el.scrollTop + el.clientHeight > el.scrollHeight - 60) loadMore(); }}
          style={{ left: rect.left, width: rect.width, ...(rect.up != null ? { bottom: window.innerHeight - rect.up + 4 } : { top: rect.top }) }}>
          {groups.length > 0 && (
            <div className="ip__groups" onMouseDown={(e) => e.preventDefault()}>
              <button type="button" className={`ip__grp${!group ? " is-on" : ""}`} onClick={() => setGroup("")}>All</button>
              {groups.map((g) => (
                <button type="button" key={g._id} className={`ip__grp${group === g._id ? " is-on" : ""}`} title={g.name} onClick={() => setGroup(g._id)}>
                  <b>{g.code}</b> {g.name}{supplierId && g.count != null ? ` (${g.count})` : ""}
                </button>
              ))}
            </div>
          )}
          <div className="ip__hint">{busy && !rows.length ? (supplierId ? `Searching ${possessive(supplier.name || "the supplier")} approved items…` : "Searching the item master…") : `${total ? `${shown.length} of ${total} item${total === 1 ? "" : "s"}` : "No match"} · ${supplierId ? `approved for ${supplier.name || "this supplier"}` : "Item master only"}${rows.length < total ? " · scroll for more" : ""}`}</div>
          {shown.map((r, i) => (
            <button type="button" key={r._id} data-i={i} role="option" aria-selected={i === active}
              className={`ip__opt${i === active ? " is-active" : ""}`}
              onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(r)}>
              <span style={{ gridColumn: "1 / -1", minWidth: 0 }}>
                <ItemCell name={r.name} sku={r.sku} extra={`${r.materialGroup?.code ? `${r.materialGroup.code} · ` : ""}${r.uom?.code || ""}${r.catalogueNo ? ` · Cat. no. ${r.catalogueNo}` : ""}${r.catalogueMake ? ` · ${r.catalogueMake}` : ""}${r.mapping?.lastRate ? ` · last ${fmtMoney(r.mapping.lastRate)} from this supplier` : r.movingAverageCost ? ` · ${fmtMoney(r.movingAverageCost)}` : ""}${r.mapping?.supplierItemCode ? ` · their code ${r.mapping.supplierItemCode}` : ""}${r.type ? ` · ${String(r.type).toLowerCase()}` : ""}` || undefined} />
              </span>
            </button>
          ))}
          {!busy && !shown.length && (
            failed ? (
              <div className="ip__empty" role="alert"><PackageSearch size={16} /> {failed}</div>
            ) : supplierId && approvedItems === 0 ? (
              <div className="ip__empty">
                <PackageSearch size={16} />
                <span>{supplier.name || "This supplier"} is not approved for any {itemType === "SERVICE" ? "service (Item Master type Service)" : "item"} yet, so nothing can be ordered from it.
                  Approve it for the items it supplies on its page — <Link to={`/purchase/suppliers/${supplierId}`} onMouseDown={(e) => e.preventDefault()}>Purchase › Suppliers › {supplier.name || "supplier"} › Items</Link> — or choose a supplier that is approved for what you need.</span>
              </div>
            ) : supplierId ? (
              <div className="ip__empty"><PackageSearch size={16} /> None of {possessive(supplier.name || "the supplier")} {approvedItems ?? ""} approved item{approvedItems === 1 ? "" : "s"} match{approvedItems === 1 ? "es" : ""} “{q}”{group ? " in this group" : ""}. An item it is not approved for cannot go on its PO.</div>
            ) : (
              <div className="ip__empty"><PackageSearch size={16} /> Nothing on the item master matches “{q}”. Add it under Store › Item master first.</div>
            )
          )}
        </motion.div>,
        document.body,
      )}
    </div>
  );
}

