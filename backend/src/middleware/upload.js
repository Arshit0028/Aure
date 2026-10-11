import multer from 'multer';
import { MAX_BYTES } from '../services/fileService.js';

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 10 }
});
