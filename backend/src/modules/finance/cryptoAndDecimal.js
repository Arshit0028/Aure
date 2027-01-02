import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { derivedSecret } from '../../config/env.js';

/**
 * Exact decimal monetary arithmetic, AES-256-GCM encryption at rest,
 * SHA-256 hashing and canonical tamper-evident audit chain helpers for
 * the Enterprise Finance Portal.
 *
 * All financial values are parsed from exact decimal strings into BigInt
 * minor units (e.g. paise / cents) and MongoDB Decimal128 — never relying
 * on binary floating-point addition or multiplication.
 */

const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW', 'VND', 'CLP', 'IDR']);
const THREE_DECIMAL_CURRENCIES = new Set(['KWD', 'BHD', 'OMR', 'JOD', 'TND']);

export function currencyDecimals(currency = 'INR') {
  const c = String(currency || 'INR').trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(c)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(c)) return 3;
  return 2;
}

/**
 * Parses a decimal string, Decimal128, BigInt, or finite number into exact
 * integer minor units (BigInt). Rejects NaN, Infinity, or malformed inputs.
 */
export function parseDecimalToMinor(value, decimals = 2) {
  if (value === null || value === undefined || value === '') return null;
  let str;
  if (typeof value === 'bigint') return value;
  if (value instanceof mongoose.Types.Decimal128 || value?._bsontype === 'Decimal128') {
    str = value.toString();
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Invalid non-finite monetary amount');
    str = value.toFixed(decimals);
  } else {
    str = String(value).replace(/,/g, '').replace(/[₹$€£\s]/g, '').trim();
  }
  if (!str) return null;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(str);
  if (!match) throw new Error(`Invalid monetary amount: "${value}"`);
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2];
  const fracRaw = match[3] || '';
  const scale = Math.max(0, Math.min(6, Number(decimals) || 0));
  if (scale === 0) {
    const roundUp = fracRaw.length > 0 && Number(fracRaw[0]) >= 5 ? 1n : 0n;
    return sign * (BigInt(whole) + roundUp);
  }
  const padded = fracRaw.padEnd(scale + 1, '0');
  const kept = padded.slice(0, scale);
  const nextDigit = Number(padded[scale] || '0');
  const base = BigInt(whole) * (10n ** BigInt(scale)) + BigInt(kept);
  const rounded = nextDigit >= 5 ? base + 1n : base;
  return sign * rounded;
}

/** Formats exact BigInt minor units into a canonical fixed-scale decimal string (e.g. "2500000.00"). */
export function minorToDecimalString(minor, decimals = 2) {
  if (minor === null || minor === undefined) return null;
  const n = typeof minor === 'bigint' ? minor : BigInt(String(minor));
  const scale = Math.max(0, Math.min(6, Number(decimals) || 0));
  const neg = n < 0n;
  const abs = neg ? -n : n;
  if (scale === 0) return `${neg ? '-' : ''}${abs.toString()}`;
  const factor = 10n ** BigInt(scale);
  const whole = abs / factor;
  const frac = (abs % factor).toString().padStart(scale, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

/** Converts a monetary input into { minor: String, decimalString: String, decimal128: Decimal128, decimals: Number }. */
export function normalizeMoney(value, currency = 'INR') {
  const decimals = currencyDecimals(currency);
  const minor = parseDecimalToMinor(value, decimals);
  if (minor === null) return null;
  const decimalString = minorToDecimalString(minor, decimals);
  return {
    minor: minor.toString(),
    decimalString,
    decimal128: mongoose.Types.Decimal128.fromString(decimalString),
    decimals,
  };
}

/** Exact summation of minor-unit string/BigInt values with zero floating-point drift. */
export function sumMinorUnits(items = [], currency = 'INR') {
  const decimals = currencyDecimals(currency);
  let total = 0n;
  for (const item of items) {
    if (item === null || item === undefined || item === '') continue;
    total += typeof item === 'bigint' ? item : BigInt(String(item));
  }
  return {
    minor: total.toString(),
    decimalString: minorToDecimalString(total, decimals),
    decimals,
  };
}

/** Exact comparison between two minor-unit values (-1, 0, 1). */
export function compareMinorUnits(a, b) {
  const x = typeof a === 'bigint' ? a : BigInt(String(a || '0'));
  const y = typeof b === 'bigint' ? b : BigInt(String(b || '0'));
  return x < y ? -1 : x > y ? 1 : 0;
}

/* ----------------------------- Encryption at Rest ----------------------------- */

function financeAesKey() {
  const raw = String(process.env.FINANCE_DATA_KEY || process.env.HR_DATA_KEY || '').trim();
  if (raw) {
    const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (buf.length === 32) return buf;
  }
  return crypto.createHash('sha256').update(derivedSecret('finance-portal-at-rest')).digest();
}

/** AES-256-GCM authenticated encryption for sensitive financial metadata at rest. */
export function sealFinanceSecret(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const text = typeof plain === 'string' ? plain : JSON.stringify(plain);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', financeAesKey(), iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `fv1.${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

export function unsealFinanceSecret(sealed) {
  if (!sealed || typeof sealed !== 'string') return null;
  if (!sealed.startsWith('fv1.')) return sealed;
  const parts = sealed.split('.');
  if (parts.length !== 4) return null;
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const enc = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', financeAesKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

/* --------------------- Hashing & Tamper-Evident Audit Chain --------------------- */

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Canonical deterministic JSON serialization (keys sorted recursively) for audit chain hashes. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value instanceof mongoose.Types.ObjectId) return JSON.stringify(value.toString());
  if (value instanceof mongoose.Types.Decimal128 || value?._bsontype === 'Decimal128') return JSON.stringify(value.toString());
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const GENESIS_HASH = '0'.repeat(64);

export function computeAuditHash(prevHash, sequence, payload) {
  const base = `${prevHash || GENESIS_HASH}|${Number(sequence)}|${canonicalJson(payload)}`;
  return sha256Hex(base);
}

/** Neutralizes spreadsheet formula injection on Excel/CSV export cells. */
export function safeSpreadsheetCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

export default {
  currencyDecimals,
  parseDecimalToMinor,
  minorToDecimalString,
  normalizeMoney,
  sumMinorUnits,
  compareMinorUnits,
  sealFinanceSecret,
  unsealFinanceSecret,
  sha256Hex,
  canonicalJson,
  GENESIS_HASH,
  computeAuditHash,
  safeSpreadsheetCell,
};
