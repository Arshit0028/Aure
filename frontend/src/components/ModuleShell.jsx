import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { AnimatePresence } from "framer-motion";
import { X } from "lucide-react";
import "../styles/module-shell.css";
import { isNationalCode } from "../lib/plantCodes.js";
import { filterNavigation } from "../config/navigationPolicy.js";
import { permissionsFor } from "../auth/RequirePermission.jsx";
import { PageSwap } from "./motion.jsx";
import RouteBoundary from "./RouteBoundary.jsx";
import { usePlantAccess } from "./PlantSwitcher.jsx";
import { getWorkingPlant } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { cn } from "../lib/cn.js";
import { Button } from "./ui.jsx";
import { MODULES, flatNav, pickModule } from "../config/modules.jsx";
import ModuleRail from "./shell/ModuleRail.jsx";
import ModuleSidebar from "./shell/ModuleSidebar.jsx";
import Topbar from "./shell/Topbar.jsx";
import { activeCrumbs } from "./shell/navMatch.js";
import {
  ContentSkeleton,
  DetailBack,
  NoDivisionBanner,
  NoPlantBanner,
  NotYours,
} from "./shell/ShellBanners.jsx";

const CommandPalette = lazy(() => import("./shell/CommandPalette.jsx"));

const MODULE_KEY = "fe.module";
const SIDEBAR_KEY = "erp-sidebar";
const DESKTOP = "(min-width: 1024px)";

const readModule = () => { try { return sessionStorage.getItem(MODULE_KEY); } catch { return null; } };
const keepModule = (id) => { try { sessionStorage.setItem(MODULE_KEY, id); } catch { /* storage blocked */ } };

export const SIDEBAR_SHORTCUT =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "") ? "⌘B" : "Ctrl+B";

