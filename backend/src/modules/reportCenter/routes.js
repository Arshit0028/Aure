import { Router } from 'express';
import * as rc from '../../services/reportCenter.js';
import { recordAudit } from '../../services/audit.js';

/**
 *   GET /api/report-center/catalogue                     reports, their basis, period presets (Indian FY)
 *   GET /api/report-center/:key?from=&to=&plant=          rows, totals, integrity checks, checksum
 *   GET /api/report-center/:key/csv?from=&to=&plant=      the same as CSV (UTF-8, Excel-safe) — audit-logged
 */
export function createReportCenterRouter({ authenticate, requirePermission, service = rc }) {
  const r = Router();
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  r.use(authenticate, requirePermission('reports.read'));

  r.get('/catalogue', run(async (req, res) => res.json({ data: { reports: service.catalogue(), presets: service.presets() }, meta: null, error: null })));
  r.get('/:key/csv', run(async (req, res) => {
    const result = await service.runReport(req.params.key, req.query, req.user);
    const name = `${result.report.key}${result.meta.from ? `_${result.meta.from}_${result.meta.to}` : `_${result.meta.generatedAt.slice(0, 10)}`}.csv`;
    await recordAudit({
      action: 'EXPORT', module: 'reports', entityType: 'Report', entityNumber: result.report.key, actor: req.user,
      message: `CSV export ${result.report.label} · ${result.meta.from || ''}–${result.meta.to || ''} · ${result.meta.plant} · ${result.meta.rowCount} rows · checksum ${result.meta.checksum}`,
    }).catch(() => {});
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Report-Checksum', result.meta.checksum);
    res.send(service.toCsv(result));
  }));
  r.get('/:key', run(async (req, res) => res.json({ data: await service.runReport(req.params.key, req.query, req.user), meta: null, error: null })));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    if (status >= 500 && !err.expose) console.error('[report-center]', req.originalUrl, err);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || err.expose ? err.message : 'The report could not be produced. It has been logged.', code: err.code || 'ERROR' } });
  });
  return r;
}

export function installReportCenter(app, { authenticate, requirePermission }) {
  app.use('/api/report-center', createReportCenterRouter({ authenticate, requirePermission }));
}
export default createReportCenterRouter;
