import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_DELIVERY_COMP_SEC,
  DEFAULT_KEEPALIVE_LEAD_SEC,
  DEFAULT_MIN_REMAIN_SEC,
  KEEPALIVE_PENDING_ACK_WINDOW_MS,
  KEEPALIVE_PROMPT,
  MANUAL_KEEPALIVE_COOLDOWN_MS,
  MAX_DELIVERY_COMP_SEC,
  computeCacheCountdown,
  computeEffectiveTriggerWindow,
  createKeepaliveScheduler,
  evaluateKeepaliveEligibility,
  isKeepaliveText,
  readConversationArchived,
  sendKeepaliveMessage
} from '../lib/cache-keepalive.mjs';

const NOW = 1_700_000_000_000;
const TTL_SEC = 300;

function makeConfig(overrides = {}) {
  return {
    enabled: true,
    maxCount: 3,
    minTokens: 100,
    leadSec: 60,
    ttlSec: TTL_SEC,
    ...overrides
  };
}

function remainingSession(remainingSec, overrides = {}) {
  return {
    roundUsed: 0,
    lastKeepaliveTs: 0,
    lastRequestTs: NOW - (TTL_SEC - remainingSec) * 1000,
    ttlSec: TTL_SEC,
    ...overrides
  };
}

function makeSession(overrides = {}) {
  return remainingSession(20, overrides);
}

function evaluate(overrides = {}) {
  return evaluateKeepaliveEligibility({
    effectiveConfig: makeConfig(),
    sessionState: makeSession(),
    conversation: {},
    contextTokens: 500,
    now: NOW,
    ...overrides
  });
}

test('computeCacheCountdown normal / warn / expired / idle', () => {
  const normal = computeCacheCountdown({ lastRequestTs: NOW - 10_000, ttlSec: 300, now: NOW });
  assert.equal(normal.ttlSec, 300);
  assert.equal(normal.elapsedSec, 10);
  assert.equal(normal.remainingSec, 290);
  assert.ok(Math.abs(normal.ratio - 290 / 300) < 1e-9);
  assert.equal(normal.status, 'ok');
  assert.equal(normal.expired, false);

  const warnBoundary = computeCacheCountdown({ lastRequestTs: NOW - 225_000, ttlSec: 300, now: NOW });
  assert.equal(warnBoundary.remainingSec, 75);
  assert.equal(warnBoundary.ratio, 0.25);
  assert.equal(warnBoundary.status, 'warn');
  assert.equal(warnBoundary.expired, false);

  const warn = computeCacheCountdown({ lastRequestTs: NOW - 280_000, ttlSec: 300, now: NOW });
  assert.equal(warn.remainingSec, 20);
  assert.equal(warn.status, 'warn');

  const expiredAtBoundary = computeCacheCountdown({ lastRequestTs: NOW - 300_000, ttlSec: 300, now: NOW });
  assert.equal(expiredAtBoundary.elapsedSec, 300);
  assert.equal(expiredAtBoundary.remainingSec, 0);
  assert.equal(expiredAtBoundary.ratio, 0);
  assert.equal(expiredAtBoundary.status, 'expired');
  assert.equal(expiredAtBoundary.expired, true);

  const expired = computeCacheCountdown({ lastRequestTs: NOW - 400_000, ttlSec: 300, now: NOW });
  assert.equal(expired.elapsedSec, 400);
  assert.equal(expired.remainingSec, 0);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.expired, true);
});

test('computeCacheCountdown idle and custom ttlSec', () => {
  for (const lastRequestTs of [undefined, null, 0, -1, 'bad', NaN]) {
    const idle = computeCacheCountdown({ lastRequestTs, ttlSec: 300, now: NOW });
    assert.equal(idle.ttlSec, 300);
    assert.equal(idle.elapsedSec, 0);
    assert.equal(idle.remainingSec, 300);
    assert.equal(idle.ratio, 1);
    assert.equal(idle.status, 'idle');
    assert.equal(idle.expired, false);
  }

  const custom = computeCacheCountdown({ lastRequestTs: NOW - 30_000, ttlSec: 120, now: NOW });
  assert.equal(custom.ttlSec, 120);
  assert.equal(custom.elapsedSec, 30);
  assert.equal(custom.remainingSec, 90);
  assert.equal(custom.ratio, 0.75);
  assert.equal(custom.status, 'ok');
  assert.equal(custom.expired, false);

  const customWarn = computeCacheCountdown({ lastRequestTs: NOW - 100_000, ttlSec: 120, now: NOW });
  assert.equal(customWarn.remainingSec, 20);
  assert.equal(customWarn.status, 'warn');

  const customExpired = computeCacheCountdown({ lastRequestTs: NOW - 130_000, ttlSec: 120, now: NOW });
  assert.equal(customExpired.remainingSec, 0);
  assert.equal(customExpired.status, 'expired');
  assert.equal(customExpired.expired, true);

  const future = computeCacheCountdown({ lastRequestTs: NOW + 5_000, ttlSec: 300, now: NOW });
  assert.equal(future.elapsedSec, 0);
  assert.equal(future.remainingSec, 300);
  assert.equal(future.status, 'ok');
});

