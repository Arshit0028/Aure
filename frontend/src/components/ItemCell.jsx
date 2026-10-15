/**
 * How an item is shown everywhere: its name on top, its code underneath.
 *
 *   <ItemCell item={row.item} />                 item object with name / sku
 *   <ItemCell name="Main LT Panel" sku="LTP-MAIN" />
 *   <ItemCell item={l.item} extra="HSN 8537" />   a third, smaller line
 *
 * The name is what people recognise on the shop floor; the code is what they
 * search and what goes on paper, so it stays visible, in monospace, below.
 * Falls back to the code alone (or the description) when the name is missing.
 */
export default function ItemCell({ item, name, sku, extra, to, className = "", strong = true }) {
  const n = name ?? item?.name ?? item?.description ?? "";
  const c = sku ?? item?.sku ?? item?.code ?? "";
  const title = n || c || "—";
  const Top = strong ? "b" : "span";
  return (
    <span className={`item-cell ${className}`.trim()}>
      <Top className="item-cell__name">{to ? <a href={to}>{title}</a> : title}</Top>
      {n && c && <span className="item-cell__code">{c}</span>}
      {extra && <span className="item-cell__extra">{extra}</span>}
    </span>
  );
}

/** For config tables (resources.jsx): a render function over a row field. */
export const itemColumn = (path = "item", header = "Item") => ({
  key: `${path}.name`,
  header,
  render: (r) => {
    const it = path === "" ? r : path.split(".").reduce((o, k) => o?.[k], r);
    return <ItemCell item={it} />;
  },
});
