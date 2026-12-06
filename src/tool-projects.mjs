import { syncProjectRegistry } from "./project-registry.mjs";

export async function toolSyncProjects(args = {}) {
  return syncProjectRegistry(args);
}
