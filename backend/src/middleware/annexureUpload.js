import multer from 'multer';
import {AppError, badRequest} from '../utils/errors.js';

export function annexureUpload(label, maxBytes, fields = {}) {
  const parse = multer({
    storage: multer.memoryStorage(),
    limits: {...fields, files: 1, fileSize: maxBytes}
  }).single('file');

  return (req, res, next) => parse(req, res, error => {
    if (error?.code === 'LIMIT_FILE_SIZE') {
      return next(new AppError(label+' must be '+maxBytes/(1024*1024)+' MB or smaller.',413,error.code));
    }
    if (error?.code === 'LIMIT_FIELD_VALUE') {
      return next(new AppError('The attached form data is too large. Reduce the review details and retry.',413,error.code));
    }
    if (error?.code === 'LIMIT_FILE_COUNT') return next(badRequest('Choose one file at a time.'));
    next(error);
  });
}
