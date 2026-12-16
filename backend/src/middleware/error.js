import { logger } from '../config/logger.js';
import { AppError } from '../utils/errors.js';

export function notFoundHandler(req, res) {
  res.status(404).json({ data: null, meta: null, error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.originalUrl}` } });
}

export function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  let status = err.status || 500;
  let code = err.code || 'INTERNAL';
  let message = err.message || 'Something went wrong';
  let details = err.details;

  if (err.name === 'MulterError') {
    status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    message = err.code === 'LIMIT_FILE_SIZE' ? 'File exceeds the 25 MB upload limit. Compress or split the file and retry.'
      : err.code === 'LIMIT_FILE_COUNT' ? 'Upload at most 10 files at a time.'
      : 'The upload could not be read. Choose the file again and retry.';
  }
  if (err.name === 'ValidationError') {
    status = 422; code = 'VALIDATION';
    details = Object.entries(err.errors || {}).map(([field, e]) => ({ field, message: e.message }));
    /* Say which fields — "Some fields need attention" alone gives nobody anything to fix. */
    const fields = [...new Set(details.map((d) => d.field.replace(/\.\d+\./g, ' › ').replace(/\./g, ' › ')))];
    message = `Some fields need attention: ${fields.slice(0, 4).join(', ')}${fields.length > 4 ? ' …' : ''}`;
  }
  if (err.name === 'CastError') { status = 400; code = 'BAD_ID'; message = `Invalid ${err.path}`; }
  if (err.code === 11000) {
    status = 409; code = 'DUPLICATE';
    const field = Object.keys(err.keyValue || {})[0];
    message = `${field || 'Value'} "${Object.values(err.keyValue || {})[0]}" already exists`;
  }
  if (err.name === 'ZodError') {
    status = 422; code = 'VALIDATION'; message = 'Some fields need attention';
    details = err.issues?.map((i) => ({ field: i.path.join('.'), message: i.message }));
  }

  if (status >= 500) logger.error({ err, url: req.originalUrl, requestId: req.id, actorId: req.user?._id }, 'request failed');
  else logger.warn({ code, message, url: req.originalUrl }, 'request rejected');

  /*
   * A 500 reaching the browser carries a request id.
   *
   * The frontend replaces any 5xx with its own copy — "Something went wrong at
   * our end" — which is the correct thing to show a salesperson and useless to
   * whoever has to fix it. The id is the thread back to the one line in the
   * server log that says what actually happened, and it survives the frontend's
   * substitution because it is a separate field.
   */
  res.status(status).json({
    data: null,
    meta: null,
    error: {
      code,
      message,
      details: details || null,
      ...(status >= 500 && req.id ? { requestId: req.id } : {})
    }
  });
}

export const isAppError = (e) => e instanceof AppError;
