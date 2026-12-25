import crypto from "node:crypto";
import dotenv from "dotenv";
dotenv.config();

const bool = (v, d = false) =>
  v == null ? d : ["1", "true", "yes", "on"].includes(String(v).toLowerCase());

/**
 * A connection string copied from Atlas names no database (…mongodb.net/?retryWrites=true),
 * and the driver then uses one called "test": an empty ERP. Put the ERP's database in it.
 * A string that already names a database is left exactly as it is. When credentials are
 * present the login keeps authenticating against admin, as it did without a database.
 */
export function withDatabase(uri, name = process.env.DB_NAME || "factory_erp") {
  const m = String(uri || "").match(
    /^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/,
  );
  if (!m || m[2]) return uri;
  const query = m[3] || "";
  const keepAdminAuth = m[1].includes("@") && !/(^|&)authSource=/i.test(query);
  const qs = [query, keepAdminAuth ? "authSource=admin" : ""]
    .filter(Boolean)
    .join("&");
  return `${m[1]}/${name}${qs ? `?${qs}` : ""}`;
}
/* Whether MONGO_URI was given at all (the start-up error says so when it was not). */
export const mongoUriSource = process.env.MONGO_URI ? "MONGO_URI" : null;
/* Every script that reads MONGO_URI after this file gets the same database as the server. */
if (process.env.MONGO_URI)
  process.env.MONGO_URI = withDatabase(process.env.MONGO_URI.trim());

/** A complete explicit credential set wins; never mix credentials from different clouds. */
export function cloudinaryCredentials(source = process.env) {
  const explicit = { cloudName: (source.CLOUDINARY_CLOUD_NAME || '').trim(), apiKey: (source.CLOUDINARY_API_KEY || '').trim(), apiSecret: (source.CLOUDINARY_API_SECRET || '').trim() };
  if (Object.values(explicit).some(Boolean)) return explicit;
  try {
    const url = new URL((source.CLOUDINARY_URL || '').trim());
    if (url.protocol === 'cloudinary:' && url.hostname && url.username && url.password) {
      return { cloudName: url.hostname, apiKey: decodeURIComponent(url.username), apiSecret: decodeURIComponent(url.password) };
    }
  } catch { /* invalid or missing URL: never print it */ }
  return explicit;
}

export function allowNonCloudUploads(source = process.env) {
  return source.NODE_ENV === 'test' || ((source.NODE_ENV || 'development') !== 'production' && bool(source.ALLOW_LOCAL_FILES, false));
}

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT || 4000),
  clientOrigin: process.env.CLIENT_ORIGIN || "http://localhost:5173",
  mongoUri: process.env.MONGO_URI || "mongodb://localhost:27017/factory_erp",
  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET || "dev-access-secret",
    refreshSecret: process.env.JWT_REFRESH_SECRET || "dev-refresh-secret",
    accessTtl: process.env.JWT_ACCESS_TTL || "15m",
    refreshTtl: process.env.JWT_REFRESH_TTL || "7d",
  },
  /*
   * Trimmed, because a credential is signed with character for character.
   *
   * Pasting a value into a hosting dashboard very easily carries a trailing space or a newline
   * with it, and nothing shows it: the variable looks right in the settings page and right in a
   * log. But the API secret is not sent anywhere — it is the key the upload signature is
   * computed with — so one invisible character at the end produces a signature that is simply
   * wrong, and Cloudinary answers "Invalid Signature" with no hint that the secret was nearly
   * correct. That is a long way to walk for a space, and it blocks dispatch at the end of it.
   */
  cloudinary: cloudinaryCredentials(),
  openai: {
    apiKey: process.env.OPENAI_API_KEY || "",
    model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
  },
  /* Claude (services/claudeAI.js) — used for the copilot and AI helpers when ANTHROPIC_API_KEY is set. */
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY || "",
    model: process.env.ANTHROPIC_MODEL || "claude-opus-5-5",
    effort: process.env.ANTHROPIC_EFFORT || "medium",
  },
  /* Groq (modules/projects + services/groqAI.js) — tender PDF extraction & ERP Copilot over live MongoDB. */
  groq: {
    apiKey: (process.env.GROQ_API_KEY || "").trim(),
    copilotModel: (process.env.GROQ_COPILOT_MODEL || "llama-3.3-70b-versatile").trim(),
    projectModel: (process.env.GROQ_PROJECT_MODEL || "openai/gpt-oss-20b").trim(),
    visionModel: (process.env.GROQ_VISION_MODEL || "qwen/qwen3.8-27b").trim(),
  },
  /* anthropic | groq | openai — which model provider answers when multiple keys are set (default: anthropic -> groq -> openai). */
  aiProvider: (process.env.AI_PROVIDER || "").toLowerCase(),
  allowNegativeStock: bool(process.env.ALLOW_NEGATIVE_STOCK, false),
  seed: {
    adminEmail: process.env.SEED_ADMIN_EMAIL || "admin@factory.local",
    adminPassword: process.env.SEED_ADMIN_PASSWORD,
  },
};

