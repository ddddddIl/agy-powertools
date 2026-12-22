import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-guard-'));
  const conversationId = 'conv-guard';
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
  const calls = [];
  return {
    calls,
    module: {
      defaultSessionStatePath: () => 'state.json',
      recordIdleWakeupBlocked: (statePath, conversationId, info) => {
        calls.push({ statePath, conversationId, info });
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
  assert.deepEqual(spy.calls, [{
    statePath: 'state.json',
    conversationId: fixture.conversationId,
    info: { savedTokens: 8000, ts: 123456789 }
  }]);
});

test('PreInvocation record mode records without terminating or notifying', async t => {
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
  assert.equal(spy.calls.length, 1);
  assert.deepEqual(spy.calls[0].info, { savedTokens: 8000, ts: 5 });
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
  assert.equal(spy.calls.length, 0);
});

test('PreInvocation block mode sends an optional desktop notification', async t => {
  const fixture = makeFixture(t);
  const notified = [];
  const spy = recordSpy();
  const output = await runPreInvocation(basePayload(fixture), {
    settings: { idleWakeupGuard: 'block', idleWakeupNotify: true },
    cacheSessionState: spy.module,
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
  assert.equal(spy.calls.length, 1);
  assert.deepEqual(spy.calls[0].info, { savedTokens: 8000, ts: 42 });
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
  assert.equal(spy.calls.length, 0);

  fixture.write([user, planner, idle, done]);
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  fixture.write([user, planner, idle, user]);
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  fixture.write([user, planner, idle]);
  fs.appendFileSync(fixture.transcriptPath, '{"type":"USER_IN');
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
  assert.equal(spy.calls.length, 0);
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
  assert.equal(spy.calls.length, 0);

  fs.rmSync(pending, { recursive: true, force: true });
  fs.writeFileSync(pending, 'unexpected');
  assert.deepEqual(await runPreInvocation(basePayload(fixture), opts), {});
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
  assert.deepEqual(spy.calls[0].info, { savedTokens: 8000, ts: 9 });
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
  assert.equal(offSpy.calls.length, 0);

  const record = recordSpy();
  const recorded = await runPreInvocation(basePayload(fixture), {
    env: { AGY_POWERTOOLS_PLUGIN_DATA_DIR: dataDir, AGY_POWERTOOLS_IDLE_WAKEUP_GUARD: 'record' },
    cacheSessionState: record.module,
    ts: 77
  });
  assert.deepEqual(recorded, {});
  assert.equal(record.calls.length, 1);
  assert.deepEqual(record.calls[0].info, { savedTokens: 8000, ts: 77 });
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
  assert.equal(spy.calls.length, 1);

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
  }), { decision: 'allow' });
  assert.deepEqual(run({ NotificationTimeoutSeconds: 1800 }, {}, {
    settings: { daemonAutoPromoteMinTimeoutSec: -1 }
  }), { decision: 'allow' });
  assert.deepEqual(run({ NotificationTimeoutSeconds: 2000 }, {}, {
    settings: { daemonAutoPromote: true, daemonAutoPromoteMinTimeoutSec: 2000 }
  }), { decision: 'allow', overwrite: { IsDaemon: true } });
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
  assert.equal(guard.PreToolUse[0].matcher, '^(run_command|(.*[_:/. -])?run_command|call_mcp_tool|mcp_tool)$');
  assert.deepEqual(guard.PreToolUse[0].hooks, [{
    type: 'command',
    command: 'node ./scripts/cache-guard-hook.mjs PreToolUse',
    timeout: 5
  }]);
});
