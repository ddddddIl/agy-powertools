import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handlePreInvocation, handlePreToolUse } from '../scripts/cache-guard-hook.mjs';

function withoutAntigravityEnv(env = {}) {
  return Object.fromEntries(
    Object.entries(env || {}).filter(([key]) => !key.startsWith('ANTIGRAVITY_'))
  );
}

function runPreInvocation(payload, options = {}) {
  const env = withoutAntigravityEnv(options.env);
  return handlePreInvocation(payload, { ...options, env });
}

const body = '[Notice] The conversation has been idle for 30m with background tasks or subagents still running. You can check their status or stop anything that is stuck or no longer needed.';
const preamble = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
const header = '[Message] timestamp=2026-12-03T20:48:16Z sender=system priority=MESSAGE_PRIORITY_HIGH content=';
const wire = `${preamble}\n\n<SYSTEM_MESSAGE>\n${header}${body}\n</SYSTEM_MESSAGE>`;
const user = { type: 'USER_INPUT', step_index: 0, content: 'render' };
const planner = { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 8000, cache_read_tokens: 0 };
const idle = { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', step_index: 2, content: wire, created_at: '2026-12-05T06:39:40Z' };
const done = { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', step_index: 3, content: `${header.replace('sender=system', 'sender=conv/task-1')}exited with code 0` };

function makeFixture(t, conversationId = 'conv-guard') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-guard-'));
  const generated = path.join(root, conversationId, '.system_generated');
  const logs = path.join(generated, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const transcriptPath = path.join(logs, 'transcript.jsonl');
  const write = steps => fs.writeFileSync(
    transcriptPath,
    steps.map(step => JSON.stringify(step)).join('\n') + '\n',
    'utf8'
  );
  write([user, planner, idle]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { root, conversationId, generated, logs, transcriptPath, write };
}

function basePayload(fixture, extra = {}) {
  return {
    conversationId: fixture.conversationId,
    transcriptPath: fixture.transcriptPath,
    invocationNum: 0,
    initialNumSteps: 3,
    lastUserInput: 'render',
    ...extra
  };
}

function recordSpy() {
  const blockedCalls = [];
  const detectedCalls = [];
  return {
    blockedCalls,
    detectedCalls,
    module: {
      defaultSessionStatePath: () => 'state.json',
      recordIdleWakeupBlocked: (statePath, conversationId, info) => {
        blockedCalls.push({ statePath, conversationId, info });
      },
      recordIdleWakeupDetected: (statePath, conversationId, info) => {
        detectedCalls.push({ statePath, conversationId, info });
      }
    }
  };
}

test('PreInvocation blocks pure idle wakeups and records estimated saved tokens', async t => {
  const fixture = makeFixture(t);
  const spy = recordSpy();
  const output = await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'block' },
    cacheSessionState: spy.module,
    ts: 123456789
  });
  assert.deepEqual(output, { terminationBehavior: 'terminate' });
  assert.deepEqual(spy.blockedCalls, [{
    statePath: 'state.json',
    conversationId: fixture.conversationId,
    info: { savedTokens: 8000, ts: 123456789 }
  }]);
  assert.deepEqual(spy.detectedCalls, []);
});

test('PreInvocation record mode records detection without terminating or notifying', async t => {
  const fixture = makeFixture(t);
  const spy = recordSpy();
  const notified = [];
  const output = await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'record', idleWakeupNotify: true },
    cacheSessionState: spy.module,
    ts: 5,
    notify: payload => notified.push(payload)
  });
  assert.deepEqual(output, {});
  assert.equal(spy.blockedCalls.length, 0);
  assert.deepEqual(spy.detectedCalls, [{
    statePath: 'state.json',
    conversationId: fixture.conversationId,
    info: { ts: 5 }
  }]);
  assert.deepEqual(notified, []);
});

test('PreInvocation off mode returns early and leaves state untouched', async t => {
  const fixture = makeFixture(t);
  const spy = recordSpy();
  const output = await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'off' },
    cacheSessionState: spy.module
  });
  assert.deepEqual(output, {});
  assert.equal(spy.detectedCalls.length, 0);
  assert.equal(spy.blockedCalls.length, 0);
});

test('PreInvocation block mode sends an optional desktop notification', async t => {
  const fixture = makeFixture(t);
  const notified = [];
  const spy = recordSpy();
  const output = await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'block', idleWakeupNotify: true },
    cacheSessionState: spy.module,
    notifyStatePath: path.join(fixture.root, 'notify.json'),
    notify: payload => notified.push(payload)
  });
  assert.deepEqual(output, { terminationBehavior: 'terminate' });
  assert.equal(notified.length, 1);
  assert.equal(notified[0].conversationId, fixture.conversationId);
  assert.equal(typeof notified[0].title, 'string');
  assert.equal(typeof notified[0].body, 'string');

  const silent = [];
  await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'block', idleWakeupNotify: false },
    cacheSessionState: recordSpy().module,
    notifyStatePath: path.join(fixture.root, 'notify.json'),
    notify: payload => silent.push(payload)
  });
  assert.deepEqual(silent, []);
});

