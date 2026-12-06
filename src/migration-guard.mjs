import fs from "node:fs";
import path from "node:path";

const DEFAULT_SCAN_TARGETS = [
  "config.json",
  "package.json",
  "README.md",
  "PRODUCT.md",
  "CONTEXT.md",
  "CLAUDE.md",
  "shared-brain-mcp.cmd",
  "src",
  "scripts",
  "docs",
  "wiki"
];

const DEFAULT_IGNORED_RELATIVE_PATHS = new Set([
  "src/migration-guard.mjs",
  "scripts/migration-guard.mjs",
  "scripts/test.mjs"
]);

// Path patterns that should be skipped even when the path is not in the exact
// ignore set. Audit artifacts and decision records legitimately quote retired
// names while DESCRIBING them; the guard should not flag its own analysis as a
// regression. Add patterns conservatively.
const DEFAULT_IGNORED_PATH_PATTERNS = [
  /^docs\/audit-[a-z0-9-]+\.json$/i,
  /^docs\/adr\/.*\.md$/i
];

const TEXT_EXTENSIONS = new Set([
  ".cmd",
  ".csv",
  ".js",
  ".json",
  ".md",
  ".mjs",
  ".toml",
  ".txt",
  ".yaml",
  ".yml"
]);

const SKIP_DIRS = new Set([
  ".git",
  "backups",
  "data",
  "logs",
  "node_modules"
]);

const BLOCKED_REFERENCES = [
  {
    id: "profile-memory-role",
    label: "profileMemoryRole",
    pattern: /\bprofileMemoryRole\b/,
    message: "Found the retired Hermes-era config key `profileMemoryRole`.",
    remediation: "Rename `policy.profileMemoryRole` to `policy.memoryCacheRole` and keep the value `cache-from-sources` when the cache is still source-derived."
  },
  {
    id: "profile-memory-cache-file",
    label: "profile-memory-cache.sqlite3",
    pattern: /\bprofile-memory-cache\.sqlite3\b/i,
    message: "Found the retired Hermes-era profile memory cache filename.",
    remediation: "Use `data/memory-cache.sqlite3` in `paths.memoryDatabases`; do not point Shared Brain OS back at `profile-memory-cache.sqlite3`."
  },
  {
    id: "hermes-tool-router-tool",
    label: "shared_brain_hermes_tool_router",
    pattern: /\bshared_brain_hermes_tool_router\b/,
    message: "Found the retired Hermes-specific MCP tool name.",
    remediation: "Remove the `shared_brain_hermes_tool_router` schema/handler/docs reference and route current work through `shared_brain_route` or the current tool surface."
  },
  {
    id: "hermes-tools-route-command",
    label: "npm run hermes:tools:route",
    pattern: /\b(?:npm(?:\.cmd)?\s+run\s+)?hermes:tools:route\b/i,
    message: "Found the retired Hermes tool-routing npm command.",
    remediation: "Remove the `hermes:tools:route` package script and replace any docs that tell maintainers to run it with the current Shared Brain OS maintainer flow."
  },
  {
    id: "old-hermes-wiki-path",
    label: "C:/Users/dev/AppData/Local/hermes/shared/wiki",
    pattern: /(?:[A-Z]:)?[/\\]Users[/\\]dev[/\\]AppData[/\\]Local[/\\]hermes[/\\]shared[/\\]wiki|AppData[/\\]Local[/\\]hermes[/\\]shared[/\\]wiki/i,
    message: "Found the old Hermes shared wiki path.",
    remediation: "Point `paths.llmWiki` at this repo's `wiki/` directory, for example `C:/Users/dev/AppData/Local/shared-brain-os/wiki`."
  },
  {
    id: "hermes-tool-router-file",
    label: "hermes-tool-router.mjs",
    pathPattern: /(?:^|[/\\])(?:src|scripts)[/\\]hermes-tool-router\.mjs$/i,
    message: "Found a retired Hermes tool-router source file.",
    remediation: "Delete the Hermes router file; PR #1 retired this routing surface in favor of the current Shared Brain OS tools."
  }
];

