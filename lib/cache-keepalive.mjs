import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { redactSensitiveText } from './sensitive-text.mjs';
import {
  DEFAULT_BREAKEVEN_WINDOW_TOKENS,
  DEFAULT_DELIVERY_COMP_SEC,
  DEFAULT_KEEPALIVE_LEAD_SEC,
  DEFAULT_MIN_REMAIN_SEC,
  DEFAULT_TTL_SEC,
  MAX_DELIVERY_COMP_SEC,
  computeEffectiveTriggerWindow
} from './cache-breakeven.mjs';
export {
  DEFAULT_DELIVERY_COMP_SEC,
  DEFAULT_KEEPALIVE_LEAD_SEC,
  DEFAULT_MIN_REMAIN_SEC,
  MAX_DELIVERY_COMP_SEC,
  computeEffectiveTriggerWindow
};

export const KEEPALIVE_PROMPT = '仅回复 OK 以保持上下文缓存热度，请勿调用任何工具或修改任何内容。';
const LEGACY_KEEPALIVE_MARK_RE = /\[agy-dart TTL(?:保活| Keepalive)(?:\s|\])/i;
export function isKeepaliveText(text) {
  if (typeof text !== 'string') return false;
  return text.includes(KEEPALIVE_PROMPT) || LEGACY_KEEPALIVE_MARK_RE.test(text);
}
export const MANUAL_KEEPALIVE_COOLDOWN_MS = 15_000;
export const KEEPALIVE_PENDING_ACK_WINDOW_MS = 60_000;
const WARN_RATIO_THRESHOLD = 0.25;
const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
const KEEPALIVE_PROJECT_ID_CACHE = new Map();
const KEEPALIVE_PROJECT_ID_CACHE_MAX = 100;

function safeNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function safeTimestamp(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

export function computeCacheCountdown({ lastRequestTs, ttlSec = DEFAULT_TTL_SEC, now = Date.now() } = {}) {
  const parsedTtl = safeNumber(ttlSec, DEFAULT_TTL_SEC);
  const flooredTtl = Math.floor(parsedTtl);
  const safeTtl = flooredTtl >= 1 ? flooredTtl : DEFAULT_TTL_SEC;
  const safeNow = safeNumber(now, Date.now());
  const originTs = safeTimestamp(lastRequestTs);
  if (originTs <= 0) {
    return {
      ttlSec: safeTtl,
      elapsedSec: 0,
      remainingSec: safeTtl,
      ratio: 1,
      status: 'idle',
      expired: false
    };
  }
  const elapsedSec = Math.max(0, Math.floor((safeNow - originTs) / 1000));
  const remainingSec = Math.max(0, safeTtl - elapsedSec);
  const expired = elapsedSec >= safeTtl;
  const ratio = expired ? 0 : Math.max(0, Math.min(1, remainingSec / safeTtl));
  const status = expired ? 'expired' : ratio <= WARN_RATIO_THRESHOLD ? 'warn' : 'ok';
  return {
    ttlSec: safeTtl,
    elapsedSec,
    remainingSec,
    ratio,
    status,
    expired
  };
}

export function evaluateKeepaliveEligibility({
  effectiveConfig = {},
  sessionState = {},
  conversation = {},
  contextTokens = 0,
  maxContextTokens = 0,
  contextPercent,
  now = Date.now(),
  pendingUntilTs = 0,
  consecutiveShortColdMisses,
  coldMissTripped,
  deliveryCompSec = DEFAULT_DELIVERY_COMP_SEC,
  cooldownMs = MANUAL_KEEPALIVE_COOLDOWN_MS,
  minRemainSec = DEFAULT_MIN_REMAIN_SEC
} = {}) {
  const config = effectiveConfig ?? {};
  const session = sessionState ?? {};
  const conv = conversation ?? {};
  const safeNow = safeNumber(now, Date.now());
  const ttlSec = safeNumber(config.ttlSec ?? session.ttlSec, DEFAULT_TTL_SEC);
  const countdown = computeCacheCountdown({
    lastRequestTs: session.lastRequestTs,
    ttlSec,
    now: safeNow
  });
  const remainingSec = countdown.remainingSec;
  const window = computeEffectiveTriggerWindow({
    ttlSec,
    leadSec: config.leadSec,
    deliveryCompSec,
    minRemainSec
  });
  const deny = reason => ({
    allow: false,
    reason,
    remainingSec,
    effectiveTriggerLeadSec: window.effectiveTriggerLeadSec,
    minRemainSec: window.minRemainSec
  });

  if (config.enabled !== true) return deny('disabled');
  const maxCount = safeNumber(config.maxCount, 0);
  const roundUsed = Math.max(0, safeNumber(session.roundUsed, 0));
  if (maxCount <= 0 || roundUsed >= maxCount) return deny('round_limit');
  const tokenCount = safeNumber(contextTokens, 0);
  const hasMinPercent =
    config.minPercent !== null && config.minPercent !== undefined && typeof config.minPercent !== 'boolean' && (typeof config.minPercent !== 'string' || config.minPercent.trim() !== '');
  if (hasMinPercent) {
    const minPercent = Math.max(0, Math.min(100, safeNumber(config.minPercent, 0)));
    if (minPercent > 0) {
      const explicitPercent =
        contextPercent !== null && contextPercent !== undefined && typeof contextPercent !== 'boolean' && (typeof contextPercent !== 'string' || contextPercent.trim() !== '')
          ? Number(contextPercent)
          : NaN;
      const maxTokens = safeNumber(maxContextTokens, 0);
      const usedPercent = Number.isFinite(explicitPercent) && explicitPercent >= 0
        ? Math.min(100, explicitPercent)
        : (maxTokens > 0 ? Math.min(100, Math.max(0, (tokenCount / maxTokens) * 100)) : null);
      if (usedPercent !== null) {
        if (usedPercent < minPercent) return deny('min_tokens');
      } else if (tokenCount < (minPercent / 100) * DEFAULT_BREAKEVEN_WINDOW_TOKENS) {
        return deny('min_tokens');
      }
    }
  } else {
    const minTokens = Math.max(0, safeNumber(config.minTokens, 0));
    if (tokenCount < minTokens) return deny('min_tokens');
  }
  if (countdown.status === 'idle') return deny('idle');
  if (conv.unverified === true) return deny('unverified');
  if (conv.archived === true) return deny('archived');
  if (conv.running === true) return deny('running');
  if (conv.subagent === true) return deny('subagent');
  if (conv.terminated === true || conv.killed === true) return deny('terminated');
  if (remainingSec <= window.minRemainSec) return deny('min_remain');
  if (remainingSec > window.effectiveTriggerLeadSec) return deny('too_early');
  const lastKeepaliveAt = safeTimestamp(session.lastKeepaliveTs);
  const safeCooldown = Math.max(0, safeNumber(cooldownMs, MANUAL_KEEPALIVE_COOLDOWN_MS));
  if (lastKeepaliveAt > 0 && safeNow - lastKeepaliveAt < safeCooldown) return deny('cooldown');
  const pendingTs = Math.max(safeNumber(pendingUntilTs, 0), safeTimestamp(session.pendingAckUntilTs));
  if (pendingTs > 0 && safeNow < pendingTs) return deny('pending_ack');
  if (config.allowCold !== true) {
    if (coldMissTripped === true || session.coldMissTripped === true) return deny('cold_miss_tripped');
    const coldMisses = Math.max(0, safeNumber(consecutiveShortColdMisses ?? session.consecutiveShortColdMisses, 0));
    if (coldMisses >= 2) return deny('cold_miss_streak');
  }
  return {
    allow: true,
    reason: 'eligible',
    remainingSec,
    effectiveTriggerLeadSec: window.effectiveTriggerLeadSec,
    minRemainSec: window.minRemainSec
  };
}

function clampDeliveryCompSec(value, fallback = DEFAULT_DELIVERY_COMP_SEC) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(MAX_DELIVERY_COMP_SEC, num);
}

function notifySchedulerError(onError, error, meta) {
  try {
    onError(error, meta);
  } catch {}
}

