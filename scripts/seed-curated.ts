import path from "node:path";
import { pathToFileURL } from "node:url";
import { runSeedCuratedCli } from "../apps/server/src/cli/seed-curated.ts";

export {
  CURATED_EPISODE_SPECS,
  runSeedCuratedCli,
  seedCuratedEpisodes,
} from "../apps/server/src/cli/seed-curated.ts";

const isDirectMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectMain) {
  const exitCode = await runSeedCuratedCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
