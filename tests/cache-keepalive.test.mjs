import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KEEPALIVE_PENDING_ACK_WINDOW_MS,
  KEEPALIVE_PROMPT,
  MANUAL_KEEPALIVE_COOLDOWN_MS,
  computeCacheCountdown,
  createKeepaliveScheduler,
  evaluateKeepaliveEligibility,
  isKeepaliveText
} from '../lib/cache-keepalive.mjs';

const NOW = 1_700_000_000_000;

function makeConfig(overrides = {}) {
  return {
    enabled: true,
    maxCount: 3,
    minTokens: 100,
    leadSec: 60,
    ttlSec: 300,
    ...overrides
  };
}

function makeSession(overrides = {}) {
  return {
    roundUsed: 0,
    lastKeepaliveTs: 0,
    lastRequestTs: NOW - 280_000,
    ttlSec: 300,
    ...overrides
  };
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

test('evaluateKeepaliveEligibility allows eligible session and returns remainingSec', () => {
  const verdict = evaluate();
  assert.equal(verdict.allow, true);
  assert.equal(verdict.reason, 'eligible');
  assert.equal(verdict.remainingSec, 20);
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
});

test('evaluateKeepaliveEligibility enforces remaining time window boundaries', () => {
  const atDelivery = evaluate({ sessionState: makeSession({ lastRequestTs: NOW - 295_000 }) });
  assert.equal(atDelivery.allow, false);
  assert.equal(atDelivery.reason, 'window_passed');
  assert.equal(atDelivery.remainingSec, 5);

  const insideLow = evaluate({ sessionState: makeSession({ lastRequestTs: NOW - 294_000 }) });
  assert.equal(insideLow.allow, true);
  assert.equal(insideLow.remainingSec, 6);

  const atLead = evaluate({ sessionState: makeSession({ lastRequestTs: NOW - 240_000 }) });
  assert.equal(atLead.allow, true);
  assert.equal(atLead.remainingSec, 60);

  const aboveLead = evaluate({ sessionState: makeSession({ lastRequestTs: NOW - 239_000 }) });
  assert.equal(aboveLead.allow, false);
  assert.equal(aboveLead.reason, 'too_early');
  assert.equal(aboveLead.remainingSec, 61);

  const customDeliveryAt = evaluate({
    sessionState: makeSession({ lastRequestTs: NOW - 290_000 }),
    deliveryCompSec: 10
  });
  assert.equal(customDeliveryAt.allow, false);
  assert.equal(customDeliveryAt.reason, 'window_passed');

  const customDeliveryInside = evaluate({
    sessionState: makeSession({ lastRequestTs: NOW - 289_000 }),
    deliveryCompSec: 10
  });
  assert.equal(customDeliveryInside.allow, true);

  const expired = evaluate({ sessionState: makeSession({ lastRequestTs: NOW - 320_000 }) });
  assert.equal(expired.allow, false);
  assert.equal(expired.reason, 'window_passed');
  assert.equal(expired.remainingSec, 0);
});

test('evaluateKeepaliveEligibility skips when no valid request baseline', () => {
  const verdict = evaluate({ sessionState: makeSession({ lastRequestTs: 0 }) });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.reason, 'idle');
});

test('evaluateKeepaliveEligibility skips archived and running conversations', () => {
  const archived = evaluate({ conversation: { archived: true, running: false } });
  assert.equal(archived.allow, false);
  assert.equal(archived.reason, 'archived');
  const running = evaluate({ conversation: { archived: false, running: true } });
  assert.equal(running.allow, false);
  assert.equal(running.reason, 'running');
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

test('evaluateKeepaliveEligibility enforces pending acknowledgement window', () => {
  const pending = evaluate({ pendingUntilTs: NOW + 1 });
  assert.equal(pending.allow, false);
  assert.equal(pending.reason, 'pending_ack');
  const reached = evaluate({ pendingUntilTs: NOW });
  assert.equal(reached.allow, true);
  const none = evaluate({ pendingUntilTs: 0 });
  assert.equal(none.allow, true);
});

test('evaluateKeepaliveEligibility skips consecutive short cold misses', () => {
  const oneMiss = evaluate({ consecutiveShortColdMisses: 1 });
  assert.equal(oneMiss.allow, true);
  const twoMisses = evaluate({ consecutiveShortColdMisses: 2 });
  assert.equal(twoMisses.allow, false);
  assert.equal(twoMisses.reason, 'cold_miss_streak');
  const threeMisses = evaluate({ consecutiveShortColdMisses: 3 });
  assert.equal(threeMisses.allow, false);
});

test('scheduler sends keepalive and records success', async () => {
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
  assert.deepEqual(records[0].meta, { ts: NOW });
  assert.equal(states.get('c1').roundUsed, 1);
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
