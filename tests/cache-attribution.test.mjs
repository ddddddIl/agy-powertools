import test from 'node:test';
import assert from 'node:assert/strict';
import { CACHE_ATTRIBUTION_CAUSES, analyzeCacheAttribution } from '../lib/cache-attribution.mjs';

const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (sec) => new Date(BASE_MS + sec * 1000).toISOString();
const BANNED_HINT_RE = /TTL|Keepalive|PreInvocation|prefix_drift/i;
const COUNT_KEYS = [
  'ttl_idle_expiry',
  'compaction_or_truncation',
  'model_switch',
  'system_injection',
  'multimodal_media',
  'prefix_drift'
];

function step(overrides = {}) {
  const {
    input = 1000,
    cacheRead = 9000,
    output = 200,
    model = 'model-a',
    at = iso(0),
    type = 'PLANNER_RESPONSE',
    usage,
    ...rest
  } = overrides;
  const created = {};
  if (at !== undefined) created.created_at = at;
  if (model !== undefined) created.model = model;
  if (usage !== undefined) {
    if (usage !== null) created.usage = usage;
  } else {
    created.usage = {
      input_tokens: input,
      cache_read_input_tokens: cacheRead,
      output_tokens: output
    };
  }
  return { type, ...created, ...rest };
}

const bust = (overrides = {}) => step({ input: 9000, cacheRead: 1000, ...overrides });

function assertPlainHints(hints) {
  for (const value of Object.values(hints)) {
    assert.equal(typeof value, 'string');
    assert.ok(value.trim().length > 0);
    assert.equal(BANNED_HINT_RE.test(value), false, value);
  }
}

function zeroCounts() {
  return {
    ttl_idle_expiry: 0,
    compaction_or_truncation: 0,
    model_switch: 0,
    system_injection: 0,
    multimodal_media: 0,
    prefix_drift: 0
  };
}

test('exports fixed cause order and handles empty input', () => {
  assert.deepEqual(CACHE_ATTRIBUTION_CAUSES, [
    'model_switch',
    'compaction_or_truncation',
    'ttl_idle_expiry',
    'system_injection',
    'multimodal_media',
    'prefix_drift'
  ]);
  for (const input of [[], null, undefined, 'bad', {}]) {
    const result = analyzeCacheAttribution(input);
    assert.equal(result.ttlSec, 300);
    assert.deepEqual(result.counts, zeroCounts());
    assert.deepEqual(Object.keys(result.counts), COUNT_KEYS);
    assert.equal(result.totalBusts, 0);
    assert.equal(result.latest, null);
    assert.deepEqual(Object.keys(result.byCauseHint).sort(), [...CACHE_ATTRIBUTION_CAUSES].sort());
    assertPlainHints(result.byCauseHint);
  }
});

test('single usage turn never attributes', () => {
  const result = analyzeCacheAttribution([step({ at: iso(0), cacheRead: 0, input: 10000 })]);
  assert.equal(result.totalBusts, 0);
  assert.equal(result.latest, null);
  assert.deepEqual(result.counts, zeroCounts());
});

test('hot cache hits do not trigger attribution', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0), input: 1000, cacheRead: 9000 }),
    step({ at: iso(10), input: 1000, cacheRead: 9000 }),
    step({ at: iso(20), input: 2000, cacheRead: 10000 }),
    step({ at: iso(30), input: 500, cacheRead: 11500 })
  ]);
  assert.equal(result.totalBusts, 0);
  assert.equal(result.latest, null);
  assert.deepEqual(result.counts, zeroCounts());
});

test('model_switch wins over all lower-priority signals', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0), model: 'model-a' }),
    { type: 'COMPACT', created_at: iso(1) },
    { type: 'SYSTEM_MESSAGE', created_at: iso(2), content: 'new system instruction' },
    { type: 'USER_INPUT', created_at: iso(3), content: [{ type: 'image_url', image_url: { url: 'x' } }] },
    bust({ at: iso(400), model: 'model-b' })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), model_switch: 1 });
  assert.equal(result.totalBusts, 1);
  assert.equal(result.latest.cause, 'model_switch');
  assert.equal(result.latest.at, iso(400));
  assert.equal(result.latest.gapSec, 400);
  assert.equal(typeof result.latest.detail, 'string');
  assert.equal(BANNED_HINT_RE.test(result.latest.detail), false);
  assertPlainHints(result.byCauseHint);
});

