import { lazy, Suspense, Component, useEffect, useState } from "react";
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  useLocation,
} from "react-router-dom";
import { AnimatePresence } from "framer-motion";
import { AuthProvider, useAuth } from "./context/AuthContext.jsx";
import { ToastProvider, Skeleton } from "./components/ui.jsx";
/* The shell is now two-level: a module rail plus that module's own sidebar.
   AppShell listed all forty-three links in one scrolling column, which worked as
   an index and failed as a workspace. It is left in place unreferenced so a
   revert is one import away. */
import ModuleShell from "./components/ModuleShell.jsx";
import RequirePermission from "./auth/RequirePermission.jsx";
import "./styles/sales.css";
/* Authenticated downloads app-wide: links and window.open to /api/… are fetched
   with the signed-in token instead of navigating (which cannot carry it). */
import "./lib/secureDownloads.js";

import Login from "./pages/Login.jsx";
import Dashboard from "./pages/Dashboard.jsx";
import Approvals from "./pages/Approvals.jsx";
import ResourcePage from "./pages/ResourcePage.jsx";
import PurchaseOrderDetail from "./pages/PurchaseOrderDetail.jsx";
import GrnDetail from "./pages/GrnDetail.jsx";
import WorkOrderDetail from "./pages/WorkOrderDetail.jsx";
import BomDetail from "./pages/BomDetail.jsx";
import DesignPackageDetail from "./pages/DesignPackageDetail.jsx";
import {
  StockLedger,
  StockBalances,
  LowStock,
  ReorderSuggestions,
  MrpPlanner,
} from "./pages/StockScreens.jsx";
import { Journals, FinancialReports } from "./pages/FinanceScreens.jsx";
import Reports from "./pages/Reports.jsx";
import Copilot from "./pages/Copilot.jsx";
const MyProfile = lazy(() => import("./pages/MyProfile.jsx"));
import Notifications from "./pages/Notifications.jsx";
import PlantSetup from "./pages/PlantSetup.jsx";
import AccessControl from "./pages/admin/AccessControl.jsx";
import DesignPackages from "./pages/DesignPackages.jsx";
import NotFound from "./pages/NotFound.jsx";
import MyDetailsPage, { FirstSignIn } from "./pages/MyDetails.jsx";
import { api } from "./api/client.js";

/* -----------------------------------------------------------------------------
   Sales v2.

   Lazy-loaded because together these are the heaviest module in the app and a
   finance or maintenance user never opens them.

   Note what is NOT here any more: the old flat SalesOrderDetail import, and the
   ResourcePage fallbacks for leads, quotations, orders and proformas. All four
   of those now have real screens. That matters beyond cosmetics — the v2 API
   owns /api/sales/* on the backend now, so a generic ResourcePage pointed at
   those paths would be talking to an API whose response envelope it does not
   understand.
   -------------------------------------------------------------------------- */
const SalesDashboard = lazy(() => import("./pages/sales/SalesDashboard.jsx"));
const LeadList = lazy(() => import("./pages/sales/LeadList.jsx"));
const Lead360 = lazy(() => import("./pages/sales/Lead360.jsx"));
const QuotationList = lazy(() => import("./pages/sales/QuotationList.jsx"));
const QuotationDetail = lazy(() => import("./pages/sales/QuotationDetail.jsx"));
const QuotationForm = lazy(() => import("./pages/sales/QuotationForm.jsx"));
const LeadForm = lazy(() => import("./pages/sales/LeadForm.jsx"));
const FollowUpList = lazy(() => import("./pages/sales/FollowUpList.jsx"));
const ProformaForm = lazy(() => import("./pages/sales/ProformaForm.jsx"));
const OrderForm = lazy(() => import("./pages/sales/OrderForm.jsx"));
const HandoffDetail = lazy(() => import("./pages/sales/HandoffDetail.jsx"));
const ProformaList = lazy(() => import("./pages/sales/ProformaList.jsx"));
const ProformaDetail = lazy(() => import("./pages/sales/ProformaDetail.jsx"));
const SalesOrderList = lazy(() => import("./pages/sales/SalesOrderList.jsx"));
const SalesOrderDetail = lazy(
  () => import("./pages/sales/SalesOrderDetail.jsx"),
);
const HandoffBoard = lazy(() => import("./pages/sales/HandoffBoard.jsx"));
/* Tax invoices against sales orders — a real screen; the generic resource
   table pointed at an /api/sales/invoices route that never existed. */
