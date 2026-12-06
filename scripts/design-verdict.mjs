import { parseCommandPayload } from "../src/command-payload.mjs";
import { designVerdictReport, recordDesignVerdict } from "../src/design-verdicts.mjs";

const [command = "report", ...rest] = process.argv.slice(2);

try {
  let result;
  if (command === "record") {
    result = recordDesignVerdict(parseCommandPayload(rest.join(" "), { empty: {}, rawKey: "artifact" }));
  } else if (command === "report") {
    result = designVerdictReport();
  } else {
    throw new Error(`Unknown design-verdict command: ${command}. Use record or report.`);
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
