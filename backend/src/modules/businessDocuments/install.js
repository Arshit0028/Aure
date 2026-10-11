import { authenticate, requirePermission } from '../../middleware/auth.js';
import { createBusinessDocumentsRouter } from './routes.js';
import { installPoGate, gatePolicy } from './poGate.js';
import { scannerConfig } from '../../services/documents/malwareScan.js';
import { maxBytes } from '../../services/documents/businessDocuments.js';

/**
 * Business documents: the register's API and the confirm-needs-a-PO gate.
 *
 * Call once in app.js, right after installSalesLifecycle(app) — i.e. after
 * plantContext and before the sales v2, workflow and /api routers:
 *
 *   import { installBusinessDocuments } from "./modules/businessDocuments/install.js";
 *   installBusinessDocuments(app);
 *
 * (backend/src/seed/patchAppBusinessDocuments.js makes exactly that edit.)
 */
export function installBusinessDocuments(app) {
  app.use('/api/business-documents', createBusinessDocumentsRouter({ authenticate, requirePermission }));
  const gated = installPoGate(app, { authenticate });

  const scan = scannerConfig();
  console.info(
    `[business-documents] mounted /api/business-documents · max ${maxBytes() / 1024 / 1024} MB · ` +
    `virus scan ${scan.enabled ? `clamav ${scan.host}:${scan.port}${scan.required ? ' (required)' : ''}` : 'off'} · ` +
    `PO gate ${gatePolicy()} on ${gated.join(', ')}`,
  );
}

export default installBusinessDocuments;