const SalesInvoices = lazy(() => import("./pages/finance/SalesInvoices.jsx"));
const CustomerDecision = lazy(
  () => import("./pages/portal/CustomerDecision.jsx"),
);

/* -----------------------------------------------------------------------------
   Plant workflow — order → production → store → purchase.

   Lazy for the same reason as sales: the comparison sheet in particular pulls
   in a wide table nobody in finance or maintenance will ever open. These screens
   talk to /api/workflow, which is the only place the cross-department chain
   lives; the existing production, inventory and purchase screens are unchanged
   and still own posting stock and money.
   -------------------------------------------------------------------------- */
const WorkflowBoard = lazy(() => import("./pages/workflow/WorkflowBoard.jsx"));
const WorkOrderEngineering = lazy(
  () => import("./pages/workflow/WorkOrderEngineering.jsx"),
);
const QualityQueue = lazy(() => import("./pages/quality/QualityQueue.jsx"));
const InspectionDetail = lazy(
  () => import("./pages/quality/InspectionDetail.jsx"),
);
const PlantFlow = lazy(() => import("./pages/production/PlantFlow.jsx"));
const BomRevisions = lazy(() => import("./pages/production/BomRevisions.jsx"));
const CostSheet = lazy(() => import("./pages/production/CostSheet.jsx"));
const ProductMaster = lazy(() => import("./pages/masters/ProductMaster.jsx"));
const CostingRequests = lazy(() => import("./pages/costing/CostingRequests.jsx"));
const WoCosting = lazy(() => import("./pages/costing/WoCosting.jsx"));
const WoCostingDetail = lazy(() => import("./pages/costing/WoCosting.jsx").then((m) => ({ default: m.WoCostingDetail })));
const CostingRequestDetail = lazy(() => import("./pages/costing/CostingRequestDetail.jsx"));
const BomEditor = lazy(() => import("./pages/production/BomEditor.jsx"));
const Profitability = lazy(() => import("./pages/accounts/Profitability.jsx"));
/* HR workspace — its own shell, outside the ERP modules. */
const HrShell = lazy(() => import("./pages/hr/HrShell.jsx"));
const HrDashboard = lazy(() => import("./pages/hr/HrShell.jsx").then((m) => ({ default: m.HrDashboard })));
const HrEmployees = lazy(() => import("./pages/hr/HrPeople.jsx").then((m) => ({ default: m.HrEmployees })));
const HrEmployee = lazy(() => import("./pages/hr/HrPeople.jsx").then((m) => ({ default: m.HrEmployee })));
const HrAttendance = lazy(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrAttendance })));
const HrLeave = lazy(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrLeave })));
const HrHolidays = lazy(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrHolidays })));
const HrSettings = lazy(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrSettings })));
const HrMe = lazy(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrMe })));
const HrAccess = lazy(() => import("./pages/hr/HrAccess.jsx"));
const HrJoining = lazy(() => import("./pages/hr/HrJoining.jsx"));
const RecordVisibility = lazy(() => import("./pages/admin/RecordVisibility.jsx"));
const DivisionAccess = lazy(() => import("./pages/admin/DivisionAccess.jsx"));
const ReceiptForm = lazy(() => import("./pages/finance/ReceiptForm.jsx"));
const CostAnalysis = lazy(() => import("./pages/costing/CostAnalysis.jsx"));
const GateShell = lazy(() => import("./pages/gate/Gate.jsx").then((m) => ({ default: m.GateShell })));
const GateToday = lazy(() => import("./pages/gate/Gate.jsx").then((m) => ({ default: m.GateToday })));
const GateInward = lazy(() => import("./pages/gate/Gate.jsx").then((m) => ({ default: m.GateInward })));
const GateOutward = lazy(() => import("./pages/gate/Gate.jsx").then((m) => ({ default: m.GateOutward })));
const ProductDetail = lazy(() => import("./pages/masters/ProductDetail.jsx"));
const FinishedGoodsRelease = lazy(
  () => import("./pages/store/FinishedGoodsRelease.jsx"),
);
const StoreRequisitionDetail = lazy(() => import("./pages/store/StoreRequisitionDetail.jsx"));
const WoCostingView = lazy(() => import("./pages/production/WoCostingView.jsx"));
const DispatchDesk = lazy(() => import("./pages/dispatch/DispatchDesk.jsx"));
const ShipmentDetail = lazy(() => import("./pages/dispatch/ShipmentDetail.jsx"));
const Shortages = lazy(() => import("./pages/store/Shortages.jsx"));
const StoreMaterialQueue = lazy(
  () => import("./pages/store/StoreMaterialQueue.jsx"),
);
const StockImportExport = lazy(
  () => import("./pages/store/StockImportExport.jsx"),
);
const StoreMaterialCheck = lazy(
  () => import("./pages/workflow/StoreMaterialCheck.jsx"),
);
const RequisitionList = lazy(
  () => import("./pages/workflow/RequisitionList.jsx"),
);
const RequisitionDetail = lazy(
  () => import("./pages/workflow/RequisitionDetail.jsx"),
);
const RfqList = lazy(() => import("./pages/workflow/RfqList.jsx"));
const BomUpload = lazy(() => import("./pages/workflow/BomUpload.jsx"));
/* The store's own screens. They sat under pages/workflow while they were being
   built, which was convenient and wrong — the workflow module is the
   cross-department chain, and these belong squarely to one desk. */
