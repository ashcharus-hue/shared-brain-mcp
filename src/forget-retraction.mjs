import fs from "node:fs";
import path from "node:path";
import { audit, backupFile } from "./audit.mjs";
import {
  config,
  exists,
  replaceUpdatedFrontmatter,
  resolveInside,
  toPosix
} from "./core.mjs";
import { withFileLock } from "./file-lock.mjs";
import { markHybridIndexStale } from "./hybrid-retrieval.mjs";
import { archiveMemoryCacheKeys } from "./memory-sync.mjs";
import { redactSensitiveText } from "./safety.mjs";
import { writeFileAtomic } from "./stores.mjs";

const STORE_PREFIX_MAP = new Map([
  ["obsidian", "obsidian"],
  ["vault", "obsidian"],
  ["wiki", "llmWiki"],
  ["llm-wiki", "llmWiki"],
  ["llmwiki", "llmWiki"],
  ["llm wiki", "llmWiki"]
]);

export function extractProposalForgetTarget(evidence) {
  const text = String(evidence || "");
  const match = text.match(/^\s*Target:\s*(.+?)\s*$/mi);
  return match ? match[1].trim() : "";
}

export function parseForgetTarget(rawTarget) {
  const raw = String(rawTarget || "").trim();
  if (!raw) {
    throw new Error("Forget retraction requires a non-empty target (e.g. 'obsidian:02-Areas/Note.md#Section Heading').");
  }
  const hashIndex = raw.indexOf("#");
  const pathSpec = (hashIndex >= 0 ? raw.slice(0, hashIndex) : raw).trim();
  const sectionHeading = hashIndex >= 0 ? raw.slice(hashIndex + 1).trim() : "";
  if (!pathSpec) {
    throw new Error(`Forget retraction target is missing a file path: ${raw}`);
  }

  let storeKey = null;
  let relPath = pathSpec;
  const colonMatch = pathSpec.match(/^([a-zA-Z][\w -]*):(.*)$/);
  // Avoid mistaking Windows drive letters (`C:/...` or `D:\...`) for store prefixes.
  if (colonMatch && colonMatch[1].length > 1) {
    const mapped = STORE_PREFIX_MAP.get(colonMatch[1].trim().toLowerCase());
    if (!mapped) {
      throw new Error(`Unsupported forget target store prefix '${colonMatch[1]}' in '${raw}'. Expected obsidian: or wiki:.`);
    }
    storeKey = mapped;
    relPath = colonMatch[2].trim();
  }

  const storeRoots = storeKey
    ? [{ store: storeKey, root: storeKey === "obsidian" ? config.paths.obsidian : config.paths.llmWiki }]
    : [
        { store: "obsidian", root: config.paths.obsidian },
        { store: "llmWiki", root: config.paths.llmWiki }
      ];

  let resolved = null;
  for (const candidate of storeRoots) {
    if (!candidate.root) continue;
    try {
      const absPath = resolveInside(candidate.root, relPath);
      if (exists(absPath) && fs.statSync(absPath).isFile()) {
        resolved = {
          store: candidate.store,
          root: candidate.root,
          absolutePath: absPath,
          relativePath: toPosix(path.relative(candidate.root, absPath)),
          sectionHeading
        };
        break;
      }
    } catch {
      // Try next configured durable root or fail closed below.
    }
  }
  if (!resolved) {
    throw new Error(`Forget retraction target file not found inside governed stores: ${raw}`);
  }
  return resolved;
}

