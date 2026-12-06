import { toolBenchmark } from "../src/intelligence-registry.mjs";

try {
  const result = toolBenchmark({ action: "bakeoff" });
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