test('PreInvocation reads settings from the plugin data directory', async t => {
  const fixture = makeFixture(t);
  const dataDir = path.join(fixture.root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ idleWakeupGuard: 'record' }), 'utf8');
  const spy = recordSpy();
  const output = await runPreInvocation(basePayload(fixture), {
    env: { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir },
    cacheSessionState: spy.module,
    ts: 42
  });
  assert.deepEqual(output, {});
  assert.deepEqual(spy.detectedCalls, [{
    statePath: 'state.json',
    conversationId: fixture.conversationId,
    info: { ts: 42 }
  }]);
  assert.equal(spy.blockedCalls.length, 0);
});

test('PreInvocation skips subagent, non-entry, mixed traffic, new user input and unknown states', async t => {
  const fixture = makeFixture(t);
  const spy = recordSpy();
  const opts = { settings: { idleWakeupGuard: 'block' }, cacheSessionState: spy.module };
  for (const payload of [
    basePayload(fixture, { invocationNum: 1 }),
    basePayload(fixture, { invocationNum: undefined }),
    basePayload(fixture, { isSubagent: true }),
    basePayload(fixture, { parentConversationId: 'parent-conversation' }),
    basePayload(fixture, { parentCascadeId: 'parent-cascade' }),
    basePayload(fixture, { rootCascadeId: 'root-cascade' }),
    basePayload(fixture, { common: { parentCascadeId: 'parent-cascade' } }),
    basePayload(fixture, { common: { rootCascadeId: 'root-cascade' } }),
    basePayload(fixture, { common: { isSubagent: true } }),
    basePayload(fixture, { common: { is_subagent: true } }),
    basePayload(fixture, { common: { nesting_depth: '2' } }),
    basePayload(fixture, { base_trajectory_identifier: 'base-trajectory' }),
    basePayload(fixture, { trajectoryType: '22' }),
    basePayload(fixture, { nestingDepth: 1 }),
    basePayload(fixture, { baseTrajectoryIdentifier: 'base-trajectory' }),
    basePayload(fixture, { trajectoryType: 22 }),
    basePayload(fixture, { initialNumSteps: undefined }),
    basePayload(fixture, { initialNumSteps: -1 }),
    basePayload(fixture, { initialNumSteps: 'abc' }),
    basePayload(fixture, { lastUserInput: 'new command' }),
    basePayload(fixture, { lastUserInput: 123 }),
    basePayload(fixture, { transcriptPath: path.join(fixture.root, 'missing.jsonl') }),
    basePayload(fixture, { conversationId: undefined })
  ]) {
    assert.deepEqual(await runPreInvocation(payload, opts), {});
  }
  assert.equal(spy.blockedCalls.length, 0);
  assert.equal(spy.detectedCalls.length, 0);

  fixture.write([user, planner, idle, done]);
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  fixture.write([user, planner, idle, user]);
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  fixture.write([user, planner, idle]);
  fs.appendFileSync(fixture.transcriptPath, '{"type":"USER_IN');
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  assert.equal(spy.blockedCalls.length, 0);
  assert.equal(spy.detectedCalls.length, 0);
});

test('PreInvocation fails open when pending mailbox has non-idle or unreadable entries', async t => {
  const fixture = makeFixture(t);
  const spy = recordSpy();
  const opts = { settings: { idleWakeupGuard: 'block' }, cacheSessionState: spy.module };
  const messages = path.join(fixture.generated, 'messages');
  const pending = path.join(messages, 'undelivered');
  fs.mkdirSync(pending, { recursive: true });
  const id = '57885309-a824-4573-9fbe-3cff937281de';
  fs.writeFileSync(path.join(messages, `${id}.json`), JSON.stringify({
    id,
    recipient: fixture.conversationId,
    sender: 'user',
    timestamp: '2026-12-05T07:00:00Z',
    content: 'continue'
  }));
  fs.writeFileSync(path.join(pending, id), '');
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  assert.equal(spy.blockedCalls.length, 0);
  assert.equal(spy.detectedCalls.length, 0);

  fs.rmSync(pending, { recursive: true, force: true });
  fs.writeFileSync(pending, 'unexpected');
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  assert.equal(spy.blockedCalls.length, 0);
  assert.equal(spy.detectedCalls.length, 0);
});

