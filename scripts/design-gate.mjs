import { benchmarkReport, runDesignGate, runDesignMemoryEval, validateToolSurface } from "../src/design-gate.mjs";
import { parseCommandPayload } from "../src/command-payload.mjs";

const [command = "preflight", ...rest] = process.argv.slice(2);

try {
  let result;
  if (command === "preflight") {
    result = runDesignGate({ mode: "preflight", prompt: rest.join(" ") });
  } else if (command === "qa") {
    const payload = parseCommandPayload(rest.join(" "), { empty: {}, rawKey: "prompt" });
    result = runDesignGate({ mode: "qa", ...payload });
  } else if (command === "tool-surface") {
    result = validateToolSurface({ write: true });
  } else if (command === "eval") {
    result = runDesignMemoryEval();
  } else if (command === "report") {
    result = benchmarkReport();
  } else {
    throw new Error(`Unknown design-gate command: ${command}`);
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
