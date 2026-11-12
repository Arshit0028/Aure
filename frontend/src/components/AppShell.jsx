/* =============================================================================
   AppShell — the rail, the topbar and the page frame.

   The rail is the one place in the app that gets the full gradient treatment.
   Everything else stays quiet so the workspace reads as paper, not chrome.

   Nav is data, not markup: pass your own `groups` if the routes differ, or edit
   NAV below. Each item takes an optional `perm` string; items the user can't
   reach are filtered out rather than shown disabled — a rail full of dead links
   teaches people to stop scanning it.
   ============================================================================= */

import { useEffect, useMemo, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import {
  LayoutDashboard,
  CheckSquare,
  Sparkles,
  Route,
  ListChecks,
  ClipboardCheck,
  Scale,
  UserPlus,
  Users,
  FileText,
  ShoppingCart,
  Receipt,
  Landmark,
  Truck,
  ClipboardList,
  PackageCheck,
  FileStack,
  RefreshCw,
  Package,
  Boxes,
  ScrollText,
  ArrowLeftRight,
  TriangleAlert,
  Layers,
  Factory,
  CalendarRange,
  Gauge,
  PencilRuler,
  ShieldCheck,
  FileWarning,
  Cog,
  Wrench,
  Send,
  BookOpen,
  ListTree,
  Wallet,
  ChartNoAxesColumn,
  ChartPie,
  UserCog,
  KeyRound,
  Workflow,
  Building2,
  History,
  Search,
  Menu,
  X,
  LogOut,
  Sun,
  Moon,
} from "lucide-react";
import { useAuth } from "../context/AuthContext.jsx";
import { cn } from "../lib/cn.js";
import { Button, Kbd, springLayout, springSnappy } from "./ui.jsx";

/* --- Nav ------------------------------------------------------------------ */
export const NAV = [
  {
    label: "Overview",
    items: [
      { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
      {
        to: "/approvals",
        label: "Approvals",
        icon: CheckSquare,
        badge: "approvals",
        tone: "warn",
      },
      { to: "/copilot", label: "Copilot", icon: Sparkles },
    ],
  },
  {
    /**
     * The cross-department chain: order → production → store → purchase.
     *
     * It sits above the module groups because it is the screen production and
     * store both start their day on. Filing it under Production would imply it
     * belongs to that desk, and the storekeeper who needs it would go looking
     * under Store — which is exactly the confusion the chain exists to remove.
     *
     * Three entries rather than one because the rail is also the app's memory
     * of where you were: "I was in requisitions" is a place, and a single link
     * that always lands on the orders tab loses it.
     */
    label: "Plant workflow",
    items: [
      { to: "/workflow", label: "Order to purchase", icon: Route, end: true },
      {
        to: "/workflow/work-orders",
        label: "Work order queue",
        icon: ListChecks,
      },
      {
        to: "/workflow/requisitions",
        label: "Requisitions",
        icon: ClipboardCheck,
      },
      { to: "/workflow/rfqs", label: "Enquiries (RFQ)", icon: Scale },
    ],
  },
  {
    label: "Sales",
    items: [
      { to: "/sales/leads", label: "Leads", icon: UserPlus },
      { to: "/sales/customers", label: "Customers", icon: Users },
      { to: "/sales/quotations", label: "Quotations", icon: FileText },
      { to: "/sales/orders", label: "Sales orders", icon: ShoppingCart },
      { to: "/sales/invoices", label: "Invoices", icon: Receipt },
      { to: "/sales/receipts", label: "Receipts", icon: Landmark },
    ],
  },
  {
    label: "Purchase",
    items: [
      { to: "/purchase/suppliers", label: "Suppliers", icon: Truck },
      {
        to: "/purchase/requests",
        label: "Material requests",
        icon: ClipboardList,
      },
      { to: "/purchase/orders", label: "Purchase Orders", icon: ShoppingCart },
      { to: "/inventory/grns", label: "Goods receipts", icon: PackageCheck },
      { to: "/purchase/bills", label: "Vendor bills", icon: FileStack },
      {
        to: "/purchase/reorder",
        label: "Reorder suggestions",
        icon: RefreshCw,
      },
    ],
  },
  {
    label: "Store",
    items: [
      { to: "/inventory/items", label: "Item master", icon: Package },
      { to: "/inventory/balances", label: "Stock on hand", icon: Boxes },
      { to: "/inventory/ledger", label: "Stock ledger", icon: ScrollText },
      { to: "/inventory/movements", label: "Movements", icon: ArrowLeftRight },
      {
        to: "/inventory/low-stock",
        label: "Low stock",
        icon: TriangleAlert,
        badge: "lowStock",
        tone: "risk",
      },
    ],
  },
  {
    label: "Production",
    items: [
      { to: "/production/boms", label: "Bills of material", icon: Layers },
      {
        to: "/production/work-orders",
        label: "Work orders",
        icon: Factory,
        badge: "workOrders",
      },
      { to: "/production/entries", label: "Production entries", icon: Gauge },
      { to: "/production/mrp", label: "MRP planner", icon: CalendarRange },
      { to: "/design/packages", label: "Design packages", icon: PencilRuler },
    ],
  },
  {
    label: "Quality & upkeep",
    items: [
      { to: "/quality/inspections", label: "Inspections", icon: ShieldCheck },
      { to: "/quality/ncrs", label: "NCRs", icon: FileWarning },
      { to: "/maintenance/machines", label: "Machines", icon: Cog },
      { to: "/maintenance/tickets", label: "Breakdowns", icon: Wrench },
      { to: "/dispatch/shipments", label: "Shipments", icon: Send },
    ],
  },
  {
    label: "Finance",
    items: [
      { to: "/accounts/journals", label: "Journal entries", icon: BookOpen },
      { to: "/accounts/chart", label: "Chart of accounts", icon: ListTree },
      { to: "/accounts/expenses", label: "Expenses", icon: Wallet },
      {
        to: "/accounts/reports",
        label: "Financial reports",
        icon: ChartNoAxesColumn,
      },
    ],
  },
  {
    label: "Insight",
    items: [{ to: "/reports", label: "Reports", icon: ChartPie }],
  },
  {
    label: "Administration",
    items: [
      { to: "/admin/users", label: "Users", icon: UserCog },
      { to: "/admin/roles", label: "Roles", icon: KeyRound },
      {
        to: "/admin/approval-policies",
        label: "Approval policies",
        icon: Workflow,
      },
      { to: "/admin/masters", label: "Plant setup", icon: Building2 },
      { to: "/admin/audit", label: "Audit log", icon: History },
    ],
  },
];

/* --- Theme ---------------------------------------------------------------- */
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

/* --- Rail ----------------------------------------------------------------- */
function RailLink({ item, counts, onNavigate }) {
  const Icon = item.icon;
  const count = item.badge ? counts?.[item.badge] : undefined;

  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      className={({ isActive }) =>
        cn(
          "group relative flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors",
          isActive
            ? "font-semibold text-white"
            : "font-medium text-white/72 hover:bg-white/7 hover:text-white",
        )
      }
    >
      {({ isActive }) => (
        <>
          {isActive && (
            <motion.span
              layoutId="rail-active"
              transition={springLayout}
              className="absolute inset-0 rounded-lg bg-gradient-to-r from-iris-400/34 to-iris-400/10 shadow-[inset_2px_0_0_var(--color-iris-400)]"
            />
          )}
          <Icon
            className={cn(
              "relative size-4 shrink-0",
              isActive ? "opacity-100" : "opacity-80",
            )}
          />
          <span className="relative truncate">{item.label}</span>
          {count > 0 && (
            <span
              className={cn(
                "relative ml-auto grid h-4.5 min-w-5 place-items-center rounded-full px-1.5 font-mono text-[10.5px] font-semibold",
                item.tone === "risk"
                  ? "bg-rose-500 text-white"
                  : item.tone === "warn"
                    ? "bg-amber-500 text-ink-900"
                    : "bg-white/12 text-white/85",
              )}
            >
              {count}
            </span>
          )}
        </>
      )}
    </NavLink>
  );
}

function Rail({ groups, counts, user, onSignOut, open, onClose }) {
  const initials = (user?.name || "User")
    .split(" ")
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();

  return (
    <aside
      className={cn(
        "fixed inset-y-0 left-0 z-62 flex w-62 flex-col bg-rail transition-transform duration-300",
        "lg:sticky lg:top-0 lg:h-dvh lg:translate-x-0",
        open ? "translate-x-0 shadow-lg" : "-translate-x-full",
      )}
    >
      {/* Brand */}
      <div className="flex items-center gap-3 px-4 pb-4 pt-4">
        <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-hero font-display text-[13px] font-extrabold text-white shadow-iris">
          FE
        </span>
        <div className="min-w-0">
          <div className="truncate font-display text-sm font-bold text-white">
            Factory ERP
          </div>
          <div className="truncate font-mono text-[10px] tracking-wide text-teal-500">
            BADDI WORKS · PLANT 1
          </div>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          className="ml-auto text-white/60 hover:bg-white/10 hover:text-white lg:hidden"
        >
          <X />
        </Button>
      </div>

      {/* Nav */}
      <nav className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 pb-4 [scrollbar-width:thin]">
        {groups.map((group) => (
          <div key={group.label}>
            <div className="px-2.5 pb-1.5 font-display text-[10px] font-bold uppercase tracking-[0.14em] text-white/38">
              {group.label}
            </div>
            <div className="space-y-0.5">
              {group.items.map((item) => (
                <RailLink
                  key={item.to}
                  item={item}
                  counts={counts}
                  onNavigate={onClose}
                />
              ))}
            </div>
          </div>
        ))}
      </nav>

      {/* User */}
      <div className="flex items-center gap-2.5 border-t border-white/8 px-3 py-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-hero text-[11px] font-bold text-white">
          {initials}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-white">
            {user?.name || "Signed in"}
          </div>
          <div className="truncate font-mono text-[10px] uppercase tracking-wide text-white/45">
            {user?.role || user?.email}
          </div>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onSignOut}
          aria-label="Sign out"
          className="text-white/60 hover:bg-white/10 hover:text-white"
        >
          <LogOut />
        </Button>
      </div>
    </aside>
  );
}