test('PreInvocation re-reads the transcript across a flush gap with injectable delays', async t => {
  const fixture = makeFixture(t);
  fixture.write([user, planner]);
  const waits = [];
  const spy = recordSpy();
  const output = await runPreInvocation(basePayload(fixture, { initialNumSteps: 3 }), {
    settings: { idleWakeupGuard: 'block' },
    cacheSessionState: spy.module,
    delays: [40, 80],
    ts: 9,
    sleep: ms => {
      waits.push(ms);
      if (waits.length === 1) fixture.write([user, planner, idle]);
    }
  });
  assert.deepEqual(output, { terminationBehavior: 'terminate' });
  assert.deepEqual(waits, [40]);
  assert.deepEqual(spy.blockedCalls[0].info, { savedTokens: 8000, ts: 9 });
  assert.equal(spy.detectedCalls.length, 0);
});

test('PreInvocation respects env guard mode when settings omit it', async t => {
  const fixture = makeFixture(t);
  const dataDir = path.join(fixture.root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({}), 'utf8');

  const offSpy = recordSpy();
  const off = await runPreInvocation(basePayload(fixture), {
    env: { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir, AGY_POWERTOOLS_IDLE_WAKEUP_GUARD: 'off' },
    cacheSessionState: offSpy.module
  });
  assert.deepEqual(off, {});
  assert.equal(offSpy.blockedCalls.length, 0);
  assert.equal(offSpy.detectedCalls.length, 0);

  const record = recordSpy();
  const recorded = await runPreInvocation(basePayload(fixture), {
    env: { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir, AGY_POWERTOOLS_IDLE_WAKEUP_GUARD: 'record' },
    cacheSessionState: record.module,
    ts: 77
  });
  assert.deepEqual(recorded, {});
  assert.equal(record.blockedCalls.length, 0);
  assert.deepEqual(record.detectedCalls, [{
    statePath: 'state.json',
    conversationId: fixture.conversationId,
    info: { ts: 77 }
  }]);
});

test('PreInvocation validates raw settings file values and falls back to defaults', async t => {
  const fixture = makeFixture(t);
  const dataDir = path.join(fixture.root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const settingsPath = path.join(dataDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ idleWakeupGuard: 'bogus' }), 'utf8');
  const spy = recordSpy();
  const output = await runPreInvocation(basePayload(fixture), {
    env: { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir, AGY_POWERTOOLS_IDLE_WAKEUP_GUARD: 'off' },
    cacheSessionState: spy.module
  });
  assert.deepEqual(output, { terminationBehavior: 'terminate' });
  assert.equal(spy.blockedCalls.length, 1);
  assert.equal(spy.detectedCalls.length, 0);

  fs.writeFileSync(settingsPath, JSON.stringify({ daemonAutoPromoteMinTimeoutSec: 999999 }), 'utf8');
  const promoted = handlePreToolUse({
    toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: 1800 } }
  }, { env: { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir } });
  assert.deepEqual(promoted, { decision: 'allow', overwrite: { IsDaemon: true } });
});

test('PreInvocation persists idle block stats with the real cache-session-state module', async t => {
  const fixture = makeFixture(t);
  const statePath = path.join(fixture.root, 'cache-session-state.json');
  const output = await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'block' },
    sessionStatePath: statePath,
    ts: 100
  });
  assert.deepEqual(output, { terminationBehavior: 'terminate' });
  const store = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const state = store.sessions[fixture.conversationId];
  assert.equal(state.idleBlockedCount, 1);
  assert.equal(state.idleSavedTokens, 8000);

  const recordStatePath = path.join(fixture.root, 'record-session-state.json');
  const recorded = await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'record' },
    sessionStatePath: recordStatePath,
    ts: 101
  });
  assert.deepEqual(recorded, {});
  const recordStore = fs.existsSync(recordStatePath)
    ? JSON.parse(fs.readFileSync(recordStatePath, 'utf8'))
    : { sessions: {} };
  const recordState = recordStore.sessions?.[fixture.conversationId] ?? {};
  assert.equal(recordState.idleBlockedCount ?? 0, 0);
  assert.equal(recordState.idleSavedTokens ?? 0, 0);
  if (Object.hasOwn(recordState, 'idleDetectedCount')) assert.equal(recordState.idleDetectedCount, 1);
});

