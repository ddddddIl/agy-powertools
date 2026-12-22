import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CACHE_ATTRIBUTION_CAUSES,
  CACHE_ATTRIBUTION_STATUS,
  analyzeCacheAttribution
} from '../lib/cache-attribution.mjs';
import { KEEPALIVE_PROMPT } from '../lib/cache-keepalive.mjs';

const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (sec) => new Date(BASE_MS + sec * 1000).toISOString();
const COUNT_KEYS = [
  'model_switch',
  'compaction_or_truncation',
  'ttl_idle_expiry',
  'multimodal_media',
  'system_injection',
  'prefix_drift'
];
const SYSTEM_PREAMBLE =
  'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
const IDLE_BODY =
  '[Notice] The conversation has been idle for 30m with background tasks or subagents still running. You can check their status or stop anything that is stuck or no longer needed.';
const HOST_HEADER =
  '[Message] timestamp=2026-12-03T20:48:16Z sender=system priority=MESSAGE_PRIORITY_HIGH content=';
const IDLE_WIRE = `${SYSTEM_PREAMBLE}\n\n<SYSTEM_MESSAGE>\n${HOST_HEADER}${IDLE_BODY}\n</SYSTEM_MESSAGE>`;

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

function zeroCounts() {
  return {
    model_switch: 0,
    compaction_or_truncation: 0,
    ttl_idle_expiry: 0,
    multimodal_media: 0,
    system_injection: 0,
    prefix_drift: 0
  };
}

test('exports fixed cause order and handles empty input', () => {
  assert.deepEqual(CACHE_ATTRIBUTION_CAUSES, [
    'model_switch',
    'compaction_or_truncation',
    'ttl_idle_expiry',
    'multimodal_media',
    'system_injection',
    'prefix_drift'
  ]);
  assert.deepEqual(CACHE_ATTRIBUTION_STATUS, {
    OK: 'ok',
    TRANSCRIPT_TOO_LARGE: 'transcript_too_large'
  });
  for (const input of [[], null, undefined, 'bad', {}]) {
    const result = analyzeCacheAttribution(input);
    assert.equal(result.status, 'ok');
    assert.equal(result.ttlSec, 300);
    assert.deepEqual(result.counts, zeroCounts());
    assert.deepEqual(Object.keys(result.counts), COUNT_KEYS);
    assert.equal(result.totalBusts, 0);
    assert.equal(result.latest, null);
    assert.equal('byCauseHint' in result, false);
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

test('model_switch wins over all lower-priority signals and exposes structured params', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0), model: 'model-a' }),
    { type: 'COMPACT', created_at: iso(1) },
    { type: 'SYSTEM_MESSAGE', created_at: iso(2), content: 'new system instruction' },
    { type: 'USER_INPUT', created_at: iso(3), content: [{ type: 'image_url', image_url: { url: 'x' } }] },
    bust({ at: iso(400), model: 'model-b' })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), model_switch: 1 });
  assert.equal(result.totalBusts, 1);
  assert.deepEqual(result.latest, {
    cause: 'model_switch',
    at: iso(400),
    gapSec: 400,
    params: { prevModel: 'model-a', model: 'model-b' }
  });
  assert.equal('detail' in result.latest, false);
});

test('compaction signal wins over ttl, media and system', () => {
  const explicit = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'COMPACT', created_at: iso(1) },
    { type: 'SYSTEM_MESSAGE', created_at: iso(2), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(3), media: [{ type: 'image', mimeType: 'image/png' }] },
    bust({ at: iso(400) })
  ]);
  assert.deepEqual(explicit.counts, { ...zeroCounts(), compaction_or_truncation: 1 });
  assert.equal(explicit.latest.cause, 'compaction_or_truncation');
  assert.deepEqual(explicit.latest.params, { explicitCompaction: true });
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
  assert.deepEqual(slash.latest.params, { explicitCompaction: true });

  const shrink = analyzeCacheAttribution([
    step({ at: iso(0), input: 1000, cacheRead: 9000 }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(2), content: [{ type: 'image_url', image_url: { url: 'x' } }] },
    step({ at: iso(400), input: 4000, cacheRead: 1000 })
  ]);
  assert.deepEqual(shrink.counts, { ...zeroCounts(), compaction_or_truncation: 1 });
  assert.equal(shrink.latest.cause, 'compaction_or_truncation');
  assert.deepEqual(shrink.latest.params, { explicitCompaction: false });
});