const MroIssueList = lazy(() => import("./pages/store/MroIssueList.jsx"));
const GatePassList = lazy(() => import("./pages/store/GatePassList.jsx"));
const GateEntryList = lazy(() => import("./pages/store/GateEntryList.jsx"));
const QuotationComparison = lazy(
  () => import("./pages/workflow/QuotationComparison.jsx"),
);

/* -----------------------------------------------------------------------------
   Administration — document centre.

   Company settings is the letterhead on every PDF (identity, bank, signatory,
   layout, logo/signature/stamp); terms templates are the per-document T&C
   library. Both write through /api/settings, which requires admin.update on
   the server whatever this screen shows — the route gate below only decides
   who sees the page.
   -------------------------------------------------------------------------- */
const CompanyDocuments = lazy(() => import("./pages/admin/CompanyDocuments.jsx"));
const MailCentre = lazy(() => import("./pages/admin/MailCentre.jsx"));
const TermsTemplates = lazy(() => import("./pages/admin/TermsTemplates.jsx"));
const PlantDocuments = lazy(() => import("./pages/admin/PlantDocuments.jsx"));
/* Procure-to-pay: consolidated PO, GRN from gate entry, matched vendor bills, supplier payments, supplier 360. */
const PoNew = lazy(() => import("./pages/purchase/PoNew.jsx"));
const GrnFromGate = lazy(() => import("./pages/purchase/GrnFromGate.jsx"));
const VendorBill = lazy(() => import("./pages/purchase/VendorBill.jsx"));
const SupplierPayments = lazy(() => import("./pages/purchase/SupplierPayments.jsx"));
const Supplier360 = lazy(() => import("./pages/purchase/Supplier360.jsx"));


/* -----------------------------------------------------------------------------
   Auth gates. The loading state mirrors the real dashboard's shape — header,
   tile row, table — so the page doesn't jump when data lands.
   -------------------------------------------------------------------------- */
function BootSkeleton() {
  return (
    <div className="mx-auto grid w-full max-w-[1460px] gap-4 p-6">
      <div className="space-y-2.5 border-b border-line pb-4">
        <Skeleton className="h-2.5 w-24" />
        <Skeleton className="h-6 w-64" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-29 rounded-2xl" />
        ))}
      </div>
      <Skeleton className="h-72 rounded-2xl" />
    </div>
  );
}

function Protected({ children }) {
  const { user, loading } = useAuth();
  if (loading) return <BootSkeleton />;
  if (!user) return <Navigate to="/login" replace />;
  /* First sign-in: their own password first (the temporary one from the joining slip stops working)… */
  if (user.mustChangePassword) return <FirstSignIn step="password" />;
  return <JoiningGate userId={user.id || user._id}>{children}</JoiningGate>;
}

