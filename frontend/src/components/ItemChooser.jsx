import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, PackageSearch, Search, X } from "lucide-react";
import { get } from "../api/client.js";
import "../styles/item-chooser.css";

/**
 * Choosing items off the Item Master, on a phone.
 *
 * The gate-pass form used a type-ahead inside a table cell: a 28px-high box
 * that showed nothing until you typed, in a row that scrolled sideways. That
 * asks you to already know the code of the thing you are looking for, which is
 * exactly what a storeman standing at the racks does not. Nobody browses an
 * item master by guessing.
 *
 * So this is a browser, not a search box. It opens full screen, lists the
 * master straight away, filters by material group, and shows free stock in the
 * warehouse the pass is drawing from — because "can I actually send this out"
 * is the question being asked, and finding out after the fact that there are
 * two on the shelf wastes a trip.
 *
 * Multi-select, because a gate pass is rarely one line. Picking eight items
 * one at a time through a dropdown is eight searches; here it is eight taps
 * and one Add.
 *
 * Stock comes back for the whole visible page in one request. Asking per row
 * is fifty round trips on a factory connection, and the list fills in raggedly
 * for several seconds while the numbers arrive out of order.
 */

const PAGE = 50;

export default function ItemChooser({
  open,
  onClose,
  onAdd,
  warehouse = null,
  exclude = [],
  includeProducts = true,
  heading = "Add items",
}) {
  const [q, setQ] = useState("");
  const [group, setGroup] = useState("");
  const [groups, setGroups] = useState([]);
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [stock, setStock] = useState({});
  const [chosen, setChosen] = useState(() => new Map());
  const seq = useRef(0);

  const excluded = useMemo(() => new Set(exclude.map(String)), [exclude]);

  /* Reset every time it opens: a chooser that remembers last week's search is
     a chooser you have to clear before you can use it. */
  useEffect(() => {
    if (!open) return;
    setQ(""); setGroup(""); setRows([]); setPage(1); setChosen(new Map()); setStock({});
  }, [open]);

  useEffect(() => {
    if (!open) return;
    get("/masters/material-groups/summary", undefined, { silent: true })
      .then(({ data }) => setGroups(data?.groups || []))
      .catch(() => setGroups([]));
  }, [open]);

  const load = useCallback(async (text, grp, pg) => {
    const mine = ++seq.current;
    setBusy(true);
    try {
      const { data, meta } = await get(
        includeProducts ? "/masters/items" : "/masters/materials",
        {
          q: text || undefined,
          isActive: "true",
          materialGroup: grp || undefined,
          limit: PAGE,
          page: pg,
          sort: "sku",
        },
        { silent: true },
      );
      if (mine !== seq.current) return; /* a newer keystroke already won */
      const list = data || [];
      setRows((prev) => (pg === 1 ? list : [...prev, ...list]));
      setTotal(meta?.total ?? list.length);
      setPage(pg);

      const ids = list.map((r) => r._id).filter(Boolean);
      if (ids.length) {
        get("/inventory/availability", { items: ids.join(","), warehouse: warehouse || undefined }, { silent: true })
          .then(({ data: avail }) => {
            if (mine !== seq.current) return;
            setStock((s) => ({ ...s, ...(avail || {}) }));
          })
          .catch(() => {});
      }
    } catch {
      if (mine === seq.current) setRows([]);
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }, [includeProducts, warehouse]);

  /* Debounced, so typing a six-letter code is one request and not six. */
  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(() => load(q.trim(), group, 1), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [open, q, group, load]);

  if (!open) return null;

  const visible = rows.filter((r) => !excluded.has(String(r._id)));
  const toggle = (item) => {
    setChosen((m) => {
      const next = new Map(m);
      const k = String(item._id);
      if (next.has(k)) next.delete(k); else next.set(k, item);
      return next;
    });
  };

  const free = (id) => stock[String(id)]?.free;

  return (
    <div className="ic" role="dialog" aria-modal="true" aria-label={heading}>
      <header className="ic__head">
        <button type="button" className="ic__x" onClick={onClose} aria-label="Close">
          <X size={20} />
        </button>
        <div>
          <strong>{heading}</strong>
          <span className="ic__sub">
            {busy && !rows.length ? "Loading the item master…" : `${total} item${total === 1 ? "" : "s"}`}
            {warehouse ? " · free stock shown for this store" : ""}
          </span>
        </div>
      </header>

      <div className="ic__search">
        <Search size={16} aria-hidden="true" />
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Code or name — or just scroll"
          aria-label="Search the item master"
          enterKeyHint="search"
        />
        {q && (
          <button type="button" className="ic__clear" onClick={() => setQ("")} aria-label="Clear">
            <X size={15} />
          </button>
        )}
      </div>

      {groups.length > 1 && (
        <div className="ic__groups">
          <button type="button" className={`chip${group === "" ? " is-on" : ""}`} onClick={() => setGroup("")}>
            All
          </button>
          {groups.map((g) => (
            <button
              key={g._id || g.code}
              type="button"
              className={`chip${group === String(g._id) ? " is-on" : ""}`}
              onClick={() => setGroup(group === String(g._id) ? "" : String(g._id))}
            >
              {g.name || g.code} {g.count ? <b>{g.count}</b> : null}
            </button>
          ))}
        </div>
      )}

      <div className="ic__list">
        {!busy && !visible.length && (
          <p className="ic__empty">
            <PackageSearch size={20} aria-hidden="true" />
            {q || group ? "Nothing matches. Clear the search or the group." : "The item master is empty."}
          </p>
        )}

        {visible.map((it) => {
          const picked = chosen.has(String(it._id));
          const f = free(it._id);
          return (
            <button
              type="button"
              key={it._id}
              className={`ic__row${picked ? " is-picked" : ""}`}
              onClick={() => toggle(it)}
              aria-pressed={picked}
            >
              <span className={`ic__tick${picked ? " is-on" : ""}`} aria-hidden="true">
                {picked && <Check size={14} />}
              </span>
              <span className="ic__body">
                <span className="ic__name">{it.name || it.sku}</span>
                <span className="ic__meta">
                  <span className="mono-xs">{it.sku}</span>
                  {it.uom?.code && <> · {it.uom.code}</>}
                  {it.isProduct && <> · product</>}
                </span>
              </span>
              <span className="ic__stock">
                {f == null ? <span className="muted">—</span>
                  : f > 0 ? <><b>{f}</b> free</>
                  : <span className="ic__none">none</span>}
              </span>
            </button>
          );
        })}

        {busy && <p className="ic__busy"><Loader2 size={16} className="ic__spin" aria-hidden="true" /> Loading…</p>}

        {!busy && rows.length < total && (
          <button type="button" className="btn ic__more" onClick={() => load(q.trim(), group, page + 1)}>
            Show more ({total - rows.length} left)
          </button>
        )}
      </div>

      <footer className="ic__foot">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button
          type="button"
          className="btn btn-signal ic__add"
          disabled={!chosen.size}
          onClick={() => { onAdd([...chosen.values()]); onClose(); }}
        >
          {chosen.size ? `Add ${chosen.size} item${chosen.size === 1 ? "" : "s"}` : "Choose items"}
        </button>
      </footer>
    </div>
  );
}
