import { tools as toolSchemas } from "./tool-schemas.mjs";
import { createToolSurface, toolSurfaceEntry } from "./tool-surface.mjs";
import {
  toolRead,
  toolRoute,
  toolSearch,
  toolStatus
} from "./tool-query.mjs";
import {
  toolImprove,
  toolRemember,
  toolRequestForget,
  toolSupersede
} from "./tool-lifecycle.mjs";
import {
  toolRecall,
  toolReindex
} from "./tool-retrieval.mjs";
import {
  toolCodexProjects,
  toolCodexSessions
} from "./tool-codex.mjs";
import { toolSyncProjects } from "./tool-projects.mjs";
import {
  toolPromote,
  toolPropose,
  toolWrite
} from "./tool-write.mjs";
import { toolSyncMemory } from "./tool-memory.mjs";
import {
  toolHealth,
  toolHealthRepair,
  toolMaintainPromotionQueue,
  toolPrep,
  toolReviewQueue
} from "./tool-maintenance.mjs";
import { runDesignGate } from "./design-gate.mjs";
import { compileContextPacket } from "./context-packet.mjs";
import { toolHandoff } from "./handoff.mjs";
import { toolClaim } from "./claims.mjs";
import { toolContextAudit } from "./context-audit.mjs";
import {
  toolBenchmark,
  toolRegistry,
  toolSourceIngest
} from "./intelligence-registry.mjs";
import { toolOptimize } from "./optimization-analyzer.mjs";
import { toolAnswerDiagnostic } from "./tool-answer-diagnostics.mjs";
import { toolObservabilityBackfill } from "./observability-backfill.mjs";
import { toolTelemetry } from "./run-telemetry.mjs";
import { governanceDecision, detectKnowledgeGraphConflicts } from "./knowledge-governance.mjs";

const toolSurface = createToolSurface(toolSchemas, [
  toolSurfaceEntry("shared_brain_status", toolStatus, { surface: "consumer", domain: "durable-stores", mutability: "read" }),
  toolSurfaceEntry("shared_brain_search", toolSearch, { surface: "consumer", domain: "durable-stores", mutability: "read" }),
  toolSurfaceEntry("shared_brain_recall", toolRecall, { surface: "consumer", domain: "claim-level-retrieval-diagnostics", mutability: "write" }),
  toolSurfaceEntry("shared_brain_reindex", toolReindex, { command: "npm.cmd run reindex", domain: "claim-level-retrieval-diagnostics", mutability: "idempotent-write" }),
  toolSurfaceEntry("shared_brain_read", toolRead, { surface: "consumer", domain: "durable-stores", mutability: "read" }),
  toolSurfaceEntry("shared_brain_route", toolRoute, { domain: "knowledge-governance", mutability: "read" }),
  toolSurfaceEntry("shared_brain_write", toolWrite, { domain: "knowledge-governance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_remember", toolRemember, { surface: "consumer", domain: "knowledge-governance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_improve", toolImprove, { surface: "consumer", domain: "knowledge-governance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_supersede", toolSupersede, { surface: "consumer", domain: "knowledge-governance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_request_forget", toolRequestForget, { surface: "consumer", domain: "knowledge-governance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_propose", toolPropose, { domain: "knowledge-governance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_promote", toolPromote, { domain: "knowledge-governance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_sync_memory", toolSyncMemory, { domain: "durable-stores", mutability: "idempotent-write" }),
  toolSurfaceEntry("shared_brain_codex_projects", toolCodexProjects, { domain: "project-registry", mutability: "read" }),
  toolSurfaceEntry("shared_brain_codex_sessions", toolCodexSessions, { domain: "project-registry", mutability: "read" }),
  toolSurfaceEntry("shared_brain_sync_projects", toolSyncProjects, { domain: "project-registry", mutability: "idempotent-write" }),
  toolSurfaceEntry("shared_brain_health", toolHealth, { command: "npm.cmd run health", domain: "agent-maintenance", mutability: "idempotent-write" }),
  toolSurfaceEntry("shared_brain_health_repair", toolHealthRepair, { command: "npm.cmd run repair", domain: "agent-maintenance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_maintain_queue", toolMaintainPromotionQueue, { domain: "agent-maintenance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_review_queue", toolReviewQueue, { domain: "agent-maintenance", mutability: "write" }),
  toolSurfaceEntry("shared_brain_prep", toolPrep, { domain: "agent-maintenance", mutability: "read" }),
  toolSurfaceEntry("shared_brain_design_gate", runDesignGate, { command: "npm.cmd run design:gate", surface: "consumer", domain: "design-evidence", mutability: "write" }),
  toolSurfaceEntry("shared_brain_registry", toolRegistry, { command: "npm.cmd run registry:check", domain: "intelligence-registry", mutability: "read" }),
  toolSurfaceEntry("shared_brain_context_packet", compileContextPacket, { command: "npm.cmd run context:compile", surface: "consumer", domain: "context-packet", mutability: "write" }),
  toolSurfaceEntry("shared_brain_handoff", toolHandoff, { command: "npm.cmd run handoff", surface: "consumer", domain: "context-packet", mutability: "write" }),
  toolSurfaceEntry("shared_brain_claim", toolClaim, { surface: "consumer", domain: "context-packet", mutability: "write" }),
  toolSurfaceEntry("shared_brain_context_audit", toolContextAudit, { command: "npm.cmd run context:audit", domain: "context-packet", mutability: "idempotent-write" }),
  toolSurfaceEntry("shared_brain_source_ingest", toolSourceIngest, { command: "npm.cmd run sources:ingest", domain: "intelligence-registry", mutability: "write" }),
  toolSurfaceEntry("shared_brain_benchmark", toolBenchmark, { command: "npm.cmd run benchmark", domain: "intelligence-registry", mutability: "write" }),
  toolSurfaceEntry("shared_brain_telemetry", toolTelemetry, { command: "npm.cmd run telemetry:ingest", domain: "telemetry", mutability: "write" }),
  toolSurfaceEntry("shared_brain_answer_diagnostic", toolAnswerDiagnostic, { command: "npm.cmd run answer:diagnostics", domain: "answer-diagnostics-v2", mutability: "write" }),
  toolSurfaceEntry("shared_brain_optimize", toolOptimize, { command: "npm.cmd run optimize", domain: "optimization", mutability: "idempotent-write" }),
  toolSurfaceEntry("shared_brain_observability_backfill", toolObservabilityBackfill, { command: "npm.cmd run observability:backfill", domain: "optimization", mutability: "idempotent-write" }),
  toolSurfaceEntry("shared_brain_governance", (args) => ({
    ...governanceDecision(args),
    conflicts: args.checkConflicts ? detectKnowledgeGraphConflicts(args) : []
  }), { domain: "knowledge-governance", mutability: "read" })
]);

export const { callTool } = toolSurface;
export const catalogTools = toolSurface.tools;
export const toolManifest = toolSurface.manifest();
export { catalogTools as tools };

export function advertisedTools(mode) {
  return toolSurface.advertisedTools(mode);
}
