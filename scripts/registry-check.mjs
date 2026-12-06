import { toolRegistry } from "../src/intelligence-registry.mjs";

try {
  const action = process.argv[2] || "check";
  const result = toolRegistry({ action });
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
