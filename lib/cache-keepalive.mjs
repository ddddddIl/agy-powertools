export const KEEPALIVE_PROMPT = '仅回复 OK 以保持上下文缓存热度，请勿调用任何工具或修改任何内容。';
const LEGACY_KEEPALIVE_MARK_RE = /\[agy-dart TTL(?:保活| Keepalive)(?:\s|\])/i;
export function isKeepaliveText(text) {
  if (typeof text !== 'string') return false;
  return text.includes(KEEPALIVE_PROMPT) || LEGACY_KEEPALIVE_MARK_RE.test(text);
}
export const MANUAL_KEEPALIVE_COOLDOWN_MS = 15_000;
export const KEEPALIVE_PENDING_ACK_WINDOW_MS = 60_000;
const DEFAULT_TTL_SEC = 300;
const WARN_RATIO_THRESHOLD = 0.25;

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
  now = Date.now(),
  pendingUntilTs = 0,
  consecutiveShortColdMisses = 0,
  deliveryCompSec = 5,
  cooldownMs = MANUAL_KEEPALIVE_COOLDOWN_MS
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
  const deny = (reason) => ({ allow: false, reason, remainingSec });

  if (config.enabled !== true) return deny('disabled');
  const maxCount = safeNumber(config.maxCount, 0);
  const roundUsed = Math.max(0, safeNumber(session.roundUsed, 0));
  if (maxCount <= 0 || roundUsed >= maxCount) return deny('round_limit');
  const minTokens = Math.max(0, safeNumber(config.minTokens, 0));
  const tokenCount = safeNumber(contextTokens, 0);
  if (tokenCount < minTokens) return deny('min_tokens');
  if (countdown.status === 'idle') return deny('idle');
  const safeDelivery = Math.max(0, safeNumber(deliveryCompSec, 5));
  const leadSec = Math.max(0, safeNumber(config.leadSec, 0));
  if (remainingSec <= safeDelivery) return deny('window_passed');
  if (remainingSec > leadSec) return deny('too_early');
  if (conv.archived === true) return deny('archived');
  if (conv.running === true) return deny('running');
  const lastKeepaliveAt = safeTimestamp(session.lastKeepaliveTs);
  const safeCooldown = Math.max(0, safeNumber(cooldownMs, MANUAL_KEEPALIVE_COOLDOWN_MS));
  if (lastKeepaliveAt > 0 && safeNow - lastKeepaliveAt < safeCooldown) return deny('cooldown');
  const pendingTs = safeNumber(pendingUntilTs, 0);
  if (pendingTs > 0 && safeNow < pendingTs) return deny('pending_ack');
  const coldMisses = Math.max(0, safeNumber(consecutiveShortColdMisses, 0));
  if (coldMisses >= 2) return deny('cold_miss_streak');
  return { allow: true, reason: 'eligible', remainingSec };
}

export function createKeepaliveScheduler({
  sendPrompt,
  getEffectiveConfig = () => undefined,
  getSessionState = () => undefined,
  recordKeepaliveSent = () => {},
  onError = () => {},
  now = Date.now,
  deliveryCompSec = 5,
  cooldownMs = MANUAL_KEEPALIVE_COOLDOWN_MS,
  pendingAckMs = KEEPALIVE_PENDING_ACK_WINDOW_MS
} = {}) {
  const sessions = new Map();
  let disposed = false;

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
      const contextTokens = candidate.contextTokens ?? 0;
      const consecutiveShortColdMisses = candidate.consecutiveShortColdMisses ?? 0;
      const verdict = evaluateKeepaliveEligibility({
        effectiveConfig,
        sessionState,
        conversation,
        contextTokens,
        now: nowTs,
        pendingUntilTs: state.pendingUntilTs,
        consecutiveShortColdMisses,
        deliveryCompSec,
        cooldownMs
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
      state.pendingUntilTs = ts + pendingAckMs;
      const index = entries.length;
      entries.push(null);
      tasks.push(
        (async () => {
          let result;
          try {
            await sendPrompt({ conversationId, prompt: KEEPALIVE_PROMPT });
            if (!disposed) recordKeepaliveSent(conversationId, candidate.anchor === undefined ? { ts } : { ts, anchor: candidate.anchor });
            result = { conversationId, allow: true, reason: 'eligible', remainingSec: verdict.remainingSec, sent: true };
          } catch (error) {
            state.pendingUntilTs = previousPendingUntilTs;
            try {
              onError(error, { conversationId });
            } catch {}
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

  return { tick, dispose };
}
