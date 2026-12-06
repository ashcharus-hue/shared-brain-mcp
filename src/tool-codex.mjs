import { listCodexProjects, listCodexSessions } from "./codex-adapter.mjs";

export async function toolCodexProjects(args = {}) {
  const projects = listCodexProjects(args);
  return {
    count: projects.length,
    projects
  };
}

export async function toolCodexSessions(args = {}) {
  const sessions = listCodexSessions(args);
  return {
    count: sessions.length,
    sessions
  };
}
