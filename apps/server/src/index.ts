import { serve } from "@hono/node-server";
import {
  createServerRuntime,
  formatListenHostForUrl,
  resolveServerConfig,
  type ServerRuntime,
} from "./app.ts";

export const DEFAULT_SHUTDOWN_FORCE_CLOSE_MS = 5_000;

export interface ClosableHttpServer {
  close(callback?: (err?: Error) => void): void;
  closeAllConnections?: () => void;
}

export interface GracefulShutdownOptions {
  readonly server: ClosableHttpServer;
  readonly runtime: Pick<ServerRuntime, "close">;
  readonly forceCloseTimeoutMs?: number;
  readonly onExit?: (code: number) => void;
}

export function createGracefulShutdown(
  options: GracefulShutdownOptions,
): () => Promise<void> {
  const forceCloseTimeoutMs =
    options.forceCloseTimeoutMs ?? DEFAULT_SHUTDOWN_FORCE_CLOSE_MS;
  const onExit = options.onExit ?? ((code) => process.exit(code));
  let shutdownPromise: Promise<void> | null = null;

  return (): Promise<void> => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      let runtimeClosePromise: Promise<void>;
      try {
        runtimeClosePromise = Promise.resolve(options.runtime.close()).catch(
          () => undefined,
        );
      } catch {
        runtimeClosePromise = Promise.resolve();
      }

      let forceTimer: ReturnType<typeof setTimeout> | null = null;
      const serverClosePromise = new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (forceTimer !== null) {
            clearTimeout(forceTimer);
            forceTimer = null;
          }
          resolve();
        };

        try {
          options.server.close(() => {
            finish();
          });
        } catch {
          finish();
          return;
        }

        if (!settled && forceCloseTimeoutMs > 0) {
          forceTimer = setTimeout(() => {
            try {
              options.server.closeAllConnections?.();
            } catch {
              // Ignore force-close errors on half-open sockets.
            }
            finish();
          }, forceCloseTimeoutMs);
          forceTimer.unref?.();
        }
      });

      await Promise.allSettled([runtimeClosePromise, serverClosePromise]);
      onExit(0);
    })();

    return shutdownPromise;
  };
}

if (import.meta.main) {
  const config = resolveServerConfig(process.env);
  const runtime = createServerRuntime({
    env: process.env,
    dataDir: config.dataDir,
    dbPath: config.dbPath,
    ambientDir: config.ambientDir,
    triggersDir: config.triggersDir,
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

  const shutdown = createGracefulShutdown({
    server: server as unknown as ClosableHttpServer,
    runtime,
  });

  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
}