/*
 * The JWT fallbacks above are a development convenience and a production
 * catastrophe: a deployment that forgets to set JWT_ACCESS_SECRET signs tokens
 * with a string that is committed to this repository, and anyone holding it can
 * mint an access token for any user id. It fails open and it fails silently,
 * which is the worst pair of properties a default can have. So in production it
 * is not a default, it is a startup error.
 */
const DEV_DEFAULTS = ["dev-access-secret", "dev-refresh-secret"];

export function assertProductionSecrets() {
  if (env.nodeEnv !== "production") return;

  const problems = [];
  if (DEV_DEFAULTS.includes(env.jwt.accessSecret))
    problems.push(
      "JWT_ACCESS_SECRET is unset and using the development default",
    );
  if (DEV_DEFAULTS.includes(env.jwt.refreshSecret))
    problems.push(
      "JWT_REFRESH_SECRET is unset and using the development default",
    );
  if (env.jwt.accessSecret === env.jwt.refreshSecret)
    problems.push(
      "JWT_ACCESS_SECRET and JWT_REFRESH_SECRET are the same value — a refresh token would be accepted as an access token",
    );
  if (env.jwt.accessSecret.length < 32)
    problems.push("JWT_ACCESS_SECRET is shorter than 32 characters");
  if (env.jwt.refreshSecret.length < 32)
    problems.push("JWT_REFRESH_SECRET is shorter than 32 characters");
  if (env.seed.adminPassword === "Admin@12345")
    problems.push("SEED_ADMIN_PASSWORD is the published default");
  /* Hosted servers cannot safely persist uploads on their local disk. */
  const cloudinary = isCloudinaryConfigured();
  if (!cloudinary)
    problems.push(
      "Cloudinary is not configured. Set the complete CLOUDINARY_* credentials or CLOUDINARY_URL; production uploads require Cloudinary",
    );
  const origins = String(env.clientOrigin || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (
    !origins.length ||
    origins.some((o) => o === "*" || /localhost|127\.0\.0\.1/.test(o))
  )
    problems.push(
      `CLIENT_ORIGIN must list the real web address(es) of the app (e.g. https://erp.yourcompany.com), not "${env.clientOrigin}"`,
    );
  if (/mongodb:\/\/(localhost|127\.0\.0\.1)/.test(env.mongoUri || ""))
    console.warn(
      "[startup] MONGO_URI points at this machine. On a hosted server use the Atlas connection string (mongodb+srv://…).",
    );

  if (problems.length) {
    throw new Error(
      "Refusing to start in production with these settings:\n  - " +
        problems.join("\n  - ") +
        "\n\nGenerate secrets with:  node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\"",
    );
  }
}

export const isCloudinaryConfigured = () =>
  Boolean(
    env.cloudinary.cloudName &&
    env.cloudinary.apiKey &&
    env.cloudinary.apiSecret,
  );
export const isOpenAIConfigured = () => Boolean(env.openai.apiKey);
export const isAnthropicConfigured = () => Boolean(env.anthropic.apiKey);
export const isGroqConfigured = () => Boolean((process.env.GROQ_API_KEY || "").trim());

/**
 * A per-purpose signing key for features that have their own optional secret
 * (SALES_EMAIL_SECRET, OTP_SECRET). Their fallback used to be a string committed
 * to this repository, so customer quotation links could be forged by anyone who
 * read the source. Without an explicit secret they now derive one from
 * JWT_ACCESS_SECRET, which production already refuses to run without.
 */
export function derivedSecret(purpose, explicit) {
  if (explicit) return explicit;
  return crypto
    .createHmac("sha256", env.jwt.accessSecret)
    .update(`factory-erp:${purpose}`)
    .digest("base64url");
}