test('PreInvocation degrades safely on exceptions and record failures', async t => {
  const fixture = makeFixture(t);
  assert.deepEqual(await runPreInvocation('invalid JSON'), {});
  assert.deepEqual(await runPreInvocation(null), {});

  const badSettings = {};
  Object.defineProperty(badSettings, 'idleWakeupGuard', {
    get() { throw new Error('boom'); }
  });
  assert.deepEqual(await runPreInvocation(basePayload(fixture), { settings: badSettings }), {});

  const failingRecord = {
    defaultSessionStatePath: () => 'state.json',
    recordIdleWakeupBlocked: () => { throw new Error('disk full'); }
  };
  const output = await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'block' },
    cacheSessionState: failingRecord
  });
  assert.deepEqual(output, { terminationBehavior: 'terminate' });

  const failingDetect = {
    defaultSessionStatePath: () => 'state.json',
    recordIdleWakeupDetected: () => { throw new Error('disk full'); }
  };
  assert.deepEqual(await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'record' },
    cacheSessionState: failingDetect
  }), {});

  let blockedCalled = 0;
  assert.deepEqual(await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'record' },
    cacheSessionState: { recordIdleWakeupBlocked: () => { blockedCalled++; } }
  }), {});
  assert.equal(blockedCalled, 0);
});

test('PreToolUse promotes long run_command timeout to daemon with threshold boundary', () => {
  const run = (args, extra = {}, options = {}) => handlePreToolUse(
    { toolCall: { name: 'run_command', args } },
    options
  );
  const defaults = { settings: {} };
  assert.deepEqual(run({ NotificationTimeoutSeconds: 1800 }, {}, defaults), {
    decision: 'allow',
    overwrite: { IsDaemon: true }
  });
  assert.deepEqual(run({ NotificationTimeoutSeconds: 1799 }, {}, defaults), { decision: 'allow' });
  assert.deepEqual(run({ notificationTimeoutSeconds: 1800 }, {}, defaults), {
    decision: 'allow',
    overwrite: { IsDaemon: true }
  });
  assert.deepEqual(run({ NotificationTimeoutSeconds: 1800.5 }, {}, defaults), {
    decision: 'allow',
    overwrite: { IsDaemon: true }
  });
  assert.deepEqual(run({ NotificationTimeoutSeconds: '1800' }, {}, defaults), { decision: 'allow' });
  assert.deepEqual(run({ NotificationTimeoutSeconds: Number.NaN }, {}, defaults), { decision: 'allow' });
  assert.deepEqual(run({ NotificationTimeoutSeconds: null }, {}, defaults), { decision: 'allow' });
  assert.deepEqual(run({ NotificationTimeoutSeconds: true }, {}, defaults), { decision: 'allow' });
  assert.deepEqual(run({}, {}, defaults), { decision: 'allow' });
  for (const key of ['IsDaemon', 'isDaemon', 'run_in_background', 'runInBackground']) {
    assert.deepEqual(run({ NotificationTimeoutSeconds: 1800, [key]: false }, {}, defaults), { decision: 'allow' });
    assert.deepEqual(run({ NotificationTimeoutSeconds: 1800, [key]: true }, {}, defaults), { decision: 'allow' });
  }
  assert.deepEqual(run({ NotificationTimeoutSeconds: 1800 }, {}, {
    settings: { daemonAutoPromote: false }
  }), { decision: 'allow' });
  assert.deepEqual(run({ NotificationTimeoutSeconds: 1800 }, {}, {
    settings: { daemonAutoPromoteMinTimeoutSec: 0 }
  }), { decision: 'allow', overwrite: { IsDaemon: true } });
  assert.deepEqual(run({ NotificationTimeoutSeconds: 1799 }, {}, {
    settings: { daemonAutoPromoteMinTimeoutSec: 0 }
  }), { decision: 'allow' });
  assert.deepEqual(run({ NotificationTimeoutSeconds: 1800 }, {}, {
    settings: { daemonAutoPromoteMinTimeoutSec: -1 }
  }), { decision: 'allow', overwrite: { IsDaemon: true } });
  assert.deepEqual(run({ NotificationTimeoutSeconds: 2000 }, {}, {
    settings: { daemonAutoPromote: true, daemonAutoPromoteMinTimeoutSec: 2000 }
  }), { decision: 'allow', overwrite: { IsDaemon: true } });
});

