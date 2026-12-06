import { parseArgvOptions } from "../src/command-payload.mjs";
import {
  formatMigrationGuardResult,
  runMigrationGuard
} from "../src/migration-guard.mjs";

const options = parseArgvOptions(process.argv.slice(2), {
  root: process.cwd(),
  json: false
}, {
  aliases: {
    "--json": { json: true }
  }
});

const result = runMigrationGuard({ root: options.root });

if (options.json) {
  console.log(JSON.stringify(result, null, 2));
} else if (result.ok) {
  console.log(formatMigrationGuardResult(result));
} else {
  console.error(formatMigrationGuardResult(result));
}

if (!result.ok) {
  process.exitCode = 1;
}