test('ttl_idle_expiry uses fixed 300 second default with exact boundary and params', () => {
  const below = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(299) })]);
  assert.equal(below.ttlSec, 300);
  assert.deepEqual(below.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(below.latest.cause, 'prefix_drift');
  assert.equal(below.latest.gapSec, 299);
  assert.deepEqual(below.latest.params, {});

  const atBoundary = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(300) })]);
  assert.equal(atBoundary.ttlSec, 300);
  assert.deepEqual(atBoundary.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });
  assert.deepEqual(atBoundary.latest, {
    cause: 'ttl_idle_expiry',
    at: iso(300),
    gapSec: 300,
    params: { gapSec: 300 }
  });
});

test('ttl_idle_expiry wins over multimodal and system signals at boundary', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(2), content: 'media', media: [{ type: 'image' }] },
    bust({ at: iso(300) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });
  assert.equal(result.latest.cause, 'ttl_idle_expiry');
  assert.deepEqual(result.latest.params, { gapSec: 300 });
});

test('multimodal_media takes priority over system_injection', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'system note' },
    { type: 'USER_INPUT', created_at: iso(2), content: 'media', media: [{ type: 'image' }] },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), multimodal_media: 1 });
  assert.equal(result.latest.cause, 'multimodal_media');
  assert.deepEqual(result.latest.params, {});
  assert.equal(result.totalBusts, 1);
});

test('system_injection is reported for genuine system message steps', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'system note' },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(result.counts, { ...zeroCounts(), system_injection: 1 });
  assert.equal(result.latest.cause, 'system_injection');
  assert.deepEqual(result.latest.params, {});

  for (const extra of [
    { type: 'SYSTEM', content: 'system update' },
    { type: 'GENERIC', role: 'system', content: 'system role update' },
    { type: 'GENERIC', role: 'developer', content: 'developer update' }
  ]) {
    const roleResult = analyzeCacheAttribution([
      step({ at: iso(0) }),
      { created_at: iso(1), ...extra },
      bust({ at: iso(10) })
    ]);
    assert.deepEqual(roleResult.counts, { ...zeroCounts(), system_injection: 1 });
  }
});

test('multimodal_media triggers on media and image content blocks', () => {
  const mediaStep = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'USER_INPUT', created_at: iso(1), content: 'see attached', media: [{ type: 'image', mimeType: 'image/png' }] },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(mediaStep.counts, { ...zeroCounts(), multimodal_media: 1 });
  assert.equal(mediaStep.latest.cause, 'multimodal_media');
  assert.deepEqual(mediaStep.latest.params, {});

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
});

test('prefix_drift is used when no cause matches and ignores keepalive prompts and markers', () => {
  const plain = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(10) })]);
  assert.deepEqual(plain.counts, { ...zeroCounts(), prefix_drift: 1 });
  assert.equal(plain.latest.cause, 'prefix_drift');
  assert.equal(plain.latest.gapSec, 10);
  assert.deepEqual(plain.latest.params, {});

  for (const keepalive of [
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: '[agy-dart TTL Keepalive] ping' },
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: '[agy-dart TTL保活] ping' },
    { type: 'USER_INPUT', created_at: iso(1), content: KEEPALIVE_PROMPT },
    { type: 'USER_INPUT', created_at: iso(1), content: `<USER_REQUEST>${KEEPALIVE_PROMPT}</USER_REQUEST>` },
    {
      type: 'USER_INPUT',
      created_at: iso(1),
      content: KEEPALIVE_PROMPT,
      media: [{ type: 'image', mimeType: 'image/png' }]
    }
  ]) {
    const result = analyzeCacheAttribution([step({ at: iso(0) }), keepalive, bust({ at: iso(10) })]);
    assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
    assert.equal(result.latest.cause, 'prefix_drift');
  }
});