/* …then their own details for HR, until they have sent them. Asked once per page load and person. */
let joiningSeen = null; // { uid, status }
function JoiningGate({ userId, children }) {
  const fresh = joiningSeen?.uid === String(userId) ? joiningSeen : null;
  const [st, setSt] = useState(fresh);
  useEffect(() => {
    if (fresh) return;
    let live = true;
    api.get("/hr/me/onboarding", { silent: true })
      .then((r) => { joiningSeen = { uid: String(userId), status: (r?.data?.data ?? r?.data)?.status || null }; if (live) setSt(joiningSeen); })
      .catch(() => { joiningSeen = { uid: String(userId), status: null }; if (live) setSt(joiningSeen); }); // never lock someone out over this
    return () => { live = false; };
  }, [userId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!st) return <BootSkeleton />;
  if (st.status === "DETAILS_PENDING" || st.status === "RETURNED") return <FirstSignIn step="details" />;
  return children;
}

/*
 * Home: HR staff (HR permission, no ERP module) land in the HR workspace;
 * everyone else on the ERP dashboard.
 */
const ERP_READ = ["sales.read", "production.read", "inventory.read", "purchase.read", "accounts.read", "quality.read", "dispatch.read", "maintenance.read", "costing.read"];
function HomeGate() {
  const { can } = useAuth();
  /* Gate security has no ERP module: straight to the gate desk. */
  if (can("gate.read") && !ERP_READ.some((k) => can(k)) && !can("hr.read")) return <Navigate to="/gate" replace />;
  if (can("hr.read") && !ERP_READ.some((k) => can(k))) return <Navigate to="/hr" replace />;
  return <Dashboard />;
}

function Public({ children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (user) return <Navigate to="/" replace />;
  return children;
}

/* -----------------------------------------------------------------------------
   A lazy chunk that fails to load throws during render, and React unmounts the
   whole tree — the user gets a white page with nothing in it. That is a real
   risk here because these chunks are fetched over the network after the app has
   already booted. This catches it and says what happened.
   -------------------------------------------------------------------------- */
class RouteBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error("[route] render failed:", error, info?.componentStack);
  }

  componentDidUpdate(prevProps) {
    // Clear the error when the user navigates away from the broken screen.
    if (this.state.error && prevProps.pathname !== this.props.pathname) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="mx-auto w-full max-w-[720px] p-8">
        <h1 className="text-lg font-semibold">This screen failed to load</h1>
        <p className="mt-2 text-sm text-muted">
          {this.state.error.message ||
            "Something went wrong rendering this page."}
        </p>
        <button
          className="btn btn--ghost mt-4"
          onClick={() => window.location.reload()}
        >
          Reload
        </button>
      </div>
    );
  }
}

const resource = (key) => <ResourcePage key={key} resourceKey={key} />;

/* -----------------------------------------------------------------------------
   Routes live in their own component because AnimatePresence needs useLocation,
   which only works inside the Router. Keying <Routes> on the pathname is what
   lets a screen finish its exit animation before the next one enters.
   -------------------------------------------------------------------------- */
