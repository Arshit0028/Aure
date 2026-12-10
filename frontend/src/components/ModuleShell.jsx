import UserAvatar from "./UserAvatar.jsx";
import { filterNavigation } from "../config/navigationPolicy.js";
import { permissionsFor } from "../auth/RequirePermission.jsx";
import { PageSwap } from "./motion.jsx";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import NotificationBell from "./NotificationBell.jsx";
import PlantSwitcher, { usePlantAccess } from "./PlantSwitcher.jsx";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import {
  Search,
  Menu,
  X,
  LogOut,
  Sun,
  Moon,
  ChevronLeft,
  ChevronDown,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  ArrowLeft,
} from "lucide-react";
import { useAuth } from "../context/AuthContext.jsx";
import { useResource } from "../api/hooks.js";
import { cn } from "../lib/cn.js";
import { Button, Kbd, springSnappy } from "./ui.jsx";
import {
  MODULES,
  HUE,
  flatNav,
  moduleFor,
  pickModule,
  visibleModules,
} from "../config/modules.jsx";

/* The module the person is working in, kept for the tab so a reload stays there too. */
const MODULE_KEY = "fe.module";
const readModule = () => { try { return sessionStorage.getItem(MODULE_KEY); } catch { return null; } };
const keepModule = (id) => { try { sessionStorage.setItem(MODULE_KEY, id); } catch { /* storage blocked: the tab just forgets */ } };

/**
 * The shell: a module rail, a module sidebar, and the page.
 *
 * Replaces AppShell, which put all forty-three links in one scrolling column.
 * That worked as an index and failed as a workspace — a storekeeper scrolled
 * past leads, journals and approval policies to reach stock on hand, every
 * single time.
 *
 * Two levels now. The far-left rail is modules only: always visible, so
 * switching desks is one click and your position is never ambiguous. Beside it,
 * the screens for the module you are in — six or eight, never scrolling.
 *
 * Switching modules navigates to that module's home screen rather than opening
 * a submenu in place. A rail that only reveals things is a rail you have to
 * click twice, and the first click tells you nothing.
 */

/* --- Theme (unchanged behaviour, kept here so the shell owns its own chrome) -- */
export function useTheme() {
  const [theme, setTheme] = useState(() => {
    if (typeof window === "undefined") return "light";
    return (
      window.localStorage?.getItem("erp-theme") ||
      (window.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light")
    );
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      window.localStorage?.setItem("erp-theme", theme);
    } catch {
      /* storage blocked */
    }
  }, [theme]);

  return {
    theme,
    setTheme,
    toggle: () => setTheme((t) => (t === "dark" ? "light" : "dark")),
  };
}

/* --- Sidebar: collapsible on wide screens, remembered on this browser ------- */
const SIDEBAR_KEY = "erp-sidebar";
const DESKTOP = "(min-width: 1024px)"; // Tailwind lg — below it the sidebar is a drawer
export const SIDEBAR_SHORTCUT = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "") ? "⌘B" : "Ctrl+B";

function useIsDesktop() {
  const [desktop, setDesktop] = useState(() => typeof window !== "undefined" && Boolean(window.matchMedia?.(DESKTOP).matches));
  useEffect(() => {
    const m = window.matchMedia?.(DESKTOP);
    if (!m) return undefined;
    const on = () => setDesktop(m.matches);
    m.addEventListener?.("change", on);
    return () => m.removeEventListener?.("change", on);
  }, []);
  return desktop;
}

function useSidebarCollapsed() {
  const [collapsed, setCollapsed] = useState(() => {
    try { return window.localStorage?.getItem(SIDEBAR_KEY) === "collapsed"; } catch { return false; }
  });
  useEffect(() => {
    try { window.localStorage?.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "expanded"); } catch { /* storage blocked */ }
  }, [collapsed]);
  return [collapsed, setCollapsed];
}

/* -------------------------------------------------------------------------- *
 * Module rail
 * -------------------------------------------------------------------------- */

