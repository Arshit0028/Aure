import { useId, useState } from "react";
import "./queue-filter.css";

const caption = row => [row.name, row.sku || row.code].filter(Boolean).join(" · ");

export default function QueueFilter({ label, placeholder, options = [], value, onChange, disabled }) {
  const id = useId();
  const [query, setQuery] = useState(null);
  const [index, setIndex] = useState(0);
  const selected = options.find(row => row._id === value);
  const open = query !== null && !disabled;
  const matches = open ? options.filter(row => caption(row).toLowerCase().includes(query.trim().toLowerCase())) : [];
  const choose = row => {
    setQuery(null);
    onChange(row?._id || "");
  };
  const edit = text => { setIndex(0); setQuery(text); };
  function keyDown(event) {
    if (event.key === "Escape") return setQuery(null);
    if (event.key === "Enter" && open) {
      event.preventDefault();
      if (matches[index]) choose(matches[index]);
    }
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      if (!open) return edit("");
      const next = Math.max(0, Math.min(matches.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
      setIndex(next);
      document.getElementById(id + "-" + next)?.scrollIntoView({ block: "nearest" });
    }
  }
  return <div className="queue-filter">
    <label htmlFor={id}>{label}</label>
    <input id={id} className="input" role="combobox" autoComplete="off" aria-autocomplete="list"
      aria-expanded={open} aria-controls={open ? id + "-list" : undefined}
      aria-activedescendant={open && matches[index] ? id + "-" + index : undefined}
      placeholder={placeholder} disabled={disabled}
      value={open ? query : selected ? caption(selected) : value ? "Outside current filters" : ""}
      onFocus={() => edit("")} onClick={() => !open && edit("")} onBlur={() => setQuery(null)}
      onChange={event => edit(event.target.value)} onKeyDown={keyDown} />
    {value && <button type="button" className="btn btn--ghost" aria-label={`Clear ${label}`} onClick={() => choose(null)}>×</button>}
    {open && <div className="queue-filter__list" id={id + "-list"} role="listbox" aria-label={label}>
      {!matches.length && <div role="option" aria-disabled="true">No matches</div>}
      {matches.map((row, i) => <div role="option" key={row._id} id={id + "-" + i}
        aria-selected={i === index} onMouseDown={event => event.preventDefault()}
        onClick={() => choose(row)}>{caption(row)}</div>)}
    </div>}
  </div>;
}
