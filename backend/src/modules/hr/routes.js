import express, { Router } from 'express';
import mongoose from 'mongoose';
import * as hr from '../../services/hr.js';
import * as access from '../../services/hrAccess.js';
import { currentPlantScope } from '../../tenancy/plantScope.js';
import * as joining from '../../services/hrOnboarding.js';
import * as bio from '../../services/biometric/hrView.js';
import * as bioExport from '../../services/biometric/export.js';
import * as bioMonths from '../../services/biometric/months.js';

/**
 * HRMS — /api/hr
 *
 *   dashboard, employees (+ status, bank reveal, balances, leave adjustments),
 *   attendance (day register, mark, from production, month summary),
 *   leave (list, apply on behalf, decide, cancel), leave types, holidays,
 *   reference lists, and self-service (/me) for any employee with an ERP login.
 *
 *   hr.read     see HR            hr.create  add employees, apply leave for others
 *   hr.update   edit, attendance  hr.approve decide leave, exits, PAN / bank, adjustments
 * A reporting manager may decide their own team's leave without hr.approve.
 *
 * Joining (services/hrOnboarding.js):
 *   POST /onboard                          new joiner: employee + login (User ID, temporary password, roles, plant)
 *                                          — hr.approve or admin.update, because it hands out access
 *   GET  /onboarding                       joining queue + logins not on the rolls        hr.read
 *   POST /onboarding/link                  put an existing login on the rolls             hr.create
 *   POST /employees/:id/onboarding         verify / return the person's details           hr.update
 *   POST /employees/:id/reset-password     new temporary password                         hr.approve | admin.update
 *   GET/PUT /me/profile, POST /me/profile/submit, GET /me/onboarding   the person's own details (no HR permission)
 */
