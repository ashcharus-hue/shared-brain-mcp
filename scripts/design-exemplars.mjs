import { parseCommandPayload } from "../src/command-payload.mjs";
import { addDesignExemplar, approveDesignExemplar, exemplarCoverage, listDesignExemplars } from "../src/design-exemplars.mjs";

const [command = "list", ...rest] = process.argv.slice(2);

try {
  let result;
  if (command === "add") {
    result = addDesignExemplar(parseCommandPayload(rest.join(" "), { empty: {}, rawKey: "name" }));
  } else if (command === "approve") {
    result = approveDesignExemplar(parseCommandPayload(rest.join(" "), { empty: {}, rawKey: "id" }));
  } else if (command === "list") {
    result = listDesignExemplars(parseCommandPayload(rest.join(" "), { empty: {}, rawKey: "category" }));
  } else if (command === "coverage") {
    const payload = parseCommandPayload(rest.join(" "), { empty: {}, rawKey: "category" });
    result = exemplarCoverage(payload.category);
  } else {
    throw new Error(`Unknown design-exemplars command: ${command}. Use add, approve, list, or coverage.`);
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
