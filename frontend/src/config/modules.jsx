import { inScope } from "./appScope.js";
import { filterNavigation, moduleReadAllowed } from "./navigationPolicy.js";
import {
  LayoutDashboard,
  CircleUserRound,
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
  Calculator,
  Contact,
  TrendingUp,
  Receipt,
  Landmark,
  Truck,
  AlarmClock,
  ClipboardList,
  PackageCheck,
  MessageSquareWarning,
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
  DoorOpen,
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
  FileSpreadsheet,
  Settings,
  CalendarDays,
  RadioTower,
  Inbox,
  MessageSquareText,
  UserCheck,
  Crown,
  LayoutGrid,
  FileCheck2,
  PhoneCall,
  Mail, SlidersHorizontal, Activity, BriefcaseBusiness, ShoppingBag, Warehouse, Settings2,
  Library,
} from "lucide-react";

/** A module also owns its department dashboards (/dashboards/:id), so the rail stays on it there. */
const dash = (...ids) => (p) => ids.some((id) => p === `/dashboards/${id}` || p.startsWith(`/dashboards/${id}/`));

/**
 * The application's modules, what lives inside each, and who sees them.
 *
 * Navigation is two levels: a rail of modules on the far left, and beside it
 * only the screens of the module you are in. Six to eight links instead of
 * forty-three, and no scrolling.
 *
 * ── Visibility ─────────────────────────────────────────────────────────────
 *
 * Every item carries a `perm`, so a screen the user cannot open never appears.
 * `perm` may be one key or a list, in which case holding any one is enough —
 * the requisition screen is genuinely shared between the store and the buyer,
 * and forcing a single key would mean choosing which desk to lie to.
 *
 * Module visibility is a separate and more interesting question, and the rule
 * is set by MODULE_VISIBILITY below. It matters because the role templates
 * grant `read` generously on purpose: the store cannot plan without seeing
 * inbound purchase orders, and sales cannot promise a date without seeing
 * production. Under a read-based rule, a sales executive's rail shows Sales,
 * Store, Production and Dispatch — technically correct, and not what anyone
 * means by "sales sees the sales sidebar".
 *
 * So the default is 'act': a module appears when the user can *do* something in
 * it — any permission beyond plain `read`. Cross-desk holders (`approvals.approve`,
 * `admin.read`) still see everything, which is what makes the plant head and the
 * administrator work. The generous `read` grants are untouched and still do
 * their job, because a screen resolving a supplier name never consulted the rail.
 *
 * Set MODULE_VISIBILITY to 'read' to go back to showing anything readable.
 */

export const MODULE_VISIBILITY = "read";

/** Permissions meaning "this person works across desks", so they see every module. */
export const CROSS_DESK = ["approvals.approve", "admin.read"];

/* The Overview by role (round 65): management and administrators see all of it; everyone else
   their dashboard, the approvals they can decide, and their profile. */
const MANAGEMENT = CROSS_DESK;
const DECIDES = (allowed) => [...allowed].some((p) => p === "admin.read" || p.endsWith(".approve"));

