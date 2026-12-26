import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import {
  ChevronDown,
  ChevronLeft,
  Factory,
  Menu,
  Moon,
  PanelLeftOpen,
  Search,
  Sun,
} from "lucide-react";
import NotificationBell from "../NotificationBell.jsx";
import { cn } from "../../lib/cn.js";
import { Button, Kbd, springSnappy } from "../ui.jsx";

function ModuleMenu({ module, current }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef(null);
  const button = useRef(null);
  const items = useMemo(
    () => module.sections.flatMap((s) => s.items.filter((i) => !i.hidden).map((i) => ({ ...i, section: s.label }))),
    [module],
  );
  const location = useLocation();
  useEffect(() => { setOpen(false); }, [location.pathname, location.search]);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!wrap.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  const focusItem = (i) => wrap.current?.querySelectorAll('[role="menuitem"]')[i]?.focus();
  const onMenuKey = (e) => {
    const links = [...(wrap.current?.querySelectorAll('[role="menuitem"]') || [])];
    const at = links.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); setOpen(false); button.current?.focus(); }
    if (e.key === "ArrowDown") { e.preventDefault(); links[(at + 1) % links.length]?.focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); links[(at - 1 + links.length) % links.length]?.focus(); }
    if (e.key === "Home") { e.preventDefault(); links[0]?.focus(); }
    if (e.key === "End") { e.preventDefault(); links[links.length - 1]?.focus(); }
    if (e.key === "Tab") setOpen(false);
  };

  return (
    <div ref={wrap} className="relative">
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => { setOpen((o) => !o); setTimeout(() => focusItem(0), 0); }}
        onKeyDown={(e) => { if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setTimeout(() => focusItem(0), 0); } }}
        className="flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-secondary outline-none transition-colors hover:bg-ink-50 hover:text-primary focus-visible:ring-2 focus-visible:ring-iris-300"
      >
        {module.label}
        <ChevronDown className="size-3.5 opacity-70" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={`${module.label} screens`}
          onKeyDown={onMenuKey}
          className="absolute left-0 top-full z-40 mt-1.5 max-h-[70vh] w-64 overflow-y-auto rounded-xl border border-line surface p-1.5 shadow-lg"
        >
          {items.map((i, idx) => {
            const Icon = i.icon;
            const showHead = i.section && i.section !== items[idx - 1]?.section;
            return (
              <div key={i.to}>
                {showHead && (
                  <div className="px-2.5 pb-1 pt-2 font-display text-[10px] font-bold uppercase tracking-[0.13em] text-tertiary">
                    {i.section}
                  </div>
                )}
                <NavLink
                  to={i.to}
                  end={i.end}
                  state={{ module: module.id }}
                  role="menuitem"
                  tabIndex={-1}
                  aria-current={current === i.label ? "page" : undefined}
                  className={cn(
                    "flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] outline-none transition-colors focus-visible:bg-iris-50 focus-visible:text-iris-700",
                    current === i.label ? "bg-iris-50 font-semibold text-iris-700" : "text-primary hover:bg-ink-50",
                  )}
                >
                  <Icon className="size-4 shrink-0 opacity-70" />
                  <span className="truncate">{i.label}</span>
                </NavLink>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Sticky topbar with breadcrumbs, active plant badge, command palette trigger,
 * notification bell, and theme switcher. Memoized for zero redundant re-renders.
 */
const Topbar = memo(function Topbar({
  crumbs,
  onMenu,
  onCommand,
  theme,
  onToggleTheme,
  canGoBack,
  sidebarHidden,
  onShowSidebar,
  sidebarShortcut,
  module,
  currentPlant,
  national,
}) {
  const navigate = useNavigate();
  const activeTitle = crumbs[crumbs.length - 1] || module?.label || "";

  return (
    <header className="ms-topbar sticky top-0 z-20 flex h-14 min-w-0 items-center gap-1.5 px-2 sm:gap-3 sm:px-4 lg:px-6">
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={onMenu}
        aria-label="Open navigation"
        className="lg:hidden"
      >
        <Menu />
      </Button>

      {sidebarHidden && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onShowSidebar}
          aria-label="Show sidebar"
          aria-controls="module-sidebar"
          aria-expanded="false"
          title={`Show sidebar (${sidebarShortcut})`}
          className="hidden lg:inline-flex"
        >
          <PanelLeftOpen />
        </Button>
      )}

      {canGoBack && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => navigate(-1)}
          aria-label="Back"
          className="hidden sm:inline-flex"
        >
          <ChevronLeft />
        </Button>
      )}

      {activeTitle && (
        <span className="min-w-0 truncate text-[13.5px] font-semibold text-primary sm:hidden">
          {activeTitle}
        </span>
      )}

      <nav className="hidden min-w-0 items-center gap-1.5 text-xs text-secondary sm:flex">
        {crumbs.map((c, i) => (
          <span key={c} className="flex min-w-0 items-center gap-1.5">
            {i > 0 && <span className="text-tertiary">/</span>}
            {i === 0 && sidebarHidden && module && crumbs.length > 1 ? (
              <ModuleMenu module={module} current={crumbs[crumbs.length - 1]} />
            ) : (
              <span className={cn("truncate", i === crumbs.length - 1 && "font-semibold text-primary")}>
                {c}
              </span>
            )}
          </span>
        ))}
      </nav>

      <div className="flex-1" />

      {currentPlant && (
        <Link
          to="/choose-plant"
          className="ms-plant-pill hidden sm:inline-flex"
          title={`${currentPlant.name} — switch workspace`}
          aria-label={`Active workspace: ${currentPlant.name} (${currentPlant.code}). Switch workspace`}
        >
          <span className="ms-plant-pill__dot" aria-hidden="true" />
          <Factory size={13} className="opacity-70" />
          <span>{currentPlant.code}</span>
          <span className="hidden text-[11px] font-normal text-secondary xl:inline">
            · {national ? "National" : "NEMR"}
          </span>
        </Link>
      )}

      <button
        onClick={onCommand}
        type="button"
        aria-label="Search workspace"
        className={cn("ms-search group flex h-9 items-center gap-2 rounded-lg px-3 text-[13px] text-secondary")}
      >
        <Search className="size-3.5" />
        <span className="hidden sm:inline">Jump to…</span>
        <Kbd className="ml-2 hidden sm:inline-flex">⌘K</Kbd>
      </button>

      <NotificationBell />

      <Button
        variant="ghost"
        size="icon"
        onClick={onToggleTheme}
        aria-label="Toggle theme"
      >
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={theme}
            initial={{ opacity: 0, rotate: -40, scale: 0.7 }}
            animate={{ opacity: 1, rotate: 0, scale: 1 }}
            exit={{ opacity: 0, rotate: 40, scale: 0.7 }}
            transition={springSnappy}
            className="grid place-items-center"
          >
            {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </motion.span>
        </AnimatePresence>
      </Button>
    </header>
  );
});

export default Topbar;