test('computeEffectiveTriggerWindow honors configured lead without hidden half-cap or default offset', () => {
  const defaults = computeEffectiveTriggerWindow();
  assert.equal(defaults.ttlSec, 300);
  assert.equal(defaults.leadSec, DEFAULT_KEEPALIVE_LEAD_SEC);
  assert.equal(defaults.effectiveLeadSec, 60);
  assert.equal(defaults.deliveryCompSec, DEFAULT_DELIVERY_COMP_SEC);
  assert.equal(defaults.effectiveTriggerLeadSec, 60);
  assert.equal(defaults.minRemainSec, DEFAULT_MIN_REMAIN_SEC);

  for (const leadSec of [undefined, null, 0, -5, NaN, 'bad']) {
    const window = computeEffectiveTriggerWindow({ ttlSec: 300, leadSec, deliveryCompSec: 5 });
    assert.equal(window.leadSec, 60, String(leadSec));
    assert.equal(window.effectiveLeadSec, 60);
    assert.equal(window.effectiveTriggerLeadSec, 65);
  }

  const exactFiveMin = computeEffectiveTriggerWindow({ ttlSec: 300, leadSec: 180 });
  assert.equal(exactFiveMin.effectiveLeadSec, 180);
  assert.equal(exactFiveMin.effectiveTriggerLeadSec, 180);

  const ttlClamp = computeEffectiveTriggerWindow({ ttlSec: 60, leadSec: 60, deliveryCompSec: 5 });
  assert.equal(ttlClamp.effectiveLeadSec, 59);
  assert.equal(ttlClamp.effectiveTriggerLeadSec, 59);

  const cappedDelivery = computeEffectiveTriggerWindow({ ttlSec: 300, leadSec: 60, deliveryCompSec: 999 });
  assert.equal(cappedDelivery.deliveryCompSec, MAX_DELIVERY_COMP_SEC);
  assert.equal(cappedDelivery.effectiveTriggerLeadSec, 80);

  const lowLead = computeEffectiveTriggerWindow({ ttlSec: 300, leadSec: 5, deliveryCompSec: 5 });
  assert.equal(lowLead.effectiveLeadSec, 5);
  assert.equal(lowLead.effectiveTriggerLeadSec, 10);
  assert.ok(lowLead.minRemainSec < lowLead.effectiveTriggerLeadSec);
});

test('evaluateKeepaliveEligibility allows eligible session and returns remainingSec', () => {
  const verdict = evaluate();
  assert.equal(verdict.allow, true);
  assert.equal(verdict.reason, 'eligible');
  assert.equal(verdict.remainingSec, 20);
  assert.equal(verdict.effectiveTriggerLeadSec, 60);
  assert.equal(verdict.minRemainSec, 15);
});

test('evaluateKeepaliveEligibility requires enabled and round limit', () => {
  assert.deepEqual(evaluate({ effectiveConfig: makeConfig({ enabled: false }) }).allow, false);
  assert.equal(evaluate({ effectiveConfig: makeConfig({ enabled: false }) }).reason, 'disabled');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ enabled: 'yes' }) }).reason, 'disabled');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ maxCount: 0 }) }).reason, 'round_limit');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ maxCount: 2 }), sessionState: makeSession({ roundUsed: 2 }) }).reason, 'round_limit');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ maxCount: 2 }), sessionState: makeSession({ roundUsed: 3 }) }).allow, false);
});

test('evaluateKeepaliveEligibility resets after switching to a new round', () => {
  const config = makeConfig({ maxCount: 2 });
  const oldRound = makeSession({ roundUsed: 2 });
  assert.equal(evaluate({ effectiveConfig: config, sessionState: oldRound }).allow, false);
  assert.equal(evaluate({ effectiveConfig: config, sessionState: oldRound }).reason, 'round_limit');
  const newRound = makeSession({ roundUsed: 0 });
  const verdict = evaluate({ effectiveConfig: config, sessionState: newRound });
  assert.equal(verdict.allow, true);
  assert.equal(verdict.reason, 'eligible');
});

test('evaluateKeepaliveEligibility enforces minimum context tokens', () => {
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minTokens: 200 }), contextTokens: 199 }).reason, 'min_tokens');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minTokens: 200 }), contextTokens: 200 }).allow, true);
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minTokens: 0 }), contextTokens: 0 }).allow, true);
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 10 }), contextTokens: 19999, maxContextTokens: 200000 }).reason, 'min_tokens');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 10 }), contextTokens: 20000, maxContextTokens: 200000 }).allow, true);
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 10 }), contextTokens: 0, contextPercent: 9.9 }).reason, 'min_tokens');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 10 }), contextTokens: 0, contextPercent: 10 }).allow, true);
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 0 }), contextTokens: 0, maxContextTokens: 200000 }).allow, true);
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 10 }), contextTokens: 30000, maxContextTokens: 256000, contextPercent: null }).allow, true);
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 10 }), contextTokens: 20000, maxContextTokens: 256000, contextPercent: null }).reason, 'min_tokens');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 10 }), contextTokens: 80000, maxContextTokens: 1000000, contextPercent: '' }).reason, 'min_tokens');
  assert.equal(evaluate({ effectiveConfig: makeConfig({ minPercent: 10 }), contextTokens: 110000, maxContextTokens: 1000000, contextPercent: false }).allow, true);
});

test('evaluateKeepaliveEligibility enforces lead, delivery compensation and minimum remaining protection', () => {
  const atTriggerLead = evaluate({ sessionState: remainingSession(60) });
  assert.equal(atTriggerLead.allow, true);
  assert.equal(atTriggerLead.remainingSec, 60);

  const aboveTriggerLead = evaluate({ sessionState: remainingSession(61) });
  assert.equal(aboveTriggerLead.allow, false);
  assert.equal(aboveTriggerLead.reason, 'too_early');

  const atMinRemain = evaluate({ sessionState: remainingSession(15) });
  assert.equal(atMinRemain.allow, false);
  assert.equal(atMinRemain.reason, 'min_remain');

  const aboveMinRemain = evaluate({ sessionState: remainingSession(16) });
  assert.equal(aboveMinRemain.allow, true);

  const expired = evaluate({ sessionState: remainingSession(0) });
  assert.equal(expired.allow, false);
  assert.equal(expired.reason, 'min_remain');
  assert.equal(expired.remainingSec, 0);

  const customWindow = evaluate({ sessionState: remainingSession(75), deliveryCompSec: 15 });
  assert.equal(customWindow.allow, true);
  assert.equal(customWindow.effectiveTriggerLeadSec, 75);
  const customAbove = evaluate({ sessionState: remainingSession(76), deliveryCompSec: 15 });
  assert.equal(customAbove.reason, 'too_early');

  const customMinRemain = evaluate({ sessionState: remainingSession(30), minRemainSec: 30 });
  assert.equal(customMinRemain.allow, false);
  assert.equal(customMinRemain.reason, 'min_remain');
  const customMinRemainInside = evaluate({ sessionState: remainingSession(31), minRemainSec: 30 });
  assert.equal(customMinRemainInside.allow, true);
});