test('PreToolUse normalizes daemon timeout threshold bounds and legacy zero values', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-guard-threshold-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const settingsPath = path.join(dataDir, 'settings.json');
  const env = { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir };
  const run = (timeout, options = { env }) => handlePreToolUse(
    { toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: timeout } } },
    options
  );
  const promoted = { decision: 'allow', overwrite: { IsDaemon: true } };
  const allowed = { decision: 'allow' };

  const setFile = value => fs.writeFileSync(settingsPath, JSON.stringify({ daemonAutoPromoteMinTimeoutSec: value }), 'utf8');
  for (const invalid of [0, -1, 86401, 1800.5, 'abc', null]) {
    setFile(invalid);
    assert.deepEqual(run(1800), promoted, `file value ${String(invalid)}`);
    assert.deepEqual(run(1799), allowed, `file value ${String(invalid)}`);
  }
  setFile(1);
  assert.deepEqual(run(1), promoted);
  assert.deepEqual(run(0), allowed);
  setFile(86400);
  assert.deepEqual(run(86400), promoted);
  assert.deepEqual(run(86399), allowed);

  const direct = settings => ({ settings });
  assert.deepEqual(run(1, direct({ daemonAutoPromoteMinTimeoutSec: 1 })), promoted);
  assert.deepEqual(run(86400, direct({ daemonAutoPromoteMinTimeoutSec: 86400 })), promoted);
  assert.deepEqual(run(86399, direct({ daemonAutoPromoteMinTimeoutSec: 86400 })), allowed);
  for (const invalid of [0, -1, 86401, 1.5, Number.NaN, Infinity, undefined]) {
    assert.deepEqual(run(1800, direct({ daemonAutoPromoteMinTimeoutSec: invalid })), promoted);
    assert.deepEqual(run(1799, direct({ daemonAutoPromoteMinTimeoutSec: invalid })), allowed);
  }
  assert.deepEqual(run(1800, { settings: { daemonAutoPromote: false, daemonAutoPromoteMinTimeoutSec: 1 } }), allowed);
});

test('PreToolUse accepts flat, JSON-string and MCP-wrapped run_command payloads and ignores other tools', () => {
  const defaults = { settings: {} };
  const expected = { decision: 'allow', overwrite: { IsDaemon: true } };
  assert.deepEqual(handlePreToolUse({
    tool_name: 'run_command',
    tool_input: { NotificationTimeoutSeconds: 1800 }
  }, defaults), expected);
  assert.deepEqual(handlePreToolUse({
    tool_name: 'run_command',
    tool_input: JSON.stringify({ NotificationTimeoutSeconds: 1800 })
  }, defaults), expected);
  assert.deepEqual(handlePreToolUse({
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ToolName: 'run_command',
        Arguments: JSON.stringify({ NotificationTimeoutSeconds: 1800 })
      }
    }
  }, defaults), expected);
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'read_file', args: { NotificationTimeoutSeconds: 1800 } }
  }, defaults), { decision: 'allow' });
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command_backup', args: { NotificationTimeoutSeconds: 1800 } }
  }, defaults), { decision: 'allow' });
});

test('PreToolUse reads threshold settings from the plugin data directory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-guard-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
    daemonAutoPromote: true,
    daemonAutoPromoteMinTimeoutSec: 2000
  }), 'utf8');
  const options = { env: { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir } };
  const payload = timeout => ({ toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: timeout } } });
  assert.deepEqual(handlePreToolUse(payload(1800), options), { decision: 'allow' });
  assert.deepEqual(handlePreToolUse(payload(2000), options), {
    decision: 'allow',
    overwrite: { IsDaemon: true }
  });

  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ daemonAutoPromote: false }), 'utf8');
  assert.deepEqual(handlePreToolUse(payload(2000), options), { decision: 'allow' });
});

test('PreToolUse degrades safely on exceptions', () => {
  assert.deepEqual(handlePreToolUse('invalid JSON'), { decision: 'allow' });
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command', args: '{' }
  }), { decision: 'allow' });
  const badSettings = {};
  Object.defineProperty(badSettings, 'daemonAutoPromote', {
    get() { throw new Error('boom'); }
  });
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: 1800 } }
  }, { settings: badSettings }), { decision: 'allow' });
});

