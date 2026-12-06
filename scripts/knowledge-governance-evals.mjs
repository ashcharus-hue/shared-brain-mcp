import path from "node:path";
import { fileURLToPath } from "node:url";
import { runKnowledgeGovernanceEvals } from "../src/knowledge-governance-evals.mjs";
import { parseArgvOptions } from "../src/command-payload.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

try {
  const options = parseArgvOptions(process.argv.slice(2), {});
  const output = runKnowledgeGovernanceEvals(options, { projectRoot });
  console.log(JSON.stringify(output, null, 2));
  if (!output.ok) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