test('USER_INPUT wrapping or mentioning SYSTEM_MESSAGE is not system injection', () => {
  for (const content of [
    `${SYSTEM_PREAMBLE}\n<SYSTEM_MESSAGE>updated instructions</SYSTEM_MESSAGE>\n<USER_REQUEST>hello</USER_REQUEST>`,
    'Please explain what <SYSTEM_MESSAGE> means in this transcript',
    '<SYSTEM_MESSAGE>quoted by the user</SYSTEM_MESSAGE>'
  ]) {
    const result = analyzeCacheAttribution([
      step({ at: iso(0) }),
      { type: 'USER_INPUT', created_at: iso(1), content },
      bust({ at: iso(10) })
    ]);
    assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
    assert.equal(result.latest.cause, 'prefix_drift');
  }
});

test('compaction text only applies to system message steps and checkpoint rules stay intact', () => {
  for (const content of [
    'The conversation was compacted in a previous session.',
    'context has been truncated by the tool output'
  ]) {
    const userResult = analyzeCacheAttribution([
      step({ at: iso(0) }),
      { type: 'USER_INPUT', created_at: iso(1), content },
      bust({ at: iso(10) })
    ]);
    assert.deepEqual(userResult.counts, { ...zeroCounts(), prefix_drift: 1 });
    assert.equal(userResult.latest.cause, 'prefix_drift');
  }

  const systemResult = analyzeCacheAttribution([
    step({ at: iso(0) }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'conversation was compacted' },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(systemResult.counts, { ...zeroCounts(), compaction_or_truncation: 1 });
  assert.equal(systemResult.latest.cause, 'compaction_or_truncation');
  assert.deepEqual(systemResult.latest.params, { explicitCompaction: true });
});

test('tail async notifications do not count as system_injection', () => {
  const notifications = [
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: iso(1),
      content:
        '[agy-powertools external-worker wakeup]\n' +
        JSON.stringify({ v: 1, event: 'external_worker_ready', batchId: 'batch_1', ready: [] }) +
        '\nNext step: Call agent_run({ sessionId }) to check a session status or result.'
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: iso(1),
      content: HOST_HEADER.replace('sender=system', 'sender=conv/task-1') + 'exited with code 0'
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: iso(1),
      content: `${SYSTEM_PREAMBLE}\n\n<SYSTEM_MESSAGE>\n${HOST_HEADER.replace(
        'sender=system',
        'sender=conv/task-2'
      )}Command exited with code 1.\n</SYSTEM_MESSAGE>`
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: iso(1),
      content: 'Task id "task-7" finished with result: ok'
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: iso(1),
      content: IDLE_WIRE
    }
  ];
  for (const notification of notifications) {
    const result = analyzeCacheAttribution([
      step({ at: iso(0) }),
      notification,
      bust({ at: iso(10) })
    ]);
    assert.deepEqual(result.counts, { ...zeroCounts(), prefix_drift: 1 });
    assert.equal(result.latest.cause, 'prefix_drift');
  }

  const mixed = analyzeCacheAttribution([
    step({ at: iso(0) }),
    notifications[0],
    { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: iso(2), content: 'new real system instruction' },
    bust({ at: iso(10) })
  ]);
  assert.deepEqual(mixed.counts, { ...zeroCounts(), system_injection: 1 });
  assert.equal(mixed.latest.cause, 'system_injection');
});

test('prefix_drift is used when no cause matches', () => {
  const result = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(10) })]);
  assert.equal(result.totalBusts, 1);
  assert.equal(result.latest.cause, 'prefix_drift');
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

