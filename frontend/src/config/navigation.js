import {
  LayoutDashboard,
  CheckSquare,
  ShoppingCart,
  Users,
  FileText,
  Receipt,
  Truck,
  Package,
  Warehouse,
  ArrowLeftRight,
  ClipboardList,
  Factory,
  Layers,
  Wrench,
  ShieldCheck,
  PencilRuler,
  Landmark,
  BookOpen,
  BarChart3,
  Sparkles,
  Settings,
  UserCog,
  ScrollText,
  Boxes,
  HardHat,
  Building2,
  GitBranch,
  Scale,
} from "lucide-react";

/**
 * One source of truth for the rail, the router and the command palette.
 * `perm` gates visibility; the server enforces the same permission again.
 */
export const NAV = [
  {
    group: "Overview",
    items: [
      { to: "/", label: "Dashboard", icon: LayoutDashboard },
      {
        to: "/approvals",
        label: "Approvals",
        icon: CheckSquare,
        perm: "approvals.read",
        badge: "approvals",
      },
      { to: "/copilot", label: "Copilot", icon: Sparkles, perm: "ai.read" },
    ],
  },
  {
    /**
     * The cross-department chain sits above the individual modules on purpose.
     * It is the screen production and store both start their day on, and burying
     * it inside either one implies it belongs to that desk.
     */
    group: "Plant workflow",
    items: [
      {
        to: "/workflow",
        label: "Order to purchase",
        icon: GitBranch,
        perm: "production.read",
      },
    ],
  },
  {
    group: "Sales",
    perm: "sales.read",
    items: [
      { to: "/sales/leads", label: "Leads", icon: Users, perm: "sales.read" },
      {to:"/sales/products",label:"Product master",icon:Boxes,perm:"sales.read"},
      {
        to: "/sales/customers",
        label: "Customers",
        icon: Building2,
        perm: "sales.read",
      },
      {
        to: "/sales/quotations",
        label: "Quotations",
        icon: FileText,
        perm: "sales.read",
      },
      {
        to: "/sales/orders",
        label: "Sales orders",
        icon: ShoppingCart,
        perm: "sales.read",
      },
      {
        to: "/sales/inquiries",
        label: "Design inquiry tracking",
        icon: FileText,
        perm: "sales.read",
      },
      {
        to: "/sales/invoices",
        label: "Invoices",
        icon: Receipt,
        perm: "sales.read",
      },
      {
        to: "/sales/receipts",
        label: "Receipts",
        icon: Landmark,
        perm: "accounts.read",
      },
    ],
  },
  {
    group: "Purchase",
    perm: "purchase.read",
    items: [
      {to:"/purchase/desk",label:"Purchase work desk",icon:LayoutDashboard,perm:"purchase.read"},
      {
        to: "/purchase/suppliers",
        label: "Suppliers",
        icon: Building2,
        perm: "purchase.read",
      },
      {
        to: "/workflow",
        label: "Requisitions",
        icon: Scale,
        perm: "purchase.read",
      },
      {
        to: "/purchase/requests",
        label: "Material requests",
        icon: ClipboardList,
        perm: "purchase.read",
      },
      {
        to: "/purchase/orders",
        label: "Purchase orders",
        icon: ShoppingCart,
        perm: "purchase.read",
      },
      {
        to: "/purchase/service-orders",
        label: "Service purchase orders",
        icon: Wrench,
        perm: "purchase.read",
      },
      {
        to: "/inventory/grns",
        label: "Goods receipts",
        icon: Package,
        perm: "purchase.read",
      },
      {
        to: "/purchase/bills",
        label: "Vendor bills",
        icon: Receipt,
        perm: "purchase.read",
      },
      {
        to: "/purchase/reorder",
        label: "Reorder suggestions",
        icon: Boxes,
        perm: "purchase.read",
      },
    ],
  },
  {
    group: "Store",
    perm: "inventory.read",
    items: [
      {
        to: "/inventory/items",
        label: "Item master",
        icon: Package,
        perm: "inventory.read",
      },
      {
        to: "/inventory/balances",
        label: "Stock on hand",
        icon: Warehouse,
        perm: "inventory.read",
      },
      {
        to: "/inventory/ledger",
        label: "Stock ledger",
        icon: ArrowLeftRight,
        perm: "inventory.read",
      },
      {
        to: "/inventory/movements",
        label: "Movements",
        icon: Truck,
        perm: "inventory.read",
      },
      {
        to: "/inventory/low-stock",
        label: "Low stock",
        icon: Boxes,
        perm: "inventory.read",
      },
    ],
  },
  {
    group: "Production",
    perm: "production.read",
    items: [
      {
        to: "/production/boms",
        label: "Bills of material",
        icon: Layers,
        perm: "production.read",
      },
      {
        to: "/production/work-orders",
        label: "Work orders",
        icon: Factory,
        perm: "production.read",
      },
      {
        to: "/production/mrp",
        label: "MRP planner",
        icon: ClipboardList,
        perm: "production.read",
      },
      {
        to: "/production/entries",
        label: "Production entries",
        icon: HardHat,
        perm: "production.read",
      },
      {
        to: "/design/packages",
        label: "Design packages",
        icon: PencilRuler,
        perm: "design.read",
      },
    ],
  },
  {
    group: "Quality & upkeep",
    items: [
      {
        to: "/quality/inspections",
        label: "Inspections",
        icon: ShieldCheck,
        perm: "quality.read",
      },
      {
        to: "/quality/ncrs",
        label: "NCRs",
        icon: ScrollText,
        perm: "quality.read",
      },
      {
        to: "/maintenance/machines",
        label: "Machines",
        icon: Wrench,
        perm: "maintenance.read",
      },
      {
        to: "/maintenance/tickets",
        label: "Breakdowns",
        icon: Wrench,
        perm: "maintenance.read",
      },
      {
        to: "/dispatch/shipments",
        label: "Shipments",
        icon: Truck,
        perm: "dispatch.read",
      },
    ],
  },
  {
    group: "Finance",
    perm: "accounts.read",
    items: [
      {
        to: "/accounts/journals",
        label: "Journal entries",
        icon: BookOpen,
        perm: "accounts.read",
      },
      {
        to: "/accounts/chart",
        label: "Chart of accounts",
        icon: Landmark,
        perm: "accounts.read",
      },
      {
        to: "/accounts/supplier-payments",
        label: "Supplier payments",
        icon: Landmark,
        perm: "accounts.read",
      },
      {
        to: "/accounts/po-amendments",
        label: "PO amendments",
        icon: Receipt,
        perm: "accounts.read",
      },
      {
        to: "/purchase/bills",
        label: "Vendor bills",
        icon: Receipt,
        perm: "accounts.read",
      },
      {
        to: "/accounts/expenses",
        label: "Expenses",
        icon: Receipt,
        perm: "accounts.read",
      },
      {
        to: "/accounts/reports",
        label: "Financial reports",
        icon: BarChart3,
        perm: "accounts.read",
      },
    ],
  },
  {
    group: "Insight",
    items: [
      {
        to: "/reports",
        label: "Reports",
        icon: BarChart3,
        perm: "reports.read",
      },
    ],
  },
  {
    group: "Administration",
    perm: "admin.read",
    items: [
      { to: "/admin/users", label: "Users", icon: UserCog, perm: "admin.read" },
      {
        to: "/admin/roles",
        label: "Roles",
        icon: ShieldCheck,
        perm: "admin.read",
      },
      {
        to: "/admin/approval-config",
        label: "Approval configuration",
        icon: CheckSquare,
        perm: "admin.read",
      },
      {
        to: "/admin/masters",
        label: "Plant setup",
        icon: Settings,
        perm: "admin.read",
      },
      {
        to: "/admin/audit",
        label: "Audit log",
        icon: ScrollText,
        perm: "admin.read",
      },
    ],
  },
];

export const flatNav = () =>
  NAV.flatMap((g) => g.items.map((i) => ({ ...i, group: g.group })));
