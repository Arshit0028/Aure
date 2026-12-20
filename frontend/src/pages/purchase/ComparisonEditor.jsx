import { memo, useCallback, useRef, useState } from "react";
import { Plus, Search, Trash2 } from "lucide-react";
import { Select } from "../../components/primitives.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import { inr, lotLabel, quoteOf, withQuote } from "./comparisonShared.js";
import "../../styles/comparison-editor.css";

export default function ComparisonEditor({ draft, totals, setDraft, setV, setL, addLine, addVendor, supOptions, lotGroups, terms }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(null);
  const [heading, setHeading] = useState("");
  const editor = useRef(null);
  const suppliers = useRef(null);
  const { lines, vendors } = draft;
  // Snapshot matching rows when searching. Editing a matching description
  // or model must not remove its own input while the buyer is typing.
  const search = value => {
    const needle = value.trim().toLowerCase();
    setQuery(value);
    setResults(needle ? new Set(lines.flatMap((line,i) =>
      [line.sno, i + 1, line.description, line.lotHeading, line.catalogueNo,
        line.catalogueMake, line.pick?.sku, line.pick?.name, ...line.quotes.map(q => q.offer)]
        .some(field => String(field ?? "").toLowerCase().includes(needle)) ? [i] : []
    )) : null);
  };
  const clearSearch = useCallback(() => { setQuery(""); setResults(null); }, []);
  const matches = lines.map((line, i) => ({line,i})).filter(({i}) => !results || results.has(i));
  const append = () => {
    search("");
    addLine(lotLabel(heading));
    setHeading("");
    requestAnimationFrame(() => editor.current?.querySelector(".ce-line:last-child textarea")?.focus());
  };

  return <div className="ce" ref={editor}>
    <details className="ce-settings" ref={suppliers}>
      <summary>Suppliers and terms · {vendors.length}</summary>
      <div className="ce-grid">
        {vendors.map(v => <section className="ce-vendor" key={v.key}>
          <label>Supplier name<input value={v.name} onChange={e => setV(v.key,{name:e.target.value})}/></label>
          <label>Supplier master<Select value={v.supplier} options={supOptions} placeholder="Not on the master" onChange={e => setV(v.key,{supplier:e.target.value})}/></label>
          <label>GST %<input type="number" min="0" max="100" step="0.01" placeholder={String(draft.gstPct || 0)} value={v.gstPct} onChange={e => setV(v.key,{gstPct:e.target.value})}/></label>
          {terms.map(([k,name]) => <label key={k}>{name}<input value={v[k]} onChange={e => setV(v.key,{[k]:e.target.value})}/></label>)}
          {vendors.length > 1 && <button type="button" className="btn btn--ghost" onClick={() => setDraft(d => ({
            ...d, vendors:d.vendors.filter(x => x.key !== v.key),
            lines:d.lines.map(l => ({...l, quotes:l.quotes.filter(q => q.vendor !== v.key)}))
          }))}>Remove supplier</button>}
        </section>)}
      </div>
      <button type="button" className="btn" onClick={() => {
        addVendor();
        requestAnimationFrame(() => suppliers.current?.querySelector(".ce-vendor:last-child input")?.focus());
      }}><Plus size={15}/> Add supplier</button>
    </details>
    <div className="ce-grid">
      {vendors.map(v => {
        const t = totals.vendors[v.key];
        return <div key={v.key} className="ce-total">
          <strong>{v.name || "New supplier"}</strong>
          <b>{inr(t.total)}</b>
          <span>{inr(t.basic)} + {inr(t.gst)} GST</span>
          <small>{t.quotedLines} of {lines.length} quoted {totals.l1 === v.key && <em>L1</em>}</small>
        </div>;
      })}
    </div>
    <div className="ce-tools">
      <div className="ce-search"><Search size={16}/><input type="search" value={query} aria-label="Find line" placeholder="Find item, SKU, lot or model" onChange={e => search(e.target.value)}/></div>
      <span role="status">{matches.length} of {lines.length} lines</span>
      <input list="comparison-lot-options" aria-label="New lot heading" maxLength={160} placeholder="New lot heading (optional)" value={heading} onChange={e => setHeading(e.target.value)}/>
      <button className="btn btn--primary" type="button" onClick={append}><Plus size={15}/>{lotLabel(heading) ? "Add lot and line" : "Add a line"}</button>
    </div>
    <datalist id="comparison-lot-options">{lotGroups.filter(g => g.heading).map(g => <option key={g.heading} value={g.heading}/>)}</datalist>
    {!matches.length && results && <button type="button" className="btn" onClick={() => search("")}>Clear search</button>}
    <div className="ce-lines">
      {matches.map(({line, i}) => (
        <ComparisonLine key={line._id || "new" + i} i={i} l={line} vendors={vendors}
          winner={totals.lineL1[i]} setL={setL} setDraft={setDraft} clearSearch={clearSearch} />
      ))}
    </div>
  </div>;
}


