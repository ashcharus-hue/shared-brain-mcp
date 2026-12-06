import { buildHybridIndex } from "../src/hybrid-retrieval.mjs";

console.log(JSON.stringify(buildHybridIndex({ forceFull: process.argv.includes("--full") }), null, 2));
