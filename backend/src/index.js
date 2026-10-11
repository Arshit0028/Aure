import { createApp } from "./app.js";
import { connectDb, supportsTransactions } from "./config/db.js";
import { env, assertProductionSecrets } from "./config/env.js";
import { logger } from "./config/logger.js";

async function start() {
  /*
    Before anything else. A production process that signs tokens with the
    committed development secret is not degraded, it is compromised, and it will
    not tell you so on its own — every request works exactly as normal.
  */
  assertProductionSecrets();

  await connectDb();
  const txn = await supportsTransactions();
  if (!txn) {
    logger.warn(
      "MongoDB is not running as a replica set — multi-document transactions are disabled. Use docker-compose for a transactional dev database.",
    );
  }
  const app = createApp();
  const server = app.listen(env.port, () =>
    logger.info(`Factory ERP API listening on http://localhost:${env.port}`),
  );

  const shutdown = (signal) => {
    logger.info({ signal }, "shutting down");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start().catch((err) => {
  logger.error({ err }, "failed to start");
  process.exit(1);
});