export function createKeepaliveScheduler({
  sendPrompt,
  getEffectiveConfig = () => undefined,
  getSessionState = () => undefined,
  recordKeepaliveSent = () => {},
  onError = () => {},
  now = Date.now,
  deliveryCompSec = DEFAULT_DELIVERY_COMP_SEC,
  measureClock = () => performance.now(),
  cooldownMs = MANUAL_KEEPALIVE_COOLDOWN_MS,
  pendingAckMs = KEEPALIVE_PENDING_ACK_WINDOW_MS,
  minRemainSec = DEFAULT_MIN_REMAIN_SEC
} = {}) {
  const sessions = new Map();
  let disposed = false;
  let deliveryEstimate = clampDeliveryCompSec(deliveryCompSec, DEFAULT_DELIVERY_COMP_SEC);
  const deliveryAlpha = 0.3;

  const stateOf = (conversationId) => {
    let state = sessions.get(conversationId);
    if (!state) {
      state = { pendingUntilTs: 0, inFlight: false };
      sessions.set(conversationId, state);
    }
    return state;
  };

  const tick = async (candidates = []) => {
    if (disposed) return [];
    const list = Array.isArray(candidates) ? candidates : [];
    const entries = [];
    const tasks = [];

    for (const candidate of list) {
      if (!candidate) continue;
      const conversation = candidate.conversation ?? candidate;
      const conversationId = candidate.conversationId ?? candidate.id ?? conversation.id;
      if (!conversationId) continue;
      const state = stateOf(conversationId);
      const nowTs = now();
      const effectiveConfig = getEffectiveConfig(conversationId) ?? candidate.effectiveConfig ?? {};
      const sessionState = getSessionState(conversationId) ?? candidate.sessionState ?? {};
      const hasPersistedPending = sessionState && typeof sessionState === 'object' && Object.hasOwn(sessionState, 'pendingAckUntilTs');
      const persistedPendingTs = safeTimestamp(sessionState?.pendingAckUntilTs);
      if (hasPersistedPending && persistedPendingTs <= nowTs) {
        state.pendingUntilTs = 0;
      } else if (persistedPendingTs > state.pendingUntilTs) {
        state.pendingUntilTs = persistedPendingTs;
      }
      const contextTokens = candidate.contextTokens ?? 0;
      const maxContextTokens = candidate.maxContextTokens ?? candidate.contextWindow?.maxTokens ?? 0;
      const contextPercent =
        candidate.contextPercent !== null && candidate.contextPercent !== undefined
          ? candidate.contextPercent
          : (candidate.contextWindow?.usedPercent ?? undefined);
      const verdict = evaluateKeepaliveEligibility({
        effectiveConfig,
        sessionState,
        conversation,
        contextTokens,
        maxContextTokens,
        contextPercent,
        now: nowTs,
        pendingUntilTs: state.pendingUntilTs,
        consecutiveShortColdMisses: candidate.consecutiveShortColdMisses,
        coldMissTripped: candidate.coldMissTripped,
        deliveryCompSec: deliveryEstimate,
        cooldownMs,
        minRemainSec
      });
      if (!verdict.allow) {
        entries.push({ conversationId, ...verdict, sent: false });
        continue;
      }
      if (state.inFlight) {
        entries.push({ conversationId, allow: false, reason: 'in_flight', remainingSec: verdict.remainingSec, sent: false });
        continue;
      }

      state.inFlight = true;
      const previousPendingUntilTs = state.pendingUntilTs;
      const ts = nowTs;
      const safePendingAckMs = Math.max(0, safeNumber(pendingAckMs, KEEPALIVE_PENDING_ACK_WINDOW_MS));
      state.pendingUntilTs = safePendingAckMs > 0 ? ts + safePendingAckMs : 0;
      const index = entries.length;
      entries.push(null);
      tasks.push(
        (async () => {
          let result;
          try {
            const sendStartedAt = measureClock();
            await sendPrompt({ conversationId, prompt: KEEPALIVE_PROMPT });
            const elapsedMs = measureClock() - sendStartedAt;
            if (Number.isFinite(elapsedMs) && elapsedMs >= 0) {
              const observedSec = Math.min(MAX_DELIVERY_COMP_SEC, elapsedMs / 1000);
              deliveryEstimate = Math.min(
                MAX_DELIVERY_COMP_SEC,
                deliveryEstimate * (1 - deliveryAlpha) + observedSec * deliveryAlpha
              );
            }
            if (!disposed) {
              const recordMeta = {
                ts,
                ...(candidate.anchor === undefined ? {} : { anchor: candidate.anchor }),
                pendingAckMs: safePendingAckMs
              };
              try {
                await recordKeepaliveSent(conversationId, recordMeta);
              } catch (recordError) {
                throw Object.assign(new Error(recordError?.message || '续温状态记录失败'), {
                  code: 'KEEPALIVE_RECORD_FAILED',
                  cause: recordError
                });
              }
            }
            result = { conversationId, allow: true, reason: 'eligible', remainingSec: verdict.remainingSec, sent: true };
          } catch (error) {
            state.pendingUntilTs = previousPendingUntilTs;
            notifySchedulerError(onError, error, { conversationId });
            result = { conversationId, allow: true, reason: 'eligible', remainingSec: verdict.remainingSec, sent: false, error };
          } finally {
            state.inFlight = false;
          }
          entries[index] = result;
        })()
      );
    }

    await Promise.all(tasks);
    return entries;
  };

  const dispose = () => {
    disposed = true;
    sessions.clear();
  };

  return {
    tick,
    dispose,
    getDeliveryCompSec: () => deliveryEstimate
  };
}