function AppRoutes() {
  const location = useLocation();

  return (
    <RouteBoundary pathname={location.pathname}>
      <AnimatePresence mode="wait" initial={false}>
        <Suspense fallback={<BootSkeleton />}>
          <Routes location={location} key={location.pathname}>
            <Route
              path="/login"
              element={
                <Public>
                  <Login />
                </Public>
              }
            />

            {/*
              The customer decision page sits outside Protected on purpose. It is
              reached from a signed token in a quotation email; a customer has no
              account here, and putting it behind the guard would land them on a
              sign-in screen they can never pass.
            */}
            <Route
              path="/portal/decision/:token"
              element={<CustomerDecision />}
            />

            {/*
              Two gates, not one. `Protected` answers "is anyone signed in";
              `RequirePermission` answers "may this person be on this path", and
              it derives that from the `perm` values already in config/modules.jsx
              rather than from a second list that would drift. A screen hidden
              from the rail is now also refused at the URL, without anyone having
              to remember to add it here.
            */}
            {/* HR workspace: a separate shell; anyone signed in reaches My space and holidays, HR screens check hr.* */}
            {/* Gate security: its own workspace, nothing else. */}
            <Route path="gate" element={<Protected><GateShell /></Protected>}>
              <Route index element={<GateToday />} />
              <Route path="inward" element={<GateInward />} />
              <Route path="outward" element={<GateOutward />} />
            </Route>
            <Route path="hr" element={<Protected><HrShell /></Protected>}>
              <Route index element={<HrDashboard />} />
              <Route path="employees" element={<HrEmployees />} />
              <Route path="employees/:id" element={<HrEmployee />} />
              <Route path="attendance" element={<HrAttendance />} />
              <Route path="leave" element={<HrLeave />} />
              <Route path="holidays" element={<HrHolidays />} />
              <Route path="settings" element={<HrSettings />} />
              <Route path="me" element={<HrMe />} />
              <Route path="access" element={<HrAccess />} />
              <Route path="joining" element={<HrJoining />} />
            </Route>
            {/* Their own details, any time (contact details after HR has verified). */}
            <Route path="my-details" element={<Protected><MyDetailsPage /></Protected>} />

            <Route
              element={
                <Protected>
                  <RequirePermission fallback={<BootSkeleton />}>
                    <ModuleShell />
                  </RequirePermission>
                </Protected>
              }
            >
              <Route index element={<HomeGate />} />
              <Route path="approvals" element={<Approvals />} />
              <Route path="copilot" element={<Copilot />} />
              <Route path="profile" element={<MyProfile />} />
              <Route path="notifications" element={<Notifications />} />

              {/* ---------------------------- Sales v2 ---------------------------- */}
              <Route path="sales" element={<SalesDashboard />} />

              <Route path="sales/leads" element={<LeadList />} />
              <Route path="sales/leads/new" element={<LeadForm />} />
              <Route path="sales/leads/:id" element={<Lead360 />} />
              <Route path="sales/leads/:id/edit" element={<LeadForm />} />

              <Route path="sales/followups" element={<FollowUpList />} />

              <Route path="sales/quotations" element={<QuotationList />} />
              <Route path="sales/quotations/new" element={<QuotationForm />} />
              <Route
                path="sales/quotations/:id"
                element={<QuotationDetail />}
              />
              <Route
                path="sales/quotations/:id/edit"
                element={<QuotationForm />}
              />

              <Route path="sales/proforma" element={<ProformaList />} />
              <Route path="sales/proforma/new" element={<ProformaForm />} />
              <Route path="sales/proforma/:id" element={<ProformaDetail />} />
              <Route
                path="sales/proforma/:id/edit"
                element={<ProformaForm />}
              />

              <Route path="sales/orders" element={<SalesOrderList />} />
              <Route path="sales/orders/new" element={<OrderForm />} />
              <Route path="sales/orders/:id" element={<SalesOrderDetail />} />

              <Route path="sales/handoffs" element={<HandoffBoard />} />
              <Route path="sales/handoffs/:id" element={<HandoffDetail />} />

              {/* Sales screens still served by the generic resource table */}
              <Route path="sales/customers" element={resource("customers")} />
              {/* Invoices moved to Finance; old links land there. */}
              <Route path="sales/invoices" element={<Navigate to="/accounts/sales-invoices" replace />} />
              <Route path="sales/receipts" element={resource("receipts")} />
              <Route path="sales/receipts/new" element={<ReceiptForm />} />
              <Route path="costing/analysis" element={<CostAnalysis />} />
              <Route path="sales/receipts/:id" element={<ReceiptForm />} />

              {/* ------------------------- Plant workflow -------------------------- */}
              {/*
                The board's three tabs are three routes. The rail links straight
                to one, back steps between them, and "the requisitions board" is
                a URL somebody can paste into a message.
              */}
              <Route path="workflow" element={<WorkflowBoard tab="orders" />} />
              <Route
                path="workflow/work-orders"
                element={<WorkflowBoard tab="work-orders" />}
              />
              {/*
                Requisitions get a real screen rather than a board tab: they are
                created, edited and cancelled here, and a tab that only lists
                them sent people back to the work order to do anything.
              */}
              <Route
                path="workflow/requisitions"
                element={<RequisitionList />}
              />
              <Route path="workflow/rfqs" element={<RfqList />} />
              {/* Upload a BOM against one order line, review the Store Master
                  match, then commit the BOM and the work order together. */}
              <Route
                path="workflow/orders/:orderId/lines/:lineId/bom"
                element={<BomUpload />}
              />
              {/* Store issues with no BOM behind them. Under /inventory rather
                  than /workflow: they belong to the store, not to the chain. */}
              <Route path="inventory/mro-issues" element={<MroIssueList />} />
              <Route path="inventory/gate-passes" element={<GatePassList />} />
              <Route
                path="inventory/gate-entries"
                element={<GateEntryList />}
              />
              <Route
                path="workflow/work-orders/:id"
                element={<WorkOrderEngineering />}
              />
              <Route
                path="workflow/work-orders/:id/material"
                element={<StoreMaterialCheck />}
              />
              <Route
                path="workflow/requisitions/:id"
                element={<RequisitionDetail />}
              />
              <Route
                path="workflow/rfqs/:id/comparison"
                element={<QuotationComparison />}
              />

              {/* ----------------------------- Purchase ---------------------------- */}
              <Route
                path="purchase/suppliers"
                element={resource("suppliers")}
              />
              <Route path="purchase/suppliers/:id" element={<Supplier360 />} />
              <Route path="purchase/orders/new" element={<PoNew />} />
              {/* Purchase works on the store's requisitions (approve, RFQ, PO) and runs RFQs. */}
              <Route path="purchase/requests" element={<RequisitionList />} />
              <Route path="purchase/requests/:id" element={<RequisitionDetail />} />
              <Route path="purchase/rfqs" element={<RfqList />} />
              <Route path="purchase/rfqs/:id/comparison" element={<QuotationComparison />} />
              <Route
                path="purchase/orders"
                element={resource("purchaseOrders")}
              />
              <Route
                path="purchase/orders/:id"
                element={<PurchaseOrderDetail />}
              />
              {/* Old link to the gate register. */}
              <Route path="admin/visibility" element={<RecordVisibility />} />
              <Route path="admin/access-control" element={<DivisionAccess />} />
              <Route path="store/gate-entries" element={<Navigate to="/inventory/gate-entries" replace />} />
              <Route path="purchase/grns" element={resource("grns")} />
              <Route path="purchase/grns/from-gate" element={<GrnFromGate />} />
              <Route path="purchase/grns/:id" element={<GrnDetail />} />
              <Route path="purchase/bills" element={resource("vendorBills")} />
              <Route path="purchase/bills/:id" element={<VendorBill />} />
              <Route path="accounts/supplier-payments" element={<SupplierPayments />} />
              <Route path="accounts/supplier-payments/:id" element={<SupplierPayments />} />
              <Route path="purchase/reorder" element={<ReorderSuggestions />} />

              {/* ------------------------------- Store ----------------------------- */}
              <Route path="inventory/items" element={resource("items")} />
              <Route path="inventory/material-groups" element={resource("materialGroups")} />
              <Route path="inventory/balances" element={<StockBalances />} />
              <Route path="inventory/ledger" element={<StockLedger />} />
              <Route
                path="inventory/movements"
                element={resource("movements")}
              />
              <Route path="inventory/low-stock" element={<LowStock />} />
              {/* The store's front door onto work-order material. The screen it
                  leads to lives under workflow/ and is unchanged — what was
                  missing was a way for a storekeeper to find it. */}
              <Route path="inventory/issues" element={<StoreMaterialQueue />} />
              {/* The store raises purchase requisitions (for a work order or by hand).
                  The old store-requisition list now leads there; existing records still open. */}
              <Route path="inventory/purchase-requisitions" element={<RequisitionList />} />
              <Route path="inventory/purchase-requisitions/:id" element={<RequisitionDetail />} />
              <Route path="inventory/requisitions" element={<Navigate to="/inventory/purchase-requisitions" replace />} />
              <Route path="inventory/requisitions/:id" element={<StoreRequisitionDetail />} />
              <Route path="inventory/shortages" element={<Shortages />} />
              <Route
                path="inventory/finished-goods"
                element={<FinishedGoodsRelease />}
              />
              <Route path="masters/products" element={<ProductMaster />} />
              <Route path="costing/requests" element={<CostingRequests />} />
              <Route path="costing/work-orders" element={<WoCosting />} />
              <Route path="costing/work-orders/:id" element={<WoCostingDetail />} />
              <Route path="purchase/wo-costing" element={<WoCosting />} />
              <Route path="purchase/wo-costing/:id" element={<WoCostingDetail />} />
              <Route path="costing/requests/:id" element={<CostingRequestDetail />} />
              <Route path="accounts/profitability" element={<Profitability />} />
              <Route path="masters/products/:id" element={<ProductDetail />} />
              <Route path="production/flow" element={<PlantFlow />} />
              <Route path="production/boms/:id/cost" element={<CostSheet />} />
              <Route
                path="production/boms/:id/revisions"
                element={<BomRevisions />}
              />
              <Route
                path="inventory/stock-import"
                element={<StockImportExport />}
              />

              {/* ----------------------------- Production -------------------------- */}
              <Route path="production/boms/new" element={<BomEditor />} />
              <Route path="production/boms/:id/edit" element={<BomEditor />} />
              <Route path="production/boms" element={resource("boms")} />
              <Route path="production/boms/:id" element={<BomDetail />} />
              <Route
                path="production/work-orders"
                element={resource("workOrders")}
              />
              <Route
                path="production/work-orders/:id"
                element={<WorkOrderDetail />}
              />
              <Route path="production/work-orders/:id/costing" element={<WoCostingView />} />
              <Route
                path="production/entries"
                element={resource("productionEntries")}
              />
              <Route path="production/mrp" element={<MrpPlanner />} />

              {/* ------------------------------- Design ---------------------------- */}
              <Route path="design/packages" element={<DesignPackages />} />
              <Route
                path="design/packages/:id"
                element={<DesignPackageDetail />}
              />

              {/* ------------------- Quality, maintenance, dispatch ----------------- */}
              <Route
                path="quality/inspections"
                element={resource("inspections")}
              />
              {/* Registered before :id — "queue" is otherwise read as an inspection id. */}
              <Route path="quality/queue" element={<QualityQueue />} />
              <Route
                path="quality/inspections/:id"
                element={<InspectionDetail />}
              />
              <Route path="quality/ncrs" element={resource("ncrs")} />
              <Route
                path="maintenance/machines"
                element={resource("machines")}
              />
              <Route path="maintenance/tickets" element={resource("tickets")} />
              <Route
                path="dispatch/shipments"
                element={resource("shipments")}
              />
              <Route path="dispatch/desk" element={<DispatchDesk />} />
              <Route path="dispatch/desk/shipments/:id" element={<ShipmentDetail />} />

              {/* ------------------------------ Finance ---------------------------- */}
              <Route path="accounts/journals" element={<Journals />} />
              <Route path="accounts/chart" element={resource("chart")} />
              <Route path="accounts/expenses" element={resource("expenses")} />
              <Route path="accounts/wo-billing" element={<Navigate to="/accounts/sales-invoices" replace />} />
              <Route path="accounts/sales-invoices" element={<SalesInvoices />} />
              <Route path="accounts/receipts" element={resource("receipts")} />
              <Route path="accounts/reports" element={<FinancialReports />} />
              <Route
                path="accounts/receivable-aging"
                element={<FinancialReports />}
              />
              <Route
                path="accounts/payable-aging"
                element={<FinancialReports />}
              />

              <Route path="reports" element={<Reports />} />

              {/* --------------------------- Administration ------------------------ */}
              <Route path="admin/users" element={resource("users")} />
              <Route path="admin/roles" element={resource("roles")} />
              <Route path="admin/access" element={<AccessControl />} />
              <Route
                path="admin/approval-policies"
                element={resource("approvalPolicies")}
              />
              <Route path="admin/masters" element={<PlantSetup />} />
              <Route path="admin/audit" element={resource("auditLog")} />
              {/* Company defaults retired: plant documents hold each plant's letterhead,
                  GSTIN, bank and signatory; company documents hold the certificates. */}
              <Route path="admin/company-settings" element={<Navigate to="/admin/company-documents" replace />} />
              <Route path="admin/company-documents" element={<CompanyDocuments />} />
              <Route path="admin/mail" element={<MailCentre />} />
              <Route
                path="admin/terms-templates"
                element={<TermsTemplates />}
              />
              <Route
                path="admin/plant-documents"
                element={<PlantDocuments />}
              />

              <Route path="*" element={<NotFound />} />
            </Route>
          </Routes>
        </Suspense>
      </AnimatePresence>
    </RouteBoundary>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <AuthProvider>
          <AppRoutes />
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