test('evaluateKeepaliveEligibility has no dead zone when leadSec equals delivery compensation', () => {
  const config = makeConfig({ leadSec: 5 });
  const inside = evaluate({ effectiveConfig: config, sessionState: remainingSession(10), deliveryCompSec: 5 });
  assert.equal(inside.allow, true);
  assert.equal(inside.effectiveTriggerLeadSec, 10);

  const tooLate = evaluate({ effectiveConfig: config, sessionState: remainingSession(9), deliveryCompSec: 5 });
  assert.equal(tooLate.allow, false);
  assert.equal(tooLate.reason, 'min_remain');

  const tooEarly = evaluate({ effectiveConfig: config, sessionState: remainingSession(11), deliveryCompSec: 5 });
  assert.equal(tooEarly.allow, false);
  assert.equal(tooEarly.reason, 'too_early');
});

test('evaluateKeepaliveEligibility falls back to 60 second lead when config lead is missing or zero', () => {
  for (const leadSec of [undefined, 0, -1, 'bad']) {
    const at60 = evaluate({
      effectiveConfig: makeConfig({ leadSec }),
      sessionState: remainingSession(60)
    });
    assert.equal(at60.allow, true, String(leadSec));
    assert.equal(at60.effectiveTriggerLeadSec, 60);
    const at61 = evaluate({
      effectiveConfig: makeConfig({ leadSec }),
      sessionState: remainingSession(61)
    });
    assert.equal(at61.reason, 'too_early', String(leadSec));
  }
});

test('evaluateKeepaliveEligibility skips when no valid request baseline', () => {
  const verdict = evaluate({ sessionState: makeSession({ lastRequestTs: 0 }) });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.reason, 'idle');
});

test('evaluateKeepaliveEligibility skips archived, running, subagent and terminated conversations', () => {
  for (const [key, reason] of [
    ['archived', 'archived'],
    ['running', 'running'],
    ['subagent', 'subagent'],
    ['terminated', 'terminated'],
    ['killed', 'terminated']
  ]) {
    const verdict = evaluate({ conversation: { [key]: true } });
    assert.equal(verdict.allow, false, key);
    assert.equal(verdict.reason, reason, key);
  }
});

test('evaluateKeepaliveEligibility enforces cooldown window', () => {
  const inCooldown = evaluate({ sessionState: makeSession({ lastKeepaliveTs: NOW - (MANUAL_KEEPALIVE_COOLDOWN_MS - 1) }) });
  assert.equal(inCooldown.allow, false);
  assert.equal(inCooldown.reason, 'cooldown');
  const cooldownDone = evaluate({ sessionState: makeSession({ lastKeepaliveTs: NOW - MANUAL_KEEPALIVE_COOLDOWN_MS }) });
  assert.equal(cooldownDone.allow, true);
  const customCooldown = evaluate({
    sessionState: makeSession({ lastKeepaliveTs: NOW - 30_000 }),
    cooldownMs: 60_000
  });
  assert.equal(customCooldown.allow, false);
  assert.equal(customCooldown.reason, 'cooldown');
});

test('evaluateKeepaliveEligibility enforces pending acknowledgement window in memory and persisted state', () => {
  const pending = evaluate({ pendingUntilTs: NOW + 1 });
  assert.equal(pending.allow, false);
  assert.equal(pending.reason, 'pending_ack');
  const reached = evaluate({ pendingUntilTs: NOW });
  assert.equal(reached.allow, true);
  const none = evaluate({ pendingUntilTs: 0 });
  assert.equal(none.allow, true);

  const persistedPending = evaluate({ sessionState: makeSession({ pendingAckUntilTs: NOW + 5_000 }) });
  assert.equal(persistedPending.allow, false);
  assert.equal(persistedPending.reason, 'pending_ack');
  const persistedCleared = evaluate({ sessionState: makeSession({ pendingAckUntilTs: NOW }) });
  assert.equal(persistedCleared.allow, true);
});

test('evaluateKeepaliveEligibility enforces cold miss streak and trip unless allowCold is enabled', () => {
  assert.equal(evaluate({ consecutiveShortColdMisses: 1 }).allow, true);
  const twoMisses = evaluate({ consecutiveShortColdMisses: 2 });
  assert.equal(twoMisses.allow, false);
  assert.equal(twoMisses.reason, 'cold_miss_streak');
  assert.equal(evaluate({ consecutiveShortColdMisses: 3 }).reason, 'cold_miss_streak');

  const sessionStreak = evaluate({ sessionState: makeSession({ consecutiveShortColdMisses: 2 }) });
  assert.equal(sessionStreak.allow, false);
  assert.equal(sessionStreak.reason, 'cold_miss_streak');

  const tripped = evaluate({ coldMissTripped: true });
  assert.equal(tripped.allow, false);
  assert.equal(tripped.reason, 'cold_miss_tripped');
  const trippedSession = evaluate({ sessionState: makeSession({ coldMissTripped: true }) });
  assert.equal(trippedSession.allow, false);
  assert.equal(trippedSession.reason, 'cold_miss_tripped');

  const allowColdConfig = makeConfig({ allowCold: true });
  assert.equal(evaluate({ effectiveConfig: allowColdConfig, coldMissTripped: true }).allow, true);
  const allowColdSession = evaluate({
    effectiveConfig: allowColdConfig,
    sessionState: makeSession({ coldMissTripped: true, consecutiveShortColdMisses: 3 })
  });
  assert.equal(allowColdSession.allow, true);
  assert.equal(allowColdSession.reason, 'eligible');
});