test('compaction signal wins over ttl, system and media', () => {
  const explicit = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'COMPACT', created_at: iso(1) },
    { type: 'SYSTEM_MESSAGE', created_at: iso(2), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(3), media: [{ type: 'image', mimeType: 'image/png' }] },
    bust({ at: iso(400) })
  ]);
  assert.deepEqual(explicit.counts, { ...zeroCounts(), compaction_or_truncation: 1 });
  assert.equal(explicit.latest.cause, 'compaction_or_truncation');
  assert.equal(explicit.totalBusts, 1);

  const slash = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'USER_INPUT', created_at: iso(1), content: '/compact' },
    { type: 'SYSTEM_MESSAGE', created_at: iso(2), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(3), content: 'with image', media: [{ type: 'image' }] },
    bust({ at: iso(400) })
  ]);
  assert.deepEqual(slash.counts, { ...zeroCounts(), compaction_or_truncation: 1 });
  assert.equal(slash.latest.cause, 'compaction_or_truncation');

  const shrink = analyzeCacheAttribution([
    step({ at: iso(0), input: 1000, cacheRead: 9000 }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(2), content: [{ type: 'image_url', image_url: { url: 'x' } }] },
    step({ at: iso(400), input: 4000, cacheRead: 1000 })
  ]);
  assert.deepEqual(shrink.counts, { ...zeroCounts(), compaction_or_truncation: 1 });
  assert.equal(shrink.latest.cause, 'compaction_or_truncation');
});

test('ttl_idle_expiry uses fixed 300 second default with exact boundary', () => {
  const below = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(299) })]);
  assert.equal(below.ttlSec, 300);
  assert.deepEqual(below.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(below.latest.cause, 'prefix_drift');
  assert.equal(below.latest.gapSec, 299);

  const atBoundary = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(300) })]);
  assert.equal(atBoundary.ttlSec, 300);
  assert.deepEqual(atBoundary.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });
  assert.equal(atBoundary.latest.cause, 'ttl_idle_expiry');
  assert.equal(atBoundary.latest.gapSec, 300);
  assert.match(atBoundary.latest.detail, /300/);
  assertPlainHints(atBoundary.byCauseHint);
});

test('ttl_idle_expiry wins over system and media at boundary', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(2), content: 'media', media: [{ type: 'image' }] },
    bust({ at: iso(300) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });
  assert.equal(result.latest.cause, 'ttl_idle_expiry');
});

test('system_injection wins over multimodal media', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(2), content: 'media', media: [{ type: 'image' }] },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), system_injection: 1 });
  assert.equal(result.latest.cause, 'system_injection');
  assert.equal(result.totalBusts, 1);
});

test('multimodal_media triggers on media and image content blocks', () => {
  const mediaStep = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'USER_INPUT', created_at: iso(1), content: 'see attached', media: [{ type: 'image', mimeType: 'image/png' }] },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(mediaStep.counts, { ...zeroCounts(), multimodal_media: 1 });
  assert.equal(mediaStep.latest.cause, 'multimodal_media');

  const imageBlock = analyzeCacheAttribution([
    step({ at: iso(0) }),
    {
      type: 'USER_INPUT',
      created_at: iso(1),
      content: [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'https://example.test/a.png' } }
      ]
    },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(imageBlock.counts, { ...zeroCounts(), multimodal_media: 1 });
  assert.equal(imageBlock.latest.cause, 'multimodal_media');
  assertPlainHints(imageBlock.byCauseHint);
});

test('prefix_drift is used when no cause matches and ignores keepalive system messages', () => {
  const plain = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(10) })]);
  assert.deepEqual(plain.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(plain.latest.cause, 'prefix_drift');
  assert.equal(plain.latest.gapSec, 10);
  assertPlainHints(plain.byCauseHint);

  const keepalive = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: '[agy-dart TTL Keepalive] ping' },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(keepalive.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(keepalive.latest.cause, 'prefix_drift');
});

test('zero cache read counts as a cold miss', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0), input: 1000, cacheRead: 9000 }),
    step({ at: iso(10), input: 10000, cacheRead: 0 })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(result.latest.cause, 'prefix_drift');
});

test('custom ttlSec controls idle boundary normalization', () => {
  const below = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(599) })], { ttlSec: 600 });
  assert.equal(below.ttlSec, 600);
  assert.deepEqual(below.counts, { ...zeroCounts(), prefix_drift: 1 });

  const atBoundary = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(600) })], { ttlSec: 600 });
  assert.equal(atBoundary.ttlSec, 600);
  assert.deepEqual(atBoundary.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });

  const notDefault300 = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(300) })], { ttlSec: 600 });
  assert.deepEqual(notDefault300.counts, { ...zeroCounts(), prefix_drift: 1 });

  const stringTtl = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(120) })], { ttlSec: '120' });
  assert.equal(stringTtl.ttlSec, 120);
  assert.deepEqual(stringTtl.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });

  for (const bad of [0, -5, NaN, Infinity, 'abc', '', null]) {
    const result = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(300) })], { ttlSec: bad });
    assert.equal(result.ttlSec, 300);
    assert.deepEqual(result.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });
  }
});

