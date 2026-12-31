import { memo } from "react";
import { useNavigate } from "react-router-dom";
import { motion } from "framer-motion";
import { Factory, LogOut, PanelLeftOpen } from "lucide-react";
import UserAvatar from "../UserAvatar.jsx";
import { cn } from "../../lib/cn.js";
import { spring } from "../../theme/motion.js";

const RAIL_ITEM = "ms-rail-item group relative flex shrink-0 flex-col items-center outline-none";
const RAIL_WORD = "ms-rail-label relative z-10 max-w-full text-center";

function badgeFor(m, counts) {
  if (m.id === "overview") return counts?.approvals;
  if (m.id === "store") return counts?.lowStock;
  if (m.id === "production") return counts?.workOrders;
  return undefined;
}

/**
 * Far-left module navigation rail.
 * Memoized so page transitions within the same module, theme toggles, or command
 * palette interaction do not re-render the rail.
 */
const ModuleRail = memo(function ModuleRail({
  modules,
  activeId,
  counts,
  user,
  onSignOut,
  onClose,
  sidebarHidden,
  onShowSidebar,
  sidebarShortcut,
  national,
}) {
  const navigate = useNavigate();

  return (
    <div className="ms-rail flex h-full w-[74px] shrink-0 flex-col items-center">
      <motion.button
        whileHover={{ scale: 1.04 }}
        whileTap={{ scale: 0.96 }}
        transition={spring.snappy}
        onClick={() => { navigate("/", { state: { module: "overview" } }); onClose?.(); }}
        type="button"
        aria-label={national ? "National Enterprises ERP home" : "NEMR ERP home"}
        title={national ? "National Enterprises ERP home" : "NEMR ERP home"}
        className="ms-brand-button"
      >
        <img
          src={national ? "/national-logo.png" : "/apple-touch-icon.png"}
          alt=""
          width={44}
          height={44}
          draggable={false}
          style={national ? { objectFit: "contain", background: "#fff", borderRadius: 8 } : undefined}
        />
      </motion.button>

      <nav aria-label="Authorized modules" className="ms-rail-nav flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto">
        {modules.map((m) => {
          const Icon = m.icon;
          const active = m.id === activeId;
          const badge = badgeFor(m, counts);

          return (
            <motion.button
              key={m.id}
              type="button"
              whileTap={{ scale: 0.96 }}
              data-prefetch={m.home}
              onClick={() => {
                navigate(m.home, { state: { module: m.id } });
                onClose?.();
              }}
              aria-label={m.label}
              aria-current={active ? "page" : undefined}
              title={m.caption ? `${m.label} — ${m.caption}` : m.label}
              data-hue={m.hue || "iris"}
              className={cn(RAIL_ITEM, active && "ms-rail-item--active")}
            >
              {active && (
                <motion.span
                  layoutId="ms-rail-active-bar"
                  transition={spring.layout}
                  className="ms-rail-pill"
                  aria-hidden="true"
                />
              )}
              <span className="ms-rail-icon relative z-10"><Icon className="size-[19px]" strokeWidth={1.8} aria-hidden="true" /></span>
              <span className={RAIL_WORD} aria-hidden="true">{m.label}</span>

              {badge > 0 && (
                <span
                  className={cn(
                    "absolute right-3 top-1 z-20 grid size-4 place-items-center rounded-full font-mono text-[9px] font-bold",
                    m.id === "store"
                      ? "bg-rose-500 text-white"
                      : "bg-amber-500 text-ink-900",
                  )}
                >
                  {badge > 9 ? "9+" : badge}
                </span>
              )}
            </motion.button>
          );
        })}
      </nav>

      <div className="ms-rail-footer flex shrink-0 flex-col items-center">
        {sidebarHidden && (
          <button
            type="button"
            onClick={onShowSidebar}
            aria-label="Show sidebar"
            aria-controls="module-sidebar"
            aria-expanded="false"
            className={RAIL_ITEM}
            title={`Show sidebar · ${sidebarShortcut}`}
          >
            <PanelLeftOpen className="size-[18px]" aria-hidden="true" />
            <span className={RAIL_WORD} aria-hidden="true">Menu</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => { navigate("/choose-plant"); onClose?.(); }}
          aria-label="Change workspace"
          className={RAIL_ITEM}
          title="Change workspace"
        >
          <Factory className="size-[17px]" aria-hidden="true" />
          <span className={RAIL_WORD} aria-hidden="true">Plant</span>
        </button>
        <button
          type="button"
          onClick={() => { navigate("/profile"); onClose?.(); }}
          aria-label="My profile"
          className={RAIL_ITEM}
          title={user?.name || "My profile"}
        >
          <UserAvatar url={user?.avatarUrl} name={user?.name} title="" className="size-7 bg-hero text-[10.5px] font-bold text-white" />
          <span className={RAIL_WORD} aria-hidden="true">Profile</span>
        </button>
        <button
          type="button"
          onClick={onSignOut}
          aria-label="Sign out"
          className={cn(RAIL_ITEM, "ms-signout")}
          title="Sign out"
        >
          <LogOut className="size-[17px]" aria-hidden="true" />
          <span className={RAIL_WORD} aria-hidden="true">Sign out</span>
        </button>
      </div>
    </div>
  );
});

export default ModuleRail;