test('scheduler sends keepalive and records success with pending ack metadata', async () => {
  const states = new Map([['c1', makeSession()]]);
  const calls = [];
  const records = [];
  const config = makeConfig();
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => {
      calls.push(payload);
    },
    getEffectiveConfig: () => config,
    getSessionState: (id) => states.get(id),
    recordKeepaliveSent: (id, meta) => {
      records.push({ id, meta });
      const session = states.get(id);
      session.roundUsed += 1;
      session.lastKeepaliveTs = meta.ts;
      session.lastRequestTs = meta.ts;
      session.pendingAckUntilTs = meta.ts + meta.pendingAckMs;
    },
    now: () => NOW
  });

  const results = await scheduler.tick([
    { conversationId: 'c1', conversation: { archived: false, running: false }, contextTokens: 500 }
  ]);

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { conversationId: 'c1', prompt: KEEPALIVE_PROMPT });
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'c1');
  assert.deepEqual(records[0].meta, { ts: NOW, pendingAckMs: KEEPALIVE_PENDING_ACK_WINDOW_MS });
  assert.equal(states.get('c1').roundUsed, 1);
  assert.equal(states.get('c1').pendingAckUntilTs, NOW + KEEPALIVE_PENDING_ACK_WINDOW_MS);
  assert.equal(results[0].sent, true);
  assert.equal(results[0].allow, true);
  assert.equal(results[0].remainingSec, 20);
  scheduler.dispose();
});

test('scheduler rolls back pending state and does not record on failure', async () => {
  const states = new Map([['c1', makeSession()]]);
  let fail = true;
  const calls = [];
  const records = [];
  const errors = [];
  const config = makeConfig();
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => {
      calls.push(payload);
      if (fail) throw new Error('send failed');
    },
    getEffectiveConfig: () => config,
    getSessionState: (id) => states.get(id),
    recordKeepaliveSent: (id, meta) => {
      records.push({ id, meta });
      const session = states.get(id);
      session.roundUsed += 1;
      session.lastRequestTs = meta.ts;
    },
    onError: (error) => errors.push(error),
    now: () => NOW
  });
  const candidates = [
    { conversationId: 'c1', conversation: { archived: false, running: false }, contextTokens: 500 }
  ];

  const failed = await scheduler.tick(candidates);
  assert.equal(calls.length, 1);
  assert.equal(records.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'send failed');
  assert.equal(states.get('c1').roundUsed, 0);
  assert.equal(failed[0].sent, false);
  assert.equal(failed[0].error.message, 'send failed');

  fail = false;
  const retried = await scheduler.tick(candidates);
  assert.equal(calls.length, 2);
  assert.equal(records.length, 1);
  assert.equal(states.get('c1').roundUsed, 1);
  assert.equal(retried[0].sent, true);
  scheduler.dispose();
});

test('scheduler reports recordKeepaliveSent failures through onError and result', async () => {
  const calls = [];
  const errors = [];
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => calls.push(payload),
    getEffectiveConfig: () => makeConfig(),
    getSessionState: () => makeSession(),
    recordKeepaliveSent: () => {
      throw new Error('disk full');
    },
    onError: (error) => errors.push(error),
    now: () => NOW
  });

  const results = await scheduler.tick([
    { conversationId: 'c1', conversation: { archived: false, running: false }, contextTokens: 500 }
  ]);
  assert.equal(calls.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'KEEPALIVE_RECORD_FAILED');
  assert.equal(errors[0].message, 'disk full');
  assert.equal(results[0].sent, false);
  assert.equal(results[0].error.code, 'KEEPALIVE_RECORD_FAILED');
  scheduler.dispose();
});

test('scheduler blocks consecutive sends while in flight', async () => {
  const states = new Map([['c1', makeSession()]]);
  const calls = [];
  const records = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => {
      calls.push(payload);
      await gate;
    },
    getEffectiveConfig: () => makeConfig(),
    getSessionState: (id) => states.get(id),
    recordKeepaliveSent: (id, meta) => records.push({ id, meta }),
    now: () => NOW
  });
  const candidates = [
    { conversationId: 'c1', conversation: { archived: false, running: false }, contextTokens: 500 }
  ];

  const first = scheduler.tick(candidates);
  const second = await scheduler.tick(candidates);
  assert.equal(calls.length, 1);
  assert.equal(second[0].sent, false);
  assert.equal(records.length, 0);

  release();
  const firstResults = await first;
  assert.equal(firstResults[0].sent, true);
  assert.equal(calls.length, 1);
  assert.equal(records.length, 1);
  scheduler.dispose();
});

test('scheduler blocks pending acknowledgement window after success', async () => {
  const states = new Map([['c1', makeSession()]]);
  const calls = [];
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => calls.push(payload),
    getEffectiveConfig: () => makeConfig(),
    getSessionState: (id) => states.get(id),
    recordKeepaliveSent: () => {},
    now: () => NOW,
    pendingAckMs: KEEPALIVE_PENDING_ACK_WINDOW_MS
  });
  const candidates = [
    { conversationId: 'c1', conversation: { archived: false, running: false }, contextTokens: 500 }
  ];

  const first = await scheduler.tick(candidates);
  assert.equal(first[0].sent, true);
  const second = await scheduler.tick(candidates);
  assert.equal(calls.length, 1);
  assert.equal(second[0].sent, false);
  assert.equal(second[0].reason, 'pending_ack');
  scheduler.dispose();
});

