import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-discovery-"));
try {
  const original = JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"));
  const claudeProjectsRoot = path.join(fixture, "claude-projects");
  const antigravityBrainRoot = path.join(fixture, "antigravity-brain");
  const codexHome = path.join(fixture, "codex");

  const paths = Object.fromEntries(
    Object.keys(original.paths).map((key) => [
      key,
      key === "root"
        ? fixture
        : key === "memoryDatabases"
          ? [path.join(fixture, "memory.sqlite3")]
          : key === "claudeProjectsRoot"
            ? claudeProjectsRoot
            : key === "codexHome"
              ? codexHome
              : key === "codexGlobalState"
                ? path.join(codexHome, ".codex-global-state.json")
                : key === "codexSessionIndex"
                  ? path.join(codexHome, "session_index.jsonl")
                  : path.join(fixture, "paths", key)
    ])
  );
  paths.antigravityBrainRoot = antigravityBrainRoot;

  const configFile = path.join(fixture, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ ...original, paths }));
  process.env.SHARED_BRAIN_CONFIG = configFile;
  process.env.SHARED_BRAIN_ANTIGRAVITY_BRAIN_ROOT = antigravityBrainRoot;
  process.env.SHARED_BRAIN_CLAUDE_PROJECTS_ROOT = claudeProjectsRoot;

  const {
    keysMatch,
    handoffProjectKey,
    stripWorktreePath,
    saveHandoff,
    resumeHandoff,
    listHandoffs
  } = await import("../src/handoff.mjs");

  function writeWithMtime(filePath, content, mtimeMs) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    const stamp = new Date(mtimeMs);
    fs.utimesSync(filePath, stamp, stamp);
  }

  const nowMs = Date.parse("2026-11-29T05:00:00.000Z");
  const min = 60 * 1000;
  const hr = 60 * min;

  // 1. keysMatch edge cases
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/apps/demo-app"), handoffProjectKey("demo-app")), true);
  assert.equal(keysMatch(handoffProjectKey("demo-app"), handoffProjectKey("D:/Workspace Lab/apps/demo-app")), true);
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/apps/demo-app"), handoffProjectKey("D:/Workspace Lab/apps/demo-app/demo-app")), true);
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/apps/demo-app/demo-app"), handoffProjectKey("D:/Workspace Lab/apps/demo-app")), true);
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/apps/demo-app/.claude/worktrees/pr-116"), handoffProjectKey("D:/Workspace Lab/apps/demo-app")), true);
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab"), handoffProjectKey("D:/Workspace Lab/apps/demo-app")), false, "parent monorepo must not leak into demo-app");
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/apps/demo-app"), handoffProjectKey("D:/Workspace Lab")), false, "demo-app must not bury D:/Workspace Lab handoffs");
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/apps/demo-app"), handoffProjectKey("D:/Workspace Lab/apps/demo-app-v2")), false, "hyphen-suffixed sibling repo must not match");
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab"), handoffProjectKey("d-workspace-lab")), true);
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/.worktrees/mono-v42-sync"), handoffProjectKey("D:/Workspace Lab")), true);
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/clients/bistro"), handoffProjectKey("D:/Workspace Lab/apps/demo-app")), false);
  assert.equal(keysMatch(handoffProjectKey("D:/Workspace Lab/apps/demo-app"), handoffProjectKey("D:/Demo-App-2.0")), false);
  assert.equal(keysMatch(handoffProjectKey("D:\\Spaced Project"), handoffProjectKey("spaced-project")), true);

  // 2. Seed Codex active session fixture
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, ".codex-global-state.json"),
    JSON.stringify({
      "thread-workspace-root-hints": {
        "codex-active-demo": "D:/Workspace Lab/apps/demo-app",
        "codex-stale-demo": "D:/Workspace Lab/apps/demo-app"
      }
    })
  );
  fs.writeFileSync(
    path.join(codexHome, "session_index.jsonl"),
    [
      JSON.stringify({ id: "codex-active-demo", thread_name: "Codex live demo-app check", updated_at: new Date(nowMs - 8 * min).toISOString() }),
      JSON.stringify({ id: "codex-stale-demo", thread_name: "Codex older demo-app run", updated_at: new Date(nowMs - 90 * min).toISOString() })
    ].join("\n") + "\n"
  );

  // 3. Seed Antigravity brain sessions
  const largePadding = "x".repeat(45 * 1024);
  // Session 1: active, secret redaction (sk-, JWT, AWS, Supabase), path-mention in tail of >45KB file
  writeWithMtime(
    path.join(antigravityBrainRoot, "11111111-1111-4111-8111-111111111111", ".system_generated", "logs", "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nShip PR #116 sk-1234567890abcdefghijklmnop eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig AKIAIOSFODNN7EXAMPLE sbp_1234567890abcdef1234\n</USER_REQUEST>"
      }),
      JSON.stringify({ step_index: 1, content: largePadding }),
      JSON.stringify({ step_index: 2, content: "Edited D:\\Workspace Lab\\apps\\demo-app\\demo-app\\app\\page.tsx" })
    ].join("\n") + "\n",
    nowMs - 5 * min
  );

  // Session 2: active subagent (must be flagged isSubagent: true and excluded from activeSessions)
  writeWithMtime(
    path.join(antigravityBrainRoot, "22222222-2222-4222-8222-222222222222", ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: "[Message] sender=parent content=Verify Demo-App PR #116 build\nSecond line"
    }) + "\n",
    nowMs - 15 * min
  );

  // Session 3: stale artifact-only with URL-encoded file:///D:/Workspace%20Lab path
  writeWithMtime(
    path.join(antigravityBrainRoot, "33333333-3333-4333-8333-333333333333", "audit.md"),
    "# Demo-App Historical Audit\n\nChecked file:///d%3A/Workspace%20Lab/apps/demo-app/README.md.\n",
    nowMs - 95 * min
  );

  // Session 4: active session in sibling repo demo-app-v2 (must NOT match demo-app!)
  writeWithMtime(
    path.join(antigravityBrainRoot, "44444444-4444-4444-8444-444444444444", ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      content: "<USER_REQUEST>\nWork in D:\\Workspace Lab\\apps\\demo-app-v2\\app.tsx\n</USER_REQUEST>"
    }) + "\n",
    nowMs - 2 * min
  );

  // Session 5: active session for D:/Workspace Lab with URL-encoded workspace URI
  writeWithMtime(
    path.join(antigravityBrainRoot, "55555555-5555-4555-8555-555555555555", ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      content: "Active Workspaces:\n- file:///d%3A/Workspace%20Lab\n<USER_REQUEST>\nRefresh Workspace Lab website\n</USER_REQUEST>"
    }) + "\n",
    nowMs - 3 * min
  );

  // Non-conversation helper dir should be skipped
  writeWithMtime(
    path.join(antigravityBrainRoot, "tempmediaStorage", "notes.md"),
    "# demo-app scratch\n",
    nowMs - 1 * min
  );

  // 4. Seed multi-worktree Claude Code project sessions (with real cwd lines)
  writeWithMtime(
    path.join(claudeProjectsRoot, "D--Workspace-Lab-apps-demo-app", "claude-main-1.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\Workspace Lab\\apps\\demo-app" }) + "\n",
    nowMs - 40 * min
  );
  writeWithMtime(
    path.join(claudeProjectsRoot, "D--Workspace-Lab-apps-demo-app--claude-worktrees-easier-app", "claude-wt-active.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\Workspace Lab\\apps\\demo-app\\.claude\\worktrees\\easier-app" }) + "\n",
    nowMs - 4 * min
  );
  // Subagent transcript must be ignored
  writeWithMtime(
    path.join(claudeProjectsRoot, "D--Workspace-Lab-apps-demo-app--claude-worktrees-easier-app", "agent-sub-1.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\Workspace Lab\\apps\\demo-app\\.claude\\worktrees\\easier-app" }) + "\n",
    nowMs - 1 * min
  );
  // Sibling repo demo-app-v2 must NOT match demo-app
  writeWithMtime(
    path.join(claudeProjectsRoot, "D--Workspace-Lab-apps-demo-app-v2", "claude-v2.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\Workspace Lab\\apps\\demo-app-v2" }) + "\n",
    nowMs - 2 * min
  );
  // Worktree + root sessions under D:/Workspace Lab
  writeWithMtime(
    path.join(claudeProjectsRoot, "D--Workspace-Lab", "claude-mono-root.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\Workspace Lab" }) + "\n",
    nowMs - 12 * min
  );
  writeWithMtime(
    path.join(claudeProjectsRoot, "D--Workspace-Lab--worktrees-mono-v42-sync", "claude-mono-wt.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\Workspace Lab\\.worktrees\\mono-v42-sync" }) + "\n",
    nowMs - 6 * min
  );
  // Unrelated hyphen-suffixed sibling directory must not match D:/Workspace Lab
  writeWithMtime(
    path.join(claudeProjectsRoot, "D--Workspace-Lab-2", "claude-other.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\Workspace Lab 2" }) + "\n",
    nowMs - 2 * min
  );

  // 5. Seed handoffs ledger
  const ledgerPath = path.join(fixture, "data", "handoffs.jsonl");
  const seededHandoffs = [
    {
      id: "handoff:stale-demo",
      savedAt: new Date(nowMs - 4 * hr).toISOString(),
      project: "D:/Workspace Lab/apps/demo-app",
      projectKey: "d:/workspace lab/apps/demo-app",
      title: "Older demo-app handoff",
      agent: "Claude",
      branch: "master",
      summary: "Older work.",
      decisions: [],
      remaining: [],
      notes: null,
      filesModified: [],
      source: "explicit"
    },
    {
      id: "handoff:recent-explicit-demo",
      savedAt: new Date(nowMs - 45 * min).toISOString(),
      project: "D:/Workspace Lab/apps/demo-app",
      projectKey: "d:/workspace lab/apps/demo-app",
      title: "PR #116 handoff saved",
      agent: "Claude",
      branch: "feat/restore-easier-app-candidate",
      summary: "Saved handoff for PR #116.",
      decisions: [],
      remaining: ["Fix Vercel upload check"],
      notes: null,
      filesModified: [],
      source: "explicit"
    },
    {
      id: "handoff:derived-floor",
      savedAt: new Date(nowMs - 10 * min).toISOString(),
      project: "D:/Workspace Lab/apps/demo-app",
      projectKey: "d:/workspace lab/apps/demo-app",
      title: "Auto-derived session floor record",
      agent: "session-end-hook",
      branch: "master",
      summary: "Derived floor record should not show as active session.",
      decisions: [],
      remaining: [],
      notes: null,
      filesModified: [],
      source: "derived"
    },
    {
      id: "handoff:mono-main",
      savedAt: new Date(nowMs - 20 * min).toISOString(),
      project: "D:/Workspace Lab",
      projectKey: "d:/workspace lab",
      title: "workspace-lab.example.com PR #97 live",
      agent: "Antigravity",
      branch: "main",
      summary: "Refreshed workspace-lab.example.com screenshots.",
      decisions: [],
      remaining: [],
      notes: null,
      filesModified: [],
      source: "explicit"
    }
  ];
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, seededHandoffs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  // 6. Verify resumeHandoff for demo-app
  const demo = resumeHandoff({ project: "D:/Workspace Lab/apps/demo-app", now: nowMs });
  assert.equal(demo.ok, true);
  assert.equal(demo.operation, "resume");
  assert.equal(demo.projectKey, "d:/workspace lab/apps/demo-app");
  assert.ok(demo.handoffs.every((h) => h.projectKey === "d:/workspace lab/apps/demo-app"), "D:/Workspace Lab handoff must not leak into demo-app");

  // Antigravity discovery assertions (including %20/%3A decoding, demo-app-v2 exclusion, subagent flagging, secret redaction)
  assert.equal(demo.antigravitySessions.length, 3, "should find 3 demo-app sessions and exclude demo-app-v2/tempmediaStorage");
  assert.equal(demo.antigravitySessions[0].conversationId, "11111111-1111-4111-8111-111111111111");
  assert.equal(demo.antigravitySessions[0].active, true);
  assert.equal(demo.antigravitySessions[0].isSubagent, false);
  assert.equal(demo.antigravitySessions[0].matchedBy, "path-mention");
  assert.match(demo.antigravitySessions[0].title, /Ship PR #116/);
  assert.doesNotMatch(demo.antigravitySessions[0].title, /sk-123456|eyJhbG|AKIAIOSF|sbp_1234/, "all secret classes must be redacted from title");
  assert.equal(demo.antigravitySessions[1].conversationId, "22222222-2222-4222-8222-222222222222");
  assert.equal(demo.antigravitySessions[1].isSubagent, true, "parent-spawned subagent must be flagged");
  assert.equal(demo.antigravitySessions[2].conversationId, "33333333-3333-4333-8333-333333333333");
  assert.equal(demo.antigravitySessions[2].matchedBy, "path-mention", "URL-encoded file:///d%3A/Workspace%20Lab/apps/demo-app must decode and match");
  assert.ok(!demo.antigravitySessions.some((s) => s.conversationId === "44444444-4444-4444-8444-444444444444"), "demo-app-v2 must not match demo-app");

  // Multi-worktree Claude discovery + backward-compatible claudeTranscript + sibling exclusion
  assert.equal(demo.claudeSessions.length, 2, "should discover main + worktree Claude sessions, excluding agent-* and demo-app-v2");
  assert.equal(demo.claudeSessions[0].sessionId, "claude-wt-active");
  assert.equal(demo.claudeSessions[0].cwd, "D:/Workspace Lab/apps/demo-app/.claude/worktrees/easier-app");
  assert.equal(demo.claudeSessions[0].active, true);
  assert.equal(demo.claudeSessions[1].sessionId, "claude-main-1");
  assert.equal(demo.claudeSessions[1].active, false);
  assert.deepEqual(demo.claudeTranscript, {
    path: demo.claudeSessions[0].path,
    modifiedAt: demo.claudeSessions[0].modifiedAt
  });

  // Active sessions synthesis (subagents excluded, excludeSessionId supported)
  const activeIds = demo.activeSessions.map((s) => s.id);
  assert.ok(activeIds.includes("claude-wt-active"));
  assert.ok(activeIds.includes("11111111-1111-4111-8111-111111111111"));
  assert.ok(!activeIds.includes("22222222-2222-4222-8222-222222222222"), "Antigravity subagent must not crowd activeSessions");
  assert.ok(activeIds.includes("codex-active-demo"));
  assert.ok(activeIds.includes("handoff:recent-explicit-demo"));
  assert.ok(!activeIds.includes("33333333-3333-4333-8333-333333333333"));
  assert.ok(!activeIds.includes("handoff:derived-floor"));

  const demoExcluded = resumeHandoff({
    project: "D:/Workspace Lab/apps/demo-app",
    now: nowMs,
    excludeSessionId: "11111111-1111-4111-8111-111111111111"
  });
  assert.ok(!demoExcluded.activeSessions.some((s) => s.id === "11111111-1111-4111-8111-111111111111"), "excludeSessionId must omit caller session");

  // 7. Parent vs child isolation for D:/Workspace Lab (worktrees fold in; child repos & D:/Workspace Lab 2 stay separate!)
  const mono = resumeHandoff({ project: "D:/Workspace Lab", now: nowMs });
  assert.equal(mono.latest?.id, "handoff:mono-main");
  assert.equal(mono.handoffs.length, 1);
  const monoClaudeDirs = mono.claudeSessions.map((s) => s.projectDir);
  assert.ok(monoClaudeDirs.includes("D--Workspace-Lab"));
  assert.ok(monoClaudeDirs.includes("D--Workspace-Lab--worktrees-mono-v42-sync"));
  assert.ok(!monoClaudeDirs.includes("D--Workspace-Lab-apps-demo-app--claude-worktrees-easier-app"), "child repo demo-app must stay separate from D:/Workspace Lab");
  assert.ok(!monoClaudeDirs.includes("D--Workspace-Lab-2"), "D:/Workspace Lab 2 must not match D:/Workspace Lab");
  assert.equal(mono.antigravitySessions[0].conversationId, "55555555-5555-4555-8555-555555555555");
  assert.equal(mono.antigravitySessions[0].matchedBy, "workspace", "explicit Active Workspaces header with %20/%3A must match as workspace");
  assert.ok(!mono.antigravitySessions.some((s) => s.conversationId === "11111111-1111-4111-8111-111111111111"), "child repo apps/demo-app session must not match D:/Workspace Lab");

  // 8. Legacy subfolder fallback & latestOnly fast path
  const subfolder = resumeHandoff({ project: "D:/Workspace Lab/work-in-progress/photo-notes", now: nowMs, latestOnly: true });
  assert.equal(subfolder.latest?.id, "handoff:mono-main", "non-repo subfolder should fall back to ancestor repo handoff");
  assert.equal(subfolder.activeSessions, undefined, "latestOnly should skip session discovery scans");
  const childRepoNoHandoff = resumeHandoff({ project: "D:/Workspace Lab/apps/brand-new-app", now: nowMs, latestOnly: true });
  assert.equal(childRepoNoHandoff.latest, null, "child repo under apps/ must not inherit D:/Workspace Lab handoff");

  // 9. Verify listHandoffs populates inferred project for Antigravity & Claude sessions
  const listed = listHandoffs({ now: nowMs });
  assert.equal(listed.ok, true);
  assert.equal(listed.count, seededHandoffs.length);
  const ag5 = listed.activeSessions.find((s) => s.id === "55555555-5555-4555-8555-555555555555");
  assert.ok(ag5, "list activeSessions includes active Antigravity sessions");
  assert.equal(ag5.project, "d:/workspace lab", "list activeSessions should populate inferred project instead of null");

  // 10. Verify explicit handoffs beat newer derived floor records AND handoff-hook.mjs surfaces both
  assert.equal(demo.latest?.id, "handoff:recent-explicit-demo", "explicit handoff must not be buried by derived session-end-hook floor");
  assert.equal(demo.latestDerivedFloor?.id, "handoff:derived-floor", "newer derived floor should still be surfaced separately");
  assert.equal(mono.recentChildHandoffs.length, 1, "parent monorepo resume should surface recent child-repo handoffs");
  assert.equal(mono.recentChildHandoffs[0].id, "handoff:recent-explicit-demo");

  const hookPath = fileURLToPath(new URL("./handoff-hook.mjs", import.meta.url));
  const hookOut = execFileSync(process.execPath, [hookPath, "resume"], {
    input: JSON.stringify({ cwd: "D:/Workspace Lab/apps/demo-app", session_id: "claude-current-self" }),
    env: {
      ...process.env,
      SHARED_BRAIN_CONFIG: configFile,
      SHARED_BRAIN_ANTIGRAVITY_BRAIN_ROOT: antigravityBrainRoot,
      SHARED_BRAIN_CLAUDE_PROJECTS_ROOT: claudeProjectsRoot
    },
    encoding: "utf8"
  });
  assert.match(hookOut, /\[brain-handoff\] Last handoff for this project/);
  assert.match(hookOut, /Fix Vercel upload check/, "SessionStart hook must surface remaining steps from explicit handoff even when derived floor is newer");
  assert.match(hookOut, /Newer uncommitted floor/, "SessionStart hook should note newer derived floor");
  assert.doesNotMatch(hookOut, /claude-current-self/);

  // 11. Verify external child-repo worktrees (.git gitdir file & pruned child-slug worktrees) + filesModified routing + trusted author fallback
  const monoRoot = path.join(fixture, "mono-mono");
  const childBistro = path.join(monoRoot, "clients", "bistro");
  const liveWt = path.join(monoRoot, ".worktrees", "feature-branch-no-prefix");
  fs.mkdirSync(path.join(childBistro, ".git", "worktrees", "feature-branch-no-prefix"), { recursive: true });
  fs.mkdirSync(liveWt, { recursive: true });
  fs.writeFileSync(
    path.join(liveWt, ".git"),
    `gitdir: ${path.join(childBistro, ".git", "worktrees", "feature-branch-no-prefix").replace(/\\/g, "/")}\n`,
    "utf8"
  );
  const canonicalBistroKey = handoffProjectKey(childBistro);
  assert.equal(stripWorktreePath(liveWt), canonicalBistroKey, "external worktree with .git gitdir file must resolve to child repo root");
  assert.equal(
    stripWorktreePath(path.join(monoRoot, ".worktrees", "bistro-v49-pruned")),
    canonicalBistroKey,
    "pruned parent/.worktrees/<child>-* path must resolve to child repo instead of parent monorepo"
  );
  assert.equal(
    stripWorktreePath(path.join(monoRoot, ".worktrees", "mono-root-branch")),
    handoffProjectKey(monoRoot),
    "parent/.worktrees/<parent>-* path must stay on parent monorepo"
  );

  // Claude session inside pruned parent/.worktrees/bistro-* must be discovered by child repo and excluded from parent
  const monoMunged = monoRoot.replace(/[\\/]+$/, "").replace(/[^A-Za-z0-9-]/g, "-");
  writeWithMtime(
    path.join(claudeProjectsRoot, `${monoMunged}--worktrees-bistro-port-gates`, "claude-bistro-wt.jsonl"),
    JSON.stringify({ type: "user", cwd: path.join(monoRoot, ".worktrees", "bistro-port-gates") }) + "\n",
    nowMs - 3 * min
  );
  // Antigravity session with <ADDITIONAL_METADATA> open editor tab in another repo + ~/.agents skill read must not mis-infer or cross-contaminate
  writeWithMtime(
    path.join(antigravityBrainRoot, "66666666-6666-4666-8666-666666666666", ".system_generated", "logs", "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        content: `<USER_REQUEST>\nFix Bistro order cancel\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOther open documents:\n- D:\\Workspace Lab\\apps\\demo-app\\demo-app\\app\\sitemap.ts\n</ADDITIONAL_METADATA>\n<skills>\n- skill (C:\\Users\\dev\\.agents\\skills\\brain-handoff\\SKILL.md)\n</skills>`
      }),
      JSON.stringify({
        step_index: 1,
        content: `Edited ${path.join(childBistro, "staff.html")} and ran shared_brain_handoff list: {"project":"D:/Workspace Lab/apps/demo-app","projectKey":"d:/workspace lab/apps/demo-app"}`
      })
    ].join("\n") + "\n",
    nowMs - 2 * min
  );

  // Saving under parent monorepo with all filesModified inside clients/bistro routes projectKey to clients/bistro
  const prevAuthor = process.env.SHARED_BRAIN_TRUSTED_AUTHOR;
  process.env.SHARED_BRAIN_TRUSTED_AUTHOR = "antigravity";
  const routedSave = saveHandoff({
    project: monoRoot,
    summary: "Shipped Bistro spoken-order categories from parent workspace.",
    filesModified: ["clients/bistro/staff.html", "clients/bistro/tests/staff-ui.test.mjs"]
  });
  if (prevAuthor === undefined) delete process.env.SHARED_BRAIN_TRUSTED_AUTHOR;
  else process.env.SHARED_BRAIN_TRUSTED_AUTHOR = prevAuthor;
  assert.equal(routedSave.record.agent, "Antigravity", "SHARED_BRAIN_TRUSTED_AUTHOR should populate agent when omitted");
  assert.equal(routedSave.record.projectKey, canonicalBistroKey, "all-child filesModified under parent workspace should canonicalize to child repo");

  const bistroResumed = resumeHandoff({ project: childBistro, now: Date.now() });
  assert.equal(bistroResumed.latest?.id, routedSave.record.id, "Claude opening clients/bistro directly must read handoff saved from parent workspace");
  assert.ok(bistroResumed.claudeSessions.some((s) => s.sessionId === "claude-bistro-wt"), "clients/bistro must discover parent/.worktrees/bistro-* Claude session");
  const monoResumed = resumeHandoff({ project: monoRoot, now: Date.now() });
  assert.ok(!monoResumed.claudeSessions.some((s) => s.sessionId === "claude-bistro-wt"), "parent monorepo must not steal child/.worktrees/bistro-* Claude session");
  const demoRecheck = resumeHandoff({ project: "D:/Workspace Lab/apps/demo-app", now: nowMs });
  assert.ok(!demoRecheck.antigravitySessions.some((s) => s.conversationId === "66666666-6666-4666-8666-666666666666"), "background open editor tab in <ADDITIONAL_METADATA> and handoff list JSON must not pollute demo-app");

  // 12. Verify saveHandoff backward compatibility
  const saved = saveHandoff({ project: "D:/Workspace Lab/apps/demo-app", agent: "Antigravity", summary: "Saved smoke check." });
  assert.equal(saved.ok, true);
  assert.equal(saved.operation, "save");
  assert.equal(saved.record.agent, "Antigravity");

  console.log("Handoff discovery tests passed (all P1/P2 edge cases verified).");
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