/* --- Topbar --------------------------------------------------------------- */
function Topbar({ crumbs, onMenu, onCommand, theme, onToggleTheme }) {
  return (
    <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-line bg-[color-mix(in_srgb,var(--canvas)_76%,transparent)] px-4 backdrop-blur-xl lg:px-6">
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={onMenu}
        aria-label="Open navigation"
        className="lg:hidden"
      >
        <Menu />
      </Button>

      <nav className="hidden items-center gap-1.5 text-xs text-secondary sm:flex">
        {crumbs.map((c, i) => (
          <span key={c} className="flex items-center gap-1.5">
            {i > 0 && <span className="text-tertiary">/</span>}
            <span
              className={
                i === crumbs.length - 1
                  ? "font-semibold text-primary"
                  : undefined
              }
            >
              {c}
            </span>
          </span>
        ))}
      </nav>

      <div className="flex-1" />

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

/* --- Command palette ------------------------------------------------------ */
function CommandPalette({ open, onClose, groups }) {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);

  const flat = useMemo(
    () => groups.flatMap((g) => g.items.map((i) => ({ ...i, group: g.label }))),
    [groups],
  );

  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return flat.slice(0, 8);
    return flat
      .filter((i) => `${i.label} ${i.group}`.toLowerCase().includes(needle))
      .slice(0, 10);
  }, [q, flat]);

  useEffect(() => {
    setActive(0);
  }, [q]);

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

  useEffect(() => {
    if (!open) setQ("");
  }, [open]);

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
                    key={r.to}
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
                      {r.group}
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

