import { VerifiedPlant } from '../context/WorkspaceContext.jsx';
import { useContext, useEffect, useState } from "react";
import { Factory, AlertTriangle } from "lucide-react";
import { getWorkingPlant, setWorkingPlant } from "../api/client.js";
import { cachedGet } from "../api/sessionCache.js";

/**
 * The working plant.
 *
 * Lists the plants this person is ASSIGNED (Setup › Access). Picking one narrows
 * every screen — dashboards, lists, reports, new records — to that plant; "All my
 * plants" goes back to everything they are assigned. One plant: a badge, nothing
 * to pick. No plant: a warning, because with strict isolation they see nothing.
 *
 * The server enforces it (X-Plant): a plant the person is not assigned is ignored,
 * so this control can never show more than their access allows.
 */
export function usePlantAccess() {
  const verified = useContext(VerifiedPlant);
  const [me, setMe] = useState(null);
  useEffect(() => {
    if (verified) return;
    let live = true;
    cachedGet("/plant-access/me", undefined, { silent: true })
      .then(({ data: d }) => {
        /* A remembered plant this person may not use (another login on this browser, access removed): drop it. */
        if (d?.selectedIgnored || (getWorkingPlant() && !(d?.plants || []).some((p) => String(p._id) === getWorkingPlant()))) {
          setWorkingPlant(null);
          window.location.reload();
          return;
        }
        if (live) setMe(d);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [verified]);
  return verified || me;
}

const pick = (id) => {
  setWorkingPlant(id || null);
  /* Every list on screen was fetched for the old plant: start clean. */
  window.location.reload();
};

export default function PlantSwitcher({ variant = "topbar" }) {
  const me = usePlantAccess();
  if (!me) return null;
  const plants = me.plants || [];
  const selected = getWorkingPlant();
  const current = plants.find((p) => String(p._id) === selected);
  const side = variant === "side";

  if (!me.allPlants && !plants.length) {
    return (
      <span
        className={side ? "hr-plant hr-plant--warn" : "inline-flex h-9 items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 text-[12px] font-medium text-red-700"}
        title="You are not assigned to any plant. Ask an administrator (Setup › Access) or HR (Users & access)."
      >
        <AlertTriangle className="size-3.5" size={14} /> No plant assigned
      </span>
    );
  }

  if (!me.allPlants && plants.length === 1) {
    return (
      <span
        className={side ? "hr-plant" : "inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-strong surface px-3 text-[12px] font-semibold text-secondary"}
        title={plants[0].name}
      >
        <Factory className="size-3.5" size={14} /> {plants[0].code}
      </span>
    );
  }

  return (
    <label
      /* min-w-0 on the pill and on the select: a select is as wide as its longest option, so two
         plants with full names pushed the top bar past a phone's width and every page scrolled
         sideways. It now gives way to the space there is, and the name is cut, not the page. */
      className={side ? "hr-plant hr-plant--pick" : "inline-flex h-9 min-w-0 items-center gap-1.5 rounded-lg border border-line-strong surface pl-3 pr-1 text-[12px] text-secondary"}
      title={current ? `Working in ${current.name} — only its records are shown` : "Showing every plant you are assigned"}
    >
      <Factory className="size-3.5" size={14} aria-hidden="true" />
      <span className="sr-only">Working plant</span>
      <select
        aria-label="Working plant"
        className={side ? "input" : "h-8 min-w-0 max-w-[15rem] cursor-pointer truncate rounded-md bg-transparent pr-1 text-[12px] font-semibold text-primary outline-none"}
        value={current ? String(current._id) : ""}
        onChange={(e) => pick(e.target.value)}
      >
        <option value="">{me.allPlants ? "All plants" : "All my plants"}</option>
        {plants.map((p) => <option key={p._id} value={String(p._id)}>{p.code} — {p.name}</option>)}
      </select>
    </label>
  );
}

/** "NEMR001" / "NEMR001, NILS002" / "All plants" — for page headings. */
export function plantLabel(me) {
  if (!me) return "";
  const sel = getWorkingPlant();
  const plants = me.plants || [];
  const current = plants.find((p) => String(p._id) === sel);
  if (current) return current.code;
  if (me.allPlants) return "All plants";
  return plants.map((p) => p.code).join(", ") || "No plant";
}