export function createHrRouter({ authenticate, requirePermission, service = hr }) {
  const r = Router();
  const json = express.json({ limit: '512kb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
  const has = (req, p) => Boolean(req.user?.permissionSet?.has?.(p));
  const can = (...p) => requirePermission(...p);
  r.use(authenticate);

  /* Self-service: the only record written is the signed-in person's own (decided by identity, not permission). */
  const self = (req, res, next) => { req.authz = { decided: true, rule: 'self' }; next(); };
  r.get('/me', run(async (req, res) => send(res, await service.me(req.user))));
  r.post('/me/leave', self, json, run(async (req, res) => {
    const mine = await service.me(req.user);
    if (!mine.employee) throw Object.assign(new Error('Your login is not linked to an employee record. Ask HR.'), { status: 409, expose: true });
    send(res, await service.applyLeave({ ...req.body, employee: mine.employee._id }, req.user), 201);
  }));
  r.post('/me/leave/:id/cancel', self, json, run(async (req, res) => send(res, await service.cancelLeave({ id: req.params.id, reason: req.body?.reason }, req.user))));
  r.get('/me/onboarding', run(async (req, res) => send(res, await joining.myStatus(req.user))));
  r.get('/me/profile', run(async (req, res) => send(res, await joining.myProfile(req.user))));
  r.put('/me/profile', self, json, run(async (req, res) => send(res, await joining.saveMyProfile({ actor: req.user, body: req.body || {} }))));
  r.post('/me/profile/submit', self, json, run(async (req, res) => send(res, await joining.saveMyProfile({ actor: req.user, body: req.body || {}, submit: true }))));
  r.get('/leave-types', run(async (req, res) => send(res, await service.leaveTypes())));
  r.get('/holidays', run(async (req, res) => send(res, await service.listHolidays(req.query))));
  /* The coming holidays for the dashboards — every signed-in user, within their plant scope. */
  r.get('/holidays/upcoming', run(async (req, res) => send(res, await service.upcomingHolidays(req.query, req.user))));
  /* managers decide their team's leave; HR decides anyone's */
  r.post('/leave/:id/decision', json, run(async (req, res) => send(res, await service.decideLeave({ id: req.params.id, approve: req.body?.approve === true, note: req.body?.note }, req.user, { approveAll: has(req, 'hr.approve') }))));
  r.post('/leave/:id/cancel', json, run(async (req, res) => send(res, await service.cancelLeave({ id: req.params.id, reason: req.body?.reason }, req.user, { approveAll: has(req, 'hr.approve') }))));

  /* Users & access: the ERP logins and their roles / plants — managed from HR, audited. */
  r.get('/access/users', can('hr.read', 'admin.read'), run(async (req, res) => send(res, await access.listUsers(req.query, { lifecycle: has(req, 'hr.read') }))));
  r.get('/access/roles', can('hr.read', 'admin.read'), run(async (req, res) => send(res, await access.roles(req.user))));
  r.patch('/access/users/:id', can('hr.approve', 'admin.update'), json, run(async (req, res) => send(res, await access.updateAccess({ userId: req.params.id, body: req.body || {}, actor: req.user }))));

  r.get('/dashboard', can('hr.read'), run(async (req, res) => send(res, await service.dashboard(req.query))));
  r.get('/reference', can('hr.read'), run(async (req, res) => {
    /* Plants: the ones this person can put an employee in right now (assigned, narrowed to the working plant).
       Logins to link: only those their plants reach. */
    const scope = await currentPlantScope();
    const hrScope = await access.hrPlantScope();
    const [plants, departments, shifts, allUsers, acc] = await Promise.all([
      mongoose.models.Plant.find(scope ? { _id: { $in: scope.ids } } : {}).select('code name').sort({ code: 1 }).lean(),
      mongoose.models.Department.find({}).select('code name').sort({ name: 1 }).lean(),
      mongoose.models.Shift ? mongoose.models.Shift.find({}).select('code name startTime endTime').lean() : [],
      mongoose.models.User.find({}).select('name email roles').populate('roles', 'code').sort({ name: 1 }).limit(1000).lean(),
      hrScope && mongoose.models.UserPlantAccess ? mongoose.models.UserPlantAccess.find({}).select('user allPlants plants').lean() : [],
    ]);
    const accOf = new Map(acc.map((a) => [String(a.user), a]));
    const users = allUsers.filter((u) => access.plantReach({ scopeIds: hrScope, access: accOf.get(String(u._id)), roleCodes: (u.roles || []).map((x) => x.code) }) !== 'NONE')
      .map((u) => ({ _id: u._id, name: u.name, email: u.email }));
    send(res, { plants, departments, shifts, users, allPlants: !hrScope });
  }));

  r.get('/onboarding', can('hr.read'), run(async (req, res) => send(res, await joining.queue())));
  r.post('/onboard', can('hr.approve', 'admin.update'), json, run(async (req, res) => send(res, await joining.onboard({ body: req.body || {}, actor: req.user }), 201)));
  r.post('/onboarding/link', can('hr.create'), json, run(async (req, res) => send(res, await joining.linkLogin({ userId: req.body?.user, plant: req.body?.plant, actor: req.user }), 201)));
  r.post('/employees/:id/onboarding', can('hr.update'), json, run(async (req, res) => send(res, await joining.review({ id: req.params.id, decision: req.body?.decision, note: req.body?.note, actor: req.user }))));
  r.post('/employees/:id/reset-password', can('hr.approve', 'admin.update'), json, run(async (req, res) => send(res, await joining.resetPassword({ employeeId: req.params.id, actor: req.user }))));

  r.get('/employees', can('hr.read'), run(async (req, res) => send(res, await service.listEmployees(req.query))));
  r.post('/employees', can('hr.create'), json, run(async (req, res) => send(res, await service.createEmployee(req.body, req.user), 201)));
  r.get('/employees/:id', can('hr.read'), run(async (req, res) => send(res, await service.getEmployee(req.params.id, { sensitive: has(req, 'hr.approve') }))));
  r.patch('/employees/:id', can('hr.update'), json, run(async (req, res) => send(res, await service.updateEmployee(req.params.id, req.body, req.user))));
  r.post('/employees/:id/status', can('hr.approve'), json, run(async (req, res) => send(res, await service.changeStatus(req.params.id, req.body || {}, req.user))));
  r.get('/employees/:id/bank', can('hr.approve'), run(async (req, res) => send(res, await service.revealBankAccount(req.params.id, req.user))));
  r.get('/employees/:id/balances', can('hr.read'), run(async (req, res) => send(res, await service.balances(req.params.id, req.query.year))));
  r.post('/employees/:id/leave-adjustments', can('hr.approve'), json, run(async (req, res) => send(res, await service.adjustLeave({ ...req.body, employee: req.params.id }, req.user), 201)));

  r.get('/attendance/day', can('hr.read'), run(async (req, res) => send(res, await service.dayRegister(req.query))));
  r.put('/attendance/day', can('hr.update'), json, run(async (req, res) => send(res, await service.markAttendance(req.body || {}, req.user))));
  r.post('/attendance/from-production', can('hr.update'), json, run(async (req, res) => send(res, await service.fillFromProduction(req.body || {}, req.user))));
  r.post('/attendance/from-biometric', can('hr.update'), json, run(async (req, res) => send(res, await service.fillFromBiometric(req.body || {}, req.user))));
  r.get('/attendance/month', can('hr.read'), run(async (req, res) => send(res, await service.monthSummary(req.query))));

  r.get('/leave', can('hr.read'), run(async (req, res) => send(res, await service.listLeave(req.query))));
  r.post('/leave', can('hr.create'), json, run(async (req, res) => send(res, await service.applyLeave(req.body || {}, req.user), 201)));
  r.post('/leave-types', can('hr.approve'), json, run(async (req, res) => send(res, await service.saveLeaveType(req.body || {}, req.user))));
  r.post('/holidays', can('hr.update'), json, run(async (req, res) => send(res, await service.addHoliday(req.body || {}, req.user), 201)));
  r.post('/holidays/bulk', can('hr.update'), json, run(async (req, res) => send(res, await service.addHolidays(req.body || {}, req.user), 201)));
  r.patch('/holidays/:id', can('hr.update'), json, run(async (req, res) => send(res, await service.updateHoliday(req.params.id, req.body || {}, req.user))));
  r.delete('/holidays/:id', can('hr.update'), run(async (req, res) => send(res, await service.removeHoliday(req.params.id, req.user, { everyPlant: req.query.everyPlant === '1' }))));

  /* Biometric (round 119): what the OnTime bridge delivered — kept apart from the employee records above. */
  r.get('/biometric/today', can('hr.read'), run(async (req, res) => send(res, await bio.today())));
  r.get('/biometric/status', can('hr.read'), run(async (req, res) => send(res, await bio.status())));
  r.get('/biometric/day', can('hr.read'), run(async (req, res) => send(res, await bio.dayRegister(req.query))));
  r.get('/biometric/month', can('hr.read'), run(async (req, res) => {
    const summary = await bio.monthSummary(req.query);
    send(res, { ...summary, saved: summary.month ? await bioMonths.headerOf(summary.month) : null });
  }));
  r.get('/biometric/records', can('hr.read'), run(async (req, res) => send(res, await bio.records(req.query))));
  r.get('/biometric/punches', can('hr.read'), run(async (req, res) => send(res, await bio.punchLog(req.query))));
  r.get('/biometric/employees', can('hr.read'), run(async (req, res) => send(res, await bio.employees(req.query))));
  r.get('/biometric/export.xlsx', can('hr.read'), run(async (req, res) => {
    const { buffer, filename } = await bioExport.workbook(req.query);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }));
  /* Saved months (round 121): close a month into a register that later OnTime data does not change. */
  r.get('/biometric/months', can('hr.read'), run(async (req, res) => {
    const out = await bioMonths.listMonths();
    send(res, { ...out, canClose: Boolean(out.canClose && has(req, 'hr.approve')) });
  }));
  r.get('/biometric/months/:month', can('hr.read'), run(async (req, res) => send(res, await bioMonths.savedMonth(req.params.month, req.query))));
  r.get('/biometric/months/:month/check', can('hr.approve'), run(async (req, res) => send(res, await bioMonths.checkMonth(req.params.month))));
  r.post('/biometric/months/:month/close', can('hr.approve'), run(async (req, res) => send(res, await bioMonths.closeMonth(req.params.month, req.user), 201)));
  r.post('/biometric/months/:month/reopen', can('hr.approve'), json, run(async (req, res) => send(res, await bioMonths.reopenMonth(req.params.month, req.body?.reason, req.user))));
  r.get('/biometric/months/:month/export.xlsx', can('hr.read'), run(async (req, res) => {
    const { buffer, filename } = await bioExport.savedWorkbook(req.params.month, req.query);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }));
  r.get('/biometric/employee-months/:employee', can('hr.read'), run(async (req, res) => send(res, await bioMonths.employeeMonths(req.params.employee))));
  /* Names, devices and plants: hr.update. What a status code means decides leave and absence: hr.approve. */
  r.put('/biometric/settings', can('hr.update'), json, run(async (req, res) => send(res, await bio.saveSettings(req.body || {}, req.user, { canDecideCodes: has(req, 'hr.approve') }))));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (err.name === 'ValidationError' ? 400 : 500);
    if (status >= 500 && !err.expose) console.error('[hr]', req.method, req.originalUrl, err);
    const message = err.name === 'ValidationError' ? `Check: ${Object.keys(err.errors || {}).join(', ')}` : (status < 500 || err.expose ? err.message : 'Something went wrong.');
    res.status(status).json({ data: null, meta: null, error: { message, code: err.code || 'ERROR', ...(Array.isArray(err.problems) ? { problems: err.problems } : {}) } });
  });
  return r;
}

export function installHr(app, { authenticate, requirePermission }) {
  /* Sign in with a User ID (NEMR001-0007) as well as an e-mail: mounted before the auth router. */
  app.post('/api/auth/login', joining.resolveLoginId);
  app.use('/api/hr', createHrRouter({ authenticate, requirePermission }));
}
export default createHrRouter;