/* --- Shell ---------------------------------------------------------------- */
function AppShell({ counts, groups = NAV, children }) {
  /* Used as a layout route, so it takes nothing from props — it reads auth
     from context and renders whichever child route matched. */
  const auth = useAuth();
  const user = auth?.user;
  const onSignOut = auth?.signOut ?? auth?.logout ?? auth?.signout;
  const [railOpen, setRailOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const { theme, toggle } = useTheme();
  const location = useLocation();

  /* Permission filter: drop what the user can't reach rather than disabling it */
  const visible = useMemo(() => {
    if (!user?.permissions) return groups;
    const allowed = new Set(user.permissions);
    return groups
      .map((g) => ({
        ...g,
        items: g.items.filter((i) => !i.perm || allowed.has(i.perm)),
      }))
      .filter((g) => g.items.length > 0);
  }, [groups, user]);

  const crumbs = useMemo(() => {
    const match = visible
      .flatMap((g) => g.items.map((i) => ({ ...i, group: g.label })))
      .find((i) =>
        i.end ? location.pathname === i.to : location.pathname.startsWith(i.to),
      );
    return match ? [match.group, match.label] : ["Plant"];
  }, [location.pathname, visible]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[15.5rem_minmax(0,1fr)]">
      <Rail
        groups={visible}
        counts={counts}
        user={user}
        onSignOut={onSignOut}
        open={railOpen}
        onClose={() => setRailOpen(false)}
      />

      {railOpen && (
        <div
          onClick={() => setRailOpen(false)}
          className="fixed inset-0 z-61 bg-ink-950/40 backdrop-blur-[2px] lg:hidden"
        />
      )}

      <div className="min-w-0">
        <Topbar
          crumbs={crumbs}
          onMenu={() => setRailOpen(true)}
          onCommand={() => setCmdOpen(true)}
          theme={theme}
          onToggleTheme={toggle}
        />
        <main className="min-w-0">{children ?? <Outlet />}</main>
      </div>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        groups={visible}
      />
    </div>
  );
}

/* Named export too — App.jsx imported `{ AppShell }` before the migration. */

export default AppShell;
export { AppShell };
