import multer from 'multer';
import {AppError, badRequest} from '../utils/errors.js';

export function annexureUpload(label, maxBytes, fields = {}, count = 1) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {...fields, files: count, fileSize: maxBytes}
  });
  const parse=count===1?upload.single('file'):upload.array('file',count);

  return (req, res, next) => parse(req, res, error => {
    if (error?.code === 'LIMIT_FILE_SIZE') {
      return next(new AppError(label+' must be '+maxBytes/(1024*1024)+' MB or smaller.',413,error.code));
    }
    if (error?.code === 'LIMIT_FIELD_VALUE') {
      return next(new AppError('The attached form data is too large. Reduce the review details and retry.',413,error.code));
    }
    if (error?.code === 'LIMIT_FILE_COUNT') return next(badRequest(count===1?'Choose one file at a time.':'Select up to '+count+' files.'));
    next(error);
  });
}
