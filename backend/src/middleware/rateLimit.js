import rateLimit from 'express-rate-limit';

export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { data: null, meta: null, error: { code: 'RATE_LIMIT', message: 'Too many requests — slow down and retry shortly' } }
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  message: { data: null, meta: null, error: { code: 'RATE_LIMIT', message: 'Too many sign-in attempts. Try again in 15 minutes.' } }
});

export const aiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 20 });
