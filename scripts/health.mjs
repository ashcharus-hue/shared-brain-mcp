import { fileURLToPath } from "node:url";
import { config } from "../src/core.mjs";
import { runCommand } from "../src/runtime.mjs";
import { toolHealth } from "../src/tool-maintenance.mjs";

// Scan first. A failed scan must never redraw old findings as a fresh check.
const scanner = fileURLToPath(new URL("./weekly_health_live_audit.py", import.meta.url));
const scan = JSON.parse(runCommand(config.commands.python, [scanner], { timeout: 60000 }));
const health = await toolHealth({ writeDashboard: true });
console.log(JSON.stringify({ ...health, scan }, null, 2));
