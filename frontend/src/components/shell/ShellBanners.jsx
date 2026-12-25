import { memo } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, Lock } from "lucide-react";
import { useResource } from "../../api/hooks.js";

const OWN_BACK = [/^\/sales\/complaints\//, /^\/o2c\//, /^\/workflow\/orders\//];

export const NotYours = memo(function NotYours({ module, home }) {
  return (
    <div className="mx-auto max-w-lg px-6 py-20 text-center">
      <div className="mb-3 inline-grid size-11 place-items-center rounded-xl bg-ink-100 text-secondary">
        <Lock className="size-5" />
      </div>
      <h1 className="font-display text-lg font-bold text-primary">
        {module.label} is not part of your access
      </h1>
      <p className="mt-2 text-[13.5px] leading-relaxed text-secondary">
        Your role does not cover this area of the plant, so it is not on your
        sidebar. If you need it, an administrator can grant the permission on
        the Roles screen — nothing here is hidden permanently.
      </p>
      <NavLink
        to={home}
        className="mt-5 inline-flex h-9 items-center rounded-lg bg-hero px-4 text-[13px] font-semibold text-white"
      >
        Back to where you work
      </NavLink>
    </div>
  );
});

export const DetailBack = memo(function DetailBack() {
  const location = useLocation();
  const navigate = useNavigate();
  const path = location.pathname.replace(/\/+$/, "");
  const segments = path.split("/").filter(Boolean);
  const last = segments[segments.length - 1] || "";

  const isRecord = /^[a-f\d]{24}$/i.test(last);
  if (!isRecord || OWN_BACK.some((rx) => rx.test(path))) return null;

  const parent = "/" + segments.slice(0, -1).join("/");
  const fresh = (window.history.state?.idx ?? 0) === 0;

  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm detail-back"
      onClick={() => (fresh ? navigate(parent) : navigate(-1))}
    >
      <ArrowLeft size={15} aria-hidden="true" /> Back
    </button>
  );
});

export function ContentSkeleton() {
  return (
    <div className="p-6" aria-busy="true" aria-label="Loading">
      <div className="mb-5 h-7 w-56 animate-pulse rounded-lg bg-[var(--surface-2)]" />
      <div className="grid gap-3">
        {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-11 animate-pulse rounded-xl bg-[var(--surface-2)]" />)}
      </div>
    </div>
  );
}

export const NoPlantBanner = memo(function NoPlantBanner({ plantAccess }) {
  if (!plantAccess || plantAccess.allPlants || (plantAccess.plants || []).length) return null;
  return (
    <div className="banner banner--alert" role="alert" style={{ margin: "12px 16px 0" }}>
      <strong>Your account has no plant assigned</strong>
      <div>
        So every list that belongs to a plant — purchase requisitions, purchase orders, goods
        receipts, bills, work orders, sales orders — shows nothing for you. Ask an administrator to
        assign your plant in Setup › Access (Plants).
      </div>
    </div>
  );
});

export const NoDivisionBanner = memo(function NoDivisionBanner() {
  const { data: me } = useResource("/access/me", null, { quiet: true });
  if (!me || !me.enforced || me.all || (me.divisions || []).length) return null;
  return (
    <div className="banner banner--alert" role="alert" style={{ margin: "12px 16px 0" }}>
      <strong>Your account has no division assigned</strong>
      <div>
        Records are kept by division{(me.available || []).length ? ` (${me.available.map((d) => d.name).join(", ")})` : ""}, so lists show
        you nothing and a requisition raised from the store cannot be saved. Ask an administrator to
        assign your division in Setup › Divisions &amp; isolation.
      </div>
    </div>
  );
});
