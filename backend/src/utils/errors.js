export class AppError extends Error {
  constructor(message, status = 400, code = 'BAD_REQUEST', details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const badRequest = (m, d) => new AppError(m, 400, 'BAD_REQUEST', d);
export const unauthorized = (m = 'Sign in to continue') => new AppError(m, 401, 'UNAUTHORIZED');
export const forbidden = (m = 'You do not have permission for this action') => new AppError(m, 403, 'FORBIDDEN');
export const notFound = (m = 'Not found') => new AppError(m, 404, 'NOT_FOUND');
export const conflict = (m, d) => new AppError(m, 409, 'CONFLICT', d);
export const unprocessable = (m, d) => new AppError(m, 422, 'UNPROCESSABLE', d);