test('scheduler honours persisted pending acknowledgement and clears it once observed state clears pending', async () => {
  const session = makeSession({ pendingAckUntilTs: 0 });
  const states = new Map([['c1', session]]);
  let nowTs = NOW;
  const calls = [];
  const records = [];
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => calls.push(payload),
    getEffectiveConfig: () => makeConfig(),
    getSessionState: (id) => states.get(id),
    recordKeepaliveSent: (id, meta) => {
      records.push(meta);
      session.roundUsed += 1;
      session.totalUsed += 1;
      session.lastKeepaliveTs = meta.ts;
      session.lastRequestTs = meta.ts;
      session.pendingAckUntilTs = meta.ts + meta.pendingAckMs;
    },
    now: () => nowTs
  });
  const candidates = [
    { conversationId: 'c1', conversation: { archived: false, running: false }, contextTokens: 500 }
  ];

  const first = await scheduler.tick(candidates);
  assert.equal(first[0].sent, true);
  assert.equal(records.length, 1);
  assert.equal(session.pendingAckUntilTs, NOW + KEEPALIVE_PENDING_ACK_WINDOW_MS);

  nowTs = NOW + 20_000;
  session.lastRequestTs = nowTs - 280_000;
  const restarted = createKeepaliveScheduler({
    sendPrompt: async (payload) => calls.push(payload),
    getEffectiveConfig: () => makeConfig(),
    getSessionState: (id) => states.get(id),
    recordKeepaliveSent: (id, meta) => {
      records.push(meta);
      session.roundUsed += 1;
      session.pendingAckUntilTs = meta.ts + meta.pendingAckMs;
    },
    now: () => nowTs
  });

  const pending = await restarted.tick(candidates);
  assert.equal(pending[0].sent, false);
  assert.equal(pending[0].reason, 'pending_ack');
  assert.equal(calls.length, 1);

  session.pendingAckUntilTs = 0;
  session.lastRequestTs = nowTs - 280_000;
  const cleared = await restarted.tick(candidates);
  assert.equal(cleared[0].sent, true);
  assert.equal(calls.length, 2);
  scheduler.dispose();
  restarted.dispose();
});

test('scheduler records send duration into delivery compensation with cap', async () => {
  let clockValues = [0, 10_000];
  let clockIndex = 0;
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async () => {},
    getEffectiveConfig: () => makeConfig(),
    getSessionState: () => makeSession(),
    recordKeepaliveSent: () => {},
    measureClock: () => clockValues[clockIndex++] ?? 10_000,
    now: () => NOW,
    deliveryCompSec: 5
  });
  await scheduler.tick([{ conversationId: 'c1', conversation: {}, contextTokens: 500 }]);
  const estimate = scheduler.getDeliveryCompSec();
  assert.ok(Math.abs(estimate - 6.5) < 1e-9, String(estimate));
  const window = computeEffectiveTriggerWindow({
    ttlSec: 300,
    leadSec: 60,
    deliveryCompSec: estimate
  });
  assert.ok(Math.abs(window.effectiveTriggerLeadSec - 66.5) < 1e-9);
  scheduler.dispose();

  let cappedClock = [0, 120_000];
  let cappedIndex = 0;
  const capped = createKeepaliveScheduler({
    sendPrompt: async () => {},
    getEffectiveConfig: () => makeConfig(),
    getSessionState: () => makeSession(),
    recordKeepaliveSent: () => {},
    measureClock: () => cappedClock[cappedIndex++] ?? 120_000,
    now: () => NOW,
    deliveryCompSec: 20
  });
  await capped.tick([{ conversationId: 'c2', conversation: {}, contextTokens: 500 }]);
  assert.equal(capped.getDeliveryCompSec(), MAX_DELIVERY_COMP_SEC);
  capped.dispose();
});

test('scheduler processes candidates independently and ignores after dispose', async () => {
  const states = new Map([
    ['ok', makeSession()],
    ['limited', makeSession({ roundUsed: 3 })],
    ['low', makeSession()]
  ]);
  const calls = [];
  const records = [];
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => calls.push(payload),
    getEffectiveConfig: () => makeConfig({ maxCount: 3 }),
    getSessionState: (id) => states.get(id),
    recordKeepaliveSent: (id, meta) => records.push({ id, meta }),
    now: () => NOW
  });

  const results = await scheduler.tick([
    { conversationId: 'ok', conversation: {}, contextTokens: 500 },
    { conversationId: 'limited', conversation: {}, contextTokens: 500 },
    { conversationId: 'low', conversation: {}, contextTokens: 50 }
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationId, 'ok');
  assert.equal(records.length, 1);
  assert.equal(results[1].reason, 'round_limit');
  assert.equal(results[2].reason, 'min_tokens');

  scheduler.dispose();
  const afterDispose = await scheduler.tick([{ conversationId: 'ok', conversation: {}, contextTokens: 500 }]);
  assert.deepEqual(afterDispose, []);
  assert.equal(calls.length, 1);
});

test('scheduler falls back to candidate level config and session state', async () => {
  const calls = [];
  const records = [];
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => calls.push(payload),
    recordKeepaliveSent: (id, meta) => records.push({ id, meta }),
    now: () => NOW
  });

  const results = await scheduler.tick([
    {
      conversationId: 'c1',
      conversation: {},
      contextTokens: 500,
      effectiveConfig: makeConfig(),
      sessionState: makeSession()
    }
  ]);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationId, 'c1');
  assert.equal(records.length, 1);
  assert.equal(results[0].sent, true);
  assert.equal(results[0].allow, true);
  scheduler.dispose();
});

