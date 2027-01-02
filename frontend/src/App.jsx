import BootSkeleton from "./components/WorkspaceSkeleton.jsx";
import { WorkspaceContext } from "./context/WorkspaceContext.jsx";
import { isNationalCode } from "./lib/plantCodes.js";
import { lazy, Suspense, useContext, useEffect, useState } from "react";
import { SCOPE_HOME } from "./config/appScope.js";
import { MotionRoot } from "./components/motion.jsx";
import RouteBoundary from "./components/RouteBoundary.jsx";

// A resolved prefetch can render synchronously. React.lazy alone suspends on
// its first render even when the import has already completed. Pin the chosen
// component per mount so finishing a download never remounts an edited form.
function lazyNamed(loader, name) {
  let pending;
  let resolved;
  const load = () => {
    if (!pending) {
      pending = loader().then(module => {
        resolved = module[name];
        return { default: resolved };
      }).catch(error => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
  const Deferred = lazy(load);
  function Screen(props) {
    const [Component] = useState(() => resolved || Deferred);
    return <Component {...props} />;
  }
  Screen.preload = load;
  return Screen;
}
const lazyPage = loader => lazyNamed(loader, "default");
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  useLocation,
  useNavigate,
  useParams,
  createRoutesFromChildren,
  matchRoutes,
} from "react-router-dom";
import { AuthProvider, useAuth } from "./context/AuthContext.jsx";
import push from "./lib/pushNotifications.js";
import { ToastProvider } from "./components/ui.jsx";
/* The shell is now two-level: a module rail plus that module's own sidebar.
   AppShell listed all forty-three links in one scrolling column, which worked as
   an index and failed as a workspace. It is left in place unreferenced so a
   revert is one import away. */
const ModuleShell = lazyPage(() => import("./components/ModuleShell.jsx"));
import PlantWorkspaceGate from "./components/PlantWorkspaceGate.jsx";
import { usePlantAccess } from "./components/PlantSwitcher.jsx";
import { getWorkingPlant, hasSession } from "./api/client.js";
// Load the navigation catalogue with the protected shell. The existing
// boundary waits for the guard before mounting any protected children.
const RequirePermission = lazyPage(() => import("./auth/RequirePermission.jsx"));
import "./styles/sales.css";
/* Authenticated downloads app-wide: links and window.open to /api/… are fetched
   with the signed-in token instead of navigating (which cannot carry it). */
import "./lib/secureDownloads.js";

const DesignSurface = lazyPage(() => import("./pages/design/DesignSurface.jsx"));
const Login = lazyPage(() => import("./pages/Login.jsx"));
const GoogleDone = lazyPage(() => import("./pages/GoogleDone.jsx"));
const AdminDashboard = lazyPage(() => import("./pages/dashboard/AdminDashboard.jsx"));
const Dashboard = lazyPage(() => import("./pages/Dashboard.jsx"));
const Approvals = lazyPage(() => import("./pages/Approvals.jsx"));
const ResourcePage = lazyPage(() => import("./pages/ResourcePage.jsx"));
const PurchaseOrderDetail = lazyPage(() => import("./pages/PurchaseOrderDetail.jsx"));
const GrnDetail = lazyPage(() => import("./pages/GrnDetail.jsx"));
const WorkOrderDetail = lazyPage(() => import("./pages/WorkOrderDetail.jsx"));
const BomDetail = lazyPage(() => import("./pages/BomDetail.jsx"));
const DesignPackageDetail = lazyPage(() => import("./pages/DesignPackageDetail.jsx"));
const StockLedger = lazyNamed(() => import("./pages/StockScreens.jsx"), "StockLedger");
const ReorderSuggestions = lazyNamed(() => import("./pages/StockScreens.jsx"), "ReorderSuggestions");
const SupplyCoverage = lazyPage(() => import("./pages/Mrp.jsx"));
const MrpPlanner = lazyNamed(() => import("./pages/StockScreens.jsx"), "MrpPlanner");
const Journals = lazyNamed(() => import("./pages/FinanceScreens.jsx"), "Journals");
const FinancialReports = lazyNamed(() => import("./pages/FinanceScreens.jsx"), "FinancialReports");
const Reports = lazyPage(() => import("./pages/Reports.jsx"));
const Copilot = lazyPage(() => import("./pages/Copilot.jsx"));
const MyProfile = lazyPage(() => import("./pages/MyProfile.jsx"));
const Notifications = lazyPage(() => import("./pages/Notifications.jsx"));
const PlantSetup = lazyPage(() => import("./pages/PlantSetup.jsx"));
const StockOnHand = lazyPage(() => import("./pages/store/StockOnHand.jsx"));
const StockMovementForm = lazyPage(() => import("./pages/store/StockMovementForm.jsx"));
const AccessControl = lazyPage(() => import("./pages/admin/AccessControl.jsx"));
const DesignPackages = lazyPage(() => import("./pages/DesignPackages.jsx"));
const NotFound = lazyPage(() => import("./pages/NotFound.jsx"));
const MyDetailsPage = lazyPage(() => import("./pages/MyDetails.jsx"));
const FirstSignIn = lazyNamed(() => import("./pages/MyDetails.jsx"), "FirstSignIn");
import { cachedGet } from "./api/sessionCache.js";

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
const SalesDashboard = lazyPage(() => import("./pages/sales/SalesDashboard.jsx"));
const LeadList = lazyPage(() => import("./pages/sales/LeadList.jsx"));
const Lead360 = lazyPage(() => import("./pages/sales/Lead360.jsx"));
const QuotationList = lazyPage(() => import("./pages/sales/QuotationList.jsx"));
const QuotationDetail = lazyPage(() => import("./pages/sales/QuotationDetail.jsx"));
const QuotationForm = lazyPage(() => import("./pages/sales/QuotationForm.jsx"));
const LeadForm = lazyPage(() => import("./pages/sales/LeadForm.jsx"));
const FollowUpList = lazyPage(() => import("./pages/sales/FollowUpList.jsx"));
const FollowUpCalendar = lazyPage(() => import("./pages/sales/FollowUpCalendar.jsx"));
const ProformaForm = lazyPage(() => import("./pages/sales/ProformaForm.jsx"));
const OrderForm = lazyPage(() => import("./pages/sales/OrderForm.jsx"));
const HandoffDetail = lazyPage(() => import("./pages/sales/HandoffDetail.jsx"));
const ProformaList = lazyPage(() => import("./pages/sales/ProformaList.jsx"));
const ProformaDetail = lazyPage(() => import("./pages/sales/ProformaDetail.jsx"));
const SalesOrderList = lazyPage(() => import("./pages/sales/SalesOrderList.jsx"));
const WarrantyRegister = lazyPage(() => import("./pages/sales/WarrantyRegister.jsx"));
const SalesOrderDetail = lazyPage(
  () => import("./pages/sales/SalesOrderDetail.jsx"),
);
const HandoffBoard = lazyPage(() => import("./pages/sales/HandoffBoard.jsx"));
/* Tax invoices against sales orders — a real screen; the generic resource
   table pointed at an /api/sales/invoices route that never existed. */
const SalesInvoices = lazyPage(() => import("./pages/finance/SalesInvoices.jsx"));
const VerifyDocument = lazyPage(() => import("./pages/VerifyDocument.jsx"));
const CustomerDecision = lazyPage(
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

const DeskRedirect = lazyPage(() => import("./pages/workflow/DeskRedirect.jsx"));
const WorkOrderEngineering = lazyPage(
  () => import("./pages/workflow/WorkOrderEngineering.jsx"),
);
const QualityQueue = lazyPage(() => import("./pages/quality/QualityQueue.jsx"));
/* Order to cash: the board, one order's tracker, rework and stage inspection, receivables follow-up, policy. */
const O2cBoard = lazyPage(() => import("./pages/o2c/O2cBoard.jsx"));
const ControlTower = lazyPage(() => import("./pages/o2c/ControlTower.jsx"));
const DesignDesk = lazyPage(() => import("./pages/design/DesignDesk.jsx"));
const DesignJob = lazyPage(() => import("./pages/design/DesignJob.jsx"));
const InquiryList = lazyPage(() => import("./pages/sales/InquiryList.jsx"));
const CoordinationDesk = lazyPage(() => import("./pages/sales/CoordinationDesk.jsx"));
const InquiryDetail = lazyPage(() => import("./pages/sales/InquiryDetail.jsx"));
const DesignInquiries = lazyPage(() => import("./pages/design/DesignInquiries.jsx"));
const DesignWorkbench = lazyPage(() => import("./pages/design/DesignWorkbench.jsx"));
const DesignHome = lazyPage(() => import("./pages/design/DesignHome.jsx"));
const UnifiedDesignWorkspace = lazyPage(() => import("./pages/design/UnifiedDesignWorkspace.jsx"));
const DesignLibrary = lazyPage(() => import("./pages/design/DesignLibrary.jsx"));
const CostingWorkspace = lazyPage(() => import("./pages/costing/CostingWorkspace.jsx"));
const DocumentInbox = lazyPage(() => import("./pages/design/DocumentInbox.jsx"));
const ComparisonList = lazyPage(() => import("./pages/purchase/ComparisonList.jsx"));
const ComparisonImport = lazyPage(() => import("./pages/purchase/ComparisonImport.jsx"));
const ComparisonDetail = lazyPage(() => import("./pages/purchase/ComparisonDetail.jsx"));
const ShopfloorWorkOrders = lazyPage(() => import("./pages/production/ShopfloorWorkOrders.jsx"));
const ProductionWorkOrders = lazyPage(() => import("./pages/production/WorkOrders.jsx"));
const DashboardHub = lazyPage(() => import("./pages/dashboards/DashboardHub.jsx"));
const ModuleDashboard = lazyPage(() => import("./pages/dashboards/ModuleDashboard.jsx"));
const DrillPage = lazyPage(() => import("./pages/dashboards/DrillPage.jsx"));
const ReworkDesk = lazyPage(() => import("./pages/o2c/ReworkDesk.jsx"));
const Receivables = lazyPage(() => import("./pages/o2c/Receivables.jsx"));
const PaymentFollowUps = lazyPage(() => import("./pages/sales/PaymentFollowUps.jsx"));
const O2cPolicy = lazyPage(() => import("./pages/o2c/O2cPolicy.jsx"));
const InspectionDetail = lazyPage(
  () => import("./pages/quality/InspectionDetail.jsx"),
);
const BomRevisions = lazyPage(() => import("./pages/production/BomRevisions.jsx"));
const CostSheet = lazyPage(() => import("./pages/production/CostSheet.jsx"));
const ProductMaster = lazyPage(() => import("./pages/masters/ProductMaster.jsx"));
const SalesProducts = lazyPage(() => import("./pages/sales/SalesProducts.jsx"));
const PurchaseDesk = lazyPage(() => import("./pages/purchase/PurchaseDesk.jsx"));
const CostingRequests = lazyPage(() => import("./pages/costing/CostingRequests.jsx"));
const WoCosting = lazyPage(() => import("./pages/costing/WoCosting.jsx"));
const WoCostingDetail = lazyPage(() => import("./pages/costing/WoCosting.jsx").then((m) => ({ default: m.WoCostingDetail })));
const CostingRequestDetail = lazyPage(() => import("./pages/costing/CostingRequestDetail.jsx"));
const InquiryCosting = lazyPage(() => import("./pages/costing/InquiryCosting.jsx"));
const InquiryCostingList = lazyPage(() => import("./pages/costing/InquiryCosting.jsx").then((m) => ({ default: m.InquiryCostingList })));
const BomEditor = lazyPage(() => import("./pages/production/BomEditor.jsx"));
const BomCoverage = lazyPage(() => import("./pages/production/BomCoverage.jsx"));
const OrderPackageList = lazyPage(() => import("./pages/engineering/OrderPackages.jsx").then((m) => ({ default: m.OrderPackageList })));
const OrderPackageDetail = lazyPage(() => import("./pages/engineering/OrderPackages.jsx").then((m) => ({ default: m.OrderPackageDetail })));
const OrderFolder = lazyPage(() => import("./pages/engineering/OrderFolder.jsx").then((m) => ({ default: m.OrderFolder })));
/* National Enterprises decoupled modules (each loads its own small chunk). */
const NationalProjects = lazyPage(() => import("./pages/projects/ProjectWorkspace.jsx"));
const NationalPageGate = lazyPage(() => import("./pages/projects/NationalPageGate.jsx"));
const NationalHubPage = lazyPage(() => import("./pages/projects/NationalHub.jsx"));
const EquipmentDeskPage = lazyPage(() => import("./pages/projects/EquipmentDesk.jsx"));
const SopPipelinePage = lazyPage(() => import("./pages/sop/SopPipelinePage.jsx"));
const SopReleasePage = lazyPage(() => import("./pages/sop/SopReleasePage.jsx"));
const SopMaterialsPage = lazyPage(() => import("./pages/sop/SopMaterialsPage.jsx"));
const SopFabricationPage = lazyPage(() => import("./pages/sop/SopFabricationPage.jsx"));
const SopQcDispatchPage = lazyPage(() => import("./pages/sop/SopQcDispatchPage.jsx"));
const SopSupervisorPage = lazyPage(() => import("./pages/sop/SopSupervisorPage.jsx"));
const NationalTrailPage = lazyPage(() => import("./pages/projects/AutomationTrail.jsx"));
const CivilOrderFromBoq = lazyPage(() => import("./pages/sales/CivilOrderFromBoq.jsx"));
const PanelOrderFromBoq = lazyPage(() => import("./pages/sales/PanelOrderFromBoq.jsx"));
const OrderPanels = lazyPage(() => import("./pages/o2c/OrderPanels.jsx"));
const PanelMaterials = lazyPage(() => import("./pages/o2c/PanelMaterials.jsx"));
const PanelOrders = lazyPage(() => import("./pages/production/PanelOrders.jsx"));
const ProductBomTracker = lazyPage(() => import("./pages/production/ProductBomTracker.jsx"));
const WhereUsedPage = lazyPage(() => import("./pages/production/WhereUsedPage.jsx"));
const Profitability = lazyPage(() => import("./pages/accounts/Profitability.jsx"));
/* HR workspace — its own shell, outside the ERP modules. */
const HrShell = lazyPage(() => import("./pages/hr/HrShell.jsx"));
const HrDashboard = lazyPage(() => import("./pages/hr/HrShell.jsx").then((m) => ({ default: m.HrDashboard })));
const HrEmployees = lazyPage(() => import("./pages/hr/HrPeople.jsx").then((m) => ({ default: m.HrEmployees })));
const HrEmployee = lazyPage(() => import("./pages/hr/HrPeople.jsx").then((m) => ({ default: m.HrEmployee })));
const HrAttendance = lazyPage(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrAttendance })));
const HrLeave = lazyPage(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrLeave })));
const HrHolidays = lazyPage(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrHolidays })));
const HrSettings = lazyPage(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrSettings })));
const HrBiometric = lazyPage(() => import("./pages/hr/HrBiometric.jsx"));
const HrMe = lazyPage(() => import("./pages/hr/HrTime.jsx").then((m) => ({ default: m.HrMe })));
const HrAccess = lazyPage(() => import("./pages/hr/HrAccess.jsx"));
const HrJoining = lazyPage(() => import("./pages/hr/HrJoining.jsx"));
const RecordVisibility = lazyPage(() => import("./pages/admin/RecordVisibility.jsx"));
const ApprovalConfig = lazyPage(() => import("./pages/admin/ApprovalConfig.jsx"));
const PoAmendments = lazyPage(() => import("./pages/finance/PoAmendments.jsx"));
const PartyLedger = lazyPage(() => import("./pages/finance/PartyLedger.jsx"));
const DivisionAccess = lazyPage(() => import("./pages/admin/DivisionAccess.jsx"));
const ReceiptForm = lazyPage(() => import("./pages/finance/ReceiptForm.jsx"));
const ReceiptsRegister = lazyPage(() => import("./pages/finance/ReceiptsRegister.jsx"));
const FinanceOverview = lazyPage(() => import("./pages/financePortal/FinanceOverview.jsx"));
const FinanceVault = lazyPage(() => import("./pages/financePortal/FinanceVault.jsx"));
const FinanceObligations = lazyPage(() => import("./pages/financePortal/FinanceObligations.jsx"));
const FinanceCalendar = lazyPage(() => import("./pages/financePortal/FinanceCalendar.jsx"));
const FinanceGovernance = lazyPage(() => import("./pages/financePortal/FinanceGovernance.jsx"));
const CostAnalysis = lazyPage(() => import("./pages/costing/CostAnalysis.jsx"));
const GateShell = lazyPage(() => import("./pages/gate/Gate.jsx").then((m) => ({ default: m.GateShell })));
const GateToday = lazyPage(() => import("./pages/gate/Gate.jsx").then((m) => ({ default: m.GateToday })));
const GateInward = lazyPage(() => import("./pages/gate/Gate.jsx").then((m) => ({ default: m.GateInward })));
const GateOutward = lazyPage(() => import("./pages/gate/Gate.jsx").then((m) => ({ default: m.GateOutward })));
const ProductDetail = lazyPage(() => import("./pages/masters/ProductDetail.jsx"));
const FinishedGoodsRelease = lazyPage(
  () => import("./pages/store/FinishedGoodsRelease.jsx"),
);
const StoreRequisitionDetail = lazyPage(() => import("./pages/store/StoreRequisitionDetail.jsx"));
const WoCostingView = lazyPage(() => import("./pages/production/WoCostingView.jsx"));
const DispatchDesk = lazyPage(() => import("./pages/dispatch/DispatchDesk.jsx"));
const ShipmentDetail = lazyPage(() => import("./pages/dispatch/ShipmentDetail.jsx"));
const Shortages = lazyPage(() => import("./pages/store/Shortages.jsx"));
const StoreMaterialQueue = lazyPage(
  () => import("./pages/store/StoreMaterialQueue.jsx"),
);
const StockImportExport = lazyPage(
  () => import("./pages/store/StockImportExport.jsx"),
);
const StoreMaterialCheck = lazyPage(
  () => import("./pages/workflow/StoreMaterialCheck.jsx"),
);
const RequisitionList = lazyPage(
  () => import("./pages/workflow/RequisitionList.jsx"),
);
const RequisitionDetail = lazyPage(
  () => import("./pages/workflow/RequisitionDetail.jsx"),
);
const RfqList = lazyPage(() => import("./pages/workflow/RfqList.jsx"));
const BomUpload = lazyPage(() => import("./pages/workflow/BomUpload.jsx"));
const OrderMaterialPlan = lazyPage(() => import("./pages/workflow/OrderMaterialPlan.jsx"));
/* The store's own screens. They sat under pages/workflow while they were being
   built, which was convenient and wrong — the workflow module is the
   cross-department chain, and these belong squarely to one desk. */