test('counts accumulate and latest tracks the newest structured event', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0) }),
    bust({ at: iso(400), model: 'model-a' }),
    bust({ at: iso(410), model: 'model-b' }),
    bust({ at: iso(420), model: 'model-b' }),
    bust({ at: iso(920), model: 'model-b' })
  ]);
  assert.deepEqual(result.counts, {
    model_switch: 1,
    compaction_or_truncation: 0,
    ttl_idle_expiry: 2,
    multimodal_media: 0,
    system_injection: 0,
    prefix_drift: 1
  });
  assert.equal(result.totalBusts, 4);
  assert.deepEqual(result.latest, {
    cause: 'ttl_idle_expiry',
    at: iso(920),
    gapSec: 500,
    params: { gapSec: 500 }
  });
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
  assert.deepEqual(result.latest.params, {});
});

test('time fields started_at, startedAt, created_at_ms and message.created_at are supported', () => {
  const cases = [
    {
      name: 'started_at',
      first: { started_at: iso(0) },
      second: { started_at: iso(300) },
      expectedAt: iso(300)
    },
    {
      name: 'startedAt',
      first: { startedAt: iso(0) },
      second: { startedAt: iso(300) },
      expectedAt: iso(300)
    },
    {
      name: 'created_at_ms',
      first: { created_at_ms: BASE_MS },
      second: { created_at_ms: BASE_MS + 300 * 1000 },
      expectedAt: BASE_MS + 300 * 1000
    },
    {
      name: 'message.created_at',
      first: { message: { created_at: iso(0) } },
      second: { message: { created_at: iso(300) } },
      expectedAt: iso(300)
    },
    {
      name: 'message.timestamp',
      first: { message: { timestamp: iso(0) } },
      second: { message: { timestamp: iso(300) } },
      expectedAt: iso(300)
    }
  ];
  for (const item of cases) {
    const result = analyzeCacheAttribution([
      step({ at: null, ...item.first }),
      bust({ at: null, ...item.second })
    ]);
    assert.deepEqual(result.counts, { ...zeroCounts(), ttl_idle_expiry: 1 }, item.name);
    assert.equal(result.latest.cause, 'ttl_idle_expiry', item.name);
    assert.equal(result.latest.gapSec, 300, item.name);
    assert.equal(result.latest.at, item.expectedAt, item.name);
    assert.deepEqual(result.latest.params, { gapSec: 300 }, item.name);
  }

  const withSystem = analyzeCacheAttribution([
    step({ at: null, started_at: iso(0) }),
    { type: 'SYSTEM_MESSAGE', created_at: iso(1), content: 'system note' },
    bust({ at: null, started_at: iso(300) })
  ]);
  assert.deepEqual(withSystem.counts, { ...zeroCounts(), ttl_idle_expiry: 1 });
  assert.equal(withSystem.latest.cause, 'ttl_idle_expiry');
});

test('transcriptOversized returns explicit transcript_too_large status', () => {
  const result = analyzeCacheAttribution([step({ at: iso(0) }), bust({ at: iso(300) })], {
    ttlSec: 600,
    transcriptOversized: true
  });
  assert.equal(result.status, 'transcript_too_large');
  assert.equal(result.status, CACHE_ATTRIBUTION_STATUS.TRANSCRIPT_TOO_LARGE);
  assert.equal(result.ttlSec, 600);
  assert.deepEqual(result.counts, zeroCounts());
  assert.equal(result.totalBusts, 0);
  assert.equal(result.latest, null);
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
  assert.deepEqual(summary.latest.params, { explicitCompaction: true });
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

test('tiny context fluctuations below threshold are not reported as busts', () => {
  const result = analyzeCacheAttribution([
    step({ at: iso(0), input: 50, cacheRead: 50 }),
    step({ at: iso(10), input: 90, cacheRead: 0 })
  ]);
  assert.equal(result.totalBusts, 0);
  assert.equal(result.latest, null);
});
