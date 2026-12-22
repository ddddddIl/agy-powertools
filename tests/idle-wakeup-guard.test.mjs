import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  inspectTrailingStepsForIdleWakeup,
  isHostIdleWakeupNoticeText,
  idleWakeupMinutes,
  matchesIdleWakeupAtEntry,
  recheckTranscriptAfterFlushGap,
  readTranscriptTail,
  emptyHostIdleWakeups
} from '../lib/idle-wakeup-guard.mjs';

const body = '[Notice] The conversation has been idle for 30m with background tasks or subagents still running. You can check their status or stop anything that is stuck or no longer needed.';
const preamble = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
const header = '[Message] timestamp=2026-12-03T20:48:16Z sender=system priority=MESSAGE_PRIORITY_HIGH content=';
const wire = `${preamble}\n\n<SYSTEM_MESSAGE>\n${header}${body}\n</SYSTEM_MESSAGE>`;
const user = { type: 'USER_INPUT', step_index: 0, content: 'render' };
const planner = { type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-2.5-pro', input_tokens: 8000, cache_read_tokens: 0 };
const idle = { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', step_index: 2, content: wire };
const tail = [user, planner, idle];
const done = {
  type: 'SYSTEM_MESSAGE',
  source: 'SYSTEM',
  step_index: 3,
  content: header.replace('sender=system', 'sender=conv/task-1') + 'exited with code 0'
};
const inspect = steps => inspectTrailingStepsForIdleWakeup(steps).matched;

test('recognizes the full host envelope and rejects mixed senders, payloads and gaps', () => {
  assert.equal(inspect(tail), true);
  assert.equal(isHostIdleWakeupNoticeText(body), true);
  assert.equal(isHostIdleWakeupNoticeText(body.replace(/ You can check[\s\S]*$/, '')), true);
  assert.equal(isHostIdleWakeupNoticeText(`${header}${body}`), true);
  assert.equal(isHostIdleWakeupNoticeText(`<SYSTEM_MESSAGE>\n${header}${body}\n</SYSTEM_MESSAGE>`), true);
  assert.equal(isHostIdleWakeupNoticeText(`${preamble}\n\n${body}`), true);
  assert.equal(idleWakeupMinutes(idle), 30);
  assert.equal(idleWakeupMinutes({ ...idle, source: 'USER' }), null);
  assert.equal(idleWakeupMinutes({ ...idle, type: 'USER_INPUT' }), null);

  for (const text of [
    wire.replace('sender=system', 'sender=system-worker'),
    wire.replace('sender=system', 'sender=worker'),
    wire.replace(body, '[Notice] All your subagents and background tasks have been stopped due to server restart.'),
    wire.replace(body, `${body}\n${done.content}`),
    `Quoted: ${wire}`
  ]) {
    assert.equal(isHostIdleWakeupNoticeText(text), false);
  }

  for (const steps of [
    [...tail, done],
    [...tail, user],
    [...tail, { type: 'TOOL_RESULT' }],
    [user, planner, { ...idle, step_index: 4 }],
    [user, planner, { ...idle, source: 'USER' }],
    [user, planner, { ...idle, type: 'USER_INPUT' }],
    [idle],
    [],
    [null, planner]
  ]) {
    assert.equal(inspect(steps), false);
  }

  assert.deepEqual(emptyHostIdleWakeups(), {
    count: 0,
    coldMissCount: 0,
    estimatedInputTokens: 0,
    estimatedCostUsd: 0,
    latestAt: null
  });
});

test('rechecks pending flushes with bounded delays and configurable sleep/options', () => {
  const waits = [];
  let reads = 0;
  const read = () => (++reads === 2 ? tail : tail.slice(0, 2));
  assert.equal(recheckTranscriptAfterFlushGap(tail.slice(0, 2), 3, read, ms => waits.push(ms)).matched, true);
  assert.deepEqual(waits, [40, 80]);

  const customWaits = [];
  let customReads = 0;
  const customRead = () => (++customReads === 2 ? tail : tail.slice(0, 2));
  const custom = recheckTranscriptAfterFlushGap(
    tail.slice(0, 2),
    3,
    customRead,
    ms => customWaits.push(ms),
    { delays: [7, 9] }
  );
  assert.equal(custom.matched, true);
  assert.deepEqual(customWaits, [7, 9]);

  const optionWaits = [];
  let optionReads = 0;
  const optionRead = () => (++optionReads === 2 ? tail : tail.slice(0, 2));
  const optionResult = recheckTranscriptAfterFlushGap(
    tail.slice(0, 2),
    3,
    optionRead,
    { sleep: ms => optionWaits.push(ms), delays: [1, 2] }
  );
  assert.equal(optionResult.matched, true);
  assert.deepEqual(optionWaits, [1, 2]);

  for (const readAgain of [() => tail, () => [], () => [...tail, done]]) {
    assert.equal(recheckTranscriptAfterFlushGap(tail, 4, readAgain, () => {}).matched, false);
  }
  assert.equal(
    recheckTranscriptAfterFlushGap([...tail, user], 10, assert.fail, assert.fail).matched,
    false
  );

  const noRetryWaits = [];
  assert.equal(
    recheckTranscriptAfterFlushGap(
      tail.slice(0, 2),
      3,
      () => assert.fail('read should not run'),
      ms => noRetryWaits.push(ms),
      { delays: [] }
    ).matched,
    false
  );
  assert.deepEqual(noRetryWaits, []);

  assert.equal(
    recheckTranscriptAfterFlushGap(
      tail.slice(0, 2),
      3,
      () => { throw new Error('io'); },
      () => {}
    ).matched,
    false
  );
});

function mailboxFixture(t, conversationId = 'idle-test') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-idle-guard-'));
  const generated = path.join(root, conversationId, '.system_generated');
  const logs = path.join(generated, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const transcriptPath = path.join(logs, 'transcript.jsonl');
  const history = [user, { ...planner, created_at: '2026-12-05T06:09:37Z' }];
  const write = steps => fs.writeFileSync(
    transcriptPath,
    steps.map(step => JSON.stringify(step)).join('\n') + '\n',
    'utf8'
  );
  write(history);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const messages = path.join(generated, 'messages');
  const pending = path.join(messages, 'undelivered');
  fs.mkdirSync(pending, { recursive: true });
  return { root, generated, logs, transcriptPath, messages, pending, history, write, conversationId };
}

test('validates pending undelivered idle messages strictly and fails open', t => {
  const conversationId = 'afeedc54-6ebf-4d1d-a1b1-5ce0c697c47e';
  const fixture = mailboxFixture(t, conversationId);
  const { messages, pending, history, transcriptPath } = fixture;
  const id = '57885309-a824-4573-9fbe-3cff937281de';
  const mail = {
    id,
    recipient: conversationId,
    sender: 'system',
    timestamp: '2026-12-05T06:39:40.754926900Z',
    content: body
  };
  const enqueue = (message = mail) => {
    fs.writeFileSync(path.join(messages, `${message.id}.json`), JSON.stringify(message));
    fs.writeFileSync(path.join(pending, message.id), '');
  };
  const check = (steps = history, count = steps.length, session = conversationId, file = transcriptPath) => {
    const checked = recheckTranscriptAfterFlushGap(steps, count, () => steps, () => {}, { delays: [] });
    return matchesIdleWakeupAtEntry(checked, count, file, session);
  };

  const second = '57885309-a824-4573-9fbe-3cff937281df';
  enqueue();
  assert.equal(check(), true);
  assert.equal(check(history, null), false);
  assert.equal(check(history, 3), false);
  assert.equal(check(history, 2, 'other'), false);
  assert.equal(check([...history, { ...user, step_index: 2 }]), false);

  for (const other of [
    { sender: 'user', content: 'continue' },
    { sender: `${conversationId}/task-3`, content: 'Command exited' },
    { content: 'server restart' },
    { recipient: 'other' },
    { timestamp: history[1].created_at }
  ]) {
    enqueue({ ...mail, id: second, ...other });
    assert.equal(check(), false);
    assert.equal(check([...history, idle]), false);
  }

  enqueue({ ...mail, id: second });
  assert.equal(check(), true);
  for (const invalid of ['{', ' '.repeat(17000), JSON.stringify(mail)]) {
    fs.writeFileSync(path.join(messages, `${second}.json`), invalid);
    assert.equal(check(), false);
  }
  fs.unlinkSync(path.join(messages, `${second}.json`));
  assert.equal(check(history, 2, conversationId, path.join(fixture.logs, 'transcript_full.jsonl')), false);
  fs.unlinkSync(path.join(pending, second));
  fs.writeFileSync(path.join(pending, id), 'unexpected');
  assert.equal(check(), false);

  enqueue();
  for (let i = 0; i < 32; i++) {
    enqueue({ ...mail, id: '11111111-1111-1111-1111-' + String(i).padStart(12, '0') });
  }
  assert.equal(check(), false);
  for (const marker of fs.readdirSync(pending)) fs.unlinkSync(path.join(pending, marker));
  assert.equal(check(), false);
  assert.equal(check([...history, idle]), true);

  fs.writeFileSync(path.join(pending, 'not-a-uuid'), '');
  assert.equal(check([...history, idle]), false);
  fs.unlinkSync(path.join(pending, 'not-a-uuid'));

  fs.rmSync(pending, { recursive: true, force: true });
  fs.writeFileSync(pending, 'unexpected');
  assert.equal(check([...history, idle]), false);
  fs.unlinkSync(pending);

  assert.equal(check([...history, idle]), true);
  fs.rmSync(messages, { recursive: true, force: true });
  assert.equal(check([...history, idle]), true);

  const otherPath = path.join(fixture.root, 'other', '.system_generated', 'logs', 'transcript.jsonl');
  assert.equal(check([...history, idle], 3, conversationId, otherPath), false);
  const flatLogs = path.join(fixture.root, 'logs');
  fs.mkdirSync(flatLogs, { recursive: true });
  const flatPath = path.join(flatLogs, 'transcript.jsonl');
  assert.equal(check([...history, idle], 3, conversationId, flatPath), false);
});

test('rejects unreadable or malformed transcript tails and preserves unknown state', t => {
  const fixture = mailboxFixture(t);
  fixture.write([...tail]);
  assert.equal(inspect(readTranscriptTail(fixture.transcriptPath)), true);

  fs.appendFileSync(fixture.transcriptPath, '{"type":"USER_IN');
  const steps = readTranscriptTail(fixture.transcriptPath);
  assert.equal(steps.at(-1).type, 'INCOMPLETE_TRANSCRIPT_STEP');
  assert.equal(inspect(steps), false);

  fs.writeFileSync(fixture.transcriptPath, [
    JSON.stringify(user),
    JSON.stringify(planner),
    JSON.stringify(idle),
    '{"type":"USER_IN'
  ].join('\n'));
  const malformed = readTranscriptTail(fixture.transcriptPath);
  assert.equal(inspect(malformed), false);
});

test('rejects missing or malformed step indexes and non-idle system traffic after the planner', () => {
  for (const steps of [
    [user, planner, { ...idle, step_index: undefined }],
    [user, planner, { ...idle, step_index: null }],
    [user, planner, { ...idle, step_index: 'abc' }],
    [user, planner, { ...idle, step_index: -1 }],
    [user, { ...planner, step_index: undefined }, idle],
    [user, planner, {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      step_index: 2,
      content: `${header}Server restarted`,
      created_at: '2026-12-05T06:39:40Z'
    }],
    [user, planner, { ...idle, source: 'TOOL' }],
    [user, planner, { ...idle, type: 'PLANNER_RESPONSE' }],
    [user, planner, { ...idle, source: 'SYSTEM', step_index: 2, content: `${wire}\n${done.content}` }]
  ]) {
    assert.equal(inspect(steps), false);
  }
  const checked = recheckTranscriptAfterFlushGap(
    [user, planner, { ...idle, step_index: undefined }],
    3,
    () => [user, planner, { ...idle, step_index: undefined }],
    () => {},
    { delays: [] }
  );
  assert.equal(checked.matched, false);
  assert.equal(matchesIdleWakeupAtEntry(checked, 3, '/tmp/conv/.system_generated/logs/transcript.jsonl', 'conv'), false);
});

test('tail reader expands past small entry windows until the trailing planner response is found', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-idle-tail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = path.join(root, 'transcript.jsonl');
  const lines = [];
  for (let i = 0; i < 400; i++) {
    lines.push(JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: i, input_tokens: 1000, content: 'x'.repeat(400) }));
  }
  lines.push(JSON.stringify({ ...planner, step_index: 400 }));
  lines.push(JSON.stringify({ ...idle, step_index: 401 }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const steps = readTranscriptTail(file, 4096);
  assert.ok(steps.some(step => step.type === 'PLANNER_RESPONSE'));
  assert.equal(inspect(steps), true);
});