// A keystroke changes one line. Keep unrelated inputs, focus and item pickers intact.
const ComparisonLine = memo(function ComparisonLine({ i, l, vendors, winner, setL, setDraft, clearSearch }) {
  const patch = values => setL(i,x => ({...x,...values}));
  return <article key={l._id || "new"+i} className="ce-line" aria-label={"Line "+(i+1)}>
    <div className="ce-item">
      <label>Line<input aria-label="S.No" value={l.sno} onChange={e=>patch({sno:e.target.value})}/></label>
      <label className="ce-desc">Description<textarea rows={2} aria-label={`Line ${i+1} description`} value={l.description} onChange={e=>patch({description:e.target.value})}/></label>
      <label className="ce-lot">Lot<input list="comparison-lot-options" maxLength={160} placeholder="Ungrouped" aria-label={`Line ${i+1} lot heading`} value={l.lotHeading || ""} onChange={e=>patch({lotHeading:e.target.value})}/></label>
      <label>Quantity<input type="number" min="0" step="any" value={l.quantity} onChange={e=>patch({quantity:e.target.value})}/></label>
      <label>Unit<input aria-label="UOM" value={l.uom} onChange={e=>patch({uom:e.target.value.toUpperCase()})}/></label>
    </div>
    <details className="ce-meta">
      <summary>Item details · {l.pick?.sku || "Select Item Master"}{l.catalogueNo && " · "+l.catalogueNo}</summary>
      <div className="ce-grid">
        <div>Item Master<ItemPicker value={l.pick} onChange={it=>patch({pick:it?{_id:it._id,sku:it.sku,name:it.name}:null,item:it?._id || null})} placeholder="Search Item Master"/></div>
        <label>Catalogue / part no.<input aria-label={`Line ${i+1} catalogue number`} maxLength={120} value={l.catalogueNo || ""} onChange={e=>patch({catalogueNo:e.target.value})}/></label>
        <label>Make<input aria-label={`Line ${i+1} catalogue make`} maxLength={100} value={l.catalogueMake || ""} onChange={e=>patch({catalogueMake:e.target.value})}/></label>
      </div>
      <button type="button" className="btn btn--ghost" onClick={()=>{
        clearSearch();
        setDraft(d=>({...d,lines:d.lines.filter((_,j)=>j!==i)}));
      }}><Trash2 size={14}/> Remove line</button>
    </details>
    <div className="ce-grid">
      {vendors.map(v=>{
        const q=quoteOf(l,v.key);
        const best=winner===v.key;
        const update=(field,value)=>setL(i,x=>withQuote(x,v.key,field,value));
        return <section key={v.key} className={"ce-bid"+(best?" is-best":"")}>
          <strong>{v.name || "New supplier"} {best && <em>L1</em>}</strong>
          <label>Model / catalogue<input aria-label={`${v.name} PO specification, line ${i+1}`} maxLength={260} value={q?.offer ?? ""} placeholder="Optional" onChange={e=>update("offer",e.target.value)}/></label>
          <label>Rate ₹<input type="number" min="0" step="any" inputMode="decimal" aria-label={`${v.name} rate, line ${i+1}`} value={q?.rate ?? ""} placeholder="Unquoted" onChange={e=>update("rate",e.target.value)}/></label>
          <div className="ce-amount"><span>Amount</span><b>{q?.included?"Included":q?.rate!=null && q.rate!==""?inr(Math.round(Number(q.rate)*Number(l.quantity || 0)*100)/100):"—"}</b></div>
        </section>;
      })}
    </div>
  </article>;
});
