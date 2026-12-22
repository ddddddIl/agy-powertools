import { isKeepaliveText } from "./cache-keepalive.mjs";
import { isHostIdleWakeupNoticeText } from "./idle-wakeup-guard.mjs";

const DEFAULT_TTL_SEC = 300;
const BUST_DROP_RATIO = 0.7;
const MIN_BUST_CONTEXT_TOKENS = 1000;
const EXPLICIT_COMPACT_TYPE_RE = /(?:COMPACT|TRUNCAT|CONTEXT_SUMMARY|CONVERSATION_SUMMARY|CONTEXT_RESET)/i;
const COMPACTION_SUMMARY_SYSTEM_RE =
  /(?:(?:^|\n)\s*(?:(?:checkpoint:\s*)?#\s*resuming\s+from\s+a\s+compaction\b|conversation\s+(?:was\s+|has\s+been\s+)?compacted|context\s+(?:was\s+|has\s+been\s+)?(?:compacted|summarized|truncated)|summary\s+of\s+(?:the\s+)?(?:previous|earlier)\s+conversation|earlier\s+conversation\s+summary|<conversation_summary>|<context_summary>|\[(?:conversation\s+)?compacted\b|\[conversation\s+summary\b)|this\s+session\s+is\s+being\s+continued\s+from\s+a\s+previous\s+conversation|the\s+conversation\s+history\s+(?:was|has\s+been)\s+(?:compacted|truncated|summarized))/i;
const SLASH_COMPACT_RE = /^\s*\/compact(?:\s|$)/i;
const SYSTEM_PREAMBLE_PREFIX =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user.";
const EXTERNAL_WAKEUP_RE = /\[agy-powertools external-worker wakeup\]/i;
const BG_TASK_FINISH_RE =
  /Task\s+id\s+"[^"]+"\s+(?:finished with result|failed with error|was cancel(?:ed|led) with result)\s*:/i;
const HOST_MESSAGE_RE =
  /^\[Message\][ \t]+timestamp=\S+[ \t]+sender=([^\s]+)[ \t]+(?:priority=\S+[ \t]+)?content=([\s\S]*)$/i;
const BG_SENDER_EXIT_RE =
  /^\[Message\][ \t]+timestamp=\S+[ \t]+sender=(?:conv\/[^\s]+|[^\s]*\/task-[^\s]+)[\s\S]*?(?:(?:Command\s+)?(?:Task\s+)?exited with code\s+\d+|finished with result|failed with error|was cancel(?:ed|led))/i;
const EXIT_CODE_RE = /(?:^|\n)\s*(?:Command\s+)?(?:Task\s+)?exited with code\s+\d+\.?/i;

export const CACHE_ATTRIBUTION_CAUSES = Object.freeze([
  "model_switch",
  "compaction_or_truncation",
  "ttl_idle_expiry",
  "multimodal_media",
  "system_injection",
  "prefix_drift"
]);

export const CACHE_ATTRIBUTION_STATUS = Object.freeze({
  OK: "ok",
  TRANSCRIPT_TOO_LARGE: "transcript_too_large"
});

function normalizeTtlSec(value) {
  if (typeof value === "string" && !value.trim()) return DEFAULT_TTL_SEC;
  if (value === null || value === undefined) return DEFAULT_TTL_SEC;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_SEC;
  return n;
}

function toFiniteNonNeg(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function firstPosOrNonNeg(...values) {
  let zeroCandidate = null;
  for (const value of values) {
    const n = toFiniteNonNeg(value);
    if (n === null) continue;
    if (n > 0) return n;
    if (zeroCandidate === null) zeroCandidate = n;
  }
  return zeroCandidate;
}

function collectUsageBags(step) {
  const bags = [];
  const candidates = [
    step.usage,
    step.usageMetadata,
    step.usage_metadata,
    step.message?.usage,
    step.modelUsage,
    step.model_usage
  ];
  for (const bag of candidates) {
    if (bag && typeof bag === "object" && !Array.isArray(bag)) bags.push(bag);
  }
  return bags;
}

function pickNonNeg(targets, keys) {
  for (const target of targets) {
    if (!target || typeof target !== "object") continue;
    for (const key of keys) {
      const value = toFiniteNonNeg(target[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

function pickNestedNonNeg(bags, fn) {
  for (const bag of bags) {
    const value = toFiniteNonNeg(fn(bag));
    if (value !== null) return value;
  }
  return null;
}

export function extractStepTokenUsage(step) {
  const bags = collectUsageBags(step);
  const targets = [step, ...bags];

  const cachedKeys = [
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cacheReadInputTokens",
    "cacheReadTokens",
    "cachedInputTokens",
    "cached_input_tokens",
    "cachedTokens",
    "cached_tokens",
    "cachedContentTokenCount",
    "cached_content_token_count",
    "prompt_cache_hit_tokens",
    "promptCacheHitTokens"
  ];
  const rawCacheRead =
    pickNonNeg(targets, cachedKeys) ??
    pickNestedNonNeg(bags, (bag) => bag.prompt_tokens_details?.cached_tokens) ??
    pickNestedNonNeg(bags, (bag) => bag.input_tokens_details?.cached_tokens);
  const cacheReadReported = rawCacheRead !== null;
  const cacheReadTokens = rawCacheRead === null ? 0 : rawCacheRead;

  const rawCacheCreate = pickNonNeg(targets, [
    "cache_creation_input_tokens",
    "cache_creation_tokens",
    "cacheCreationInputTokens",
    "cacheCreationTokens"
  ]);
  const cacheCreation1h = pickNonNeg(targets, [
    "cache_creation_1h_tokens",
    "cacheCreation1hTokens"
  ]) ?? pickNestedNonNeg(bags, (bag) => bag.cache_creation?.ephemeral_1h_input_tokens) ?? 0;
  const cacheCreation5m =
    pickNestedNonNeg(bags, (bag) => bag.cache_creation?.ephemeral_5m_input_tokens) ?? 0;
  const cacheCreationTokens =
    rawCacheCreate !== null ? rawCacheCreate : cacheCreation5m + cacheCreation1h;

  const hasAnthropicCacheFields =
    pickNonNeg(targets, [
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
      "cacheReadInputTokens",
      "cacheCreationInputTokens"
    ]) !== null || bags.some((bag) => bag.cache_creation && typeof bag.cache_creation === "object");
  const hasInclusiveGatewayDetails =
    !hasAnthropicCacheFields &&
    (pickNestedNonNeg(bags, (bag) => bag.input_tokens_details?.cached_tokens) !== null ||
      pickNestedNonNeg(bags, (bag) => bag.prompt_tokens_details?.cached_tokens) !== null ||
      pickNonNeg(targets, [
        "cachedContentTokenCount",
        "cached_content_token_count",
        "prompt_cache_hit_tokens",
        "promptCacheHitTokens"
      ]) !== null);

  const disjointInput = firstPosOrNonNeg(
    toFiniteNonNeg(step.input_tokens),
    toFiniteNonNeg(step.inputTokens),
    hasInclusiveGatewayDetails ? null : pickNonNeg(bags, ["input_tokens", "inputTokens"])
  );

  const inclusivePrompt = firstPosOrNonNeg(
    toFiniteNonNeg(step.prompt_tokens),
    toFiniteNonNeg(step.promptTokenCount),
    toFiniteNonNeg(step.prompt_token_count),
    pickNonNeg(bags, [
      "prompt_tokens",
      "promptTokenCount",
      "prompt_token_count",
      ...(hasInclusiveGatewayDetails ? ["input_tokens", "inputTokens"] : [])
    ])
  );

  let inputTokens = 0;
  if (disjointInput !== null && (disjointInput > 0 || inclusivePrompt === null)) {
    inputTokens = disjointInput;
  } else if (inclusivePrompt !== null) {
    inputTokens = Math.max(0, inclusivePrompt - cacheReadTokens - cacheCreationTokens);
  }

  const rawOutput = firstPosOrNonNeg(
    toFiniteNonNeg(step.output_tokens),
    toFiniteNonNeg(step.outputTokens),
    toFiniteNonNeg(step.completion_tokens),
    pickNonNeg(targets, [
      "output_tokens",
      "outputTokens",
      "completion_tokens",
      "completionTokens",
      "candidatesTokenCount"
    ])
  );

  const hasAnyField =
    rawCacheRead !== null ||
    rawCacheCreate !== null ||
    cacheCreation1h > 0 ||
    cacheCreation5m > 0 ||
    disjointInput !== null ||
    inclusivePrompt !== null ||
    rawOutput !== null;
  if (!hasAnyField) return null;

  return {
    inputTokens,
    cacheReadTokens,
    cacheReadReported,
    cacheCreationTokens,
    outputTokens: rawOutput ?? 0,
    contextTokens: inputTokens + cacheReadTokens + cacheCreationTokens
  };
}

function extractModel(step) {
  const candidates = [
    step.model,
    step.model_name,
    step.modelName,
    step.message?.model,
    step.modelUsage?.model,
    step.model_usage?.model
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

function parseTimeValue(value, forceMs = false) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = forceMs ? value : value >= 1e8 && value < 1e11 ? value * 1000 : value;
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return parseTimeValue(Number(trimmed), forceMs);
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

function extractTimeMs(step) {
  const candidates = [
    [step.created_at, false],
    [step.createdAt, false],
    [step.started_at, false],
    [step.startedAt, false],
    [step.timestamp, false],
    [step.at, false],
    [step.time, false],
    [step.createdMs, true],
    [step.startedMs, true],
    [step.timestampMs, true],
    [step.created_at_ms, true],
    [step.message?.timestamp, false],
    [step.message?.created_at, false]
  ];
  for (const [value, forceMs] of candidates) {
    const ms = parseTimeValue(value, forceMs);
    if (ms !== null) return ms;
  }
  return null;
}

function extractRawAt(step, keys) {
  for (const key of keys) {
    const value = step[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function extractAt(step) {
  const topLevel = extractRawAt(step, [
    "created_at",
    "createdAt",
    "started_at",
    "startedAt",
    "timestamp",
    "at",
    "time",
    "createdMs",
    "startedMs",
    "timestampMs",
    "created_at_ms"
  ]);
  if (topLevel !== null) return topLevel;
  if (step.message && typeof step.message === "object") {
    return extractRawAt(step.message, ["timestamp", "created_at"]);
  }
  return null;
}

function extractText(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((item) => extractText(item, depth + 1)).filter(Boolean).join("\n");
  }
  if (typeof value !== "object") return "";
  if (typeof value.text === "string") return value.text;
  if (typeof value.value === "string" && (value.type === "text" || !value.type)) return value.value;
  if (typeof value.content === "string") return value.content;
  if (value.content !== undefined) return extractText(value.content, depth + 1);
  if (value.parts !== undefined) return extractText(value.parts, depth + 1);
  if (value.items !== undefined) return extractText(value.items, depth + 1);
  return "";
}

function extractUserRequestText(text) {
  if (typeof text !== "string" || !text) return "";
  if (!/<user_request>/i.test(text)) return text;
  const matches = [...text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (matches.length === 0) return text;
  return matches
    .map((match) => (match[1] || "").trim())
    .filter(Boolean)
    .join("\n");
}

function stepType(step) {
  return String(step.type || "").trim().toUpperCase();
}

function stepRole(step) {
  return String(step.role || step.message?.role || "").trim().toLowerCase();
}

function isSubagentStep(step) {
  if (!step || typeof step !== "object") return false;
  const subId = step.subagent_id ?? step.subagentId;
  if (typeof subId === "string" ? subId.trim() : subId !== undefined && subId !== null) return true;
  if (
    step.subagent === true ||
    step.is_subagent === true ||
    step.isSubagent === true ||
    step.isSidechain === true
  ) {
    return true;
  }
  const source = String(step.source || "").trim().toUpperCase();
  const role = stepRole(step);
  if (source === "SUBAGENT" || source === "SUB_AGENT" || role === "subagent" || role === "sub_agent") {
    return true;
  }
  const agentName = String(step.agent_name ?? step.agentName ?? "").trim().toLowerCase();
  const planner = stepType(step) === "PLANNER_RESPONSE";
  if (agentName && !["", "primary", "main", "antigravity", "default"].includes(agentName) && !(planner && agentName === "orchestrator")) {
    return true;
  }
  const agent = String(step.agent || "").trim().toLowerCase();
  if (agent && !["", "primary", "main", "antigravity", "default"].includes(agent) && !(planner && agent === "orchestrator")) {
    return true;
  }
  return false;
}

function extractStepText(step) {
  if (!step || typeof step !== "object") return "";
  return extractText(
    step.content ?? step.text ?? step.message?.content ?? step.system_message ?? step.message
  ).trim();
}

function isSystemMessageLikeStep(step) {
  if (!step || typeof step !== "object") return false;
  const type = stepType(step);
  const role = stepRole(step);
  return (
    type === "SYSTEM_MESSAGE" ||
    type === "SYSTEM" ||
    type === "DEVELOPER_MESSAGE" ||
    role === "system" ||
    role === "developer"
  );
}

function unwrapSystemEnvelope(text) {
  let body = typeof text === "string" ? text.trim() : "";
  if (body.startsWith(SYSTEM_PREAMBLE_PREFIX)) {
    const newline = body.indexOf("\n");
    body = newline >= 0 ? body.slice(newline + 1).trim() : "";
  }
  body = body.replace(/^<SYSTEM_MESSAGE>\s*/i, "").replace(/\s*<\/SYSTEM_MESSAGE>$/i, "").trim();
  return body;
}

function isAsyncNotificationText(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return false;
  if (EXTERNAL_WAKEUP_RE.test(rawText)) return true;
  if (isHostIdleWakeupNoticeText(rawText)) return true;
  const body = unwrapSystemEnvelope(rawText);
  if (body !== rawText.trim() && isHostIdleWakeupNoticeText(body)) return true;
  if (BG_TASK_FINISH_RE.test(rawText) || BG_TASK_FINISH_RE.test(body)) return true;
  if (BG_SENDER_EXIT_RE.test(body)) return true;
  const header = HOST_MESSAGE_RE.exec(body);
  if (!header) return false;
  const sender = header[1] || "";
  const content = header[2] || "";
  if (!/^conv\//i.test(sender) && !/\/task-/i.test(sender)) return false;
  return (
    EXIT_CODE_RE.test(content) ||
    BG_TASK_FINISH_RE.test(content) ||
    /^\s*(?:Task|Background task)\b[^\n]*\b(?:completed|finished|failed|done)\b/i.test(content)
  );
}

function isAsyncNotificationStep(step) {
  if (!isSystemMessageLikeStep(step)) return false;
  const text = extractStepText(step);
  return Boolean(text) && isAsyncNotificationText(text);
}

function isKeepaliveStep(step) {
  const text = extractStepText(step);
  return Boolean(text) && isKeepaliveText(text);
}

function isSystemMessageStep(step) {
  if (!isSystemMessageLikeStep(step)) return false;
  const text = extractStepText(step);
  if (!text) return false;
  if (isKeepaliveText(text)) return false;
  if (isAsyncNotificationText(text)) return false;
  return true;
}

function extractSummaryTokens(step) {
  const candidates = [
    step.summaryTokens,
    step.summary_tokens,
    step.metadata?.summaryTokens,
    step.metadata?.summary_tokens
  ];
  for (const value of candidates) {
    const n = toFiniteNonNeg(value);
    if (n !== null) return n;
  }
  return 0;
}

function isExplicitCompactionStep(step) {
  if (!step || typeof step !== "object") return false;
  if (step.isCompaction === false || step.compacted === false) return false;
  const type = stepType(step);
  if (type === "CHECKPOINT") {
    return step.isCompaction === true || extractSummaryTokens(step) > 0;
  }
  if (EXPLICIT_COMPACT_TYPE_RE.test(type)) return true;
  if (
    step.compacted === true ||
    step.isCompaction === true ||
    step.is_compaction === true ||
    step.isCompact === true ||
    step.metadata?.compacted === true ||
    step.metadata?.isCompaction === true ||
    step.metadata?.is_compaction === true ||
    step.metadata?.isCompact === true
  ) {
    return true;
  }
  if (isSystemMessageLikeStep(step)) {
    const text = extractStepText(step);
    if (text && COMPACTION_SUMMARY_SYSTEM_RE.test(text)) return true;
  }
  return false;
}

function isSlashCompactStep(step) {
  const type = stepType(step);
  const role = stepRole(step);
  if (type && type !== "USER_INPUT" && type !== "USER" && role !== "user") return false;
  if (!type && role !== "user") return false;
  const text = extractUserRequestText(
    extractText(step.content ?? step.text ?? step.message?.content ?? step.message)
  );
  return Boolean(text) && SLASH_COMPACT_RE.test(text);
}

function isMediaBlock(value, depth = 0) {
  if (depth > 6 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => isMediaBlock(item, depth + 1));
  const type = String(value.type || "").trim().toLowerCase();
  if (
    /^(?:image|image_url|input_image|image_file|imageblock|audio|audio_url|input_audio|video|video_url|media|inline_data|inline_data_part|file|document)$/.test(
      type
    )
  ) {
    return true;
  }
  const mime = String(value.mimeType || value.mime_type || value.mediaType || value.media_type || "").toLowerCase();
  if (/^(?:image|audio|video)\//.test(mime)) return true;
  if (value.image_url || value.inlineData || value.inline_data || value.fileData || value.file_data) {
    return true;
  }
  if (value.source && typeof value.source === "object") {
    const sourceMime = String(
      value.source.media_type || value.source.mimeType || value.source.mime_type || ""
    ).toLowerCase();
    if (/^(?:image|audio|video)\//.test(sourceMime)) return true;
    if (value.source.type === "base64" && value.source.media_type) return true;
  }
  for (const key of ["content", "parts", "items", "message", "attachments"]) {
    if (value[key] !== undefined && isMediaBlock(value[key], depth + 1)) return true;
  }
  return false;
}

function hasMediaInStep(step) {
  if (!step || typeof step !== "object") return false;
  for (const key of ["media", "images", "attachments", "inlineData", "inline_data", "fileData", "file_data"]) {
    const value = step[key];
    if (Array.isArray(value) && value.length > 0) return true;
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0) {
      if (key === "media" || key === "images" || key === "attachments") return true;
      if (isMediaBlock(value)) return true;
    }
  }
  if (isMediaBlock(step.content)) return true;
  if (isMediaBlock(step.parts)) return true;
  if (isMediaBlock(step.items)) return true;
  if (isMediaBlock(step.message?.content)) return true;
  if (isMediaBlock(step.message?.parts)) return true;
  return false;
}

function emptyCounts() {
  const counts = {};
  for (const cause of CACHE_ATTRIBUTION_CAUSES) counts[cause] = 0;
  return counts;
}

function emptyResult(ttlSec) {
  return {
    status: CACHE_ATTRIBUTION_STATUS.OK,
    ttlSec,
    counts: emptyCounts(),
    totalBusts: 0,
    latest: null
  };
}

function buildParams(cause, { prevModel, model, gapSec, explicitCompaction }) {
  if (cause === "model_switch") return { prevModel, model };
  if (cause === "compaction_or_truncation") return { explicitCompaction };
  if (cause === "ttl_idle_expiry") return { gapSec };
  return {};
}

export function analyzeCacheAttribution(steps, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const ttlSec = normalizeTtlSec(opts.ttlSec);
  const result = emptyResult(ttlSec);
  if (opts.transcriptOversized === true) {
    result.status = CACHE_ATTRIBUTION_STATUS.TRANSCRIPT_TOO_LARGE;
    return result;
  }
  if (!Array.isArray(steps) || steps.length === 0) return result;

  const { counts } = result;
  let prev = null;
  let compactionSincePrev = false;
  let systemSincePrev = false;
  let mediaSincePrev = false;

  for (const step of steps) {
    if (!step || typeof step !== "object" || isSubagentStep(step)) continue;
    if (isKeepaliveStep(step) || isAsyncNotificationStep(step)) continue;

    if (prev) {
      if (!compactionSincePrev && (isExplicitCompactionStep(step) || isSlashCompactStep(step))) {
        compactionSincePrev = true;
      }
      if (!systemSincePrev && isSystemMessageStep(step)) systemSincePrev = true;
      if (!mediaSincePrev && hasMediaInStep(step)) mediaSincePrev = true;
    }

    const type = stepType(step);
    if (type === "CHECKPOINT" && !isExplicitCompactionStep(step)) continue;
    if (isSystemMessageLikeStep(step) || type === "USER_INPUT" || type === "USER" || stepRole(step) === "user") {
      continue;
    }

    const usage = extractStepTokenUsage(step);
    if (!usage || usage.contextTokens <= 0) continue;

    const model = extractModel(step);
    const timeMs = extractTimeMs(step);
    const at = extractAt(step);

    if (prev) {
      const prevCtx = prev.ctxTokens;
      const currCtx = usage.contextTokens;
      const cacheRead = usage.cacheReadTokens;
      const retainedRatio = prevCtx > 0 ? cacheRead / prevCtx : 1;
      const isBust =
        usage.cacheReadReported &&
        prevCtx >= MIN_BUST_CONTEXT_TOKENS &&
        currCtx > 0 &&
        retainedRatio < BUST_DROP_RATIO;
      const gapSec =
        timeMs !== null && prev.timeMs !== null && timeMs >= prev.timeMs
          ? Math.round((timeMs - prev.timeMs) / 1000)
          : null;

      if (isBust) {
        const ctxShrunk = currCtx < prevCtx * BUST_DROP_RATIO;
        let cause;
        if (prev.model && model && model !== prev.model) {
          cause = "model_switch";
        } else if (compactionSincePrev || ctxShrunk) {
          cause = "compaction_or_truncation";
        } else if (gapSec !== null && gapSec >= ttlSec) {
          cause = "ttl_idle_expiry";
        } else if (mediaSincePrev) {
          cause = "multimodal_media";
        } else if (systemSincePrev) {
          cause = "system_injection";
        } else {
          cause = "prefix_drift";
        }
        const params = buildParams(cause, {
          prevModel: prev.model,
          model,
          gapSec,
          explicitCompaction: compactionSincePrev
        });
        counts[cause] += 1;
        result.totalBusts += 1;
        result.latest = { cause, at, gapSec, params };
      }
    }

    prev = {
      ctxTokens: usage.contextTokens,
      cacheReadTokens: usage.cacheReadTokens,
      model: model || prev?.model || "",
      timeMs
    };
    compactionSincePrev = false;
    systemSincePrev = false;
    mediaSincePrev = false;
  }

  return result;
}
