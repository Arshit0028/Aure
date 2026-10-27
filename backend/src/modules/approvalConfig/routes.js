import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import cfg from '../../services/approvalConfig.js';

/**
 * Setup › Approval configuration — /api/approval-config
 *
 *   GET  /                                   document types, their rules and approvers; PR routing; PO amendment authority
 *   PUT  /document-types/:documentType       { rules: [{ _id?, name, enabled, minAmount, maxAmount, steps: [...] }], reason }
 *   PUT  /po-amendment-authority             { users: [id], separatelyAuthorise: [id], reason }
 *
 * Reading needs admin.read; changing needs admin.update. Every change is audited with its reason.
 */
const router = Router();
router.use(authenticate);

router.get('/', requirePermission('admin.read'), asyncHandler(async (req, res) => ok(res, await cfg.getConfig())));

router.put('/document-types/:documentType', requirePermission('admin.update'), asyncHandler(async (req, res) => {
  ok(res, await cfg.saveRules({ documentType: req.params.documentType, rules: req.body?.rules, reason: req.body?.reason, actor: req.user }));
}));

router.put('/po-amendment-authority', requirePermission('admin.update'), asyncHandler(async (req, res) => {
  ok(res, await cfg.setAmendmentAuthority({ users: req.body?.users, separatelyAuthorise: req.body?.separatelyAuthorise, reason: req.body?.reason, actor: req.user }));
}));

export default router;