const ALL_MODULES = [
  {
    id: "overview",
    domains: [],
    label: "Overview",
    caption: "Where the plant stands today",
    icon: LayoutDashboard,
    hue: "iris",
    home: "/",
    /* Never hidden. Everyone who can sign in has a dashboard, and a rail whose
       first entry vanishes for some roles looks broken rather than tailored. */
    always: true,
    match: (p) =>
      p === "/" ||
      p.startsWith("/national") ||
      p.startsWith("/approvals") ||
      p.startsWith("/o2c") ||
      p.startsWith("/copilot") ||
      p.startsWith("/reports") ||
      p.startsWith("/profile") ||
      p === "/dashboards" ||
      dash("command", "reports")(p),
    /* The SO control tower opens the order it lists here. */
    uses: ["/sales/orders"],
    sections: [
      {
        items: [
          { to: "/national/hub", label: "National hub", icon: Gauge, perm: ["projects.read", "sales.read", "production.read"], nationalOnly: true },
          { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
          /* The whole plant on one screen, for management; and every department's dashboard. */
          { to: "/dashboards/command", label: "Command Center", icon: Gauge, perm: ["admin.read", "approvals.approve"] },
          { to: "/dashboards", label: "All dashboards", icon: ChartNoAxesColumn, end: true, menu: MANAGEMENT },
          {
            to: "/approvals",
            label: "Approvals",
            icon: CheckSquare,
            perm: "approvals.read",
            /* On the menu of those who decide something; a request's state shows on its own document. */
            menu: DECIDES,
            badge: "approvals",
            tone: "warn",
          },
          {
            /* SO control tower (read-only): every sales order's journey from receipt to closure. */
            to: "/o2c",
            label: "SO control tower",
            icon: RadioTower,
            perm: ["sales.read", "design.read", "production.read", "costing.read", "accounts.read", "quality.read", "dispatch.read", "inventory.read", "purchase.read", "admin.read"],
            /* Management's view across every order; each desk works its own orders on its own screens
               (and an order's journey still opens from those screens). */
            menu: MANAGEMENT,
          },
          { to: "/national/trail", label: "Handovers & trail", icon: Mail, perm: ["projects.read", "projects.update", "admin.read"], nationalOnly: true },
          {
            to: "/reports",
            label: "Reports",
            icon: ChartPie,
            perm: "reports.read",
            menu: MANAGEMENT,
          },
          { to: "/copilot", label: "Copilot", icon: Sparkles, perm: "ai.read", menu: MANAGEMENT },
          { to: "/reports/employee-performance", label: "Employee performance", icon: TrendingUp, roles:["ADMIN","MANAGEMENT"] },
          { to: "/profile", label: "My profile", icon: CircleUserRound },
        ],
      },
    ],
  },
  {
    id: "projects",
    nationalOnly: true,
    domains: ["projects"],
    label: "Projects",
    caption: "Govt & private tenders, BOQs & project P&L",
    icon: BriefcaseBusiness,
    hue: "iris",
    home: "/projects",
    match: p => p.startsWith("/projects"),
    uses: ["/inventory/purchase-requisitions", "/purchase/orders", "/purchase/service-orders"],
    visibleWith: ["projects.read"],
    sections: [
      {
        label: "Tender contracts",
        items: [
          { to: "/projects", label: "Project register", icon: LayoutGrid, perm: "projects.read", end: true },
          { to: "/projects/new", label: "New tender project", icon: FileSpreadsheet, perm: ["projects.create", "projects.import"], end: true },
          { to: "/projects/new?reader=pdf", label: "Tender PDF reader", icon: FileText, perm: ["projects.create", "projects.import"] },
        ],
      },
    ],
  },
  {
    id: "equipment",
    nationalOnly: true,
    domains: ["sales", "production"],
    label: "Equipment",
    caption: "SS 304/316L Furniture & ISO Clean Room Equipment",
    icon: Sparkles,
    hue: "teal",
    home: "/equipment",
    match: p => p === "/equipment" || p.startsWith("/equipment/"),
    uses: ["/sales/orders/new", "/sales/products", "/sop"],
    visibleWith: ["projects.read", "sales.read", "production.read"],
    sections: [
      {
        label: "SS & Clean Room desk",
        items: [
          { to: "/equipment", label: "SS & Clean Room pipeline", icon: Factory, perm: ["projects.read", "sales.read", "production.read"], end: true },
          { to: "/sales/orders/new", label: "Punch equipment SO", icon: ShoppingCart, perm: "sales.create" },
          { to: "/sales/products", label: "SS & Clean Room catalogue", icon: Boxes, perm: ["sales.read", "production.read"] },
          { to: "/sop", label: "Order-to-dispatch SOP", icon: ClipboardCheck, perm: ["projects.read", "sales.read", "production.read"] },
        ],
      },
    ],
  },
  {
    id: "sop",
    nationalOnly: true,
    domains: ["production", "quality"],
    label: "SOP & Floor",
    caption: "SS fabrication, Clean Room ISO QC & DPR",
    icon: ClipboardCheck,
    hue: "emerald",
    home: "/sop",
    match: p => p === "/sop" || p.startsWith("/sop/"),
    uses: ["/sales/orders", "/design/home", "/production/boms", "/inventory/balances", "/purchase/orders", "/dispatch/desk"],
    visibleWith: ["projects.read", "production.read", "sales.read", "accounts.read", "inventory.read", "quality.read", "dispatch.read"],
    sections: [
      {
        label: "SS & Clean Room SOP",
        items: [
          { to: "/sop", label: "Order pipeline", icon: LayoutGrid, perm: ["projects.read", "production.read", "sales.read", "accounts.read", "inventory.read", "quality.read", "dispatch.read"], end: true },
          { to: "/sop/release", label: "1. Release, PI & BOM", icon: FileCheck2, perm: ["projects.read", "production.read", "sales.read", "accounts.read", "inventory.read", "quality.read", "dispatch.read"] },
          { to: "/sop/materials", label: "2. Store & 3-day SLA", icon: PackageCheck, perm: ["projects.read", "production.read", "sales.read", "accounts.read", "inventory.read", "quality.read", "dispatch.read"] },
          { to: "/sop/fabrication", label: "3. SS Fabrication & scrap", icon: Wrench, perm: ["projects.read", "production.read", "sales.read", "accounts.read", "inventory.read", "quality.read", "dispatch.read"] },
          { to: "/sop/qc-dispatch", label: "4. ISO / 4-Way QC & dispatch", icon: ShieldCheck, perm: ["projects.read", "production.read", "sales.read", "accounts.read", "inventory.read", "quality.read", "dispatch.read"] },
        ],
      },
      {
        label: "Daily supervision",
        items: [
          { to: "/sop/supervisor", label: "Supervisor DPR & PPE", icon: UserCheck, perm: ["projects.read", "production.read", "sales.read", "accounts.read", "inventory.read", "quality.read", "dispatch.read"] },
        ],
      },
    ],
  },

  {
    id: "sales",
    domains: ["sales"],
    label: "Sales",
    caption: "Enquiry through to receipt",
    icon: BriefcaseBusiness,
    hue: "cyan",
    home: "/sales/orders",
    match: (p) => p.startsWith("/sales") || dash("sales", "crm", "quotations", "orders", "customers", "service")(p),
    /* A costing request Sales raised, and the shipment of an order. */
    uses: ["/costing/requests", "/dispatch/shipments"],
    sections: [
      {
        label: "Dashboards",
        items: [{ to: "/dashboards/sales", label: "Sales dashboards", icon: ChartNoAxesColumn, perm: "sales.read" }],
      },
      {
        label: "Pipeline",
        items: [
          {to:"/sales/products",label:"Product master",icon:Boxes,perm:"sales.read"},
          {
            to: "/sales/leads",
            label: "Leads",
            icon: UserPlus,
            perm: "sales.read",
          },
          {
            /* Pre-sales: the customer's requirement worked with Design before there is an order. */
            to: "/sales/inquiries",
            label: "Design inquiry tracking",
            icon: MessageSquareText,
            perm: "sales.read",
            hidden: true,
          },
          {
            /* Documents between Sales and Design: what Design sent back to answer, and what Sales sent. */
            to: "/sales/documents",
            label: "Document exchange",
            icon: FileCheck2,
            perm: "sales.read",
          },
          {
            to: "/sales/followups/calendar",
            label: "Follow-up calendar",
            icon: CalendarDays,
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
            to: "/sales/proforma",
            label: "Proforma invoices (PI)",
            icon: Receipt,
            perm: ["sales.read", "accounts.read"],
            nationalOnly: true,
          },
          {
            to: "/sop/release",
            label: "SS / Clean Room order release",
            icon: FileCheck2,
            perm: "sales.read",
            nationalOnly: true,
          },
          {
            to: "/sales/complaints",
            label: "Complaints",
            icon: MessageSquareWarning,
            perm: "sales.read",
          },
          {
            /* Sales raises gate passes for material going out to a customer
               site. The store still releases it and somebody else approves. */
            to: "/inventory/gate-passes",
            label: "Gate passes (RGP / NRGP)",
            icon: PackageCheck,
            perm: "sales.read",
          },
          {
            /* Approved terms & conditions templates every quotation takes its terms from. */
            to: "/sales/terms-templates",
            label: "Quotation terms",
            icon: ScrollText,
            perm: ["sales.read", "admin.read"],
          },
          {
            to: "/o2c?journey=SO_RECEIVED",
            label: "Orders at the Sales stage",
            icon: Workflow,
            perm: "sales.read",
          },
          {
            /* Sales' own screen: raising, following and receiving costings never leaves Sales. */
            to: "/sales/costing-requests",
            label: "Costing requests",
            icon: Calculator,
            perm: "costing.create",
          },
        ],
      },
      {
        label: "Money",
        items: [
          /* Tax invoices are raised in Finance from dispatched shipments. Sales
             records receipts — advances against an order, or payments. */
          {
            to: "/sales/receipts",
            label: "Receipts & advances",
            icon: Landmark,
            perm: ["sales.read", "accounts.read"],
          },
          {
            /* Who to ring about money, what they owe and what they promised (round 71). */
            to: "/sales/payment-follow-ups",
            label: "Payment follow-up",
            icon: PhoneCall,
            /* For people who work in Sales, and Accounts — not every desk that can read an order. */
            perm: ["sales.update", "sales.create", "sales.approve", "accounts.read"],
          },
        ],
      },
      {
        label: "Master data",
        items: [
          {
            to: "/sales/customers",
            label: "Customers",
            icon: Users,
            perm: "sales.read",
          },
        ],
      },
    ],
  },

  {
    id: "hr",
    domains: ["hr"],
    label: "HR",
    caption: "People of every plant",
    icon: Contact,
    hue: "iris",
    home: "/hr",
    match: (p) => p.startsWith("/hr") || dash("hr")(p),
    /* Opens the HR workspace — its own shell. */
    visibleWith: ["hr.read"],
    sections: [{ label: "People", items: [{ to: "/hr", label: "HR workspace", icon: Contact, perm: "hr.read" }, { to: "/dashboards/hr", label: "HR dashboard", icon: ChartNoAxesColumn, perm: "hr.read" }] }],
  },

  {
    /* The design department: drawings, BOMs and the order's costing and pricing (the design engineer
       makes the design and BOM and finalises the actual cost). Id kept as "costing" so plant module
       settings and bookmarks still point here. */
    id: "costing",
    domains: ["design", "costing"],
    label: "Design",
    caption: "Design, BOM, drawings and the order's cost",
    icon: PencilRuler,
    hue: "iris",
    /* The Design workspace: the department's modules and what waits on each (round 64). */
    home: "/design/home",
    match: (p) => p.startsWith("/costing") || p.startsWith("/design") || dash("engineering")(p),
    /* Sales hold costing.create to raise requests; the rail entry is for the design desk. */
    visibleWith: ["design.read","design.create", "design.update", "design.approve", "costing.update", "costing.approve"],
    /* A design job opens its work order and its order. */
    uses: ["/workflow/orders", "/workflow/work-orders", "/production/work-orders", "/o2c/orders", "/sop/release"],
    /* Round 124: grouped by the job, each with a one-line `hint` the sidebar shows under the name, so
       a new engineer can tell the screens apart without opening each one. Labels and addresses are
       unchanged. Order packages (also Production › Engineering) is listed here for the people in
       Design, so they reach each order line's BOM + drawing + WO folder from their own menu. */
    sections: [
      {
        label: "Start here",
        items: [
          /* Each Design module with what waits on it, for the engineer and the Design Head. */
          { to: "/design/home", label: "Design home", hint: "Today's work and what needs you", icon: LayoutGrid, perm: "design.read" },
        ],
      },
      {
        label: "Order work",
        items: [
          { to: "/design/workspace", label: "Design work desk", hint: "Sales orders step by step: review, BOM, drawings, cost, hand over", icon: MessageSquareText, perm: "design.read" },
          { to: "/production/boms", label: "Bills of material (BOM)", hint: "Create & revise SS / Clean Room / MS BOMs", icon: Layers, perm: ["design.read", "production.read"], nationalOnly: true },
          { to: "/sop/release", label: "GA drawing & BOM sign-off", hint: "Release signed SS & Clean Room specs to Store", icon: FileCheck2, perm: "design.read", nationalOnly: true },
          /* Listed here for the people in Design (design.read). Who may open the page is unchanged: the
             address keeps Production's rule (production.read or design.read), and Sales, who see this
             module for costing, keep the Design menu they had (Costing first, not this page). */
          { to: "/engineering/packages", label: "Order packages", hint: "Each order line's BOM, drawings and work order in one folder", icon: Boxes, perm: "design.read" },
          /* Documents from Sales to answer (Accepted / Not accepted / On hold), and what Design sent. */
          { to: "/design/documents", label: "Document exchange", hint: "Documents from Sales to accept, reject or hold", icon: FileCheck2, perm: "design.read" },
        ],
      },
      {
        label: "Products and cost",
        items: [
          { to: "/design/library", label: "Design Product Library", hint: "Specifications, photos, GTP, drawings, BOM revisions", icon: Library, perm: "design.read" },
          { to: "/costing/workspace", label: "Costing", hint: "Costing requests, inquiry estimates, work order actuals", icon: Calculator, perm: "costing.read" },
        ],
      },
      {
        label: "Reports",
        items: [
          { to: "/dashboards/engineering", label: "Design dashboard", hint: "Charts of workload, approvals and handovers", icon: ChartNoAxesColumn, perm: ["design.read", "costing.read", "production.read"] },
        ],
      },
    ],
  },

  {
    id: "purchase",
    domains: ["purchase"],
    label: "Purchase",
    caption: "Requisition through to bill",
    icon: ShoppingBag,
    hue: "amber",
    home: "/purchase/desk",
    match: (p) => p.startsWith("/purchase") || dash("purchase", "vendors")(p),
    /* Purchase works the requisitions and RFQs raised on work orders, and reads the store's GRNs. */
    uses: ["/workflow/requisitions", "/workflow/rfqs", "/inventory/grns", "/sop/materials"],
    sections: [
      {
        label: "Buying",
        items: [
          {to:"/purchase/desk",label:"Purchase work desk",icon:LayoutGrid,perm:"purchase.read"},
          { to: "/dashboards/purchase", label: "Purchase dashboards", icon: ChartNoAxesColumn, perm: "purchase.read" },
          {
            to: "/purchase/requests",
            label: "Purchase requisitions",
            icon: ClipboardList,
            perm: "purchase.read",
          },
          {
            to: "/sop/materials",
            label: "3-Day Purchase SLA tracker",
            icon: AlarmClock,
            perm: "purchase.read",
            nationalOnly: true,
          },
          {
            to: "/purchase/rfqs",
            label: "RFQ & supplier quotations",
            icon: Scale,
            perm: "purchase.read",
          },
          {
            /* A supplier comparison sheet from Excel → Item Master items, suppliers, the award and the PO. */
            to: "/purchase/comparisons",
            label: "Comparison sheets",
            icon: FileSpreadsheet,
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
            to: "/purchase/reorder",
            label: "Reorder suggestions",
            icon: RefreshCw,
            perm: "purchase.read",
          },
          {
            to: "/purchase/wo-costing",
            label: "Work order material rates",
            icon: Calculator,
            perm: "purchase.update",
          },
        ],
      },
      {
        label: "Receiving",
        items: [
          /* Goods receipts moved to Store (round 66): the store creates and posts them. Purchase
             still opens a GRN from its PO, supplier or bill (this module `uses` /inventory/grns). */
          {
            to: "/purchase/bills",
            label: "Vendor bills",
            icon: FileStack,
            perm: ["purchase.read", "accounts.read"],
          },
        ],
      },
      {
        label: "Master data",
        items: [
          {
            to: "/purchase/suppliers",
            label: "Suppliers",
            icon: Truck,
            perm: "purchase.read",
          },
        ],
      },
    ],
  },

  {
    id: "store",
    domains: ["inventory"],
    label: "Store",
    caption: "Stock, movements and the ledger",
    icon: Warehouse,
    hue: "amber",
    home: "/inventory/balances",
    match: (p) => p.startsWith("/inventory") || dash("inventory")(p),
    /* The store's own material check and issue for a work order, and requisitions. */
    uses: [(p) => /^\/workflow\/work-orders\/[^/]+\/material(\/|$)/.test(p), "/workflow/requisitions", "/sop/materials", "/sop/fabrication"],
    sections: [
      {
        label: "Stock",
        items: [
          { to: "/dashboards/inventory", label: "Stores dashboard", icon: ChartNoAxesColumn, perm: "inventory.read" },
          {
            to: "/inventory/balances",
            label: "Stock on hand",
            icon: Boxes,
            perm: "inventory.read",
          },
          {
            to: "/inventory/low-stock",
            label: "Low stock",
            icon: TriangleAlert,
            perm: "inventory.read",
            badge: "lowStock",
            tone: "risk",
          },
          {
            to: "/inventory/movements",
            label: "Movements",
            icon: ArrowLeftRight,
            perm: "inventory.read",
          },
          {
            to: "/inventory/issues",
            label: "Material issues (WO)",
            icon: PackageCheck,
            perm: "inventory.read",
          },
          {
            to: "/sop/materials",
            label: "SS / Clean Room material check",
            icon: ClipboardCheck,
            perm: "inventory.read",
            nationalOnly: true,
          },
          {
            to: "/inventory/purchase-requisitions",
            label: "Purchase requisitions",
            icon: ClipboardList,
            perm: "inventory.read",
          },
          {
            to: "/inventory/shortages",
            label: "WO shortages",
            icon: TriangleAlert,
            perm: ["inventory.read", "purchase.read", "production.read"],
          },
          {
            to: "/inventory/finished-goods",
            label: "Finished goods",
            icon: ShieldCheck,
            perm: "inventory.read",
          },
          {
            to: "/inventory/stock-import",
            label: "Import / export",
            icon: FileSpreadsheet,
            perm: "inventory.read",
          },
        ],
      },
      {
        /* Issues the BOM path does not cover. Grouped apart from stock figures
           because these are things you do, not things you look at. */
        label: "Gate, receipts and issues",
        items: [
          {
            to: "/inventory/gate-entries",
            label: "Gate entries (inward)",
            icon: Truck,
            perm: "inventory.read",
          },
          {
            /* The store's: GRN from the gate entry, count, post to stock (round 66). Purchase,
               Accounts and Quality open a GRN from their own screens. */
            to: "/inventory/grns",
            label: "Goods receipts (GRN)",
            icon: PackageCheck,
            perm: ["inventory.read", "purchase.read", "accounts.read", "quality.read"],
            menu: ["inventory.read", ...MANAGEMENT],
          },
          {
            to: "/inventory/mro-issues",
            label: "MRO issues",
            icon: Wrench,
            perm: "inventory.read",
          },
          {
            to: "/inventory/gate-passes",
            label: "Gate passes (RGP/NRGP)",
            icon: DoorOpen,
            perm: "inventory.read",
          },
          {
            /* Returnable passes past their date: reminders, escalations, settings. */
            to: "/inventory/overdue-returns",
            label: "Overdue returns",
            icon: AlarmClock,
            perm: "inventory.read",
          },
        ],
      },
      {
        label: "Records",
        items: [
          {
            to: "/inventory/ledger",
            label: "Stock ledger",
            icon: ScrollText,
            perm: "inventory.read",
          },
          {
            to: "/masters/products",
            label: "Product Master",
            icon: Boxes,
            perm: "inventory.read",
          },
          {
            to: "/inventory/items",
            label: "Item master",
            icon: Package,
            perm: "inventory.read",
          },
          {
            to: "/inventory/material-groups",
            label: "Material groups",
            icon: Layers,
            perm: "inventory.read",
          },
        ],
      },
    ],
  },

  {
    id: "production",
    domains: ["production", "design"],
    label: "Production",
    caption: "What the floor is making",
    icon: Factory,
    hue: "teal",
    home: "/production/work-orders",
    /* Design is its own module (Design desk); Production starts where Design hands an order over. */
    visibleWith: [
      "production.create",
      "production.update",
      "production.post",
      "production.approve",
    ],
    /* Order packages (/engineering/packages…) are listed in Design's menu too since round 124; they
       still open in Production when the page is reached from outside both (a typed address, a link
       from mail), as before, for anyone who can see Production. A link inside Design stays in Design. */
    match: (p) => p.startsWith("/production") || p.startsWith("/engineering/packages") || dash("production", "ppc", "projects")(p),
    /* The full work order page and its drawings. */
    uses: ["/workflow/orders", "/workflow/work-orders", "/design/packages", "/sop/fabrication", "/sop/supervisor"],
    sections: [
      {
        label: "Shop floor",
        items: [
          { to: "/dashboards/production", label: "Production overview", icon: ChartNoAxesColumn, perm: "production.read" },
          {
            /* One entry, three views (?view=list|board|incoming): the floor queue by shop floor, the
               same work orders as a board by stage, and what has not reached the floor yet — orders
               handed over waiting to be received and planned (O2C-309 / 401), and above them the
               work orders still with Design. Three separate screens made a work order look missing
               whenever it was in a stage the open screen did not cover. */
            to: "/production/work-orders",
            label: "Daily work desk",
            icon: Factory,
            perm: "production.read",
            badge: "workOrders",
          },
          {
            to: "/sop/fabrication",
            label: "SS & Clean Room fabrication",
            icon: Wrench,
            perm: "production.read",
            nationalOnly: true,
          },
          {
            /* HT / LT panel orders (round 114): every order with panel lines — its BOMs, work orders and
               progress, a panel at a time (/o2c/orders/:id/panels). */
            to: "/production/panel-orders",
            label: "Panel orders",
            icon: LayoutGrid,
            perm: ["production.read", "design.read", "sales.read"],
            nemrOnly: true,
          },
          {
            to: "/production/entries",
            label: "Production records",
            icon: Gauge,
            perm: "production.read",
          },
          {
            to: "/production/mrp",
            label: "Material planning",
            icon: CalendarRange,
            perm: "production.read",
          },
          {
            to: "/costing/analysis",
            label: "Cost analysis",
            icon: CalendarRange,
            perm: "costing.read",
          },
        ],
      },
      {
        label: "Engineering",
        items: [
          {
            to: "/engineering/packages",
            label: "Order packages",
            icon: Boxes,
            perm: ["production.read", "design.read"],
          },
          {
            to: "/production/boms",
            label: "Bills of material",
            icon: Layers,
            perm: "production.read",
          },
          {
            to: "/production/boms/products",
            label: "BOM status by product",
            icon: Layers,
            perm: "production.read",
          },
          {
            to: "/production/where-used",
            label: "BOM where used",
            icon: Layers,
            perm: "production.read",
          },
        ],
      },
    ],
  },

  {
    id: "quality",
    domains: ["quality"],
    label: "Quality",
    caption: "Inspection and non-conformance",
    icon: ShieldCheck,
    hue: "rose",
    home: "/quality/inspections",
    match: (p) => p.startsWith("/quality") || dash("quality")(p),
    /* The rework desk opens the work order being reworked. */
    uses: ["/workflow/orders", "/workflow/work-orders", "/inventory/grns", "/sop/qc-dispatch"],
    sections: [
      {
        items: [
          { to: "/dashboards/quality", label: "Quality dashboard", icon: ChartNoAxesColumn, perm: "quality.read" },
          {
            to: "/sop/qc-dispatch",
            label: "ISO Clean Room & 4-Way QC",
            icon: ShieldCheck,
            perm: "quality.read",
            nationalOnly: true,
          },
          {
            to: "/quality/queue",
            label: "Awaiting inspection",
            icon: ClipboardCheck,
            perm: "quality.read",
          },
          {
            to: "/quality/inspections",
            label: "Inspections",
            icon: ShieldCheck,
            perm: "quality.read",
          },
          {
            to: "/quality/ncrs",
            label: "NCRs",
            icon: FileWarning,
            perm: "quality.read",
          },
          {
            to: "/quality/rework",
            label: "Stage inspection & rework",
            icon: RefreshCw,
            perm: ["quality.read", "production.read"],
          },
        ],
      },
    ],
  },

  {
    id: "upkeep",
    domains: ["maintenance"],
    label: "Maintenance",
    caption: "Machines and breakdowns",
    icon: Wrench,
    hue: "rose",
    home: "/maintenance/tickets",
    visibleWith: [
      "maintenance.create",
      "maintenance.update",
      "dispatch.create",
      "dispatch.update",
    ],
    match: (p) => p.startsWith("/maintenance") || dash("maintenance", "assets")(p),
    sections: [
      {
        label: "Maintenance",
        items: [
          { to: "/dashboards/maintenance", label: "Maintenance dashboards", icon: ChartNoAxesColumn, perm: "maintenance.read" },
          {
            to: "/maintenance/machines",
            label: "Machines",
            icon: Cog,
            perm: ["maintenance.read", "production.read"],
          },
          {
            to: "/maintenance/tickets",
            label: "Breakdowns",
            icon: Wrench,
            perm: "maintenance.read",
          },
        ],
      },
    ],
  },
  {
    id: "dispatch", domains: ["dispatch"], label: "Dispatch", caption: "Ready goods and shipments", icon: Truck, hue: "teal", home: "/dispatch/desk",
    match: (p) => p.startsWith("/dispatch") || dash("dispatch")(p),
    uses: ["/sop/qc-dispatch"],
    sections: [
      {
        label: "Dispatch",
        items: [
          { to: "/dashboards/dispatch", label: "Dispatch dashboard", icon: ChartNoAxesColumn, perm: "dispatch.read" },
          {
            to: "/sop/qc-dispatch",
            label: "Packing, PI gate & QC release",
            icon: PackageCheck,
            perm: "dispatch.read",
            nationalOnly: true,
          },
          {
            to: "/dispatch/desk",
            label: "Dispatch desk",
            icon: Truck,
            perm: ["dispatch.read", "sales.read"],
          },
          {
            to: "/dispatch/shipments",
            label: "Shipment register",
            icon: Send,
            perm: "dispatch.read",
          },
        ],
      },
    ],
  },

  {
    id: "gate", domains: ["gate"], label: "Gate", caption: "Security and material movement", icon: DoorOpen, hue: "teal", home: "/gate",
    match: p=>p==="/gate"||p.startsWith("/gate/"),
    sections:[{label:"Security desk",items:[{to:"/gate",label:"Gate workspace",icon:DoorOpen,perm:"gate.read"}]}],
  },
  {
    id: "finance",
    domains: ["accounts"],
    label: "Finance",
    caption: "Double-entry books",
    icon: Landmark,
    hue: "emerald",
    home: "/accounts/reports",
    match: (p) => p.startsWith("/accounts") || dash("finance", "expenses")(p),
    /* A receipt opened from an invoice or the receipts list, and the work order behind a profitability line. */
    uses: ["/sales/receipts", "/sales/proforma", "/production/work-orders", "/inventory/grns"],
    sections: [
      {
        items: [
          { to: "/dashboards/finance", label: "Finance dashboards", icon: ChartNoAxesColumn, perm: "accounts.read" },
          { to: "/purchase/bills", label: "Vendor bills", icon: FileStack, perm: "accounts.read" },
          { to: "/accounts/profitability", label: "Profit by sales order", icon: TrendingUp, perm: "profit.read" },
          {
            to: "/accounts/reports",
            label: "Financial reports",
            icon: ChartNoAxesColumn,
            perm: "accounts.read",
          },
          {
            to: "/sales/proforma",
            label: "Proforma invoices (PI)",
            icon: Receipt,
            perm: ["accounts.read", "sales.read"],
            nationalOnly: true,
          },
          {
            to: "/accounts/sales-invoices",
            label: "Sales invoices",
            icon: FileText,
            /* Sales may open an invoice from its order (read-only); raising needs accounts.post. */
            perm: ["accounts.read", "sales.read"],
          },
          {
            to: "/accounts/receipts",
            label: "Receipts",
            icon: Receipt,
            perm: "accounts.read",
          },
          {
            /* Challans for gate passes, invoices, orders or by hand (no stock movement). */
            to: "/accounts/delivery-challans",
            label: "Delivery challans",
            icon: Truck,
            perm: ["accounts.read", "dispatch.read", "inventory.read", "sales.read"],
          },
          {
            to: "/accounts/overdue-returns",
            label: "Overdue returns (RGP)",
            icon: AlarmClock,
            perm: "accounts.read",
          },
          {
            to: "/accounts/receivables",
            label: "Receivables follow-up",
            icon: Wallet,
            perm: ["accounts.read", "sales.read"],
          },
          {
            to: "/accounts/po-amendments",
            label: "PO amendments",
            icon: FileText,
            perm: ["accounts.read", "purchase.read"],
          },
          {
            to: "/accounts/journals",
            label: "Journal entries",
            icon: BookOpen,
            perm: "accounts.read",
          },
          {
            to: "/accounts/party-ledger",
            label: "Party ledger",
            icon: BookOpen,
            perm: "accounts.read",
          },
          {
            to: "/accounts/chart",
            label: "Chart of accounts",
            icon: ListTree,
            perm: "accounts.read",
          },
          {
            to: "/accounts/expenses",
            label: "Expenses",
            icon: Wallet,
            perm: "accounts.read",
          },
        ],
      },
    ],
  },

  {
    id: "financePortal",
    domains: ["finance"],
    label: "Finance Portal",
    caption: "Bank guarantees, vault & compliance",
    icon: ShieldCheck,
    hue: "iris",
    home: "/finance-portal",
    match: (p) => p.startsWith("/finance-portal"),
    sections: [
      {
        label: "Treasury & Vault",
        items: [
          {
            to: "/finance-portal",
            label: "Exposure overview",
            icon: LayoutDashboard,
            perm: "finance.read",
            end: true,
          },
          {
            to: "/finance-portal/vault",
            label: "Document vault & folders",
            icon: FileStack,
            perm: "finance.read",
          },
          {
            to: "/finance-portal/obligations",
            label: "Bank guarantees (ABG / PBG)",
            icon: Landmark,
            perm: "finance.read",
          },
        ],
      },
      {
        label: "Compliance & Governance",
        items: [
          {
            to: "/finance-portal/calendar",
            label: "Expiry calendar & timeline",
            icon: CalendarDays,
            perm: "finance.read",
          },
          {
            to: "/finance-portal/governance",
            label: "Reminders, audit & recovery",
            icon: AlarmClock,
            perm: "finance.read",
          },
        ],
      },
    ],
  },

  {
    id: "admin",
    domains: ["admin"],
    label: "Setup",
    caption: "People, permissions and policy",
    icon: Settings2,
    hue: "iris",
    home: "/admin/access",
    match: (p) => p.startsWith("/admin"),
    sections: [
      {
        label: "People",
        items: [
          {
            to: "/admin/users",
            label: "Employee accounts",
            icon: UserCog,
            perm: "admin.read",
          },
          {
            to: "/admin/roles",
            label: "Roles",
            icon: KeyRound,
            perm: "admin.read",
          },
          {
            to: "/admin/access",
            label: "Assign employee access",
            icon: ShieldCheck,
            perm: "admin.read",
          },
        ],
      },
      {
        label: "Plant",
        items: [
          {
            to: "/admin/approval-config",
            label: "Approval configuration",
            icon: Workflow,
            perm: "admin.read",
          },
          {
            to: "/admin/o2c-policy",
            label: "Order workflow policy",
            icon: Route,
            perm: "admin.read",
          },
          {
            to: "/admin/masters",
            label: "Plant setup",
            icon: Building2,
            perm: "admin.read",
          },
          {
            to: "/admin/plant-documents",
            label: "Plant documents",
            icon: Factory,
            perm: "admin.read",
          },
          {
            to: "/admin/company-documents",
            label: "Company documents",
            icon: FileStack,
            perm: "admin.read",
          },
          {
            to: "/admin/mail",
            label: "Mail",
            icon: Mail,
            perm: "admin.read",
          },
          {
            to: "/admin/performance",
            label: "System diagnostics",
            icon: Activity,
            perm: "admin.read",
          },
          {
            to: "/admin/visibility",
            label: "Advanced record visibility",
            icon: ShieldCheck,
            perm: "admin.read",
          },
          {
            to: "/admin/access-control",
            label: "Divisions & isolation",
            icon: Layers,
            perm: "admin.read",
          },
          {
            to: "/admin/terms-templates",
            label: "Terms & conditions",
            icon: ScrollText,
            perm: "admin.read",
          },
          {
            to: "/admin/audit",
            label: "Audit log",
            icon: History,
            perm: "admin.read",
          },
        ],
      },
    ],
  },
];

/*
 * What this build ships. The full ERP keeps every module; a scoped build (the Android
 * Sales app) keeps only its own, so the bundle, the navigation and the module switcher
 * all agree rather than hiding modules behind a menu that still ships them.
 */
export const MODULES = ALL_MODULES.filter((m) => inScope(m.label));

/* -------------------------------------------------------------------------- *
 * Filtering
 * -------------------------------------------------------------------------- */

/** True when the user holds any of an item's permissions. No `perm` means open. */
export const maySee = (item, allowed) => {
  if (!item.perm) return true;
  if (!allowed) return true;
  return [].concat(item.perm).some((p) => allowed.has(p));
};

/**
 * Whether a module belongs on this user's rail.
 *
 * Under 'act', the test is whether they hold a permission in one of the module's
 * declared `domains` beyond `read` — or one of `visibleWith`, for the entries
 * that span desks and belong to no single domain.
 */
export function moduleVisible(module, allowed) {
 return moduleReadAllowed(module, allowed || new Set());
}
/** Same filtering for the rail, sidebar, and palette. */
export function visibleModules(permissions, _mode = MODULE_VISIBILITY, roles = []) {
 return filterNavigation(MODULES, permissions, roles);
}

/** Flat list of every navigable screen, for the command palette. */
/* `hidden` items keep an address's permission rule and its links working without a menu entry. */
export const flatNav = (modules = MODULES) =>
  modules.flatMap((m) =>
    m.sections.flatMap((s) =>
      s.items.filter((i) => !i.hidden).map((i) => ({ ...i, module: m.label, moduleId: m.id })),
    ),
  );

/**
 * True when a module offers this page: one of its own screens (or a page under one — a BOM
 * opened from Bills of material), or a page it works with that lives at another address (its
 * `uses` list: the store's material check under /workflow, Production's work order page).
 */
export function offers(module, pathname) {
  const p = String(pathname || "/").split("?")[0].replace(/\/+$/, "") || "/";
  const under = (to) => {
    const t = String(to).split("?")[0].replace(/\/+$/, "") || "/";
    return t === "/" ? p === "/" : p === t || p.startsWith(`${t}/`);
  };
  return (module?.sections || []).some((s) => s.items.some((i) => (i.end ? p === String(i.to).split("?")[0] : under(i.to)))) ||
    (module?.uses || []).some((u) => (typeof u === "function" ? u(p) : under(u)));
}

/**
 * The module a page is shown in. The module follows the person, not the address:
 *   1. the module they chose — the rail, a sidebar link, the command palette, a dashboard card;
 *   2. else the module they are in, when it offers the page — so Production › Cost analysis
 *      stays in Production, and a BOM opened from Design stays in Design;
 *   3. else the module that owns the address (another desk's record: a sales order opened
 *      from a purchase order opens in Sales).
 * Presentation only: who may see what is decided by the server and RequirePermission.
 */
export function pickModule(pathname, { chosen, current, visible } = {}) {
  const list = visible || MODULES;
  const find = (id) => (id ? list.find((m) => m.id === id) : null);
  const picked = find(chosen);
  if (picked && (offers(picked, pathname) || picked.match(pathname))) return picked;
  const here = find(current);
  if (here && (offers(here, pathname) || here.match(pathname))) return here;
  return moduleFor(pathname, visible);
}

/** Which module owns a URL. Falls back to Overview so the rail is never blank. */
export const moduleFor = (pathname, visible) =>
  /* A page two modules share (design packages: Design and Production) belongs to the first one
     this user can see — so a planner who only reads drawings stays in Production. A page a visible
     module works with at another address (its `uses`) opens there: a buyer following a link to
     /workflow/requisitions/… lands in Purchase, not behind "not part of your access". */
  (visible && (visible.find((m) => m.match(pathname)) || visible.find((m) => offers(m, pathname)))) ||
  MODULES.find((m) => m.match(pathname)) || MODULES[0];

/**
 * Rail marker and header tint per module.
 *
 * Written as complete class strings rather than assembled from fragments,
 * because Tailwind scans source text for class names — `bg-${hue}-500` compiles
 * to nothing and the colour silently disappears.
 */
export const HUE = {
  iris: {
    dot: "bg-iris-400",
    text: "text-iris-700",
    soft: "bg-iris-50",
    ring: "shadow-[inset_2px_0_0_var(--color-iris-400)]",
    from: "from-iris-400/34",
  },
  teal: {
    dot: "bg-teal-500",
    text: "text-teal-700",
    soft: "bg-teal-50",
    ring: "shadow-[inset_2px_0_0_var(--color-teal-500)]",
    from: "from-teal-400/34",
  },
  amber: {
    dot: "bg-amber-500",
    text: "text-amber-700",
    soft: "bg-amber-50",
    ring: "shadow-[inset_2px_0_0_var(--color-amber-500)]",
    from: "from-amber-400/34",
  },
  rose: {
    dot: "bg-rose-500",
    text: "text-rose-700",
    soft: "bg-rose-50",
    ring: "shadow-[inset_2px_0_0_var(--color-rose-500)]",
    from: "from-rose-400/34",
  },
  cyan: {
    dot: "bg-cyan-500",
    text: "text-cyan-700",
    soft: "bg-cyan-50",
    ring: "shadow-[inset_2px_0_0_var(--color-cyan-500)]",
    from: "from-cyan-400/34",
  },
  emerald: {
    dot: "bg-emer-500",
    text: "text-emer-700",
    soft: "bg-emer-50",
    ring: "shadow-[inset_2px_0_0_var(--color-emer-500)]",
    from: "from-emer-400/34",
  },
};

export default MODULES;

