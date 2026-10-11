import { authenticate, requirePermission } from '../../middleware/auth.js';
import { createProductCatalogRouter } from './routes.js';

/** Call once in app.js, next to the other install*(app) calls, before the /api routers. */
export function installProductCatalog(app) {
  app.use('/api/product-catalog', createProductCatalogRouter({ authenticate, requirePermission }));
  console.info('[product-catalog] mounted /api/product-catalog/filters');
}
export default installProductCatalog;