test('computeCacheCountdown falls back when fractional ttlSec floors below 1', () => {
  for (const ttlSec of [0.5, 0.9, 0, -1, 'bad', NaN]) {
    const idle = computeCacheCountdown({ lastRequestTs: 0, ttlSec, now: NOW });
    assert.equal(idle.ttlSec, 300);
    const active = computeCacheCountdown({ lastRequestTs: NOW - 10_000, ttlSec, now: NOW });
    assert.equal(active.ttlSec, 300);
    assert.equal(active.remainingSec, 290);
    assert.equal(active.status, 'ok');
    assert.equal(active.expired, false);
  }
});

test('scheduler reports in_flight while a send is pending without ack window', async () => {
  const calls = [];
  const records = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async (payload) => {
      calls.push(payload);
      await gate;
    },
    getEffectiveConfig: () => makeConfig(),
    getSessionState: () => makeSession(),
    recordKeepaliveSent: (id, meta) => records.push({ id, meta }),
    now: () => NOW,
    pendingAckMs: 0
  });
  const candidates = [{ conversationId: 'c1', conversation: {}, contextTokens: 500 }];

  const first = scheduler.tick(candidates);
  const second = await scheduler.tick(candidates);
  assert.equal(calls.length, 1);
  assert.equal(second[0].sent, false);
  assert.equal(second[0].reason, 'in_flight');
  assert.equal(records.length, 0);

  release();
  const firstResults = await first;
  assert.equal(firstResults[0].sent, true);
  assert.equal(records.length, 1);
  scheduler.dispose();
});

test('scheduler absorbs errors thrown by onError', async () => {
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async () => {
      throw new Error('send failed');
    },
    getEffectiveConfig: () => makeConfig(),
    getSessionState: () => makeSession(),
    onError: () => {
      throw new Error('handler failed');
    },
    now: () => NOW
  });

  const results = await scheduler.tick([{ conversationId: 'c1', conversation: {}, contextTokens: 500 }]);
  assert.equal(results[0].sent, false);
  assert.equal(results[0].error.message, 'send failed');
  scheduler.dispose();
});

test('scheduler skips recording when disposed mid-flight', async () => {
  const records = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const scheduler = createKeepaliveScheduler({
    sendPrompt: async () => {
      await gate;
    },
    getEffectiveConfig: () => makeConfig(),
    getSessionState: () => makeSession(),
    recordKeepaliveSent: (id, meta) => records.push({ id, meta }),
    now: () => NOW
  });

  const pending = scheduler.tick([{ conversationId: 'c1', conversation: {}, contextTokens: 500 }]);
  await Promise.resolve();
  scheduler.dispose();
  release();
  const results = await pending;
  assert.equal(records.length, 0);
  assert.equal(results[0].sent, true);
});

test('isKeepaliveText recognizes current prompt and legacy keepalive markers', () => {
  assert.equal(isKeepaliveText(KEEPALIVE_PROMPT), true);
  assert.equal(isKeepaliveText(`前缀 ${KEEPALIVE_PROMPT} 后缀`), true);
  for (const text of ['[agy-dart TTL保活]', '[agy-dart TTL保活] 请回复', '[agy-dart TTL Keepalive]', '[agy-dart TTL keepalive] 继续缓存', '前缀 [agy-dart TTL Keepalive] 后缀']) {
    assert.equal(isKeepaliveText(text), true, text);
  }
  for (const text of ['', '普通消息', '[agy-dart TTL]', '[agy-dart TTL KeepaliveX]', null, undefined, 123, {}, []]) {
    assert.equal(isKeepaliveText(text), false, String(text));
  }
});

const KEEPALIVE_ENV = {
  ANTIGRAVITY_AGENTAPI_EXE: 'C:/bin/agentapi.exe',
  ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43210',
  PATH: 'C:/Windows'
};

function metadataPayload(metadata = {}, annotations = {}) {
  return {
    response: {
      conversationMetadata: {
        conversationId: 'conv-keep',
        metadata,
        annotations
      }
    }
  };
}

