import { startControlPanel } from "../src/control-panel-server.mjs";

const rawPort = process.env.SHARED_BRAIN_PANEL_PORT || process.argv[2];
const parsedPort = rawPort === undefined || rawPort === null || rawPort === "" ? 8765 : Number(rawPort);
const requestedPort = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 8765;
if (rawPort !== undefined && rawPort !== null && rawPort !== "" && requestedPort !== Number(rawPort)) {
  console.warn(`Ignoring invalid control-panel port "${rawPort}"; falling back to 8765.`);
}

try {
  const panel = await startControlPanel({ port: requestedPort });
  console.log(`Shared Brain OS control panel: ${panel.url}`);
} catch (error) {
  console.error(`Failed to start control panel on port ${requestedPort}: ${error && error.message ? error.message : error}`);
  process.exit(1);
}