function normalizeKeepaliveConversationId(value) {
  if (typeof value !== 'string') return '';
  const clean = value.trim();
  if (!clean || clean === '__unbound__' || clean.startsWith('-')) return '';
  return SAFE_CONVERSATION_ID_RE.test(clean) ? clean : '';
}

function invokeExecFile(execFileFn, exe, args, opts) {
  if (execFileFn === execFile || execFileFn.length >= 4) {
    return new Promise((resolve, reject) => {
      execFileFn(exe, args, opts, (err, stdout, stderr) => {
        if (err) reject(Object.assign(err, { stdout, stderr }));
        else resolve({ stdout, stderr });
      });
    });
  }
  return Promise.resolve(execFileFn(exe, args, opts));
}

function isSpawnNotStartedError(err) {
  return ['ENOENT', 'EACCES', 'ENOEXEC'].includes(err?.code) && !err?.stdout;
}

function summarizeExecError(err, label) {
  const detail = err?.signal ? `signal ${err.signal}` : err?.code;
  const summary = detail ? `${label} failed (${detail})` : (err?.message || String(err));
  const stderr = typeof err?.stderr === 'string'
    ? err.stderr.trim()
    : (Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8').trim() : '');
  return redactSensitiveText(stderr ? `${summary}: ${stderr}` : summary).replace(/\s+/g, ' ').slice(0, 240);
}

function parseMetadataPayload(res) {
  let raw = '';
  if (typeof res === 'string') raw = res;
  else if (Buffer.isBuffer(res)) raw = res.toString('utf8');
  else if (typeof res?.stdout === 'string' || Buffer.isBuffer(res?.stdout)) {
    raw = Buffer.isBuffer(res.stdout) ? res.stdout.toString('utf8') : res.stdout;
  } else if (res && typeof res === 'object' && ('response' in res || 'conversationMetadata' in res || 'metadata' in res || 'conversation_metadata' in res)) {
    return res;
  }
  const text = raw.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function metadataTruthy(value) {
  if (value === true) return true;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    return trimmed === 'true' || trimmed === '1' || /^[1-9]\d*$/.test(trimmed);
  }
  return false;
}

function extractKeepaliveMetadata(payload, conversationId) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const event =
    root.response?.conversationMetadata ||
    root.response?.conversation_metadata ||
    root.conversationMetadata ||
    root.conversation_metadata ||
    root;
  const meta = event?.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
    ? event.metadata
    : (event && typeof event === 'object' ? event : {});
  const annotations =
    (meta?.annotations && typeof meta.annotations === 'object' ? meta.annotations : null) ||
    (event?.annotations && typeof event.annotations === 'object' ? event.annotations : null) ||
    {};
  const parentId = [meta.parentConversationId, meta.parent_conversation_id, event?.parentConversationId, event?.parent_conversation_id]
    .find(value => typeof value === 'string' && value.trim());
  const statusText = String(
    meta.status ?? meta.state ?? event?.status ?? event?.state ?? meta.runState?.status ?? meta.run_state?.status ?? ''
  ).trim().toLowerCase();
  const subagent =
    metadataTruthy(meta.isSubagent) ||
    metadataTruthy(meta.is_subagent) ||
    metadataTruthy(meta.subagent) ||
    metadataTruthy(event?.isSubagent) ||
    metadataTruthy(event?.is_subagent) ||
    String(meta.type ?? event?.type ?? '').trim().toLowerCase() === 'subagent' ||
    Boolean(parentId && parentId.trim() !== conversationId);
  const terminated =
    metadataTruthy(meta.killed) ||
    metadataTruthy(meta.terminated) ||
    metadataTruthy(event?.killed) ||
    metadataTruthy(event?.terminated) ||
    metadataTruthy(meta.isKilled) ||
    metadataTruthy(meta.isTerminated) ||
    statusText === 'terminated' ||
    statusText === 'killed';
  const archived =
    metadataTruthy(meta.archived) ||
    metadataTruthy(event?.archived) ||
    metadataTruthy(annotations.archived) ||
    metadataTruthy(annotations.isArchived) ||
    metadataTruthy(meta.isArchived);
  const rawProjectId = meta.projectId ?? meta.project_id ?? event?.projectId ?? event?.project_id ?? root.projectId ?? root.project_id;
  const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
  return { subagent, terminated, archived, projectId };
}

