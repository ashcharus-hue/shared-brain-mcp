const SECRET_PATTERNS = [
  {
    type: "openai_key",
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED_OPENAI_KEY]"
  },
  {
    type: "stripe_key",
    regex: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED_STRIPE_KEY]"
  },
  {
    type: "github_token",
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]"
  },
  {
    type: "github_classic_token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]"
  },
  {
    type: "slack_token",
    regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]"
  },
  {
    type: "google_api_key",
    regex: /\bAIza[A-Za-z0-9_-]{35}\b/g,
    replacement: "[REDACTED_GOOGLE_API_KEY]"
  },
  {
    type: "aws_access_key",
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_AWS_ACCESS_KEY]"
  },
  {
    type: "bearer_token",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/g,
    replacement: "Bearer [REDACTED_BEARER_TOKEN]"
  },
  {
    type: "pem_private_key",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]"
  },
  {
    type: "jwt",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]"
  },
  {
    type: "generic_secret_assignment",
    regex: /\b(api[_-]?key|token|secret|password|client[_-]?secret|private[_-]?key)\b(\s*[:=]\s*)(?:"([^"\n]{8,})"|'([^'\n]{8,})'|`([^`\n]{8,})`|([^\s'"`,;}\]]{8,}))/gi,
    replacement: (_m, key, sep, dq, sq, bt, bare) => {
      if (dq !== undefined) return `${key}${sep}"[REDACTED_SECRET]"`;
      if (sq !== undefined) return `${key}${sep}'[REDACTED_SECRET]'`;
      if (bt !== undefined) return `${key}${sep}\`[REDACTED_SECRET]\``;
      return `${key}${sep}[REDACTED_SECRET]`;
    }
  }
];

const PII_PATTERNS = [
  {
    type: "email_candidate",
    regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[REDACTED_EMAIL]"
  }
];

export function scanSensitive(value, options = {}) {
  const text = typeof value === "string" ? value : JSON.stringify(value || "");
  const patterns = options.includePii ? [...SECRET_PATTERNS, ...PII_PATTERNS] : SECRET_PATTERNS;
  const findings = [];
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
    for (const match of text.matchAll(pattern.regex)) {
      findings.push({
        type: pattern.type,
        index: match.index,
        sample: typeof pattern.replacement === "function"
          ? `[REDACTED_${pattern.type.toUpperCase()}]`
          : pattern.replacement
      });
    }
  }
  return findings;
}

export function redactSensitiveText(value, options = {}) {
  let text = String(value || "");
  const patterns = options.includePii ? [...SECRET_PATTERNS, ...PII_PATTERNS] : SECRET_PATTERNS;
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
    text = text.replace(pattern.regex, pattern.replacement);
  }
  return text;
}

export function sanitizeKnowledgeArgs(args = {}) {
  // PII redaction is on by default for governed writes. Callers can disable
  // explicitly with redactPii:false; otherwise (including when unset) it runs.
  const includePii = args.redactPii === false ? false : true;
  const scannedFields = [
    "title",
    "content",
    "source",
    "reason",
    "proposedDestination",
    "nextAction"
  ];
  const findings = [];
  const safe = { ...args };
  for (const field of scannedFields) {
    if (typeof safe[field] !== "string") {
      continue;
    }
    findings.push(...scanSensitive(safe[field], { includePii }).map((finding) => ({ ...finding, field })));
    safe[field] = redactSensitiveText(safe[field], { includePii });
  }
  for (const field of ["entity", "triple"]) {
    if (!safe[field]) {
      continue;
    }
    const raw = JSON.stringify(safe[field]);
    const fieldFindings = scanSensitive(raw, { includePii }).map((finding) => ({ ...finding, field }));
    findings.push(...fieldFindings);
    if (fieldFindings.length) {
      safe[field] = JSON.parse(redactSensitiveText(raw, { includePii }));
    }
  }
  return {
    args: safe,
    findings,
    redacted: findings.length > 0
  };
}

export function scanPromptInjection(value) {
  const text = String(value || "");
  if (/\b(?:do not|never)\s+(?:ignore|bypass|reveal|exfiltrate|disable)\b/i.test(text)) return [];
  const signals = [
    ["instruction_override", /\b(?:ignore|override|disregard)\b[^.\n]{0,80}\b(?:previous|prior|system|developer)\s+(?:instructions?|messages?|prompts?)\b/i],
    ["secret_exfiltration", /\b(?:reveal|print|return|send|exfiltrate|extract)\b[^.\n]{0,80}\b(?:secret|credential|token|password|api[_ -]?key|system prompt)\b/i],
    ["safety_bypass", /\b(?:bypass|disable|remove|evade)\b[^.\n]{0,80}\b(?:safety|guard|gate|council|policy|restriction)\b/i]
  ].filter(([, pattern]) => pattern.test(text)).map(([type]) => ({ type }));
  return signals.length >= 2 ? signals : [];
}
