#!/usr/bin/env node

import { config, ensureRuntimeDirs } from "./src/core.mjs";
import { startMcpServer } from "./src/mcp.mjs";
import { advertisedTools, callTool } from "./src/tools.mjs";
import { scheduleCatchUp } from "./src/catch-up.mjs";

ensureRuntimeDirs();
// "consumer" advertises only the consumer-core tools (callTool still
// dispatches everything); env overrides config, default "full".
const surfaceMode = process.env.SHARED_BRAIN_TOOL_SURFACE || config.toolSurface || "full";
startMcpServer({ tools: advertisedTools(surfaceMode), callTool });
// Start missed nightly upkeep and an overdue weekly health scan in the
// background once this session has settled (src/catch-up.mjs).
scheduleCatchUp();