export function runMigrationGuard(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const scanTargets = options.scanTargets || DEFAULT_SCAN_TARGETS;
  const ignoredRelativePaths = new Set([
    ...DEFAULT_IGNORED_RELATIVE_PATHS,
    ...(options.ignoredRelativePaths || [])
  ]);
  const ignoredPathPatterns = [
    ...DEFAULT_IGNORED_PATH_PATTERNS,
    ...(options.ignoredPathPatterns || [])
  ];
  const matchesIgnoredPattern = (relativePath) =>
    ignoredPathPatterns.some((pattern) => pattern.test(relativePath));
  const files = options.files
    ? options.files
        .map((file) => path.resolve(root, file))
        .filter((file) => {
          const rel = normalizeRelative(root, file);
          return !ignoredRelativePaths.has(rel) && !matchesIgnoredPattern(rel);
        })
    : collectCandidateFiles(root, scanTargets, ignoredRelativePaths, matchesIgnoredPattern);

  const failures = [];
  for (const file of files) {
    const relativePath = normalizeRelative(root, file);
    for (const rule of BLOCKED_REFERENCES) {
      if (rule.pathPattern?.test(relativePath)) {
        failures.push(createFailure(rule, [{
          file: relativePath,
          line: null,
          snippet: relativePath
        }]));
      }
    }

    if (!isTextFile(file)) continue;
    const content = readText(file);
    if (content === null) continue;
    const matchesByRule = findBlockedReferences(content, relativePath);
    for (const [rule, matches] of matchesByRule) {
      failures.push(createFailure(rule, matches));
    }
  }

  return {
    ok: failures.length === 0,
    generatedAt: new Date().toISOString(),
    root: toPosix(root),
    checkedFiles: files.length,
    failures
  };
}

export function formatMigrationGuardResult(result) {
  if (result.ok) {
    return `[migration:guard] ok: checked ${result.checkedFiles} file(s); no Hermes-era migration leftovers found.`;
  }

  const lines = [
    `[migration:guard] Hermes-era migration leftovers detected (${result.failures.length}).`,
    "Fix these before shipping an upgrade so the post-PR #1 Shared Brain OS surface stays clean."
  ];
  for (const failure of result.failures) {
    lines.push(`- ${failure.id}: ${failure.message}`);
    lines.push(`  Fix: ${failure.remediation}`);
    for (const match of failure.matches.slice(0, 5)) {
      const location = match.line ? `${match.file}:${match.line}` : match.file;
      lines.push(`  Found: ${location}: ${match.snippet}`);
    }
    if (failure.matches.length > 5) {
      lines.push(`  Found: ${failure.matches.length - 5} more match(es) for ${failure.label}.`);
    }
  }
  return lines.join("\n");
}

export function blockedMigrationReferences() {
  return BLOCKED_REFERENCES.map(({ id, label, message, remediation }) => ({
    id,
    label,
    message,
    remediation
  }));
}

function collectCandidateFiles(root, scanTargets, ignoredRelativePaths, matchesIgnoredPattern) {
  const isIgnored = matchesIgnoredPattern || (() => false);
  const files = [];
  for (const target of scanTargets) {
    const absoluteTarget = path.resolve(root, target);
    if (!fs.existsSync(absoluteTarget)) continue;
    const stat = fs.statSync(absoluteTarget);
    if (stat.isFile()) {
      addCandidate(files, root, absoluteTarget, ignoredRelativePaths, isIgnored);
      continue;
    }
    if (stat.isDirectory()) {
      walk(absoluteTarget, root, files, ignoredRelativePaths, isIgnored);
    }
  }
  return [...new Set(files)].sort((a, b) => normalizeRelative(root, a).localeCompare(normalizeRelative(root, b)));
}

function walk(dir, root, files, ignoredRelativePaths, isIgnored) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        walk(absolute, root, files, ignoredRelativePaths, isIgnored);
      }
      continue;
    }
    if (entry.isFile()) {
      addCandidate(files, root, absolute, ignoredRelativePaths, isIgnored);
    }
  }
}

function addCandidate(files, root, file, ignoredRelativePaths, isIgnored) {
  const relativePath = normalizeRelative(root, file);
  if (ignoredRelativePaths.has(relativePath)) return;
  if (isIgnored && isIgnored(relativePath)) return;
  if (!isTextFile(file)) return;
  files.push(file);
}

function findBlockedReferences(content, relativePath) {
  const matchesByRule = new Map();
  const lines = content.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const normalizedLine = line.replace(/\\\\/g, "\\");
    for (const rule of BLOCKED_REFERENCES) {
      if (!rule.pattern) continue;
      if (rule.pattern.test(line) || rule.pattern.test(normalizedLine)) {
        if (!matchesByRule.has(rule)) {
          matchesByRule.set(rule, []);
        }
        matchesByRule.get(rule).push({
          file: relativePath,
          line: index + 1,
          snippet: line.trim().slice(0, 240)
        });
      }
    }
  }
  return matchesByRule;
}

function createFailure(rule, matches) {
  return {
    id: rule.id,
    label: rule.label,
    message: rule.message,
    remediation: rule.remediation,
    matches
  };
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function isTextFile(file) {
  return TEXT_EXTENSIONS.has(path.extname(file).toLowerCase());
}

function normalizeRelative(root, file) {
  return toPosix(path.relative(root, file));
}

function toPosix(target) {
  return String(target || "").replace(/\\/g, "/");
}
