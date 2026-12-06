import { runLockDiagnostics } from "../src/lock-diagnostics.mjs";
import { parseArgvOptions } from "../src/command-payload.mjs";

try {
  const result = runLockDiagnostics(parseArgvOptions(process.argv.slice(2)));
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
