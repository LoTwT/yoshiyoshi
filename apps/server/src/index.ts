import { serve } from "@hono/node-server";
import {
  createServerRuntime,
  formatListenHostForUrl,
  resolveServerConfig,
} from "./app.ts";

const config = resolveServerConfig(process.env);
const runtime = createServerRuntime({
  env: process.env,
  dataDir: config.dataDir,
  dbPath: config.dbPath,
  ambientDir: config.ambientDir,
});

if (runtime.repository.healedZombieCount > 0) {
  console.log(
    `[yoshiyoshi-server] healed ${runtime.repository.healedZombieCount} interrupted episode(s) on startup`,
  );
}

const server = serve(
  {
    fetch: runtime.app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    const formattedHost = formatListenHostForUrl(info.address);
    console.log(
      `[yoshiyoshi-server] listening on http://${formattedHost}:${info.port}`,
    );
  },
);

const shutdown = (): void => {
  server.close(() => {
    void runtime.close().finally(() => {
      process.exit(0);
    });
  });
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