function ModuleRail({ modules, activeId, counts, user, onSignOut, onClose, sidebarHidden, onShowSidebar }) {
  const navigate = useNavigate();

  /* One number per module so the rail can say "something needs you in Purchase"
     without the user opening it. Only counts that already exist are wired —
     inventing a badge that never populates trains people to ignore all of them. */
  const badgeFor = (m) => {
    if (m.id === "overview") return counts?.approvals;
    if (m.id === "store") return counts?.lowStock;
    if (m.id === "production") return counts?.workOrders;
    return undefined;
  };

  /* Round 124: every module is a word, not only an icon. The rail used to be 68 px of bare icons with
     the name in a hover tooltip, which a new employee has to learn by pointing at each one. Now the
     name sits under the icon at all times (the labelled navigation-rail pattern), and the tooltip
     says what the module is for. The accessible name is still exactly the module's name. */
  /* Sized so the longest name ("Maintenance") fits on one line and all fourteen modules fit a
     900 px-high window without scrolling; on a shorter window the list scrolls. */
  const railItem = "group relative flex w-[78px] shrink-0 flex-col items-center gap-1 rounded-xl px-0.5 pb-1 pt-1.5 outline-none ring-white/60 transition-colors focus-visible:ring-2";
  const railWord = "relative max-w-full truncate text-center text-[11px] font-semibold leading-[13px]";
  const railTip = "pointer-events-none absolute left-full top-1/2 z-50 ml-2 hidden w-max max-w-[220px] -translate-y-1/2 rounded-md bg-ink-900 px-2.5 py-1.5 text-left text-[11.5px] font-medium leading-snug text-white shadow-md group-hover:block group-focus-visible:block";

  return (
    <div className="flex h-full w-[88px] shrink-0 flex-col items-center gap-1 bg-rail py-3">
      <button
        onClick={() => navigate("/", { state: { module: "overview" } })}
        aria-label="Factory ERP home"
        className="mb-2 grid size-9 shrink-0 place-items-center rounded-[11px] bg-hero font-display text-[13px] font-extrabold text-white shadow-iris"
      >
        FE
      </button>

      <nav aria-label="Authorized modules" className="flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto [scrollbar-color:rgba(255,255,255,0.22)_transparent] [scrollbar-width:thin]">
        {modules.map((m) => {
          const Icon = m.icon;
          const active = m.id === activeId;
          const hue = HUE[m.hue] || HUE.iris;
          const badge = badgeFor(m);

          return (
            <button
              key={m.id}
              data-prefetch={m.home}
              onClick={() => {
                navigate(m.home, { state: { module: m.id } });
                onClose?.();
              }}
              aria-label={m.label}
              aria-current={active ? "page" : undefined}
              className={cn(
                railItem,
                active
                  ? "text-white"
                  : "text-white/72 hover:bg-white/8 hover:text-white",
              )}
            >
              {active && (
                <span
                  className={cn(
                    "fade-in absolute inset-0 rounded-xl bg-gradient-to-br to-transparent",
                    hue.from,
                    hue.ring,
                  )}
                />
              )}
              <Icon className="relative size-[19px]" strokeWidth={1.75} aria-hidden="true" />
              <span className={railWord} aria-hidden="true">{m.label}</span>

              {badge > 0 && (
                <span
                  className={cn(
                    "absolute right-3 top-1 grid size-4 place-items-center rounded-full font-mono text-[9px] font-bold",
                    m.id === "store"
                      ? "bg-rose-500 text-white"
                      : "bg-amber-500 text-ink-900",
                  )}
                >
                  {badge > 9 ? "9+" : badge}
                </span>
              )}

              {/* The name is on the rail; the tooltip says what is inside. */}
              <span className={railTip} aria-hidden="true">
                <span className="block font-semibold">{m.label}</span>
                {m.caption && <span className="block text-white/75">{m.caption}</span>}
              </span>
            </button>
          );
        })}
      </nav>

      <div className="mt-1 flex shrink-0 flex-col items-center gap-0.5 border-t border-white/8 pt-2">
        {/* Collapsed: the way back sits where the sidebar was, as well as in the header. */}
        {sidebarHidden && (
          <button
            type="button"
            onClick={onShowSidebar}
            aria-label="Show sidebar"
            aria-controls="module-sidebar"
            aria-expanded="false"
            className={cn(railItem, "text-white/72 hover:bg-white/10 hover:text-white")}
          >
            <PanelLeftOpen className="size-[18px]" aria-hidden="true" />
            <span className={railWord} aria-hidden="true">Menu</span>
            <span className={railTip} aria-hidden="true">Show sidebar · {SIDEBAR_SHORTCUT}</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => { navigate("/profile"); onClose?.(); }}
          aria-label="My profile"
          className={cn(railItem, "text-white/72 hover:bg-white/10 hover:text-white")}
        >
          <UserAvatar url={user?.avatarUrl} name={user?.name} title="" className="size-7 bg-hero text-[10.5px] font-bold text-white" />
          <span className={railWord} aria-hidden="true">Profile</span>
          <span className={railTip} aria-hidden="true">{user?.name || "My profile"}</span>
        </button>
        <button
          type="button"
          onClick={onSignOut}
          aria-label="Sign out"
          className={cn(railItem, "text-white/60 hover:bg-white/10 hover:text-white")}
        >
          <LogOut className="size-[17px]" aria-hidden="true" />
          <span className={railWord} aria-hidden="true">Sign out</span>
        </button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- *
 * Module sidebar
 * -------------------------------------------------------------------------- */

function SideLink({ item, moduleId, counts, hue, onNavigate }) {
  const Icon = item.icon;
  const count = item.badge ? counts?.[item.badge] : undefined;

  return (
    <NavLink
      to={item.to}
      end={item.end}
      state={{ module: moduleId }}
      onClick={onNavigate}
      className={({ isActive }) =>
        cn(
          "group relative flex min-h-10 gap-3 rounded-xl px-3 text-[13px] leading-snug transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-iris-300",
          item.hint ? "items-start py-2" : "items-center py-1.5",
          isActive
            ? cn("font-semibold", hue.soft, hue.text)
            : "font-medium text-secondary hover:bg-ink-50 hover:text-primary",
        )
      }
    >
      <Icon className={cn("size-[17px] shrink-0 opacity-85", item.hint && "mt-px")} strokeWidth={1.75} aria-hidden="true" />
      {/* A one-line "what this screen is for" under the name, where the module gives one (Design). */}
      <span className="min-w-0 flex-1 break-words">
        {item.label}
        {item.hint && <span className="mt-0.5 block text-[11.5px] font-normal leading-snug text-tertiary">{item.hint}</span>}
      </span>
      {count > 0 && (
        <span
          className={cn(
            "ml-auto grid h-4.5 min-w-5 place-items-center rounded-full px-1.5 font-mono text-[10.5px] font-semibold",
            item.tone === "risk"
              ? "bg-rose-500 text-white"
              : item.tone === "warn"
                ? "bg-amber-500 text-ink-900"
                : "bg-ink-100 text-secondary",
          )}
        >
          {count}
        </span>
      )}
    </NavLink>
  );
}

function ModuleSidebar({ module, counts, onNavigate, hidden, onCollapse }) {
  const hue = HUE[module.hue] || HUE.iris;

  /* The width animates and the content keeps its own width, so labels never re-wrap while it
     moves. Collapsed, it is inert: out of the tab order and hidden from screen readers. */
  return (
    <div
      id="module-sidebar"
      inert={hidden}
      className={cn(
        "h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-out motion-reduce:transition-none",
        /* 248 px, or less on a phone so the drawer (rail + sidebar) never runs off a 320 px screen. */
        hidden ? "w-0" : "w-[min(248px,calc(100vw-116px))]",
      )}
    >
    <div className="flex h-full w-[min(248px,calc(100vw-116px))] flex-col border-r border-line surface">
      <div className="px-3.5 pb-3 pt-4">
        <div className="flex items-center gap-2">
          <span className={cn("size-2 rounded-full", hue.dot)} />
          <span className="min-w-0 flex-1 truncate font-display text-[15px] font-bold text-primary">
            {module.label}
          </span>
          {onCollapse && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onCollapse}
              aria-label="Collapse sidebar"
              aria-controls="module-sidebar"
              aria-expanded="true"
              title={`Collapse sidebar (${SIDEBAR_SHORTCUT})`}
              className="-mr-1.5 hidden text-tertiary hover:text-primary lg:inline-flex"
            >
              <PanelLeftClose />
            </Button>
          )}
        </div>
        <p className="mt-0.5 pl-4 text-[11.5px] leading-snug text-tertiary">
          {module.caption}
        </p>
      </div>

      <nav aria-label={`${module.label} navigation`} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 pb-4 [scrollbar-width:thin]">
        {module.sections.map((section, i) => (
          <div key={section.label || i}>
            {section.label && (
              <div className="px-2.5 pb-1 font-display text-[10px] font-bold uppercase tracking-[0.13em] text-tertiary">
                {section.label}
              </div>
            )}
            <div className="space-y-0.5">
              {section.items.filter((item) => !item.hidden).map((item) => (
                <SideLink
                  key={item.to}
                  item={item}
                  moduleId={module.id}
                  counts={counts}
                  hue={hue}
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          </div>
        ))}
      </nav>
    </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- *
 * Module menu — the sidebar's screens from the header, while the sidebar is collapsed
 * -------------------------------------------------------------------------- */

function ModuleMenu({ module, current }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef(null);
  const button = useRef(null);
  const items = useMemo(() => module.sections.flatMap((s) => s.items.filter((i) => !i.hidden).map((i) => ({ ...i, section: s.label }))), [module]);
  const location = useLocation();
  useEffect(() => { setOpen(false); }, [location.pathname]);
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
                {showHead && <div className="px-2.5 pb-1 pt-2 font-display text-[10px] font-bold uppercase tracking-[0.13em] text-tertiary">{i.section}</div>}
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

/* -------------------------------------------------------------------------- *
 * Topbar
 * -------------------------------------------------------------------------- */

function Topbar({
  crumbs,
  onMenu,
  onCommand,
  theme,
  onToggleTheme,
  canGoBack,
  sidebarHidden,
  onShowSidebar,
  module,
}) {
  const navigate = useNavigate();

  return (
    <header className="sticky top-0 z-20 flex h-14 min-w-0 items-center gap-1.5 border-b border-line bg-[color-mix(in_srgb,var(--canvas)_76%,transparent)] px-2 backdrop-blur-xl sm:gap-3 sm:px-4 lg:px-6">
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={onMenu}
        aria-label="Open navigation"
        className="lg:hidden"
      >
        <Menu />
      </Button>

      {/* Collapsed sidebar: the way back, at the left of every header. */}
      {sidebarHidden && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onShowSidebar}
          aria-label="Show sidebar"
          aria-controls="module-sidebar"
          aria-expanded="false"
          title={`Show sidebar (${SIDEBAR_SHORTCUT})`}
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

      <nav className="hidden items-center gap-1.5 text-xs text-secondary sm:flex">
        {crumbs.map((c, i) => (
          <span key={c} className="flex items-center gap-1.5">
            {i > 0 && <span className="text-tertiary">/</span>}
            {/* Sidebar collapsed: the module crumb opens its screens. */}
            {i === 0 && sidebarHidden && module && crumbs.length > 1 ? (
              <ModuleMenu module={module} current={crumbs[crumbs.length - 1]} />
            ) : (
              <span
                className={
                  i === crumbs.length - 1
                    ? "font-semibold text-primary"
                    : undefined
                }
              >
                {c}
              </span>
            )}
          </span>
        ))}
      </nav>

      <div className="flex-1" />

      {/* The working plant: every screen below shows only this plant's records. */}
      <PlantSwitcher />

      <button
        onClick={onCommand}
        className={cn(
          "group flex h-9 items-center gap-2 rounded-lg border border-line-strong surface px-3 text-[13px] text-secondary",
          "transition-colors hover:border-iris-200 hover:bg-iris-50 hover:text-iris-700",
        )}
      >
        <Search className="size-3.5" />
        <span className="hidden sm:inline">Jump to…</span>
        <Kbd className="ml-2 hidden sm:inline-flex">⌘K</Kbd>
      </button>

      {/* One bell for every module. In-app notifications used to be a Sales
          feature; now every desk writes here and each person reads only their
          own rows. */}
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
            {theme === "dark" ? (
              <Sun className="size-4" />
            ) : (
              <Moon className="size-4" />
            )}
          </motion.span>
        </AnimatePresence>
      </Button>
    </header>
  );
}

/* -------------------------------------------------------------------------- *
 * Command palette
 * -------------------------------------------------------------------------- */

function CommandPalette({ open, onClose, items }) {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);

  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return items.slice(0, 8);
    return items
      .filter((i) => `${i.label} ${i.module}`.toLowerCase().includes(needle))
      .slice(0, 10);
  }, [q, items]);

  useEffect(() => {
    setActive(0);
  }, [q]);
  useEffect(() => {
    if (!open) setQ("");
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((a) => Math.min(a + 1, results.length - 1));
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => Math.max(a - 1, 0));
      }
      if (e.key === "Enter" && results[active]) {
        navigate(results[active].to);
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, results, active, navigate, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            onClick={onClose}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-60 bg-ink-950/45 backdrop-blur-[3px]"
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            initial={{ opacity: 0, scale: 0.98, y: -6, x: "-50%" }}
            animate={{ opacity: 1, scale: 1, y: 0, x: "-50%" }}
            exit={{ opacity: 0, scale: 0.99, y: -4, x: "-50%" }}
            transition={springSnappy}
            className="fixed left-1/2 top-[14vh] z-61 w-[min(640px,92vw)] overflow-hidden rounded-2xl border border-line surface shadow-lg"
          >
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Jump to a screen…"
              className="h-13 w-full border-b border-line bg-transparent px-4.5 text-[15px] text-primary placeholder:text-tertiary focus:outline-none"
            />
            <div className="max-h-[46vh] overflow-y-auto p-1.5">
              {results.length === 0 && (
                <div className="px-3.5 py-8 text-center text-[13px] text-secondary">
                  Nothing matches “{q}”.
                </div>
              )}
              {results.map((r, i) => {
                const Icon = r.icon;
                return (
                  <button
                    key={`${r.moduleId}:${r.to}`}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => {
                      navigate(r.to);
                      onClose();
                    }}
                    className={cn(
                      "flex h-10 w-full items-center gap-2.5 rounded-lg px-3 text-left text-[13px] transition-colors",
                      i === active
                        ? "bg-iris-50 font-medium text-iris-700"
                        : "text-primary",
                    )}
                  >
                    <Icon className="size-4 shrink-0 opacity-70" />
                    <span>{r.label}</span>
                    <span className="ml-auto font-mono text-[10.5px] uppercase tracking-wide text-tertiary">
                      {r.module}
                    </span>
                  </button>
                );
              })}
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

/* -------------------------------------------------------------------------- *
 * Shell
 * -------------------------------------------------------------------------- */

/*
 * Re-exported so `import { MODULES, HUE } from '.../ModuleShell.jsx'` resolves.
 *
 * The config lives in `config/modules.jsx` and that is the import to write. But
 * an editor offering to auto-import `HUE` finds it here first — this file uses
 * it, `config/modules.jsx` only declares it — and silently rewrites the path.
 * The result builds in the IDE and dies in Vite with "does not provide an
 * export named 'HUE'", which reads like a bundler fault rather than a bad
 * import. One line here makes the wrong guess correct instead of fatal.
 */
export {
  MODULES,
  HUE,
  flatNav,
  moduleFor,
  visibleModules,
} from "../config/modules.jsx";

function NotYours({ module, home }) {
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
}


/**
 * The way back off a record.
 *
 * Fourteen of the twenty-one detail screens had no back control of their own.
 * On a desktop that is an annoyance — the browser has its own button. Inside
 * the Android app there is no browser chrome, so opening a sales order was a
 * dead end: the hardware back key, or the hamburger menu, and nothing on the
 * screen to say so.
 *
 * Put here rather than added to each screen. Fourteen separate edits would
 * have been fourteen chances to put it in the wrong branch — the first attempt
 * at exactly that landed two inside a `loading` branch and one inside a table
 * row — and every detail screen written after today would have needed
 * remembering. One place covers all of them, including the ones that do not
 * exist yet.
 *
 * A detail route is one whose last segment is a Mongo id. That is what the
 * whole product uses for "a record", so there is no list of paths to maintain.
 * Screens that already carry their own back control are listed as exceptions
 * so nobody gets two.
 */
const OWN_BACK = [/^\/sales\/complaints\//, /^\/o2c\//, /^\/workflow\/orders\//];

function DetailBack() {
  const location = useLocation();
  const navigate = useNavigate();
  const path = location.pathname.replace(/\/+$/, "");
  const segments = path.split("/").filter(Boolean);
  const last = segments[segments.length - 1] || "";

  const isRecord = /^[a-f\d]{24}$/i.test(last);
  if (!isRecord || OWN_BACK.some((rx) => rx.test(path))) return null;

  /* Where to go when there is no history to go back to — a link someone sent,
     a notification opened from the lock screen, a reload. React Router counts
     the entries it created, so idx 0 means this screen is the first thing the
     app drew. */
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
}

export default function ModuleShell({ counts, modules = MODULES, children }) {
  const auth = useAuth();
  const user = auth?.user;
  const onSignOut = auth?.signOut ?? auth?.logout ?? auth?.signout;

  const [navOpen, setNavOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const { theme, toggle } = useTheme();
  const location = useLocation();

  /* Collapsing applies on wide screens only; below lg the sidebar is a drawer and always full. */
  const desktop = useIsDesktop();
  const [collapsed, setCollapsed] = useSidebarCollapsed();
  const sidebarHidden = desktop && collapsed;
  const [announce, setAnnounce] = useState("");
  const toggleSidebar = useCallback(() => {
    setAnnounce(collapsed ? "Sidebar shown" : "Sidebar collapsed");
    setCollapsed(!collapsed);
  }, [collapsed, setCollapsed]);
  const showSidebar = useCallback(() => {
    setCollapsed(false);
    setAnnounce("Sidebar shown");
    /* Hand focus to the screen list the user just asked for. */
    setTimeout(() => document.querySelector('#module-sidebar a[aria-current="page"], #module-sidebar a')?.focus(), 230);
  }, [setCollapsed]);

  /**
   * Permission filter.
   *
   * `perm` is a list, and holding any one entry is enough — several screens are
   * legitimately reachable from two desks, and requiring all of them would hide
   * the requisition list from both purchasing and the store.
   *
   * A module with nothing left disappears from the rail rather than opening to
   * an empty sidebar. That is the whole point: a storekeeper's rail should show
   * Store, not Finance greyed out.
   *
   * The server checks the same keys on every request, so this is presentation
   * only. If `user.permissions` has not loaded yet the full set is shown rather
   * than an empty rail, because a rail that flickers from blank to populated
   * looks like a fault.
   */
  const visible = useMemo(() => filterNavigation(modules, user?.permissions, user?.roleCodes), [modules,user]);

  /* Landing on a module you cannot see — a stale bookmark, a link from an email
     sent to a wider group — should not leave the rail highlighting nothing. */
  const homeOf = visible[0]?.home;

  /* The module follows the person, not the address (config/modules.jsx pickModule): the one they
     chose, else the one they are in when it offers the page, else the page's owner. It used to be
     the address alone, so Production › Cost analysis (/costing/analysis) opened in Design, and a
     store's material check (/workflow/…/material) in Plant flow — or behind "not part of your
     access" for someone whose rail has no Plant flow. */
  const [currentId, setCurrentId] = useState(readModule);
  const owner = useMemo(
    () => pickModule(location.pathname, { chosen: location.state?.module, current: currentId, visible }),
    [location.pathname, location.state, currentId, visible],
  );

  /* Hiding a link does not stop anyone typing the URL. The server refuses the
     data either way, so nothing leaks — but what the user sees is a screen that
     loads its chrome and then fails to fill in, which reads as a broken app
     rather than a closed door. Say so plainly instead. */
  // Keep explicitly authorized cross-desk detail links working without exposing the other desk in navigation.
  const routePermissions=permissionsFor(location.pathname);
  const allowedSharedRoute=routePermissions?.some(p=>(user?.permissions||[]).includes(p));
  const outOfReach = !visible.some((m) => m.id === owner.id) && !allowedSharedRoute;

  const active = useMemo(
    () => visible.find((m) => m.id === owner.id) || visible[0] || { id: "none", label: "Workspace", caption: "No module view permission", hue: "iris", sections: [] },
    [owner, visible],
  );
  useEffect(() => {
    if (outOfReach) return;
    if (active.id !== currentId) setCurrentId(active.id);
    keepModule(active.id);
  }, [active.id, currentId, outOfReach]);

  const crumbs = useMemo(() => {
    const item = active.sections
      .flatMap((s) => s.items)
      .filter((i) =>
        i.end ? location.pathname === i.to : location.pathname.startsWith(i.to),
      )
      .sort((a, b) => b.to.length - a.to.length)[0];
    return item ? [active.label, item.label] : [active.label];
  }, [active, location.pathname]);

  /* The palette can only offer what the rail offers. A search result that 403s
     is worse than no result — it implies the screen exists for you. */
  const paletteItems = useMemo(() => flatNav(visible), [visible]);

  useEffect(() => {
    setNavOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((o) => !o);
      }
      /* Ctrl/⌘+B: the sidebar (a drawer on narrow screens). Left alone inside rich-text editors. */
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b" && !e.target?.isContentEditable) {
        e.preventDefault();
        if (window.matchMedia?.(DESKTOP).matches) toggleSidebar();
        else setNavOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebar]);

  return (
    <div className="flex min-h-dvh">
      <a
        href="#main-content"
        className="sr-only rounded-lg bg-ink-900 px-3 py-2 text-[13px] font-semibold text-white focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-80"
      >
        Skip to main content
      </a>
      <div className="sr-only" role="status" aria-live="polite">{announce}</div>

      {/* Navigation — fixed drawer below lg, sticky pair above it. Above lg it sits under
          dialogs (z-60/61) so a modal dims it and is never cut off by it. */}
      <div
        className={cn(
          "fixed inset-y-0 left-0 z-62 flex transition-transform duration-300",
          "lg:sticky lg:top-0 lg:z-30 lg:h-dvh lg:translate-x-0",
          navOpen ? "translate-x-0 shadow-lg" : "-translate-x-full",
        )}
      >
        <ModuleRail
          modules={visible}
          activeId={active.id}
          counts={counts}
          user={user}
          onSignOut={onSignOut}
          onClose={() => setNavOpen(false)}
          sidebarHidden={sidebarHidden}
          onShowSidebar={showSidebar}
        />
        <ModuleSidebar
          module={active}
          counts={counts}
          onNavigate={() => setNavOpen(false)}
          hidden={sidebarHidden}
          onCollapse={desktop ? toggleSidebar : undefined}
        />
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => setNavOpen(false)}
          className="absolute right-2 top-3 text-secondary lg:hidden"
          aria-label="Close navigation"
        >
          <X />
        </Button>
      </div>

      {navOpen && (
        <div
          onClick={() => setNavOpen(false)}
          className="fixed inset-0 z-61 bg-ink-950/40 backdrop-blur-[2px] lg:hidden"
        />
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar
          crumbs={crumbs}
          onMenu={() => setNavOpen(true)}
          onCommand={() => setCmdOpen(true)}
          theme={theme}
          onToggleTheme={toggle}
          canGoBack={location.pathname !== "/"}
          sidebarHidden={sidebarHidden}
          onShowSidebar={showSidebar}
          module={active}
        />
        <main id="main-content" tabIndex={-1} className="shell-main min-w-0 flex-1 outline-none">
          <NoPlantBanner />
          <NoDivisionBanner />
          {outOfReach ? (
            <NotYours
              module={owner}
              home={visible[0]?.home || "/"}
            />
          ) : (
            /* Only the content area changes on a click: the rail, header and bell stay put. A
               screen whose code is still arriving shows a placeholder here, never a blank shell. */
            <Suspense fallback={<ContentSkeleton />}>
              <DetailBack />
              <PageSwap>{children ?? <Outlet />}</PageSwap>
            </Suspense>
          )}
        </main>
      </div>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        items={paletteItems}
      />
    </div>
  );
}

export { ModuleShell };


/* The content-area placeholder while a screen's code arrives (header bar + a few rows). */
function ContentSkeleton() {
  return (
    <div className="p-6" aria-busy="true" aria-label="Loading">
      <div className="mb-5 h-7 w-56 animate-pulse rounded-lg bg-[var(--surface-2)]" />
      <div className="grid gap-3">
        {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-11 animate-pulse rounded-xl bg-[var(--surface-2)]" />)}
      </div>
    </div>
  );
}

/*
 * A person with no plant assigned sees no plant record at all (strict plant access): every
 * requisition, PO, goods receipt, bill, work order and sales order list is empty, with nothing
 * to say why. Said here, on every page, until an administrator assigns the plant.
 */
function NoPlantBanner() {
  const me = usePlantAccess();
  if (!me || me.allPlants || (me.plants || []).length) return null;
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
}

/*
 * Division isolation on, and this person holds no division: they see no division's records
 * (requisitions, POs, work orders, orders …) and cannot raise anything with no order behind it —
 * "This record has no division". Said here until an administrator assigns one.
 */
function NoDivisionBanner() {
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
}