function cacheProjectId(conversationId, projectId) {
  if (!projectId) return;
  if (!KEEPALIVE_PROJECT_ID_CACHE.has(conversationId) && KEEPALIVE_PROJECT_ID_CACHE.size >= KEEPALIVE_PROJECT_ID_CACHE_MAX) {
    KEEPALIVE_PROJECT_ID_CACHE.delete(KEEPALIVE_PROJECT_ID_CACHE.keys().next().value);
  }
  KEEPALIVE_PROJECT_ID_CACHE.set(conversationId, projectId);
}

function parseAnnotationArchived(text) {
  if (typeof text !== 'string') return undefined;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!source.trim()) return undefined;
  let cleaned = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i += 1;
      cleaned += '\n';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cleaned += ' ';
      continue;
    }
    if (ch === '{') {
      depth += 1;
      cleaned += ' ';
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      cleaned += ' ';
      continue;
    }
    cleaned += depth === 0 ? ch : ' ';
  }
  const re = /(?:^|[\s,;])archived\s*:\s*(true|false|1|0)(?=[\s,;]|$)/gi;
  let archived = false;
  let match;
  while ((match = re.exec(cleaned)) !== null) {
    const token = match[1].toLowerCase();
    archived = token === 'true' || token === '1';
  }
  return archived;
}

export function readConversationArchived(conversationId, { appDataDir, env = process.env, home } = {}) {
  const cleanConversationId = normalizeKeepaliveConversationId(conversationId);
  if (!cleanConversationId) return undefined;
  let resolvedAppDataDir = typeof appDataDir === 'string' && appDataDir.trim() ? appDataDir.trim() : '';
  if (!resolvedAppDataDir && typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    resolvedAppDataDir = env.ANTIGRAVITY_APP_DATA_DIR.trim();
  }
  if (!resolvedAppDataDir) {
    const envHome = process.platform === 'win32'
      ? (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()) || (typeof env?.HOME === 'string' && env.HOME.trim())
      : (typeof env?.HOME === 'string' && env.HOME.trim()) || (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim());
    const baseHome =
      (typeof home === 'string' && home.trim()) ||
      envHome ||
      (env === process.env ? homedir() : '');
    if (baseHome) resolvedAppDataDir = join(baseHome, '.gemini', 'antigravity');
  }
  if (!resolvedAppDataDir) return undefined;
  try {
    const content = readFileSync(join(resolvedAppDataDir, 'annotations', `${cleanConversationId}.pbtxt`), 'utf8');
    return parseAnnotationArchived(content);
  } catch {
    return undefined;
  }
}