function createExecStub({ metadata, metadataRaw, metadataError, sendError, sendResult } = {}) {
  const calls = [];
  const execFileFn = async (exe, args, opts) => {
    calls.push({ exe, args: [...args], opts });
    if (args[1] === 'get-conversation-metadata') {
      if (metadataError) throw metadataError;
      if (metadataRaw !== undefined) return { stdout: metadataRaw, stderr: '' };
      return { stdout: JSON.stringify(metadata ?? metadataPayload({ projectId: 'proj-1' })), stderr: '' };
    }
    if (args[1] === 'send-message') {
      if (sendError) throw sendError;
      return sendResult ?? { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected args: ${args.join(' ')}`);
  };
  return { calls, execFileFn };
}

test('sendKeepaliveMessage validates input and agentapi environment', async () => {
  const env = { ...KEEPALIVE_ENV };
  const invalidId = await sendKeepaliveMessage({ conversationId: '../bad', content: 'x', env, execFileFn: async () => { throw new Error('should not run'); } });
  assert.equal(invalidId.ok, false);
  assert.equal(invalidId.code, 'invalid-conversation-id');
  const invalidContent = await sendKeepaliveMessage({ conversationId: 'conv-keep', content: '   ', env, execFileFn: async () => { throw new Error('should not run'); } });
  assert.equal(invalidContent.ok, false);
  assert.equal(invalidContent.code, 'invalid-content');

  const unavailable = await sendKeepaliveMessage({
    conversationId: 'conv-keep',
    content: KEEPALIVE_PROMPT,
    env: { ANTIGRAVITY_AGENTAPI_EXE: 'C:/bin/agentapi.exe' },
    execFileFn: async () => { throw new Error('should not run'); }
  });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, 'agentapi-unavailable');
});

test('sendKeepaliveMessage checks metadata, sends without --title and passes project id env', async () => {
  const calls = [];
  const execFileFn = async (exe, args, opts) => {
    calls.push({ exe, args: [...args], opts });
    if (args[1] === 'get-conversation-metadata') {
      return { stdout: JSON.stringify(metadataPayload({ project_id: 'proj-meta' })), stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  const env = { ...KEEPALIVE_ENV };
  const result = await sendKeepaliveMessage({
    conversationId: 'conv-keep',
    content: ` ${KEEPALIVE_PROMPT} `,
    env,
    execFileFn,
    timeoutMs: 5000
  });
  assert.equal(result.ok, true);
  assert.equal(result.projectId, 'proj-meta');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].exe, KEEPALIVE_ENV.ANTIGRAVITY_AGENTAPI_EXE);
  assert.deepEqual(calls[0].args, ['agentapi', 'get-conversation-metadata', 'conv-keep']);
  assert.deepEqual(calls[1].args, ['agentapi', 'send-message', 'conv-keep', KEEPALIVE_PROMPT]);
  assert.equal(calls[1].args.includes('--title'), false);
  assert.equal(calls[1].opts.env.ANTIGRAVITY_PROJECT_ID, 'proj-meta');
  assert.equal(calls[1].opts.env.PATH, 'C:/Windows');
  assert.equal(calls[1].opts.windowsHide, true);
  assert.equal(calls[1].opts.shell, false);
  assert.equal(calls[1].opts.timeout, 5000);
});

test('sendKeepaliveMessage falls back to env project id and supports callback style exec', async () => {
  const env = { ...KEEPALIVE_ENV, ANTIGRAVITY_PROJECT_ID: 'proj-env' };
  const { calls, execFileFn } = createExecStub({ metadata: metadataPayload({}) });
  const result = await sendKeepaliveMessage({
    conversationId: 'conv-env',
    content: KEEPALIVE_PROMPT,
    env,
    execFileFn
  });
  assert.equal(result.ok, true);
  assert.equal(result.projectId, 'proj-env');
  assert.equal(calls[1].opts.env.ANTIGRAVITY_PROJECT_ID, 'proj-env');

  const callbackCalls = [];
  const callbackExec = (exe, args, opts, callback) => {
    callbackCalls.push({ exe, args: [...args], opts });
    if (args[1] === 'get-conversation-metadata') {
      callback(null, JSON.stringify(metadataPayload({ projectId: 'proj-cb' })), '');
    } else {
      callback(null, '', '');
    }
  };
  const callbackResult = await sendKeepaliveMessage({
    conversationId: 'conv-cb',
    content: KEEPALIVE_PROMPT,
    env: KEEPALIVE_ENV,
    execFileFn: callbackExec
  });
  assert.equal(callbackResult.ok, true);
  assert.equal(callbackResult.projectId, 'proj-cb');
  assert.equal(callbackCalls.length, 2);
  assert.equal(callbackCalls[1].opts.env.ANTIGRAVITY_PROJECT_ID, 'proj-cb');
});

test('sendKeepaliveMessage skips subagent, terminated and archived conversations', async () => {
  const cases = [
    [metadataPayload({ isSubagent: true }), 'keepalive-skipped-subagent'],
    [metadataPayload({ killed: true }), 'keepalive-skipped-terminated'],
    [metadataPayload({ terminated: true }), 'keepalive-skipped-terminated'],
    [metadataPayload({}, { archived: true }), 'keepalive-skipped-archived']
  ];
  for (const [metadata, expectedCode] of cases) {
    const { calls, execFileFn } = createExecStub({ metadata });
    const result = await sendKeepaliveMessage({
      conversationId: 'conv-keep',
      content: KEEPALIVE_PROMPT,
      env: KEEPALIVE_ENV,
      execFileFn
    });
    assert.equal(result.ok, false, expectedCode);
    assert.equal(result.code, expectedCode);
    assert.equal(result.skipped, true);
    assert.equal(calls.length, 1);
    assert.equal(calls.some(call => call.args[1] === 'send-message'), false);
  }
});

test('sendKeepaliveMessage fails closed when metadata is unavailable or invalid', async () => {
  const metadataError = Object.assign(new Error('metadata failed'), { code: 1, stderr: 'failed to read' });
  const failedMeta = createExecStub({ metadataError });
  const failedMetaResult = await sendKeepaliveMessage({
    conversationId: 'conv-keep',
    content: KEEPALIVE_PROMPT,
    env: KEEPALIVE_ENV,
    execFileFn: failedMeta.execFileFn
  });
  assert.equal(failedMetaResult.ok, false);
  assert.equal(failedMetaResult.code, 'agentapi-metadata-failed');
  assert.equal(failedMeta.calls.length, 1);

  const invalidMeta = createExecStub({ metadataRaw: 'not-json' });
  const invalidMetaResult = await sendKeepaliveMessage({
    conversationId: 'conv-keep',
    content: KEEPALIVE_PROMPT,
    env: KEEPALIVE_ENV,
    execFileFn: invalidMeta.execFileFn
  });
  assert.equal(invalidMetaResult.ok, false);
  assert.equal(invalidMetaResult.code, 'agentapi-metadata-failed');
  assert.equal(invalidMeta.calls.length, 1);

  const spawnMeta = createExecStub({ metadataError: Object.assign(new Error('spawn'), { code: 'ENOENT' }) });
  const spawnMetaResult = await sendKeepaliveMessage({
    conversationId: 'conv-keep',
    content: KEEPALIVE_PROMPT,
    env: KEEPALIVE_ENV,
    execFileFn: spawnMeta.execFileFn
  });
  assert.equal(spawnMetaResult.ok, false);
  assert.equal(spawnMetaResult.code, 'agentapi-not-started');
});

test('sendKeepaliveMessage reports spawn and send failures with distinct codes', async () => {
  const spawnStub = createExecStub({
    sendError: Object.assign(new Error('spawn agentapi ENOENT'), { code: 'ENOENT', syscall: 'spawn agentapi' })
  });
  const spawnResult = await sendKeepaliveMessage({
    conversationId: 'conv-keep',
    content: KEEPALIVE_PROMPT,
    env: KEEPALIVE_ENV,
    execFileFn: spawnStub.execFileFn
  });
  assert.equal(spawnResult.ok, false);
  assert.equal(spawnResult.code, 'agentapi-not-started');
  assert.equal(spawnStub.calls.length, 2);

  const failedStub = createExecStub({
    sendError: Object.assign(new Error('Command failed'), { code: 1, stderr: 'conversation unavailable' })
  });
  const failedResult = await sendKeepaliveMessage({
    conversationId: 'conv-keep',
    content: KEEPALIVE_PROMPT,
    env: KEEPALIVE_ENV,
    execFileFn: failedStub.execFileFn
  });
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.code, 'agentapi-failed');
  assert.ok(failedResult.error.includes('agentapi send-message failed (1)'));
  assert.ok(failedResult.error.includes('conversation unavailable'));
});

test('readConversationArchived parses top-level pbtxt archived field safely', t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-keepalive-ann-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const annDir = join(appDataDir, 'annotations');
  mkdirSync(annDir, { recursive: true });
  const write = (id, text) => writeFileSync(join(annDir, `${id}.pbtxt`), text, 'utf8');

  write('conv-true', 'title:"Demo"  archived:true  archival_status_timestamp:{seconds:1797947011  nanos:1}');
  write('conv-one', 'title:"Demo"\narchived: 1\n');
  write('conv-semi', 'title:"Demo";archived:true;');
  write('conv-bom', '\uFEFFtitle:"Demo"\r\narchived:true\r\n');
  write('conv-repeat', 'archived:true\narchived:false\n');
  write('conv-false', 'title:"Demo"  archived:false  last_user_view_time:{seconds:1}');
  write('conv-zero', 'archived: 0');
  write('conv-absent', 'title:"Demo"  last_user_view_time:{seconds:1}');
  write('conv-empty', '   \n');
  write('conv-prefix', 'is_archived:true  last_user_view_time:{seconds:1}');
  write('conv-title', 'title:"fix archived:true \\"bug\\""\n# archived:true\nnested:{archived:true}\n');
  writeFileSync(join(appDataDir, 'escape.pbtxt'), 'archived:true', 'utf8');

  assert.equal(readConversationArchived('conv-true', { appDataDir }), true);
  assert.equal(readConversationArchived('conv-one', { appDataDir }), true);
  assert.equal(readConversationArchived('conv-semi', { appDataDir }), true);
  assert.equal(readConversationArchived('conv-bom', { appDataDir }), true);
  assert.equal(readConversationArchived('conv-repeat', { appDataDir }), false);
  assert.equal(readConversationArchived('conv-false', { appDataDir }), false);
  assert.equal(readConversationArchived('conv-zero', { appDataDir }), false);
  assert.equal(readConversationArchived('conv-absent', { appDataDir }), false);
  assert.equal(readConversationArchived('conv-empty', { appDataDir }), undefined);
  assert.equal(readConversationArchived('conv-prefix', { appDataDir }), false);
  assert.equal(readConversationArchived('conv-title', { appDataDir }), false);
  assert.equal(readConversationArchived('conv-missing', { appDataDir }), undefined);
  assert.equal(readConversationArchived('../escape', { appDataDir }), undefined);
  assert.equal(readConversationArchived('__unbound__', { appDataDir }), undefined);
  assert.equal(readConversationArchived('conv-true', { env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir } }), true);
  assert.equal(readConversationArchived('conv-true', { env: {} }), undefined);
});

test('sendKeepaliveMessage suppresses archived conversation using local annotations even when metadata lacks annotations', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-keepalive-send-ann-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const annDir = join(appDataDir, 'annotations');
  mkdirSync(annDir, { recursive: true });
  const annPath = join(annDir, 'conv-real-arch.pbtxt');
  const realMetadata = {
    response: {
      conversationMetadata: {
        metadata: {
          projectId: 'proj-real',
          parentConversationId: ''
        }
      }
    }
  };

  writeFileSync(annPath, 'title:"Archived"  archived:true  archival_status_timestamp:{seconds:1798036918  nanos:1}', 'utf8');
  const archivedStub = createExecStub({ metadata: realMetadata });
  const archivedRes = await sendKeepaliveMessage({
    conversationId: 'conv-real-arch',
    content: KEEPALIVE_PROMPT,
    env: KEEPALIVE_ENV,
    appDataDir,
    execFileFn: archivedStub.execFileFn
  });
  assert.equal(archivedRes.ok, false);
  assert.equal(archivedRes.code, 'keepalive-skipped-archived');
  assert.equal(archivedRes.skipped, true);
  assert.equal(archivedStub.calls.length, 0);

  writeFileSync(annPath, 'title:"Restored"  archived:false  archival_status_timestamp:{seconds:1798036999  nanos:1}', 'utf8');
  const restoredStub = createExecStub({ metadata: realMetadata });
  const restoredRes = await sendKeepaliveMessage({
    conversationId: 'conv-real-arch',
    content: KEEPALIVE_PROMPT,
    env: KEEPALIVE_ENV,
    appDataDir,
    execFileFn: restoredStub.execFileFn
  });
  assert.equal(restoredRes.ok, true);
  assert.equal(restoredRes.projectId, 'proj-real');
  assert.equal(restoredStub.calls.length, 2);
});
