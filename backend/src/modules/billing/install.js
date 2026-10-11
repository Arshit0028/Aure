import '../../models/documentCentre.js';
import '../../models/plantDocuments.js';
import billingRouter from './routes.js';
import settingsRouter from '../settings/routes.js';

/**
 * Mounts the document centre: WO billing, tax invoice PDF, company settings,
 * brand assets, terms library.
 *
 * In src/app.js, next to the other routers and BEFORE the 404/error handlers:
 *
 *   import { installDocumentCentre } from './modules/billing/install.js';
 *   installDocumentCentre(app);
 *
 * One call, so app.js does not need to know how many routers this is.
 */
export function installDocumentCentre(app) {
  app.use('/api/billing', billingRouter);
  app.use('/api/settings', settingsRouter);
  return app;
}

export default installDocumentCentre;