test('only real usage turns participate and unreported cache telemetry is not a bust', () => {
  const noUsage = analyzeCacheAttribution([
    { type: 'GENERIC', created_at: iso(0), content: 'tool output' },
    { type: 'PLANNER_RESPONSE', created_at: iso(1), model: 'model-a', content: 'no usage' },
    bust({ at: iso(2) })
  ]);
  assert.equal(noUsage.totalBusts, 0);
  assert.equal(noUsage.latest, null);

  const unreported = analyzeCacheAttribution([
    step({ at: iso(0), input: 1000, cacheRead: 9000 }),
    {
      type: 'PLANNER_RESPONSE',
      created_at: iso(10),
      model: 'model-a',
      usage: { input_tokens: 9000, output_tokens: 100 }
    }
  ]);
  assert.equal(unreported.totalBusts, 0);
  assert.equal(unreported.latest, null);

  const topLevel = analyzeCacheAttribution([
    {
      type: 'PLANNER_RESPONSE',
      created_at: iso(0),
      model: 'model-a',
      input_tokens: 1000,
      cache_read_tokens: 9000
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: iso(10),
      model: 'model-a',
      input_tokens: 9000,
      cache_read_tokens: 1000
    }
  ]);
  assert.deepEqual(topLevel.counts, { ...zeroCounts(), prefix_drift: 1 });
});

test('inclusive gateway cache reporting is normalized correctly', () => {
  const result = analyzeCacheAttribution([
    {
      type: 'assistant',
      created_at: iso(0),
      model: 'model-a',
      usage: { input_tokens: 10000, input_tokens_details: { cached_tokens: 9000 }, output_tokens: 100 }
    },
    {
      type: 'assistant',
      created_at: iso(10),
      model: 'model-a',
      usage: { input_tokens: 10000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100 }
    }
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(result.latest.cause, 'prefix_drift');
});

test('counts accumulate, latest tracks the newest event and hints update per cause', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    bust({ at: iso(400), model: 'model-a' }),
    bust({ at: iso(410), model: 'model-b' }),
    bust({ at: iso(420), model: 'model-b' }),
    bust({ at: iso(920), model: 'model-b' })
  ]);
  assert.deepEqual(result.counts, {
    ttl_idle_expiry: 2,
    compaction_or_truncation: 0,
    model_switch: 1,
    system_injection: 0,
    multimodal_media: 0,
    prefix_drift: 1
  });
  assert.equal(result.totalBusts, 4);
  assert.equal(result.latest.cause, 'ttl_idle_expiry');
  assert.equal(result.latest.at, iso(920));
  assert.equal(result.latest.gapSec, 500);
  assert.match(result.latest.detail, /500/);
  assert.match(result.byCauseHint.ttl_idle_expiry, /500/);
  assert.doesNotMatch(result.byCauseHint.ttl_idle_expiry, /400/);
  assert.match(result.byCauseHint.model_switch, /model-a/);
  assert.match(result.byCauseHint.model_switch, /model-b/);
  assertPlainHints(result.byCauseHint);
});

test('system messages before the first usage turn do not attribute later bursts', () => {
  const result = analyzeCacheAttribution([
    { type: 'SYSTEM_MESSAGE', created_at: iso(0), content: 'initial instructions' },
    step({ at: iso(1) }),
    bust({ at: iso(5) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(result.latest.cause, 'prefix_drift');
});

test('missing timestamps produce null gapSec and skip idle attribution', () => {
  const result = analyzeCacheAttribution([
    step({ at: null }),
    bust({ at: null })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(result.latest.gapSec, null);
  assert.equal(result.latest.at, null);
});

test('subagent steps do not pollute primary usage chain', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    step({ at: iso(5), subagent: true, model: 'model-x', input: 9000, cacheRead: 0 }),
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(result.totalBusts, 1);
});

test('non-compaction CHECKPOINT between turns is not attributed as compaction', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'CHECKPOINT', created_at: iso(1), isCompaction: false },
    bust({ at: iso(400) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });
  assert.equal(result.latest.cause, 'ttl_idle_expiry');

  const shortGap = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'CHECKPOINT', created_at: iso(1), isCompaction: false },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(shortGap.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(shortGap.latest.cause, 'prefix_drift');

  const summary = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'CHECKPOINT', created_at: iso(1), summaryTokens: 500 },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(summary.counts, { ...zeroCounts(), compaction_or_truncation: 1 });
  assert.equal(summary.latest.cause, 'compaction_or_truncation');
});

test('non-compaction CHECKPOINT usage does not pollute primary usage chain', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    {
      type: 'CHECKPOINT',
      created_at: iso(5),
      isCompaction: false,
      model: 'model-x',
      modelUsage: { inputTokens: 9000, cacheReadTokens: 0, outputTokens: 0 }
    },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(result.totalBusts, 1);
  assert.equal(result.latest.cause, 'prefix_drift');
});

test('SYSTEM_MESSAGE wrapped in USER_INPUT is recognized as system injection', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    {
      type: 'USER_INPUT',
      created_at: iso(1),
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>updated instructions</SYSTEM_MESSAGE>\n<USER_REQUEST>hello</USER_REQUEST>'
    },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), system_injection: 1 });
  assert.equal(result.latest.cause, 'system_injection');
});

test('tiny context fluctuations below threshold are not reported as busts', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0), input: 50, cacheRead: 50 }),
    step({ at: iso(10), input: 90, cacheRead: 0 })
  ]);
  assert.equal(result.totalBusts, 0);
  assert.equal(result.latest, null);
});