export async function sendKeepaliveMessage({
  conversationId,
  content,
  env = process.env,
  execFileFn = execFile,
  timeoutMs = 12000,
  appDataDir
} = {}) {
  const cleanConversationId = normalizeKeepaliveConversationId(conversationId);
  if (!cleanConversationId) {
    return { ok: false, code: 'invalid-conversation-id', error: 'Invalid conversation ID' };
  }
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, code: 'invalid-content', error: 'Keepalive content must be non-empty' };
  }
  const cleanContent = content.trim();
  const exe = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
  const lsAddress = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  if (!exe || !lsAddress) {
    return {
      ok: false,
      code: 'agentapi-unavailable',
      error: 'ANTIGRAVITY_AGENTAPI_EXE or ANTIGRAVITY_LS_ADDRESS is unavailable'
    };
  }
  if (readConversationArchived(cleanConversationId, { appDataDir, env }) === true) {
    return {
      ok: false,
      code: 'keepalive-skipped-archived',
      skipped: true,
      error: 'Archived conversation keepalive suppressed'
    };
  }
  const safeTimeoutMs = Math.max(1000, Number(timeoutMs) || 12000);
  const baseOpts = {
    env: { ...env },
    windowsHide: true,
    shell: false,
    timeout: safeTimeoutMs
  };

  let metadataPayload;
  try {
    const metaRes = await invokeExecFile(
      execFileFn,
      exe,
      ['agentapi', 'get-conversation-metadata', cleanConversationId],
      baseOpts
    );
    metadataPayload = parseMetadataPayload(metaRes);
  } catch (err) {
    return {
      ok: false,
      code: isSpawnNotStartedError(err) ? 'agentapi-not-started' : 'agentapi-metadata-failed',
      error: summarizeExecError(err, 'agentapi get-conversation-metadata')
    };
  }
  if (!metadataPayload) {
    return {
      ok: false,
      code: 'agentapi-metadata-failed',
      error: 'agentapi get-conversation-metadata returned invalid metadata'
    };
  }

  const metadata = extractKeepaliveMetadata(metadataPayload, cleanConversationId);
  if (metadata.subagent) {
    return {
      ok: false,
      code: 'keepalive-skipped-subagent',
      skipped: true,
      error: 'Subagent conversation keepalive suppressed'
    };
  }
  if (metadata.terminated) {
    return {
      ok: false,
      code: 'keepalive-skipped-terminated',
      skipped: true,
      error: 'Terminated conversation keepalive suppressed'
    };
  }
  if (metadata.archived) {
    return {
      ok: false,
      code: 'keepalive-skipped-archived',
      skipped: true,
      error: 'Archived conversation keepalive suppressed'
    };
  }

  const envProjectId = typeof env?.ANTIGRAVITY_PROJECT_ID === 'string' ? env.ANTIGRAVITY_PROJECT_ID.trim() : '';
  const projectId = metadata.projectId || KEEPALIVE_PROJECT_ID_CACHE.get(cleanConversationId) || envProjectId;
  if (metadata.projectId) cacheProjectId(cleanConversationId, metadata.projectId);
  const sendEnv = { ...env, ...(projectId ? { ANTIGRAVITY_PROJECT_ID: projectId } : {}) };
  const sendOpts = {
    env: sendEnv,
    windowsHide: true,
    shell: false,
    timeout: safeTimeoutMs
  };

  if (readConversationArchived(cleanConversationId, { appDataDir, env }) === true) {
    return {
      ok: false,
      code: 'keepalive-skipped-archived',
      skipped: true,
      error: 'Archived conversation keepalive suppressed'
    };
  }

  try {
    await invokeExecFile(
      execFileFn,
      exe,
      ['agentapi', 'send-message', cleanConversationId, cleanContent],
      sendOpts
    );
    return {
      ok: true,
      conversationId: cleanConversationId,
      ...(projectId ? { projectId } : {})
    };
  } catch (err) {
    return {
      ok: false,
      code: isSpawnNotStartedError(err) ? 'agentapi-not-started' : 'agentapi-failed',
      error: summarizeExecError(err, 'agentapi send-message')
    };
  }
}
