export function parseCommandPayload(payloadText, options = {}) {
  const text = String(payloadText || "").trim();
  if (!text) {
    return cloneObject(options.empty || {});
  }
  const rawAliases = options.rawAliases || {};
  const alias = Object.hasOwn(rawAliases, text) ? text : text.replace(/^--?/, "");
  if (Object.hasOwn(rawAliases, alias)) {
    return cloneObject(rawAliases[alias]);
  }
  if (text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      try {
        return parseLooseObject(text);
      } catch {
        // Fall through to the rawKey/rawValue path so unparseable brace text
        // does not produce an opaque error for callers expecting raw input.
      }
    }
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
    return parseKeyValueText(text);
  }
  if (typeof options.rawValue === "function") {
    return options.rawValue(text);
  }
  const rawKey = options.rawKey === undefined ? "action" : options.rawKey;
  return rawKey ? { [rawKey]: text } : {};
}

export function parseArgvOptions(rawArgs = [], defaults = {}, options = {}) {
  const parsed = cloneObject(defaults);
  const aliases = options.aliases || {};
  for (const rawArg of rawArgs) {
    const arg = String(rawArg || "").trim();
    if (!arg) continue;
    if (Object.hasOwn(aliases, arg)) {
      Object.assign(parsed, cloneObject(aliases[arg]));
      continue;
    }
    const normalized = arg.replace(/^--?/, "");
    const [rawKey, ...valueParts] = normalized.split("=");
    const key = toCamelCase(rawKey);
    parsed[key] = valueParts.length ? coerceValue(valueParts.join("=")) : true;
  }
  return parsed;
}

export function parseKeyValueText(text) {
  const args = {};
  for (const part of String(text || "").split(/\s+/).filter(Boolean)) {
    const [key, ...valueParts] = part.split("=");
    args[key] = coerceValue(valueParts.join("="));
  }
  return args;
}

export function parseLooseObject(text) {
  const body = String(text || "").trim()
    .replace(/\\([{}:,\s])/g, "$1")
    .replace(/^\{\s*/, "")
    .replace(/\s*\}$/, "");
  // Nested braces would be shredded by the flat key:value regex below
  // (the inner object's keys would be hoisted to the top level and its
  // braces left dangling on neighbouring values), so refuse this payload
  // and let the caller fall back to a raw-value route or a real JSON parse.
  if (/[{}]/.test(body)) {
    throw new Error("Could not parse command payload.");
  }
  const args = {};
  const entryPattern = /(?:^|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]*?)(?=,\s*[A-Za-z_][A-Za-z0-9_]*\s*:|$)/g;
  let match = entryPattern.exec(body);
  while (match) {
    args[match[1]] = coerceValue(match[2].trim());
    match = entryPattern.exec(body);
  }
  if (!Object.keys(args).length) {
    throw new Error("Could not parse command payload.");
  }
  return args;
}

export function coerceValue(value) {
  const trimmed = String(value ?? "")
    .trim()
    .replace(/^['"\\]+|['"\\]+$/g, "");
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^[\[{]/.test(trimmed)) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Keep the original scalar when shell quoting stripped too much context.
    }
  }
  // Only coerce to Number when the string is an unambiguous, lossless
  // decimal: matches a plain decimal/scientific shape AND round-trips through
  // String(Number(...)). This rejects values that look numeric but lose
  // information when coerced — e.g. ids like "0x10" (hex), zero-padded codes
  // like "0123"/"007", trailing-zero decimals like "1.10", and scientific
  // notation like "1e3" — all of which must reach tool handlers as strings.
  if (trimmed !== "" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const number = Number(trimmed);
    if (Number.isFinite(number) && String(number) === trimmed) {
      return number;
    }
  }
  return trimmed;
}

function cloneObject(value) {
  return { ...(value || {}) };
}

function toCamelCase(value) {
  return String(value || "")
    .replace(/^-+/, "")
    .replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}