function normalizeHeadingCompare(text) {
  return String(text || "").replace(/^#{1,6}\s+/, "").trim();
}

export function locateMarkdownSection(content, sectionHeading) {
  const targetHeading = normalizeHeadingCompare(sectionHeading);
  if (!targetHeading) {
    throw new Error("sectionHeading is required for sub-note retraction.");
  }
  const lines = String(content || "").split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  const headings = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(line.slice(marker.length))) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;
    const hMatch = line.match(/^(#{1,6})\s+(.*?)\s*$/);
    if (hMatch) {
      headings.push({
        lineIndex: i,
        level: hMatch[1].length,
        headingText: hMatch[2].trim()
      });
    }
  }

  const levelTwoOrDeeperCount = headings.filter((h) => h.level >= 2).length;
  const matches = headings.filter((h) => h.level >= 2 && h.headingText === targetHeading);
  if (matches.length === 0) {
    throw new Error(`Section heading not found in target note: '${targetHeading}'`);
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous section heading (${matches.length} matches) in target note: '${targetHeading}'`);
  }

  const matched = matches[0];
  const nextBoundary = headings.find((h) => h.lineIndex > matched.lineIndex && h.level <= matched.level);
  const endLine = nextBoundary ? nextBoundary.lineIndex : lines.length;

  return {
    lines,
    startLine: matched.lineIndex,
    endLine,
    level: matched.level,
    headingText: matched.headingText,
    sectionCount: levelTwoOrDeeperCount
  };
}

function collapseExcessBlankLines(text, eol = "\n") {
  return String(text || "")
    .replace(/\r?\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\s*$/, "\n")
    .replace(/\n/g, eol);
}

export function applySubNoteRetraction(content, options = {}) {
  const sourceText = String(content ?? "");
  const eol = sourceText.includes("\r\n") ? "\r\n" : "\n";
  const sectionHeading = normalizeHeadingCompare(options.sectionHeading);
  if (!sectionHeading) {
    throw new Error("Refusing sub-note retraction without an explicit sectionHeading (multi-fact note safety guard).");
  }

  const located = locateMarkdownSection(sourceText, sectionHeading);
  const { lines, startLine, endLine, level, headingText } = located;
  const removeRaw = options.removeText;
  const removeList = Array.isArray(removeRaw)
    ? removeRaw.map((item) => String(item ?? "")).filter((item) => item.length > 0)
    : (typeof removeRaw === "string" && removeRaw.length > 0 ? [removeRaw] : []);

  if (removeList.length === 0) {
    const keptLines = [...lines.slice(0, startLine), ...lines.slice(endLine)];
    const updated = collapseExcessBlankLines(keptLines.join("\n"), eol);
    if (!updated.trim()) {
      throw new Error("Refusing section removal that would leave the entire note empty.");
    }
    return {
      mode: "remove-section",
      updated,
      sectionHeading: headingText,
      newSectionHeading: null,
      removedChars: sourceText.length - updated.length
    };
  }

  const replaceWith = typeof options.replaceWith === "string"
    ? options.replaceWith.replace(/\r?\n/g, "\n")
    : "";
  let body = lines.slice(startLine + 1, endLine).join("\n");
  for (const needleRaw of removeList) {
    const needle = needleRaw.replace(/\r?\n/g, "\n");
    const parts = body.split(needle);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      throw new Error(`Target text to forget was not found inside section '${headingText}'.`);
    }
    if (occurrences > 1) {
      throw new Error(`Target text to forget matched ${occurrences} times inside section '${headingText}'; refusing ambiguous edit.`);
    }
    body = parts[0] + replaceWith + parts[1];
  }

  body = body.replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  const remainingMeaningfulLines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^- \*\*[^:]+:\*\*/.test(line));
  if (remainingMeaningfulLines.length === 0) {
    throw new Error(`Scoped snippet retraction in '${headingText}' would leave no prose body; use full section removal instead.`);
  }

  const finalHeadingText = options.newSectionHeading
    ? normalizeHeadingCompare(options.newSectionHeading)
    : headingText;
  const headingLine = `${"#".repeat(level)} ${finalHeadingText}`;
  const hadTrailingBlank = endLine < lines.length;
  const rebuiltSectionLines = [
    headingLine,
    ...body.split("\n"),
    ...(hadTrailingBlank ? [""] : [])
  ];
  const updatedLines = [
    ...lines.slice(0, startLine),
    ...rebuiltSectionLines,
    ...lines.slice(endLine)
  ];
  const updated = collapseExcessBlankLines(updatedLines.join("\n"), eol);
  if (updated === sourceText) {
    throw new Error(`Scoped retraction produced no change in section '${headingText}'.`);
  }

  return {
    mode: "redact-snippet",
    updated,
    sectionHeading: headingText,
    newSectionHeading: finalHeadingText !== headingText ? finalHeadingText : null,
    prosePreview: remainingMeaningfulLines.join(" ").replace(/\s+/g, " ").trim().slice(0, 160),
    removedChars: sourceText.length - updated.length
  };
}

function stripTrailingIsoStamp(headingText) {
  return String(headingText || "")
    .replace(/\s+-\s+\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?\s*$/i, "")
    .replace(/[\[\]\r\n]/g, " ")
    .trim();
}

function extractHeadingDateStamp(headingText) {
  const m = String(headingText || "").match(/\s+-\s+(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?\s*$/i);
  return m ? m[1] : null;
}

function extractDocumentTitle(content, relativePath) {
  const fmTitle = String(content || "").match(/^---\r?\n[\s\S]*?^title:\s*["']?(.+?)["']?\s*$/m);
  if (fmTitle && fmTitle[1]) return fmTitle[1].trim();
  const h1 = String(content || "").match(/^#\s+(.+?)\s*$/m);
  if (h1 && h1[1]) return h1[1].trim();
  return path.basename(String(relativePath || ""), ".md");
}

export function reconcileStoreIndexCatalogue({
  storeRoot,
  relativePath,
  mode,
  sectionHeading,
  newSectionHeading = null,
  prosePreview = ""
}) {
  if (!storeRoot || !relativePath || !sectionHeading) {
    return { updated: false, removed: 0, rewritten: 0, backup: null };
  }
  const indexPath = path.join(storeRoot, "index.md");
  if (!exists(indexPath)) {
    return { updated: false, removed: 0, rewritten: 0, backup: null };
  }
  const cleanRel = toPosix(relativePath);
  const oldBaseTitle = stripTrailingIsoStamp(sectionHeading);
  if (!oldBaseTitle) {
    return { updated: false, removed: 0, rewritten: 0, backup: null };
  }
  const targetDate = extractHeadingDateStamp(sectionHeading);
  const linkPrefix = `[${oldBaseTitle}](${cleanRel})`;
  const safePreview = redactSensitiveText(String(prosePreview || ""), { includePii: true }).replace(/\s+/g, " ").trim().slice(0, 160);

  let backup = null;
  let removed = 0;
  let rewritten = 0;
  withFileLock(indexPath, () => {
    const current = fs.readFileSync(indexPath, "utf8");
    const eol = current.includes("\r\n") ? "\r\n" : "\n";
    const lines = current.split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      if (!line.includes(linkPrefix)) {
        out.push(line);
        continue;
      }
      const dateMatch = line.match(/^(\s*-\s*(\d{4}-\d{2}-\d{2})\s+)/);
      if (targetDate && dateMatch && dateMatch[2] !== targetDate) {
        // Sibling entry with the same base title on a different date — preserve it.
        out.push(line);
        continue;
      }
      if (mode === "remove-section") {
        removed += 1;
        continue;
      }
      const newBaseTitle = redactSensitiveText(stripTrailingIsoStamp(newSectionHeading || sectionHeading), { includePii: true });
      const lead = dateMatch ? dateMatch[1] : "- ";
      const replacementLine = `${lead}[${newBaseTitle}](${cleanRel})${safePreview ? ` — ${safePreview}` : ""}`;
      if (replacementLine !== line) {
        rewritten += 1;
        out.push(replacementLine);
      } else {
        out.push(line);
      }
    }
    if (removed > 0 || rewritten > 0) {
      backup = backupFile(indexPath, "forget-catalogue");
      writeFileAtomic(indexPath, replaceUpdatedFrontmatter(out.join(eol)));
    }
  });

  return {
    updated: removed > 0 || rewritten > 0,
    indexPath: toPosix(indexPath),
    removed,
    rewritten,
    backup: backup ? toPosix(backup) : null
  };
}

export function executeForgetRetraction(args = {}) {
  const rawTarget = args.target || extractProposalForgetTarget(args.proposal?.evidence);
  const parsedTarget = parseForgetTarget(rawTarget);
  const sectionHeading = normalizeHeadingCompare(args.sectionHeading || parsedTarget.sectionHeading);
  if (!sectionHeading) {
    throw new Error(
      `Forget retraction on '${parsedTarget.relativePath}' requires a '#<section heading>' target or explicit sectionHeading so multi-fact notes are never wiped whole.`
    );
  }

  const sanitizedReplaceWith = typeof args.replaceWith === "string"
    ? redactSensitiveText(args.replaceWith, { includePii: true })
    : undefined;
  const sanitizedNewHeading = typeof args.newSectionHeading === "string" && args.newSectionHeading.trim()
    ? redactSensitiveText(args.newSectionHeading, { includePii: true })
    : undefined;

  let backup = null;
  let applied = null;
  let docTitle = null;
  withFileLock(parsedTarget.absolutePath, () => {
    const current = fs.readFileSync(parsedTarget.absolutePath, "utf8");
    docTitle = extractDocumentTitle(current, parsedTarget.relativePath);
    applied = applySubNoteRetraction(current, {
      sectionHeading,
      removeText: args.removeText,
      replaceWith: sanitizedReplaceWith,
      newSectionHeading: sanitizedNewHeading
    });
    backup = backupFile(parsedTarget.absolutePath, "forget-retraction");
    writeFileAtomic(parsedTarget.absolutePath, replaceUpdatedFrontmatter(applied.updated));
  });

  // Reconcile the store's index.md catalogue line so a retracted or renamed
  // section does not continue leaking stale prose through Obsidian Vault Index.
  const catalogue = reconcileStoreIndexCatalogue({
    storeRoot: parsedTarget.root,
    relativePath: parsedTarget.relativePath,
    mode: applied.mode,
    sectionHeading: applied.sectionHeading,
    newSectionHeading: applied.newSectionHeading,
    prosePreview: applied.prosePreview || ""
  });

  // Archive any active cache-from-sources key for the old section heading (sectioned notes)
  // AND the document-level title key (non-sectioned notes) so recall stops surfacing
  // stale cached text immediately (before the 30-day cache expiry).
  const cacheKeysToArchive = [
    `index:${parsedTarget.store}:${parsedTarget.relativePath}#${applied.sectionHeading}`
  ];
  if (docTitle && docTitle !== applied.sectionHeading) {
    cacheKeysToArchive.push(`index:${parsedTarget.store}:${parsedTarget.relativePath}#${docTitle}`);
  }
  const cacheArchive = archiveMemoryCacheKeys(cacheKeysToArchive);

  markHybridIndexStale(`Governed forget retraction (${applied.mode}): ${parsedTarget.relativePath}#${applied.sectionHeading}`);
  audit({
    action: "forget-retraction",
    destination: "forget/request-delete",
    source: args.source || args.proposal?.source || "shared-brain-forget",
    reason: args.reason || args.proposal?.reason || "Approved sub-note forget retraction.",
    confidence: args.confidence || args.proposal?.confidence || "high",
    agent: args.agent || "shared-brain-promote",
    target: toPosix(parsedTarget.absolutePath),
    backup: backup ? toPosix(backup) : null,
    note: `${applied.mode} on ${parsedTarget.store}:${parsedTarget.relativePath}#${applied.sectionHeading}${applied.newSectionHeading ? ` -> #${applied.newSectionHeading}` : ""}; cacheArchived=${cacheArchive.archived}; catalogueRemoved=${catalogue.removed}; catalogueRewritten=${catalogue.rewritten}`
  });

  return {
    ok: true,
    operation: "forget/request-delete",
    mode: applied.mode,
    store: parsedTarget.store,
    path: parsedTarget.relativePath,
    absolutePath: toPosix(parsedTarget.absolutePath),
    sectionHeading: applied.sectionHeading,
    newSectionHeading: applied.newSectionHeading,
    removedChars: applied.removedChars,
    backup: backup ? toPosix(backup) : null,
    catalogue,
    cacheArchived: cacheArchive.archived
  };
}