const MroIssueList = lazyPage(() => import("./pages/store/MroIssueList.jsx"));
const GatePassList = lazyPage(() => import("./pages/store/GatePassList.jsx"));
const Complaints = lazyPage(() => import("./pages/sales/Complaints.jsx"));
const ComplaintDetail = lazyPage(() => import("./pages/sales/ComplaintDetail.jsx"));
const OverdueReturns = lazyPage(() => import("./pages/store/OverdueReturns.jsx"));
const DeliveryChallans = lazyPage(() => import("./pages/finance/DeliveryChallans.jsx"));
const GateEntryList = lazyPage(() => import("./pages/store/GateEntryList.jsx"));
const QuotationComparison = lazyPage(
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
const CompanyDocuments = lazyPage(() => import("./pages/admin/CompanyDocuments.jsx"));
const MailCentre = lazyPage(() => import("./pages/admin/MailCentre.jsx"));
const PerformancePage = lazyPage(() => import("./pages/admin/Performance.jsx"));
const EmployeePerformance = lazyPage(() => import("./pages/admin/EmployeePerformance.jsx"));
const TermsTemplates = lazyPage(() => import("./pages/admin/TermsTemplates.jsx"));
const QuotationTerms = lazyPage(() => import("./pages/sales/TermsTemplates.jsx"));
const PlantDocuments = lazyPage(() => import("./pages/admin/PlantDocuments.jsx"));
/* Procure-to-pay: consolidated PO, GRN from gate entry, matched vendor bills, supplier payments, supplier 360. */
const PoNew = lazyPage(() => import("./pages/purchase/PoNew.jsx"));
const ServicePoNew = lazyPage(() => import("./pages/purchase/ServicePoNew.jsx"));
const GrnFromGate = lazyPage(() => import("./pages/purchase/GrnFromGate.jsx"));
const VendorBill = lazyPage(() => import("./pages/purchase/VendorBill.jsx"));
const SupplierPayments = lazyPage(() => import("./pages/purchase/SupplierPayments.jsx"));
const Supplier360 = lazyPage(() => import("./pages/purchase/Supplier360.jsx"));
const SupplierImport = lazyPage(() => import("./pages/purchase/SupplierImport.jsx"));


/* -----------------------------------------------------------------------------
   Keep the public layout visible until the authorized route can mount.
   -------------------------------------------------------------------------- */
function Protected({ children }) {
  const { user, loading, reconnecting } = useAuth();
  if (loading) return <BootSkeleton reconnecting={reconnecting} />;
  if (!user) return <Navigate to="/login" replace />;
  /* First sign-in: their own password first (the temporary one from the joining slip stops working)… */
  if (user.mustChangePassword) return <FirstSignIn step="password" />;
  return <JoiningGate userId={user.id || user._id}>{children}</JoiningGate>;
}

/* …then their own details for HR, until they have sent them. Asked once per page load and person. */
function JoiningGate({ userId, children }) {
  const workspace = useContext(WorkspaceContext);
  const [st, setSt] = useState(null);
  useEffect(() => {
    let live = true;
    const read = workspace?.joining || cachedGet("/hr/me/onboarding", undefined, { silent: true });
    read.then(({ data }) => { if (live) setSt({ status: data?.status }); })
      .catch(() => { if (live) setSt({ status: null }); });
    return () => { live = false; };
  }, [workspace, userId]);
  if (!st) return <BootSkeleton />;
  if (st.status === "DETAILS_PENDING" || st.status === "RETURNED") return <FirstSignIn step="details" />;
  return children;
}

/*
 * Home: HR staff (HR permission, no ERP module) land in the HR workspace;
 * everyone else on the ERP dashboard.
 */
const ERP_READ = ["sales.read", "production.read", "inventory.read", "purchase.read", "accounts.read", "finance.read", "quality.read", "dispatch.read", "maintenance.read", "costing.read"];
function HomeGate() {
  const { search } = useLocation();
  const { can } = useAuth();
  const me = usePlantAccess();
  const national = me?.plants?.some(p => isNationalCode(p.code) && String(p._id) === getWorkingPlant());
  if (!SCOPE_HOME && national && can("projects.read")) return <Navigate to="/projects" replace />;
  /* A single-module build opens on that module, not on the all-module dashboard. */
  if (SCOPE_HOME) return <Navigate to={SCOPE_HOME} replace />;
  /* Gate security has no ERP module: straight to the gate desk. */
  if (can("gate.read") && !ERP_READ.some((k) => can(k)) && !can("hr.read")) return <Navigate to="/gate" replace />;
  if (can("hr.read") && !ERP_READ.some((k) => can(k))) return <Navigate to="/hr" replace />;
  if (can("admin.read", "approvals.approve") && new URLSearchParams(search).get("view") !== "desk") {
    return <AdminDashboard />;
  }
  return <Dashboard />;
}

function Public({ children }) {
  const { user, loading } = useAuth();
  if (loading) return <BootSkeleton />;
  if (user) return <Navigate to="/" replace />;
  return children;
}

/* -----------------------------------------------------------------------------
   A lazy chunk that fails to load throws during render, and React unmounts the
   whole tree — the user gets a white page with nothing in it. That is a real
   risk here because these chunks are fetched over the network after the app has
   already booted. This catches it and says what happened.
   -------------------------------------------------------------------------- */

const resource = (key) => <ResourcePage key={key} resourceKey={key} />;

/* An address that moved: the same record (or query) at its new place. */
function MovedTo({ base, param }) {
  const params = useParams();
  const { search } = useLocation();
  return <Navigate to={`${base}${param ? `/${params[param]}` : ""}${search}`} replace />;
}

/* Tapping a phone notification should land on the record it is about, not on
   whatever screen the app happened to be showing. The notification row already
   carries its own `link`, so the whole job is handing the push layer a way to
   navigate — from inside the router, which is the only place that exists. */
function usePushLinks() {
  const navigate = useNavigate();
  useEffect(() => {
    push.start({ openLink: (link) => navigate(link) }).catch(() => {});
  }, [navigate]);
}

/* -----------------------------------------------------------------------------
   Routes are NOT keyed by the address: a key here rebuilt the whole shell — rail,
   header, bell, plant picker — on every click, so they blinked and re-fetched.
   The shells key only their content area by the address (a fresh screen per
   address, with a short fade), and React Router v7 keeps the current screen on
   view while the next one's code loads, so nothing flashes in between.
   -------------------------------------------------------------------------- */
function AppRoutes() {
  const location = useLocation();
  usePushLinks();

  return (
    <RouteBoundary pathname={location.pathname}>
        <Suspense fallback={<BootSkeleton />}>
          <Routes location={location}>{routes()}</Routes>
        </Suspense>
    </RouteBoundary>
  );
}

/*
 * The route tree, built once (round 103).
 *
 * It used to be written inline in AppRoutes, so a new copy of every <Route> was made on each
 * render. Built once, React sees the same elements and skips them, and the tree can be matched
 * against a link's address before anyone clicks it — which is how a screen's code is fetched
 * when the pointer reaches its link (see usePrefetchOnIntent) instead of all 143 screens being
 * downloaded and run after sign-in.
 */
function RedirectWithQuery({ to }) {
  const { search } = useLocation();
  return <Navigate to={`${to}${search || ""}`} replace />;
}

let ROUTE_TREE = null;
function routes() {
  if (!ROUTE_TREE) ROUTE_TREE = routeTree();
  return ROUTE_TREE;
}

function routeTree() {
  return (
    <>
      <Route
        path="/login"
        element={
          <Public>
            <Login />
          </Public>
        }
      />

      {/* Google sends the browser here after signing in (round 119); it trades the ticket for a session. */}
      <Route path="/auth/google/done" element={<GoogleDone />} />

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

      {/* Verify document: public as well — a supplier or customer checks the PDF they were sent. */}
      <Route path="/verify" element={<VerifyDocument />} />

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
        <Route path="biometric" element={<HrBiometric />} />
        <Route path="leave" element={<HrLeave />} />
        <Route path="holidays" element={<HrHolidays />} />
        <Route path="settings" element={<HrSettings />} />
        <Route path="me" element={<HrMe />} />
        <Route path="access" element={<HrAccess />} />
        <Route path="joining" element={<HrJoining />} />
      </Route>
      {/* Their own details, any time (contact details after HR has verified). */}
      <Route path="my-details" element={<Protected><MyDetailsPage /></Protected>} />
      <Route path="choose-plant" element={<Protected><PlantWorkspaceGate choose /></Protected>} />

      <Route
        element={
          <Protected>
            <RequirePermission fallback={<BootSkeleton />}>
              <PlantWorkspaceGate><ModuleShell /></PlantWorkspaceGate>
            </RequirePermission>
          </Protected>
        }
      >
        <Route index element={<HomeGate />} />
        <Route path="approvals" element={<Approvals />} />
        <Route path="copilot" element={<Copilot />} />
        <Route path="profile" element={<MyProfile />} />
        <Route path="notifications" element={<Notifications />} />

        {/* ------------------ National decoupled modules ------------------ */}
        <Route path="national/hub" element={<NationalPageGate area="National Hub"><NationalHubPage /></NationalPageGate>} />
        <Route path="national/trail" element={<NationalPageGate area="Handovers & Trail"><NationalTrailPage /></NationalPageGate>} />
        <Route path="equipment" element={<NationalPageGate area="Equipment"><EquipmentDeskPage /></NationalPageGate>} />
        <Route path="sop" element={<NationalPageGate area="SOP & Floor"><SopPipelinePage /></NationalPageGate>} />
        <Route path="sop/release" element={<NationalPageGate area="Order Release & BOM"><SopReleasePage /></NationalPageGate>} />
        <Route path="sop/materials" element={<NationalPageGate area="Material Readiness & 3-Day SLA"><SopMaterialsPage /></NationalPageGate>} />
        <Route path="sop/fabrication" element={<NationalPageGate area="Shopfloor Fabrication & Waste"><SopFabricationPage /></NationalPageGate>} />
        <Route path="sop/qc-dispatch" element={<NationalPageGate area="4-Way QC & Dispatch"><SopQcDispatchPage /></NationalPageGate>} />
        <Route path="sop/supervisor" element={<NationalPageGate area="Supervisor DPR & Safety PPE"><SopSupervisorPage /></NationalPageGate>} />

        {/* ------------------- National Tender Projects ------------------- */}
        <Route path="projects" element={<NationalProjects />} />
        <Route path="projects/hub" element={<RedirectWithQuery to="/national/hub" />} />
        <Route path="projects/equipment" element={<RedirectWithQuery to="/equipment" />} />
        <Route path="projects/sop" element={<RedirectWithQuery to="/sop" />} />
        <Route path="projects/trail" element={<RedirectWithQuery to="/national/trail" />} />
        <Route path="projects/new" element={<NationalProjects mode="new" />} />
        <Route path="projects/:id" element={<NationalProjects mode="detail" />} />
        <Route path="sales" element={<SalesDashboard />} />

        <Route path="sales/leads" element={<LeadList />} />
        <Route path="sales/leads/new" element={<LeadForm />} />
        <Route path="sales/leads/:id" element={<Lead360 />} />
        <Route path="sales/leads/:id/edit" element={<LeadForm />} />

        <Route path="sales/followups" element={<FollowUpList />} />
        <Route path="sales/followups/calendar" element={<FollowUpCalendar />} />

        <Route path="sales/quotations" element={<QuotationList />} />
        <Route path="sales/quotations/new" element={<QuotationForm />} />
        <Route path="sales/products" element={<SalesProducts />} />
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
        <Route path="sales/orders/warranty" element={<WarrantyRegister />} />
        <Route path="sales/orders/new" element={<OrderForm />} />
        <Route path="sales/orders/from-civil-boq" element={<CivilOrderFromBoq />} />
        <Route path="sales/orders/from-boq" element={<PanelOrderFromBoq />} />
        <Route path="sales/orders/:id" element={<SalesOrderDetail />} />
        <Route path="o2c" element={<O2cBoard />} />
        <Route path="o2c/orders/:id" element={<ControlTower />} />
        <Route path="production/panel-orders/:id" element={<OrderPanels />} />
        <Route path="production/panel-orders/:id/materials" element={<PanelMaterials />} />
        {/* Department dashboards: the hub, one dashboard per module, the records behind each figure. */}
        <Route path="dashboards" element={<DashboardHub />} />
        <Route path="dashboards/:id" element={<ModuleDashboard />} />
        <Route path="dashboards/:id/drill/:key" element={<DrillPage />} />
        <Route path="sales/orders/:id/edit" element={<OrderForm />} />

        <Route path="sales/handoffs" element={<HandoffBoard />} />
        <Route path="sales/handoffs/:id" element={<HandoffDetail />} />

        {/* Sales screens still served by the generic resource table */}
        <Route path="sales/customers" element={resource("customers")} />
        {/* Customer complaints. Quality and Management read them too;
            the route guard is the permission, not the address. */}
        <Route path="sales/complaints" element={<Complaints />} />
        <Route path="sales/complaints/:id" element={<ComplaintDetail />} />
        {/* Invoices moved to Finance; old links land there. */}
        <Route path="sales/invoices" element={<Navigate to="/accounts/sales-invoices" replace />} />
        <Route path="sales/receipts" element={<ReceiptsRegister />} />
        <Route path="sales/receipts/new" element={<ReceiptForm />} />
        <Route path="costing/analysis" element={<CostAnalysis />} />
        <Route path="sales/receipts/:id" element={<ReceiptForm />} />

        {/* ------------------------- Plant workflow -------------------------- */}
        {/*
          The board's three tabs are three routes. The rail links straight
          to one, back steps between them, and "the requisitions board" is
          a URL somebody can paste into a message.
        */}
        <Route path="workflow" element={<Navigate to="/production/work-orders" replace />} />
        <Route path="workflow/work-orders" element={<Navigate to="/production/work-orders" replace />} />
        {/*
          Requisitions get a real screen rather than a board tab: they are
          created, edited and cancelled here, and a tab that only lists
          them sent people back to the work order to do anything.
        */}
        <Route
          path="workflow/requisitions"
          element={<DeskRedirect kind="requisitions" fallback={<RequisitionList />} />}
        />
        <Route path="workflow/rfqs" element={<DeskRedirect kind="rfqs" fallback={<RfqList />} />} />
        {/* Upload a BOM against one order line, review the Store Master
            match, then commit the BOM and the work order together. */}
        <Route
          path="workflow/orders/:orderId/lines/:lineId/bom"
          element={<BomUpload />}
        />
        {/* One order's material: lines split into work orders, each work order's
            requirement against its locked BOM revision, consolidated by item. */}
        <Route
          path="workflow/orders/:id/materials"
          element={<OrderMaterialPlan />}
        />
        {/* Store issues with no BOM behind them. Under /inventory rather
            than /workflow: they belong to the store, not to the chain. */}
        <Route path="inventory/mro-issues" element={<MroIssueList />} />
        <Route path="inventory/gate-passes" element={<GatePassList />} />
        {/* Overdue returnable gate passes: the Store's and Finance's own paths, one screen. */}
        <Route path="inventory/overdue-returns" element={<OverdueReturns side="store" />} />
        <Route path="accounts/overdue-returns" element={<OverdueReturns side="finance" />} />
        <Route path="accounts/delivery-challans" element={<DeliveryChallans />} />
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
        <Route path="purchase/suppliers/import" element={<SupplierImport />} />
        <Route path="purchase/suppliers/:id" element={<Supplier360 />} />
        <Route path="purchase/desk" element={<PurchaseDesk />} />
        <Route path="purchase/orders/new" element={<PoNew />} />
        <Route path="purchase/service-orders/new" element={<ServicePoNew />} />
        <Route path="purchase/service-orders" element={resource("servicePurchaseOrders")} />
        {/* Purchase works on the store's requisitions (approve, RFQ, PO) and runs RFQs. */}
        <Route path="purchase/requests" element={<RequisitionList />} />
        <Route path="purchase/requests/:id" element={<RequisitionDetail />} />
        <Route path="purchase/rfqs" element={<RfqList />} />
        <Route path="purchase/rfqs/:id/comparison" element={<QuotationComparison />} />
        <Route path="purchase/comparisons" element={<ComparisonList />} />
        <Route path="purchase/comparisons/import" element={<ComparisonImport />} />
        <Route path="purchase/comparisons/:id" element={<ComparisonDetail />} />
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
        {/* Goods receipts are the store's (round 66); the old Purchase addresses open them there. */}
        <Route path="inventory/grns" element={resource("grns")} />
        <Route path="inventory/grns/from-gate" element={<GrnFromGate />} />
        <Route path="inventory/grns/:id" element={<GrnDetail />} />
        <Route path="purchase/grns" element={<Navigate to="/inventory/grns" replace />} />
        <Route path="purchase/grns/from-gate" element={<MovedTo base="/inventory/grns/from-gate" />} />
        <Route path="purchase/grns/:id" element={<MovedTo base="/inventory/grns" param="id" />} />
        <Route path="purchase/bills" element={resource("vendorBills")} />
        <Route path="purchase/bills/:id" element={<VendorBill />} />
        <Route path="accounts/supplier-payments" element={<SupplierPayments />} />
        <Route path="accounts/supplier-payments/:id" element={<SupplierPayments />} />
        <Route path="purchase/reorder" element={<ReorderSuggestions />} />

        {/* ------------------------------- Store ----------------------------- */}
        <Route path="inventory/items" element={resource("items")} />
        <Route path="inventory/material-groups" element={resource("materialGroups")} />
        <Route path="inventory/balances" element={<StockOnHand />} />
        <Route path="inventory/movements/new" element={<StockMovementForm />} />
        <Route path="inventory/ledger" element={<StockLedger />} />
        <Route
          path="inventory/movements"
          element={resource("movements")}
        />
        {/* Low stock is a filter of Stock on hand now — one definition of "low" everywhere. */}
        <Route path="inventory/low-stock" element={<Navigate to="/inventory/balances?filter=low" replace />} />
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
        {/* Round 67: an order inquiry's lines on the costing desk, and its summary. */}
        <Route path="costing/inquiries" element={<InquiryCostingList />} />
        <Route path="costing/inquiries/:id" element={<InquiryCosting />} />
        {/* Sales raises, follows and receives costing requests on its own screens (the desk works them above). */}
        <Route path="sales/costing-requests" element={<CostingRequests side="sales" />} />
        <Route path="sales/costing-requests/:id" element={<CostingRequestDetail side="sales" />} />
        <Route path="accounts/profitability" element={<Profitability />} />
        <Route path="masters/products/:id" element={<ProductDetail />} />
        <Route path="production/flow" element={<Navigate to="/production/work-orders?view=board" replace />} />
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
        {/* Order packages: BOM & Design package + WO package of one order line, one reference. */}
        <Route path="engineering/packages/order/:soId" element={<OrderFolder />} />
        <Route path="production/boms/products" element={<BomCoverage />} />
        <Route path="production/boms/products/:id" element={<ProductBomTracker />} />
        <Route path="production/panel-orders" element={<PanelOrders />} />
        <Route path="production/where-used" element={<WhereUsedPage />} />
        <Route path="production/boms/new" element={<BomEditor />} />
        <Route path="production/boms/:id/edit" element={<BomEditor />} />
        <Route path="production/boms" element={resource("boms")} />
        <Route path="production/boms/:id" element={<BomDetail />} />
        {/* One screen, three views. The old two addresses still work and land on their view,
            so saved links and anything already bookmarked keep going somewhere sensible. */}
        <Route path="production/work-orders" element={<ProductionWorkOrders />} />
        <Route path="production/handovers" element={<Navigate to="/production/work-orders?view=incoming" replace />} />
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
        <Route path="production/mrp/coverage" element={<SupplyCoverage />} />

        {/* ------------------------------- Design ---------------------------- */}
        <Route path="sales/terms-templates" element={<QuotationTerms />} />
        <Route path="sales/inquiries" element={<InquiryList />} />
        <Route path="sales/inquiries/coordination" element={<CoordinationDesk />} />
        <Route path="sales/inquiries/new" element={<InquiryDetail side="sales" create />} />
        <Route path="sales/inquiries/:id" element={<InquiryDetail side="sales" />} />
        <Route path="sales/documents" element={<DocumentInbox side="SALES" />} />
        <Route element={<DesignSurface screens={{
          "/design/orders/:id": <DesignJob />,
          "/design/inquiries/:id": <InquiryDetail side="design" />,
          "/design/library/:id": <DesignLibrary />,
          "/design/packages/:id": <DesignPackageDetail />,
          "/engineering/packages/:id": <OrderPackageDetail />,
          "/engineering/packages/order/:soId": <OrderFolder />,
          "/production/work-orders/:id": <WorkOrderDetail />,
          "/production/boms/:id/cost": <CostSheet />,
          "/production/boms/:id/revisions": <BomRevisions />,
          "/production/boms/:id": <BomDetail />,
          "/costing/work-orders/:id": <WoCostingDetail />,
          "/costing/requests/:id": <CostingRequestDetail />,
          "/costing/inquiries/:id": <InquiryCosting />,
          "/o2c/orders/:id": <ControlTower />,
        }} />}>
          <Route path="design" element={<DesignDesk />} />
          <Route path="design/home" element={<DesignHome />} />
          <Route path="design/workspace" element={<UnifiedDesignWorkspace />} />
          <Route path="design/library" element={<DesignLibrary />} />
          <Route path="design/library/:id" element={<DesignLibrary />} />
          <Route path="costing/workspace" element={<CostingWorkspace />} />
          <Route path="design/documents" element={<DocumentInbox side="DESIGN" />} />
          <Route path="design/orders/:id" element={<DesignJob />} />
          <Route path="design/inquiries" element={<DesignInquiries />} />
          <Route path="design/inquiries/:id" element={<InquiryDetail side="design" />} />
          <Route path="design/my-work" element={<DesignWorkbench view="me" />} />
          <Route path="design/head" element={<DesignWorkbench view="head" />} />
          <Route path="design/packages" element={<DesignPackages />} />
          <Route
            path="design/packages/:id"
            element={<DesignPackageDetail />}
          />
          <Route path="engineering/packages" element={<OrderPackageList />} />
          <Route path="engineering/packages/:id" element={<OrderPackageDetail />} />
        </Route>

        {/* ------------------- Quality, maintenance, dispatch ----------------- */}
        <Route
          path="quality/inspections"
          element={resource("inspections")}
        />
        {/* Registered before :id — "queue" is otherwise read as an inspection id. */}
        <Route path="quality/queue" element={<QualityQueue />} />
        <Route path="quality/rework" element={<ReworkDesk />} />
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
        <Route path="accounts/party-ledger" element={<PartyLedger />} />
        <Route path="accounts/chart" element={resource("chart")} />
        <Route path="accounts/expenses" element={resource("expenses")} />
        <Route path="accounts/wo-billing" element={<Navigate to="/accounts/sales-invoices" replace />} />
        <Route path="accounts/sales-invoices" element={<SalesInvoices />} />
        <Route path="accounts/receivables" element={<Receivables />} />
        {/* Round 71: the same invoices and follow-up log, arranged for the salesperson who chases them. */}
        <Route path="sales/payment-follow-ups" element={<PaymentFollowUps />} />
        <Route path="admin/o2c-policy" element={<O2cPolicy />} />
        <Route path="accounts/receipts" element={<ReceiptsRegister />} />
        <Route path="accounts/po-amendments" element={<PoAmendments />} />
        <Route path="accounts/reports" element={<FinancialReports />} />
        <Route
          path="accounts/receivable-aging"
          element={<FinancialReports />}
        />
        <Route
          path="accounts/payable-aging"
          element={<FinancialReports />}
        />

        {/* ---------------------- Enterprise Finance Portal ------------------ */}
        <Route path="finance-portal" element={<FinanceOverview />} />
        <Route path="finance-portal/vault" element={<FinanceVault />} />
        <Route path="finance-portal/obligations" element={<FinanceObligations />} />
        <Route path="finance-portal/calendar" element={<FinanceCalendar />} />
        <Route path="finance-portal/governance" element={<FinanceGovernance />} />

        <Route path="reports" element={<Reports />} />
        <Route path="reports/employee-performance" element={<EmployeePerformance />} />

        {/* --------------------------- Administration ------------------------ */}
        <Route path="admin/users" element={resource("users")} />
        <Route path="admin/roles" element={resource("roles")} />
        <Route path="admin/access" element={<AccessControl />} />
        <Route
          path="admin/approval-policies"
          element={resource("approvalPolicies")}
        />
        <Route path="admin/approval-config" element={<ApprovalConfig />} />
        <Route path="admin/masters" element={<PlantSetup />} />
        <Route path="admin/audit" element={resource("auditLog")} />
        {/* Company defaults retired: plant documents hold each plant's letterhead,
            GSTIN, bank and signatory; company documents hold the certificates. */}
        <Route path="admin/company-settings" element={<Navigate to="/admin/company-documents" replace />} />
        <Route path="admin/company-documents" element={<CompanyDocuments />} />
        <Route path="admin/mail" element={<MailCentre />} />
        <Route path="admin/performance" element={<PerformancePage />} />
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
    </>
  );
}

/* ------------------------------------------------------------------------------------------
   Fetching a screen's code before it is opened (round 103)
   ------------------------------------------------------------------------------------------ */

let ROUTE_OBJECTS = null;
/** Starts loading the code of the screen(s) an address leads to. Cheap to repeat. */
function preloadPath(pathname) {
  if (!ROUTE_OBJECTS) ROUTE_OBJECTS = createRoutesFromChildren(routes());
  for (const m of matchRoutes(ROUTE_OBJECTS, pathname) || []) preloadElement(m.route.element, 0);
}
/* A route's element can wrap the lazy screen (<Protected><GateShell/></Protected>). */
function preloadElement(el, depth) {
  if (!el || depth > 6) return;
  if (Array.isArray(el)) { for (const c of el) preloadElement(c, depth + 1); return; }
  if (typeof el !== "object") return;
  const load = el.type?.preload;
  if (typeof load === "function") load().catch(() => {});
  preloadElement(el.props?.children, depth + 1);
}

/* The address a link or a module button leads to. */
function targetOf(node) {
  const el = node?.closest?.("a[href], [data-prefetch]");
  if (!el) return null;
  if (el.dataset?.prefetch) return el.dataset.prefetch;
  if (el.target === "_blank" || el.origin !== window.location.origin) return null;
  return el.pathname;
}

function usePrefetchOnIntent() {
  const { user } = useAuth();
  useEffect(() => {
    if (!user) return undefined;
    const seen = new Set();
    const warm = (path) => {
      if (!path || seen.has(path)) return;
      seen.add(path);
      if (path === "/projects" && user.permissions?.includes("projects.read") && getWorkingPlant()) {
        import("./api/projectCards.js").then(m => m.prefetchProjects(user.id || user._id)).catch(() => {});
      }
      try { preloadPath(path); } catch { /* an address no screen answers: nothing to fetch */ }
    };

    /* 1. Intent: the pointer reaches a link, a finger touches one, the keyboard focuses one.
          That is 100–300 ms before the click — about what a screen's chunk takes to arrive. */
    const onIntent = (e) => warm(targetOf(e.target));
    document.addEventListener("pointerover", onIntent, { passive: true });
    document.addEventListener("touchstart", onIntent, { passive: true });
    document.addEventListener("focusin", onIntent);

    return () => {
      document.removeEventListener("pointerover", onIntent);
      document.removeEventListener("touchstart", onIntent);
      document.removeEventListener("focusin", onIntent);
    };
  }, [user]);
}

function PrefetchScreens() {
  useEffect(() => {
    if (hasSession()) {
      // Overlap the requested module's code with verification, never fetch protected records here.
      preloadPath(window.location.pathname);
      // HomeGate chooses the desk, management charts or a plant redirect.
      // Avoid downloading any of them before the assignment is known.
    }
  }, []);
  usePrefetchOnIntent();
  return null;
}

export default function App() {
  return (
    <BrowserRouter>
      <MotionRoot>
        <ToastProvider>
          <AuthProvider>
            <PrefetchScreens />
            <AppRoutes />
          </AuthProvider>
        </ToastProvider>
      </MotionRoot>
    </BrowserRouter>
  );
}

