import { parseArgvOptions } from "../src/command-payload.mjs";
import { analyzeOptimization } from "../src/optimization-analyzer.mjs";
import { compactOptimizationReport } from "../src/optimization-summary.mjs";

try {
  const args = parseArgvOptions(process.argv.slice(2));
  const result = compactOptimizationReport(analyzeOptimization(args), {
    maxTargetsPerRecommendation: args.maxTargetsPerRecommendation
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
