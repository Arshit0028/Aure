import { Router } from "express";
import authRoutes from "./auth/routes.js";
import adminRoutes from "./admin/routes.js";
import mastersRoutes from "./masters/routes.js";
import purchaseRoutes from "./purchase/routes.js";
import inventoryRoutes from "./inventory/routes.js";
import productionRoutes from "./production/routes.js";
import designRoutes from "./design/routes.js";
import qualityRoutes from "./quality/routes.js";
import maintenanceRoutes from "./maintenance/routes.js";
import dispatchRoutes from "./dispatch/routes.js";
import accountsRoutes from "./accounts/routes.js";
import approvalsRoutes from "./approvals/routes.js";
import approvalConfigRoutes from "./approvalConfig/routes.js";
import filesRoutes from "./files/routes.js";
import aiRoutes from "./ai/routes.js";
import profileRoutes from "./profile/routes.js";
import dashboardRoutes from "./dashboard/routes.js";
import dashboardsRoutes from "./dashboards/routes.js";
import reportsRoutes from "./reports/routes.js";
import storeRoutes from "./store/routes.js";
import notificationRoutes from "./notifications/routes.js";
import complaintRoutes from "./complaints/routes.js";
import workflowRoutes from "./workflow/routes.js";
import orderPackageRoutes from "./orderPackages/routes.js";
import panelOrderRoutes from "./panelOrders/routes.js";

export const apiRouter = Router();

apiRouter.use("/auth", authRoutes);
apiRouter.use("/admin", adminRoutes);
apiRouter.use("/masters", mastersRoutes);
/*
 * ./sales/v2/routes.js (GET/POST /api/sales/check) is no longer mounted: it
 * answered with hard-coded sample sales ("paid", fixed amounts) to any signed-in
 * user. Nothing in the client calls it; the real sales API is mounted by
 * salesV2.install.js.
 */
apiRouter.use("/purchase", purchaseRoutes);
apiRouter.use("/inventory", inventoryRoutes);
apiRouter.use("/production", productionRoutes);
apiRouter.use("/design", designRoutes);
apiRouter.use("/quality", qualityRoutes);
apiRouter.use("/maintenance", maintenanceRoutes);
apiRouter.use("/dispatch", dispatchRoutes);
apiRouter.use("/accounts", accountsRoutes);
apiRouter.use("/approvals", approvalsRoutes);
apiRouter.use("/approval-config", approvalConfigRoutes);
apiRouter.use("/files", filesRoutes);
apiRouter.use("/ai", aiRoutes);
/* My profile: the signed-in person's own login, photo, leave (no permission needed). */
apiRouter.use("/me", profileRoutes);
apiRouter.use("/dashboard", dashboardRoutes);
/* Department dashboards: one engine, every module (services/dashboards). */
apiRouter.use("/dashboards", dashboardsRoutes);
apiRouter.use("/reports", reportsRoutes);

/**
 * The cross-department chain: order → production → store → purchase.
 *
 * Mounted last because it reads and writes documents the module routers above
 * own. Nothing here shadows those routes — it adds the connective endpoints
 * that no single module can host, and the module routers stay the only place
 * that posts stock or money.
 */
/**
 * The store's own documents: MRO issues, gate passes, and the inward gate
 * register. Mounted separately from /inventory, which is the generic CRUD and
 * ledger surface, and separately from /workflow, which is the cross-department
 * chain. These belong to one desk.
 */
apiRouter.use("/store", storeRoutes);

/*
 * The bell. Every module writes here; each person reads only their own rows —
 * which is why these routes carry no permission guard and say so at each one.
 */
apiRouter.use("/notifications", notificationRoutes);

/* Customer complaints: Sales raises them, Quality and Management can read them. */
apiRouter.use("/complaints", complaintRoutes);

/* Order packages: the BOM & Design package and WO package of a sales-order line, one reference. */
apiRouter.use("/order-packages", orderPackageRoutes);
apiRouter.use("/panel-orders", panelOrderRoutes);

apiRouter.use("/workflow", workflowRoutes);
