import { serve } from "@hono/node-server";
import { createApp, resolveServerConfig } from "./app.ts";

const config = resolveServerConfig(process.env);
const app = createApp({ env: process.env });

serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    console.log(
      `[yoshiyoshi-server] listening on http://${info.address}:${info.port}`,
    );
  },
);
