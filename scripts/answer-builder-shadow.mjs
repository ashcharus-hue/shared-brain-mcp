import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAnswerBuilderShadowHarness } from "../src/answer-diagnostics-v2-runs.mjs";
import { parseArgvOptions } from "../src/command-payload.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const defaultFixturesPath = path.join(projectRoot, "data", "golden-answer-generation.json");

try {
  const options = parseArgvOptions(process.argv.slice(2), {
    fixtures: defaultFixturesPath,
    includeRecords: false,
    includeControls: false,
    recordSummary: true,
    recordDiagnostics: false,
    reportOnly: true,
    enforceExpected: false,
    failOnWarnings: false,
    maxEvidence: 8,
    maxFragments: 3
  });
  const output = runAnswerBuilderShadowHarness(options, { projectRoot, defaultFixturesPath });

  console.log(JSON.stringify(output, null, 2));
  if (!output.ok) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
