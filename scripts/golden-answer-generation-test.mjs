import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGoldenAnswerGeneration } from "../src/answer-diagnostics-v2-runs.mjs";
import { parseArgvOptions } from "../src/command-payload.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const defaultFixturesPath = path.join(projectRoot, "data", "golden-answer-generation.json");

try {
  const options = parseArgvOptions(process.argv.slice(2), {
    fixtures: defaultFixturesPath,
    includeRecords: true,
    record: true,
    strict: false,
    reportOnly: true
  });
  const output = runGoldenAnswerGeneration(options, { projectRoot, defaultFixturesPath });
  console.log(JSON.stringify(output, null, 2));
  if (!output.ok) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
