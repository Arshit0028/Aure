import { authenticate, requirePermission } from '../../middleware/auth.js';
import { createCostingRouter } from './routes.js';

/** Costing & pricing (/api/costing). Called once in app.js, before the /api routers. */
export function installCosting(app) {
  app.use('/api/costing', createCostingRouter({ authenticate, requirePermission }));
  console.info('[costing] mounted /api/costing');
}
export default installCosting;
