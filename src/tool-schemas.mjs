export const tools = [
  {
    name: "shared_brain_status",
    description: "Show connected Shared Brain stores, paths, policy, and last audit event.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "shared_brain_search",
    description: "Search Obsidian, LLM Wiki, Codex local memory registry, Knowledge Graph, memory cache, and Codex Desktop projects/sessions. File-backed stores are scored from the hybrid index without opening store files. MemPalace is on demand only: pass stores:[\"mempalace\"] (its CLI takes ~10 s per call).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        stores: { type: "array", items: { type: "string" } },
        limit: { type: "number" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_recall",
    description: "Hybrid recall with keyword index, local meaning vectors, Knowledge Graph, memory cache, Codex project signals, reranking, and confidence gating. Pass composeAnswer:true to also get an extractive answer with citations.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        composeAnswer: { type: "boolean" },
        limit: { type: "number" },
        minConfidence: { type: "number" },
        rebuildIndex: { type: "boolean" },
        recordDiagnostics: { type: "boolean" },
        diagnosticRunId: { type: "string" },
        expected: { type: "array", items: { type: "string" } },
        expectedAll: { type: "array", items: { type: "string" } },
        mustNotContain: { type: "array", items: { type: "string" } },
        answerable: { type: "boolean" }
      },
      required: ["query"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_reindex",
    description: "Rebuild the local hybrid keyword index from Obsidian, LLM Wiki, Codex local memory registry, global instructions, and the Project Registry.",
    inputSchema: {
      type: "object",
      properties: {
        forceFull: { type: "boolean" },
        full: { type: "boolean" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_answer_diagnostic",
    description: "Report-only v2 answer/prose grounding diagnostic: grade a supplied answer against selected evidence or recalled evidence without mutating v1 retrieval diagnostics.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        query: { type: "string" },
        answer: { type: "string" },
        evidence: { type: "array", items: { type: ["object", "string"] } },
        results: { type: "array", items: { type: ["object", "string"] } },
        useRecall: { type: "boolean" },
        limit: { type: "number" },
        minConfidence: { type: "number" },
        recordDiagnostics: { type: "boolean" },
        record: { type: "boolean" },
        diagnosticRunId: { type: "string" },
        expectedAnswerTerms: { type: "array", items: { type: "string" } },
        expectedInAnswer: { type: "array", items: { type: "string" } },
        mustNotContain: { type: "array", items: { type: "string" } },
        forbiddenClaims: { type: "array", items: { type: "string" } },
        answerable: { type: "boolean" },
        reportOnly: { type: "boolean" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_read",
    description: "Read a file or KG/memory item from a named Shared Brain store. Pass section (a markdown heading, matched case-insensitively) to get only that heading's block instead of the whole file.",
    inputSchema: {
      type: "object",
      properties: {
        store: { type: "string" },
        path: { type: "string" },
        id: { type: "string" },
        key: { type: "string" },
        section: { type: "string" }
      },
      required: ["store"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_route",
    description: "Suggest the correct durable destination for a new piece of knowledge.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string" },
        source: { type: "string" },
        confidence: { type: "string" }
      },
      required: ["content"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_governance",
    description: "Dry-run Shared Brain knowledge governance: deterministic memory classification, authority policy, quarantine guidance, and optional KG conflict preflight.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string" },
        query: { type: "string" },
        task: { type: "string" },
        confidence: { type: "string" },
        memoryType: { type: "string" },
        knowledgeType: { type: "string" },
        destination: { type: "string" },
        triple: { type: "object" },
        checkConflicts: { type: "boolean" },
        allowConflict: { type: "boolean" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_write",
    description: "Write high-confidence knowledge through the Shared Brain front door with backup, provenance, and audit logs.",
    inputSchema: {
      type: "object",
      properties: {
        destination: { type: "string" },
        path: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        agent: { type: "string" },
        mode: { type: "string" },
        entity: { type: "object" },
        triple: { type: "object" },
        key: { type: "string" }
      },
      required: ["destination", "content", "source", "reason", "confidence"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_remember",
    description: "Lifecycle write for new durable knowledge. High-confidence facts are written with provenance; uncertain facts become Promotion Queue proposals.",
    inputSchema: {
      type: "object",
      properties: {
        destination: { type: "string" },
        path: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        agent: { type: "string" },
        memoryType: {
          type: "string",
          enum: ["semantic_fact", "episodic_event", "procedural_instruction", "current_state", "state_historical"],
          description: "What KIND of knowledge this is. Supply it whenever you know — the writing agent has the context a later reviewer does not. Omitting it on content that matches several kinds files a review card instead of storing, which is the main reason memories stall unpromoted. semantic_fact = a stable relationship/preference/ownership; episodic_event = one run, session, audit, or completed task; procedural_instruction = a reusable procedure, rule, or gate; current_state = present status of a project or tool; state_historical = superseded state kept for history."
        },
        proposeOnly: { type: "boolean" },
        entity: { type: "object" },
        triple: { type: "object" }
      },
      required: ["content", "source", "reason", "confidence"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_improve",
    description: "Create a reviewed improvement proposal for an existing durable memory item.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        destination: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        nextAction: { type: "string" },
        agent: { type: "string" }
      },
      required: ["target", "content", "source", "reason", "confidence"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_supersede",
    description: "Mark a durable fact as superseded in the Knowledge Graph without destructively deleting the old fact.",
    inputSchema: {
      type: "object",
      properties: {
        oldId: { type: "string" },
        replacementId: { type: "string" },
        tripleId: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        valid_from: { type: "string" },
        valid_to: { type: "string" },
        observed_at: { type: "string" },
        agent: { type: "string" }
      },
      required: ["oldId", "source", "reason", "confidence"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_request_forget",
    description: "Create a non-destructive forget/delete/redaction review request in the Promotion Queue.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        nextAction: { type: "string" },
        agent: { type: "string" }
      },
      required: ["target", "source", "reason", "confidence"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_propose",
    description: "Create a Knowledge Promotion Queue card instead of writing directly.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        source: { type: "string" },
        proposedDestination: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        nextAction: { type: "string" },
        agent: { type: "string" }
      },
      required: ["title", "content", "source", "proposedDestination", "reason", "confidence"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_promote",
    description: "Apply an approved Knowledge Promotion Queue card to its durable destination.",
    inputSchema: {
      type: "object",
      properties: {
        proposalId: { type: "string" },
        proposalTitle: { type: "string" },
        destination: { type: "string" },
        path: { type: "string" },
        target: { type: "string" },
        sectionHeading: { type: "string" },
        removeText: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } }
          ]
        },
        replaceWith: { type: "string" },
        newSectionHeading: { type: "string" },
        allowUnapproved: { type: "boolean" },
        operatorOverride: { type: "boolean" },
        overrideReason: { type: "string" },
        agent: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_sync_memory",
    description: "Refresh the memory cache from durable Shared Brain sources.",
    inputSchema: {
      type: "object",
      properties: {
        items: { type: "array", items: { type: "object" } },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        agent: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_codex_projects",
    description: "List projects and workspaces known to Codex Desktop from config, saved projects, workspace hints, and local Codex workspaces.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_codex_sessions",
    description: "List recent Codex Desktop sessions from the session index, optionally filtered by query or workspace.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        workspace: { type: "string" },
        limit: { type: "number" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_sync_projects",
    description: "Copy Codex Desktop project knowledge into the durable Obsidian Project Registry and Knowledge Graph with provenance.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        agent: { type: "string" },
        limit: { type: "number" },
        skipKnowledgeGraph: { type: "boolean" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_health",
    description: "Summarize latest health-check findings, duplicate candidates, Knowledge Graph contradictions, and optionally refresh the health dashboard.",
    inputSchema: {
      type: "object",
      properties: {
        writeDashboard: { type: "boolean" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_health_repair",
    description: "Apply safe mechanical Shared Brain health repairs: missing note frontmatter, missing index links, project-registry source metadata, dashboard refresh, and stale-index marking.",
    inputSchema: {
      type: "object",
      properties: {
        dryRun: { type: "boolean" },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        agent: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_maintain_queue",
    description: "Let Codex maintain the Knowledge Promotion Queue automatically: apply narrow durable facts, close no-promotion/stale cards, and keep the queue from becoming a human-review backlog.",
    inputSchema: {
      type: "object",
      properties: {
        dryRun: { type: "boolean" },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        agent: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_review_queue",
    description: "List or update Knowledge Promotion Queue cards with approve, reject, stale, archive, or applied status changes.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        proposalId: { type: "string" },
        proposalTitle: { type: "string" },
        destination: { type: "string" },
        nextAction: { type: "string" },
        source: { type: "string" },
        reason: { type: "string" },
        confidence: { type: "string" },
        agent: { type: "string" },
        limit: { type: "number" },
        includeClosed: { type: "boolean" },
        status: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_prep",
    description: "Create a practical task prep brief from Shared Brain recall, Knowledge Graph/memory cache/Codex signals, and default verification checks.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        project: { type: "string" },
        limit: { type: "number" },
        minConfidence: { type: "number" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_design_gate",
    description: "Executable design-brain preflight/QA gate: recalls design doctrine, checks component/resource provenance, validates rendered evidence, records benchmark results, and revalidates tool-surface drift.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string" },
        prompt: { type: "string" },
        query: { type: "string" },
        artifactType: { type: "string" },
        category: { type: "string" },
        project: { type: "string" },
        designBrief: { type: "object" },
        independentCritique: { type: "object" },
        exemplarComparison: { type: "array", items: { type: "object" } },
        minRevisions: { type: "number" },
        revisionCount: { type: "number" },
        enforceExemplarComparison: { type: "boolean" },
        resources: { type: "array", items: { type: "object" } },
        sourceResources: { type: "array", items: { type: "object" } },
        renderEvidence: { type: "object" },
        scores: { type: "object" },
        recordBenchmark: { type: "boolean" },
        benchmarkTitle: { type: "string" },
        winningExample: { type: "boolean" },
        model: { type: "string" },
        contextPacketId: { type: "string" },
        visualDiffs: { type: "array", items: { type: "object" } },
        accessibility: { type: "object" },
        viewportMatrix: { type: "array", items: { type: "object" } },
        judgeResults: { type: "array", items: { type: "object" } },
        licenseEvidence: { type: "object" },
        repairLoop: { type: "object" },
        behaviorChanged: { type: "boolean" },
        agentPlan: { type: "string" },
        askModePlan: { type: "string" },
        trace: { type: "object" },
        traceId: { type: "string" },
        evalRecordId: { type: "string" },
        verificationCommand: { type: "string" },
        testEvidence: { type: "array", items: {} },
        browserEvidence: { type: "array", items: {} },
        metrics: { type: "object" },
        tokenUsage: {},
        tokens: {},
        cost: {},
        costUsd: { type: "number" },
        latencyMs: { type: "number" },
        durationMs: { type: "number" },
        qualityScore: { type: "number" },
        checkToolSurface: { type: "boolean" },
        writeToolSurface: { type: "boolean" },
        passScore: { type: "number" },
        limit: { type: "number" },
        minConfidence: { type: "number" },
        rebuildIndex: { type: "boolean" }
      },
      required: ["prompt"],
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_registry",
    description: "Inspect or refresh the local intelligence registry for model, tool, source, framework, license, and configured-status capability routing.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        id: { type: "string" },
        kind: { type: "string" },
        provider: { type: "string" },
        category: { type: "string" },
        status: { type: "string" },
        env: { type: "object" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_handoff",
    description: "Per-project session handoff notes. save = record what was done, decisions, and next steps at session end; resume = load the latest handoff plus recent Antigravity, Codex, and multi-worktree Claude sessions, active cross-agent sessions, and gstack checkpoint at session start; list = recent handoffs and active sessions across projects.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["save", "resume", "list"] },
        project: { type: "string" },
        summary: { type: "string" },
        title: { type: "string" },
        agent: { type: "string" },
        branch: { type: "string" },
        decisions: { type: "array", items: { type: "string" } },
        remaining: { type: "array", items: { type: "string" } },
        notes: { type: "string" },
        filesModified: { type: "array", items: { type: "string" } },
        excludeSessionId: { type: "string" },
        limit: { type: "number" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_claim",
    description: "Say what you are about to edit so other agents (Claude, Antigravity, Codex) do not edit the same files at the same time. claim = before editing files in a project (optionally only some paths); you are told who holds an overlapping claim and until when; release = when done; list = active claims. Claims expire on their own (default 60 minutes, max 8 hours). Any project name works (folder, GitHub name, cloud copy).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["claim", "release", "list"] },
        project: { type: "string", description: "The project, by any of its names." },
        agent: { type: "string", description: "Claude, Antigravity or Codex." },
        paths: { type: "array", items: { type: "string" }, description: "Files or folders inside the project. Leave empty to claim the whole project." },
        files: { type: "array", items: { type: "string" }, description: "Alias for paths." },
        note: { type: "string", description: "What you are doing, shown to other agents." },
        summary: { type: "string", description: "Alias for note." },
        minutes: { type: "number", description: "How long the claim lasts (5 to 480; default 60)." },
        ttlMinutes: { type: "number", description: "Alias for minutes." },
        now: { type: "number", description: "Optional epoch-ms clock override (tests)." },
        id: { type: "string", description: "A claim id, for release." },
        force: { type: "boolean", description: "Claim or release over another agent's claim. Only with the operator's say-so." }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_context_packet",
    description: "Compile a traceable context packet before serious work, including selected/rejected evidence, memory buckets, provenance, temporal mode, and design context when relevant.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        prompt: { type: "string" },
        task: { type: "string" },
        taskType: { type: "string" },
        project: { type: "string" },
        model: { type: "string" },
        brand: { type: "string" },
        productType: { type: "string" },
        userJob: { type: "string" },
        designSystem: { type: "string" },
        referenceComponents: { type: "array", items: { type: "object" } },
        layoutConstraints: { type: "array", items: {} },
        dataRealism: { type: "string" },
        accessibilityTarget: { type: "string" },
        forbiddenSlopPatterns: { type: "array", items: { type: "string" } },
        maxEvidence: { type: "number" },
        limit: { type: "number" },
        minConfidence: { type: "number" },
        rebuildIndex: { type: "boolean" },
        record: { type: "boolean" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_context_audit",
    description: "Audit always-loaded and retrieved context surfaces, including AGENTS files, tool schemas, automations, skills, wiki procedures, and context packets; returns keep/move/delete-style prompt optimization recommendations without exposing raw prompt text.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        write: { type: "boolean" },
        alwaysLoadedCharacters: { type: "number" },
        automationCharacters: { type: "number" },
        retrievedDoctrineCharacters: { type: "number" },
        toolSchemaBytes: { type: "number" },
        duplicateLineCharacters: { type: "number" },
        duplicateLineHits: { type: "number" },
        maxAutomationFiles: { type: "number" },
        maxSkillFiles: { type: "number" },
        maxWikiProcedureFiles: { type: "number" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_source_ingest",
    description: "Ingest curated GitHub/component/resource sources with license metadata, or quarantine unapproved/unknown sources for review.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "object" },
        sources: { type: "array", items: { type: "object" } },
        approved: { type: "boolean" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_benchmark",
    description: "Record or list Shared Brain benchmark/eval events for retrieval, model/tool routing, design QA, and local bakeoff runs.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        type: { type: "string" },
        title: { type: "string" },
        prompt: { type: "string" },
        model: { type: "string" },
        contextPacketId: { type: "string" },
        toolSources: { type: "array", items: {} },
        sources: { type: "array", items: {} },
        score: { type: "number" },
        passed: { type: "boolean" },
        ok: { type: "boolean" },
        passReason: { type: "string" },
        reason: { type: "string" },
        failures: { type: "array", items: {} },
        screenshots: { type: "array", items: { type: "string" } },
        visualDiffs: { type: "array", items: {} },
        trace: { type: "object" },
        traceId: { type: "string" },
        verification: { type: "object" },
        behaviorChanged: { type: "boolean" },
        promptCacheKey: { type: "string" },
        staticContextBytes: { type: "number" },
        variableContextBytes: { type: "number" },
        cacheablePrefixBytes: { type: "number" },
        cachedTokens: { type: "number" },
        cacheHitRate: { type: "number" },
        repairCount: { type: "number" },
        revisionCount: { type: "number" },
        metrics: { type: "object" },
        tokenUsage: {},
        tokens: {},
        cost: {},
        costUsd: { type: "number" },
        latencyMs: { type: "number" },
        durationMs: { type: "number" },
        qualityScore: { type: "number" },
        metadata: { type: "object" },
        limit: { type: "number" },
        env: { type: "object" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_telemetry",
    description: "Ingest, record, list, or summarize Codex run telemetry so token, cost, latency, prompt footprint, tool-call, failure, and repair evidence can feed optimization. Legacy telemetry payloads are parsed only when explicitly supplied.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        legacy: { type: "boolean" },
        legacyPromptSize: { type: "boolean" },
        includeLegacyPromptSize: { type: "boolean" },
        legacyToolSurface: { type: "boolean" },
        includeLegacyToolSurface: { type: "boolean" },
        legacyCommand: { type: "string" },
        legacyInsightsText: { type: "string" },
        legacyPromptSizeJson: {},
        legacyPromptSizePayload: {},
        legacyToolSurfaceText: { type: "string" },
        legacyToolsListText: { type: "string" },
        platform: { type: "string" },
        days: { type: "number" },
        timeoutMs: { type: "number" },
        codexJsonlPath: { type: "string" },
        codexJsonlPaths: { type: "array", items: { type: "string" } },
        codexEventPath: { type: "string" },
        codexEventPaths: { type: "array", items: { type: "string" } },
        codexEvents: { type: "array", items: {} },
        claudeJsonlPath: { type: "string" },
        claudeJsonlPaths: { type: "array", items: { type: "string" } },
        claudeEventPath: { type: "string" },
        claudeEventPaths: { type: "array", items: { type: "string" } },
        claudeEvents: { type: "array", items: {} },
        antigravityJsonlPath: { type: "string" },
        antigravityJsonlPaths: { type: "array", items: { type: "string" } },
        agyJsonlPath: { type: "string" },
        agyJsonlPaths: { type: "array", items: { type: "string" } },
        antigravityEvents: { type: "array", items: {} },
        record: { type: "object" },
        runtime: { type: "string" },
        source: { type: "string" },
        granularity: { type: "string" },
        title: { type: "string" },
        prompt: { type: "string" },
        model: { type: "string" },
        sessionId: { type: "string" },
        passed: { type: "boolean" },
        failures: { type: "array", items: {} },
        toolSources: { type: "array", items: {} },
        repairCount: { type: "number" },
        trace: { type: "object" },
        traceId: { type: "string" },
        promptCacheKey: { type: "string" },
        staticContextBytes: { type: "number" },
        variableContextBytes: { type: "number" },
        cacheablePrefixBytes: { type: "number" },
        cachedTokens: { type: "number" },
        cacheHitRate: { type: "number" },
        verification: { type: "object" },
        metrics: { type: "object" },
        tokenUsage: {},
        tokens: {},
        costUsd: { type: "number" },
        latencyMs: { type: "number" },
        durationMs: { type: "number" },
        limit: { type: "number" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_optimize",
    description: "Analyze benchmark, context-packet, telemetry, and design-gate records for token/cost/latency/failure waste, prompt bloat, trace/cache gaps, weak verification, MCP overuse, subagent observability gaps, and wrong-primitive regressions.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        limit: { type: "number" },
        strict: { type: "boolean" },
        tokenThreshold: { type: "number" },
        tokenThresholdTotal: { type: "number" },
        costThresholdUsd: { type: "number" },
        latencyThresholdMs: { type: "number" },
        repairThreshold: { type: "number" },
        contextCharacterThreshold: { type: "number" },
        promptBloatCharacters: { type: "number" },
        promptFootprintBytes: { type: "number" },
        enabledToolsetsThreshold: { type: "number" },
        enabledMcpServersThreshold: { type: "number" },
        qualityThreshold: { type: "number" },
        designAverageThreshold: { type: "number" },
        cachedTokenThreshold: { type: "number" },
        cacheOpportunityTokenThreshold: { type: "number" },
        retrievalDiagnosticLimit: { type: "number" }
      },
      additionalProperties: true
    }
  },
  {
    name: "shared_brain_observability_backfill",
    description: "Backfill legacy benchmark/design JSONL records with explicitly synthetic trace and verification metadata, backing up files before rewriting so stale observability gaps stop looking like fresh failures.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        dryRun: { type: "boolean" },
        force: { type: "boolean" },
        target: { type: "string" },
        targets: { type: "array", items: { type: "string" } },
        files: { type: "array", items: { type: "string" } }
      },
      additionalProperties: true
    }
  }
];