test('PreInvocation and PreToolUse respect the master enabled switch', async t => {
  const fixture = makeFixture(t);
  const dataDir = path.join(fixture.root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const settingsPath = path.join(dataDir, 'settings.json');
  const notifyPath = path.join(fixture.root, 'notify.json');
  const blockSettings = {
    idleWakeupGuard: 'block',
    idleWakeupNotify: true,
    daemonAutoPromote: true,
    daemonAutoPromoteMinTimeoutSec: 1800
  };
  fs.writeFileSync(settingsPath, JSON.stringify({ ...blockSettings, enabled: false }), 'utf8');
  const spy = recordSpy();
  const notified = [];
  const options = {
    env: { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir },
    cacheSessionState: spy.module,
    notifyStatePath: notifyPath,
    notify: payload => notified.push(payload)
  };
  assert.deepEqual(await runPreInvocation(basePayload(fixture), options), {});
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: 1800 } }
  }, options), { decision: 'allow' });
  assert.equal(spy.blockedCalls.length, 0);
  assert.equal(spy.detectedCalls.length, 0);
  assert.deepEqual(notified, []);
  assert.equal(fs.existsSync(notifyPath), false);

  const directSpy = recordSpy();
  const directNotified = [];
  const directOptions = {
    settings: { ...blockSettings, enabled: false },
    cacheSessionState: directSpy.module,
    notifyStatePath: path.join(fixture.root, 'notify-direct.json'),
    notify: payload => directNotified.push(payload)
  };
  assert.deepEqual(await runPreInvocation(basePayload(fixture), directOptions), {});
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: 1800 } }
  }, directOptions), { decision: 'allow' });
  assert.equal(directSpy.blockedCalls.length, 0);
  assert.equal(directSpy.detectedCalls.length, 0);
  assert.deepEqual(directNotified, []);

  const topLevelSpy = recordSpy();
  const topLevelNotified = [];
  const topLevelOptions = {
    ...blockSettings,
    enabled: false,
    cacheSessionState: topLevelSpy.module,
    notifyStatePath: path.join(fixture.root, 'notify-toplevel.json'),
    notify: payload => topLevelNotified.push(payload)
  };
  assert.deepEqual(await runPreInvocation(basePayload(fixture), topLevelOptions), {});
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: 1800 } }
  }, topLevelOptions), { decision: 'allow' });
  assert.equal(topLevelSpy.blockedCalls.length, 0);
  assert.equal(topLevelSpy.detectedCalls.length, 0);
  assert.deepEqual(topLevelNotified, []);

  fs.writeFileSync(settingsPath, JSON.stringify({}), 'utf8');
  const envSpy = recordSpy();
  const envOptions = {
    env: {
      AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir,
      AGY_POWERTOOLS_ENABLED: 'false',
      AGY_POWERTOOLS_IDLE_WAKEUP_GUARD: 'block',
      AGY_POWERTOOLS_IDLE_WAKEUP_NOTIFY: 'true'
    },
    cacheSessionState: envSpy.module,
    notifyStatePath: path.join(fixture.root, 'notify-env.json'),
    notify: () => { throw new Error('should not notify'); }
  };
  assert.deepEqual(await runPreInvocation(basePayload(fixture), envOptions), {});
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: 1800 } }
  }, envOptions), { decision: 'allow' });
  assert.equal(envSpy.blockedCalls.length, 0);
  assert.equal(envSpy.detectedCalls.length, 0);
  assert.equal(fs.existsSync(path.join(fixture.root, 'notify-env.json')), false);

  fs.writeFileSync(settingsPath, JSON.stringify({
    enabled: true,
    idleWakeupGuard: 'record',
    daemonAutoPromote: true,
    daemonAutoPromoteMinTimeoutSec: 1800
  }), 'utf8');
  const enabledSpy = recordSpy();
  assert.deepEqual(await runPreInvocation(basePayload(fixture), {
    ...options,
    cacheSessionState: enabledSpy.module,
    ts: 3
  }), {});
  assert.equal(enabledSpy.detectedCalls.length, 1);
  assert.equal(enabledSpy.blockedCalls.length, 0);
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command', args: { NotificationTimeoutSeconds: 1800 } }
  }, options), { decision: 'allow', overwrite: { IsDaemon: true } });
});

test('PreInvocation localizes desktop notification payloads for every supported language', async t => {
  const fixture = makeFixture(t);
  const languages = ['zh-CN', 'zh-TW', 'en', 'fr', 'ja', 'ko', 'de', 'es', 'ru', 'vi', 'pt-BR', 'tr', 'th'];
  const bodies = new Set();
  for (const language of languages) {
    const notified = [];
    const output = await runPreInvocation(basePayload(fixture), {
      settings: { idleWakeupGuard: 'block', idleWakeupNotify: true, language },
      cacheSessionState: recordSpy().module,
      notifyStatePath: path.join(fixture.root, `notify-${language}.json`),
      notify: payload => notified.push(payload)
    });
    assert.deepEqual(output, { terminationBehavior: 'terminate' });
    assert.equal(notified.length, 1);
    assert.deepEqual(Object.keys(notified[0]).sort(), ['body', 'conversationId', 'title']);
    assert.equal(notified[0].conversationId, fixture.conversationId);
    assert.equal(typeof notified[0].title, 'string');
    assert.equal(typeof notified[0].body, 'string');
    assert.ok(notified[0].body.trim().length > 0);
    if (language === 'zh-CN') assert.equal(notified[0].body, '已拦截后台空闲唤醒');
    else if (language === 'en') assert.equal(notified[0].body, 'Blocked an idle background wake-up');
    else assert.notEqual(notified[0].body, '已拦截后台空闲唤醒', language);
    bodies.add(notified[0].body);
  }
  assert.equal(bodies.size, languages.length);
});

