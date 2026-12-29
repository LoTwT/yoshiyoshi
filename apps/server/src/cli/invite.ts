import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_DAILY_USER_MINUTES } from "@yoshiyoshi/shared";
import {
  EpisodeRepository,
  type InviteTokenRecord,
} from "../storage/episode-repository.ts";

const DEFAULT_REPO_DATA_DIR = path.resolve(
  fileURLToPath(new URL("../../../../data", import.meta.url)),
);

export interface InviteCliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

export interface RunInviteCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly dbPath?: string;
  readonly io?: InviteCliIo;
}

export function resolveInviteCliDbPath(
  env: NodeJS.ProcessEnv = process.env,
  explicitDbPath?: string,
): string {
  if (explicitDbPath && explicitDbPath.trim().length > 0) {
    return path.resolve(explicitDbPath.trim());
  }
  if (env.YOSHI_DB_PATH && env.YOSHI_DB_PATH.trim().length > 0) {
    return path.resolve(env.YOSHI_DB_PATH.trim());
  }
  const dataDir = path.resolve(
    env.YOSHI_DATA_DIR?.trim() || DEFAULT_REPO_DATA_DIR,
  );
  return path.join(dataDir, "yoshiyoshi.sqlite");
}

function formatUsage(): string {
  return [
    "Usage:",
    "  pnpm invite -- create --label <name> [--daily-minutes 10] [--admin] [--db <sqlite-path>] [--json]",
    "  pnpm invite -- list [--db <sqlite-path>] [--json]",
    "  pnpm invite -- revoke <invite-id> [--db <sqlite-path>] [--json]",
  ].join("\n");
}

function formatInviteRowSummary(token: InviteTokenRecord): string {
  const status = token.disabled ? "revoked" : "active";
  const role = token.isAdmin ? "admin" : "invite";
  return `${token.id}\t${status}\t${role}\t${token.dailyMinutesLimit}m/day\t${token.createdAt}\t${token.label}`;
}

export function runInviteCli(
  rawArgv: readonly string[],
  options: RunInviteCliOptions = {},
): number {
  const io: InviteCliIo = options.io ?? {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  };

  const args = [...rawArgv];
  while (args[0] === "--") {
    args.shift();
  }

  const command = args.shift();
  if (
    !command ||
    command === "-h" ||
    command === "--help" ||
    command === "help"
  ) {
    io.stdout(formatUsage());
    return command ? 0 : 1;
  }

  let label: string | undefined;
  let dailyMinutes: number = DEFAULT_DAILY_USER_MINUTES;
  let isAdmin = false;
  let jsonOutput = false;
  let explicitDbPath = options.dbPath;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--admin") {
      isAdmin = true;
    } else if (token === "--json") {
      jsonOutput = true;
    } else if (token === "--label" || token.startsWith("--label=")) {
      const val = token.includes("=")
        ? token.slice("--label=".length)
        : args[++i];
      if (val === undefined) {
        io.stderr("error: --label requires a non-empty value");
        return 1;
      }
      label = val;
    } else if (
      token === "--daily-minutes" ||
      token.startsWith("--daily-minutes=")
    ) {
      const rawVal = token.includes("=")
        ? token.slice("--daily-minutes=".length)
        : args[++i];
      const parsed = Number(rawVal);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) {
        io.stderr(
          `error: --daily-minutes must be an integer between 1 and 1440 (got: ${String(rawVal)})`,
        );
        return 1;
      }
      dailyMinutes = parsed;
    } else if (token === "--db" || token.startsWith("--db=")) {
      const val = token.includes("=") ? token.slice("--db=".length) : args[++i];
      if (!val || val.trim().length === 0) {
        io.stderr("error: --db requires a file path");
        return 1;
      }
      explicitDbPath = val;
    } else if (token.startsWith("-")) {
      io.stderr(`error: unknown option: ${token}\n${formatUsage()}`);
      return 1;
    } else {
      positionals.push(token);
    }
  }

  const dbPath = resolveInviteCliDbPath(options.env, explicitDbPath);
  const repo = new EpisodeRepository(dbPath);

  try {
    if (command === "create") {
      if (!label || label.trim().length === 0) {
        io.stderr(`error: create requires --label <name>\n${formatUsage()}`);
        return 1;
      }
      const created = repo.createInviteToken({
        label,
        dailyMinutesLimit: dailyMinutes,
        isAdmin,
      });

      if (jsonOutput) {
        io.stdout(
          JSON.stringify({
            token: created.token,
            inviteCode: created.plaintextCode,
          }),
        );
      } else {
        io.stdout(`Created invite token: ${created.token.id}`);
        io.stdout(`  Label:         ${created.token.label}`);
        io.stdout(`  Role:          ${created.token.isAdmin ? "admin" : "invite"}`);
        io.stdout(`  Daily limit:   ${created.token.dailyMinutesLimit} min/day`);
        io.stdout(`  Invite code:   ${created.plaintextCode}`);
        io.stdout(
          "  Notice:        Save this invite code now; plaintext is shown only once (only SHA-256 hash is stored).",
        );
      }
      return 0;
    }

    if (command === "list") {
      const tokens = repo.listInviteTokens();
      if (jsonOutput) {
        io.stdout(JSON.stringify({ tokens }));
      } else if (tokens.length === 0) {
        io.stdout("No invite tokens found.");
      } else {
        io.stdout("ID\tSTATUS\tROLE\tQUOTA\tCREATED_AT\tLABEL");
        for (const item of tokens) {
          io.stdout(formatInviteRowSummary(item));
        }
      }
      return 0;
    }

    if (command === "revoke") {
      const targetId = positionals[0]?.trim();
      if (!targetId) {
        io.stderr(`error: revoke requires <invite-id>\n${formatUsage()}`);
        return 1;
      }
      const revoked = repo.revokeInviteToken(targetId);
      if (!revoked) {
        io.stderr(`error: invite token not found: ${targetId}`);
        return 1;
      }
      if (jsonOutput) {
        io.stdout(JSON.stringify({ token: revoked }));
      } else {
        io.stdout(`Revoked invite token: ${revoked.id} (${revoked.label})`);
      }
      return 0;
    }

    io.stderr(`error: unknown command '${command}'\n${formatUsage()}`);
    return 1;
  } finally {
    repo.close();
  }
}

const isDirectMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectMain) {
  const exitCode = runInviteCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