/* Theme hook — kept exported here for compatibility with callers importing from ModuleShell. */
export function useTheme() {
  const [theme, setTheme] = useState(() => {
    if (typeof window === "undefined") return "light";
    return (
      window.localStorage?.getItem("erp-theme") ||
      (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    );
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try { window.localStorage?.setItem("erp-theme", theme); } catch { /* storage blocked */ }
  }, [theme]);

  const toggle = useCallback(() => setTheme((t) => (t === "dark" ? "light" : "dark")), []);
  return { theme, setTheme, toggle };
}

function useIsDesktop() {
  const [desktop, setDesktop] = useState(
    () => typeof window !== "undefined" && Boolean(window.matchMedia?.(DESKTOP).matches),
  );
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

/* Re-exports preserved for existing callers and IDE auto-imports. */
export {
  MODULES,
  HUE,
  flatNav,
  moduleFor,
  visibleModules,
} from "../config/modules.jsx";

const EMPTY_MODULE = Object.freeze({
  id: "none",
  label: "Workspace",
  caption: "No module view permission",
  hue: "iris",
  sections: [],
});

/**
 * High-performance two-level workspace shell: memoized far-left module rail,
 * memoized module sidebar, sticky topbar, lazy Command Palette (⌘K), and
 * single-pass plant & permission resolution with zero double-render on module switch.
 */
export default function ModuleShell({ counts, modules = MODULES, children }) {
  const auth = useAuth();
  const user = auth?.user;
  const onSignOut = auth?.signOut ?? auth?.logout ?? auth?.signout;

  const [navOpen, setNavOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const { theme, toggle } = useTheme();
  const location = useLocation();

  const desktop = useIsDesktop();
  const [collapsed, setCollapsed] = useSidebarCollapsed();
  const sidebarHidden = desktop && collapsed;
  const [announce, setAnnounce] = useState("");

  const openNav = useCallback(() => setNavOpen(true), []);
  const closeNav = useCallback(() => setNavOpen(false), []);
  const openCmd = useCallback(() => setCmdOpen(true), []);
  const closeCmd = useCallback(() => setCmdOpen(false), []);

  const toggleSidebar = useCallback(() => {
    setCollapsed((prev) => {
      setAnnounce(prev ? "Sidebar shown" : "Sidebar collapsed");
      return !prev;
    });
  }, [setCollapsed]);

  const showSidebar = useCallback(() => {
    setCollapsed(false);
    setAnnounce("Sidebar shown");
    setTimeout(() => document.querySelector('#module-sidebar a[aria-current="page"], #module-sidebar a')?.focus(), 230);
  }, [setCollapsed]);

  // Single plant lookup shared cleanly across rail, topbar, and banners.
  const plantAccess = usePlantAccess();
  const workingPlantId = getWorkingPlant();
  const currentPlant = useMemo(
    () => plantAccess?.plants?.find((p) => String(p._id) === workingPlantId) || null,
    [plantAccess, workingPlantId],
  );
  const national = Boolean(currentPlant && isNationalCode(currentPlant.code));

  const userPerms = user?.permissions;
  const userRoles = user?.roleCodes;
  const userExtraPerms = user?.extraPermissions;
  const permissionSet = useMemo(() => new Set(userPerms || []), [userPerms]);

  const visible = useMemo(
    () =>
      filterNavigation(modules, userPerms, userRoles, {
        national,
        strictNational: national,
        extraPermissions: userExtraPerms,
      }),
    [modules, userPerms, userRoles, national, userExtraPerms],
  );

  // Track last active module in a ref instead of triggering a second state render on every switch.
  const lastModuleRef = useRef(readModule());
  const chosenModule = location.state?.module;

  const owner = useMemo(
    () => pickModule(location.pathname, { chosen: chosenModule, current: lastModuleRef.current, visible }),
    [location.pathname, chosenModule, visible],
  );

  const outOfReach = useMemo(() => {
    if (visible.some((m) => m.id === owner.id)) return false;
    const routePerms = permissionsFor(location.pathname);
    const hasRoutePerm = Boolean(routePerms?.some((p) => permissionSet.has(p) || permissionSet.has("*")));
    if (!hasRoutePerm) return true;
    if (!national) return false;
    // In National Portal, hidden modules cannot be entered directly by typing a URL unless
    // an authorized visible module explicitly declares this sub-route in `uses`.
    const path = location.pathname;
    const explicitlyUsed = visible.some((m) =>
      (m.uses || []).some((u) =>
        typeof u === "function" ? u(path) : path === u || path.startsWith(`${u}/`),
      ),
    );
    return !explicitlyUsed;
  }, [visible, owner.id, location.pathname, permissionSet, national]);

  const active = useMemo(
    () => visible.find((m) => m.id === owner.id) || visible[0] || EMPTY_MODULE,
    [owner.id, visible],
  );

  useEffect(() => {
    if (outOfReach || !active?.id || active.id === "none") return;
    lastModuleRef.current = active.id;
    keepModule(active.id);
  }, [active.id, outOfReach]);

  const crumbs = useMemo(
    () => activeCrumbs(active, location.pathname, location.search),
    [active, location.pathname, location.search],
  );

  const paletteItems = useMemo(() => flatNav(visible), [visible]);

  useEffect(() => {
    setNavOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((o) => !o);
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "b" &&
        !e.target?.isContentEditable
      ) {
        e.preventDefault();
        if (window.matchMedia?.(DESKTOP).matches) toggleSidebar();
        else setNavOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebar]);

  return (
    <div className="ms-shell flex min-h-dvh" data-portal={national ? "national" : "nemr"}>
      <a
        href="#main-content"
        className="sr-only rounded-lg bg-ink-900 px-3 py-2 text-[13px] font-semibold text-white focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-80"
      >
        Skip to main content
      </a>
      <div className="sr-only" role="status" aria-live="polite">{announce}</div>

      <div
        className={cn(
          "fixed inset-y-0 left-0 z-62 flex transition-transform duration-300",
          "lg:sticky lg:top-0 lg:z-30 lg:h-dvh lg:translate-x-0",
          navOpen ? "translate-x-0 shadow-lg" : "-translate-x-full",
        )}
      >
        <ModuleRail
          national={national}
          modules={visible}
          activeId={active.id}
          counts={counts}
          user={user}
          onSignOut={onSignOut}
          onClose={closeNav}
          sidebarHidden={sidebarHidden}
          onShowSidebar={showSidebar}
          sidebarShortcut={SIDEBAR_SHORTCUT}
        />
        <ModuleSidebar
          module={active}
          pathname={location.pathname}
          search={location.search}
          counts={counts}
          onNavigate={closeNav}
          hidden={sidebarHidden}
          onCollapse={desktop ? toggleSidebar : undefined}
          sidebarShortcut={SIDEBAR_SHORTCUT}
        />
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={closeNav}
          className="absolute right-2 top-3 text-secondary lg:hidden"
          aria-label="Close navigation"
        >
          <X />
        </Button>
      </div>

      {navOpen && (
        <div
          onClick={closeNav}
          className="fixed inset-0 z-61 bg-ink-950/40 backdrop-blur-[2px] lg:hidden"
        />
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar
          crumbs={crumbs}
          onMenu={openNav}
          onCommand={openCmd}
          theme={theme}
          onToggleTheme={toggle}
          canGoBack={location.pathname !== "/"}
          sidebarHidden={sidebarHidden}
          onShowSidebar={showSidebar}
          sidebarShortcut={SIDEBAR_SHORTCUT}
          module={active}
          currentPlant={currentPlant}
          national={national}
        />
        <main id="main-content" tabIndex={-1} className="shell-main min-w-0 flex-1 outline-none">
          <NoPlantBanner plantAccess={plantAccess} />
          <NoDivisionBanner />
          {outOfReach ? (
            <NotYours module={owner} home={visible[0]?.home || "/"} />
          ) : (
            <RouteBoundary pathname={location.pathname} contained>
              <Suspense fallback={<ContentSkeleton />}>
                <DetailBack />
                <PageSwap>{children ?? <Outlet />}</PageSwap>
              </Suspense>
            </RouteBoundary>
          )}
        </main>
      </div>

      <AnimatePresence>
        {cmdOpen && (
          <Suspense fallback={null}>
            <CommandPalette onClose={closeCmd} items={paletteItems} />
          </Suspense>
        )}
      </AnimatePresence>
    </div>
  );
}

export { ModuleShell };