test('PreInvocation deduplicates repeated notifications per conversation and tolerates state write failures', async t => {
  const fixture = makeFixture(t);
  const notifyPath = path.join(fixture.root, 'notify-cooldown.json');
  const secondFixture = makeFixture(t, 'conv-guard-second');
  const notifyAt = async (fixtureData, now, extra = {}) => {
    const notified = [];
    const output = await runPreInvocation(basePayload(fixtureData), {
      settings: { idleWakeupGuard: 'block', idleWakeupNotify: true, language: 'en' },
      cacheSessionState: recordSpy().module,
      notifyStatePath: notifyPath,
      now,
      ...extra,
      notify: payload => notified.push(payload)
    });
    return { output, notified };
  };

  const first = await notifyAt(fixture, 100000);
  assert.deepEqual(first.output, { terminationBehavior: 'terminate' });
  assert.equal(first.notified.length, 1);
  const stored = JSON.parse(fs.readFileSync(notifyPath, 'utf8'));
  assert.equal(stored.conversations[fixture.conversationId], 100000);

  assert.equal((await notifyAt(fixture, 130000)).notified.length, 0);
  assert.equal((await notifyAt(secondFixture, 130000)).notified.length, 1);
  assert.equal((await notifyAt(fixture, 159999)).notified.length, 0);
  assert.equal((await notifyAt(fixture, 160000)).notified.length, 1);

  const blocker = path.join(fixture.root, 'blocker');
  fs.writeFileSync(blocker, 'not a directory', 'utf8');
  const failedWrite = await notifyAt(fixture, 500000, {
    notifyStatePath: path.join(blocker, 'notify.json')
  });
  assert.deepEqual(failedWrite.output, { terminationBehavior: 'terminate' });
  assert.equal(failedWrite.notified.length, 1);
});

test('PreInvocation fails open on unknown tail indexes and non-idle system traffic', async t => {
  const fixture = makeFixture(t);
  const spy = recordSpy();
  const opts = { settings: { idleWakeupGuard: 'block' }, cacheSessionState: spy.module };
  for (const steps of [
    [user, planner, { ...idle, step_index: undefined }],
    [user, { ...planner, step_index: undefined }, idle],
    [user, planner, { ...idle, step_index: 'abc' }],
    [user, planner, {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      step_index: 2,
      content: `${header}Server restarted`,
      created_at: '2026-12-05T06:39:40Z'
    }],
    [user, planner, { ...idle, source: 'TOOL' }],
    [user, planner, { ...idle, type: 'PLANNER_RESPONSE' }]
  ]) {
    fixture.write(steps);
    assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  }
  fixture.write([user, planner, idle]);
  assert.deepEqual(await runPreInvocation(basePayload(fixture, { transcriptPath: fixture.logs }), opts), {});
  assert.equal(spy.blockedCalls.length, 0);
  assert.equal(spy.detectedCalls.length, 0);
});

test('PreToolUse handles namespaced and nested MCP run_command wrappers', () => {
  const defaults = { settings: {} };
  const expected = { decision: 'allow', overwrite: { IsDaemon: true } };
  for (const name of [
    'run_command', 'agy/run_command', 'default:run_command', 'mcp.run_command',
    'tool__run_command', 'tool run_command', 'tool-run_command'
  ]) {
    assert.deepEqual(handlePreToolUse({
      toolCall: { name, args: { NotificationTimeoutSeconds: 1800 } }
    }, defaults), expected, name);
  }
  assert.deepEqual(handlePreToolUse({
    toolName: 'agy/run_command',
    toolInput: JSON.stringify({ NotificationTimeoutSeconds: 1800 })
  }, defaults), expected);
  for (const mcpName of ['call_mcp_tool', 'mcp_tool', 'tool/call_mcp_tool', 'host:mcp_tool']) {
    assert.deepEqual(handlePreToolUse({
      toolCall: {
        name: mcpName,
        args: { ToolName: 'agy/run_command', Arguments: { NotificationTimeoutSeconds: 1800 } }
      }
    }, defaults), expected, mcpName);
  }
  assert.deepEqual(handlePreToolUse({
    tool_name: 'call_mcp_tool',
    tool_input: JSON.stringify({
      tool_name: 'run_command',
      arguments: JSON.stringify({ NotificationTimeoutSeconds: 1800 })
    })
  }, defaults), expected);
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'ns/call_mcp_tool', args: { ToolName: 'read_file', Arguments: '{}' } }
  }, defaults), { decision: 'allow' });
  assert.deepEqual(handlePreToolUse({
    toolCall: { name: 'run_command_backup', args: { NotificationTimeoutSeconds: 1800 } }
  }), { decision: 'allow' });
});

