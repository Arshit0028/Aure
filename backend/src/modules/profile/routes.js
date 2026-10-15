import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { badRequest } from '../../utils/errors.js';
import { User } from '../../models/index.js';
import { Holiday } from '../../models/hr.js';
import { uploadFile, destroyFile } from '../../services/fileService.js';
import { recordAudit } from '../../services/audit.js';
import * as hr from '../../services/hr.js';
import * as joining from '../../services/hrOnboarding.js';
import { logger } from '../../config/logger.js';

/**
 * My profile — /api/me, for every signed-in person (no permission needed: it is
 * only ever their own record).
 *
 *   GET    /           login, employee record, leave balances and requests, holidays
 *   PUT    /photo      set the profile photo (JPG / PNG / WebP, up to 2 MB)
 *   DELETE /photo      remove it
 *
 * Leave is applied and cancelled through the existing HR self-service
 * (/api/hr/me/leave), so the approval workflow is unchanged.
 */
const router = Router();
const self = (req, res, next) => { req.authz = { decided: true, rule: 'self' }; next(); };

const PHOTO_MAX = 2 * 1024 * 1024;
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: PHOTO_MAX, files: 1, fields: 5 } }).single('photo');

/* The bytes decide the type, not the name or the browser's label. */
export function imageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString('latin1') === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

router.get('/', authenticate, asyncHandler(async (req, res) => {
  const u = await User.findById(req.user._id).populate('roles', 'name code').populate('plants', 'code name').populate('department', 'name').lean();
  const mine = await hr.me(req.user);
  const e = mine.employee;
  const [onboarding, holidays] = e
    ? await Promise.all([
      joining.myStatus(req.user),
      Holiday.find({ plant: e.plant?._id || e.plant, day: { $gte: hr.istDay() } }).sort({ day: 1 }).limit(6).select('day name kind').lean(),
    ])
    : [null, []];
  const leaveYear = mine.balances?.[0]?.leaveYear || null;
  ok(res, {
    user: {
      _id: u._id, name: u.name, email: u.email, phone: u.phone || null, employeeCode: u.employeeCode || null,
      roles: (u.roles || []).map((r) => r.name), plants: (u.plants || []).map((p) => ({ code: p.code, name: p.name })),
      department: u.department?.name || null, lastLoginAt: u.lastLoginAt || null, createdAt: u.createdAt || null, avatarUrl: u.avatarUrl || null,
    },
    employee: e || null,
    balances: mine.balances || [],
    requests: mine.requests || [],
    holidays,
    leaveYear: leaveYear ? { code: leaveYear, ...hr.leaveYearRange(leaveYear) } : null,
    onboarding,
  });
}));

router.put('/photo', authenticate, self, (req, res, next) => photoUpload(req, res, (err) => {
  if (err?.code === 'LIMIT_FILE_SIZE') return next(badRequest('The photo is larger than 2 MB. Choose a smaller one.'));
  if (err) return next(badRequest('The photo could not be read. Choose a JPG, PNG or WebP image.'));
  next();
}), asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('Choose a photo.');
  const kind = imageKind(req.file.buffer);
  if (!kind) throw badRequest('Use a JPG, PNG or WebP photo.');
  const asset = await uploadFile({
    file: { ...req.file, mimetype: kind.mime, originalname: `profile-${req.user._id}.${kind.ext}` },
    category: 'users', entityType: 'User', entityId: req.user._id, user: req.user, notes: 'Profile photo',
  });
  const before = await User.findById(req.user._id).select('avatar').lean();
  await User.updateOne({ _id: req.user._id }, { $set: { avatar: asset._id, avatarUrl: asset.secureUrl } });
  if (before?.avatar) await destroyFile(before.avatar, req.user).catch((err) => logger.warn({ err }, 'old profile photo not removed'));
  await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'User', entityId: req.user._id, actor: req.user, ip: req.ip, message: 'Profile photo changed' });
  ok(res, { avatarUrl: asset.secureUrl });
}));

router.delete('/photo', authenticate, self, asyncHandler(async (req, res) => {
  const before = await User.findById(req.user._id).select('avatar').lean();
  await User.updateOne({ _id: req.user._id }, { $unset: { avatar: 1, avatarUrl: 1 } });
  if (before?.avatar) await destroyFile(before.avatar, req.user).catch((err) => logger.warn({ err }, 'old profile photo not removed'));
  await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'User', entityId: req.user._id, actor: req.user, ip: req.ip, message: 'Profile photo removed' });
  ok(res, { avatarUrl: null });
}));

export default router;
