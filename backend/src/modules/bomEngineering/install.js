import { authenticate, requirePermission } from '../../middleware/auth.js';
import { createBomEngineeringRouter } from './routes.js';
import { installInvoiceTransport } from '../invoiceTransport/routes.js';
import { installReportCenter } from '../reportCenter/routes.js';
import { installHr } from '../hr/routes.js';
import { installMail } from '../mail/routes.js';
import { installOperations } from '../operations/routes.js';
import { installVisibility } from '../visibility/routes.js';
import { installAccessControl } from '../accessControl/routes.js';
import { installCustomerReceipts } from '../customerReceipts/routes.js';
import { installCostGate } from '../costGate/routes.js';

/** Standard BOMs, work-order BOM changes, and profit per work order (/api/bom-engineering). */
export function installBomEngineering(app) {
  app.use('/api/bom-engineering', createBomEngineeringRouter({ authenticate, requirePermission }));
  /* Transport details (LR, vehicle, e-way bill) completed on a posted invoice. */
  installInvoiceTransport(app, { authenticate, requirePermission });
  /* Audit-grade reports and CSV exports. */
  installReportCenter(app, { authenticate, requirePermission });
  /* HRMS (/api/hr): employees, attendance, leave, holidays, self-service. */
  installHr(app, { authenticate, requirePermission });
  /* Mail centre (/api/mail): sender rules, e-mail verification codes, archive BCC, history, PO mail. */
  installMail(app, { authenticate, requirePermission });
  /* MRP plan, dispatch of released work orders, printed gate passes and dispatch notes. */
  installOperations(app, { authenticate, requirePermission });
  /* Record ownership: who sees whose leads, quotations, orders, POs. */
  installVisibility(app, { authenticate, requirePermission });
  /* Divisions, exceptions, the access policy switch, denied attempts. */
  installAccessControl(app, { authenticate, requirePermission });
  /* Customer receipts (/api/sales/receipts) — before sales v2, which has no receipts route. */
  installCustomerReceipts(app, { authenticate, requirePermission });
  /* Cost analysis, the gate security desk, MRO returns, own recent activity, batches on receipt. */
  installCostGate(app, { authenticate, requirePermission });
  console.info('[bom-engineering] mounted /api/bom-engineering · /api/invoice-transport · /api/report-center · /api/hr · /api/mail · /api/mrp · /api/dispatch · /api/print · /api/visibility · /api/access · /api/sales/receipts · /api/cost-analysis · /api/gate · /api/mro');
}
export default installBomEngineering;