function runHookWithOpenStdin(t, event) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-guard-stdin-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const script = fileURLToPath(new URL('../scripts/cache-guard-hook.mjs', import.meta.url));
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, event], {
      env: {
        ...withoutAntigravityEnv(process.env),
        AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir,
        HOME: dataDir,
        USERPROFILE: dataDir
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    t.after(() => { try { child.kill(); } catch {} });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`hook did not exit in time: ${event}`));
    }, 3000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, elapsed: Date.now() - started });
    });
  });
}

test('cache-guard-hook exits promptly when stdin stays open with fail-open output', async t => {
  const preInvocation = await runHookWithOpenStdin(t, 'PreInvocation');
  assert.equal(preInvocation.code, 0, preInvocation.stderr);
  assert.ok(preInvocation.elapsed < 3000, `PreInvocation took ${preInvocation.elapsed}ms`);
  assert.deepEqual(JSON.parse(preInvocation.stdout), {});

  const preToolUse = await runHookWithOpenStdin(t, 'PreToolUse');
  assert.equal(preToolUse.code, 0, preToolUse.stderr);
  assert.ok(preToolUse.elapsed < 3000, `PreToolUse took ${preToolUse.elapsed}ms`);
  assert.deepEqual(JSON.parse(preToolUse.stdout), { decision: 'allow' });
});

test('cache-guard-hook CLI reads stdin and argv event type end to end', t => {
  const fixture = makeFixture(t);
  const dataDir = path.join(fixture.root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const settingsPath = path.join(dataDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({
    idleWakeupGuard: 'block',
    idleWakeupNotify: false,
    daemonAutoPromote: true,
    daemonAutoPromoteMinTimeoutSec: 1800
  }), 'utf8');
  const script = fileURLToPath(new URL('../scripts/cache-guard-hook.mjs', import.meta.url));
  const run = (event, input) => spawnSync(process.execPath, [script, event], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: {
      ...withoutAntigravityEnv(process.env),
      AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir,
      HOME: fixture.root,
      USERPROFILE: fixture.root
    },
    windowsHide: true,
    timeout: 10000
  });

  const blocked = run('PreInvocation', basePayload(fixture));
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(blocked.stdout, '{"terminationBehavior":"terminate"}\n');

  fs.writeFileSync(settingsPath, JSON.stringify({ idleWakeupGuard: 'record' }), 'utf8');
  const recorded = run('PreInvocation', basePayload(fixture));
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(recorded.stdout, '{}\n');

  fs.writeFileSync(settingsPath, JSON.stringify({ idleWakeupGuard: 'off' }), 'utf8');
  const off = run('PreInvocation', basePayload(fixture));
  assert.equal(off.stdout, '{}\n');

  const invalid = run('PreInvocation', 'invalid JSON');
  assert.equal(invalid.stdout, '{}\n');

  fs.writeFileSync(settingsPath, JSON.stringify({}), 'utf8');
  const promote = run('PreToolUse', {
    toolCall: { name: 'run_command', args: { CommandLine: 'echo done', NotificationTimeoutSeconds: 1800 } }
  });
  assert.equal(promote.status, 0, promote.stderr);
  assert.deepEqual(JSON.parse(promote.stdout), { decision: 'allow', overwrite: { IsDaemon: true } });

  const skip = run('PreToolUse', {
    tool_call: { name: 'run_command', args: { NotificationTimeoutSeconds: 1799 } }
  });
  assert.deepEqual(JSON.parse(skip.stdout), { decision: 'allow' });

  const invalidTool = run('PreToolUse', 'invalid JSON');
  assert.deepEqual(JSON.parse(invalidTool.stdout), { decision: 'allow' });
});

test('hooks.json registers cache-guard while preserving existing hook groups', () => {
  const config = JSON.parse(fs.readFileSync(new URL('../hooks.json', import.meta.url), 'utf8'));
  assert.equal(config['agy-powertools-telemetry']?.enabled, false);
  const wake = config['agy-powertools/external-wakeup'];
  assert.equal(wake?.enabled, true);
  assert.equal(wake.PreToolUse[0].hooks[0].command, 'node ./scripts/external-worker-hook.mjs');
  const guard = config['agy-powertools/cache-guard'];
  assert.equal(guard?.enabled, true);
  assert.deepEqual(guard.PreInvocation, [{
    type: 'command',
    command: 'node ./scripts/cache-guard-hook.mjs PreInvocation',
    timeout: 5
  }]);
  assert.equal(guard.PreToolUse[0].matcher, '^(run_command|(.*[_:/. -])?run_command|(.*[_:/. -])?call_mcp_tool|(.*[_:/. -])?mcp_tool)$');
  assert.deepEqual(guard.PreToolUse[0].hooks, [{
    type: 'command',
    command: 'node ./scripts/cache-guard-hook.mjs PreToolUse',
    timeout: 5
  }]);
});
