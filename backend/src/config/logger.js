import pino from 'pino';
import { env } from './env.js';

/**
 * pino-pretty is a dev convenience only. If it is not installed (or we are in
 * test/production) fall back to plain JSON rather than crashing at import time.
 */
function prettyTransport() {
  if (env.nodeEnv !== 'development') return undefined;
  try {
    return { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } };
  } catch {
    return undefined;
  }
}

let instance;
try {
  instance = pino({ level: env.nodeEnv === 'test' ? 'silent' : 'info', transport: prettyTransport() });
} catch {
  instance = pino({ level: env.nodeEnv === 'test' ? 'silent' : 'info' });
}

export const logger = instance;
