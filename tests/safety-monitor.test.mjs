import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, open, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSafetyMonitor } from '../lib/safety-monitor.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import { runInNewContext } from 'node:vm';

const now = +new Date(2026, 11, 3, 17);
const call2 = 'LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)';
const call3 = 'LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-hydrogen-sonar)';
const stage1 = reason => `Monitor agy_tool_safety FINISHED: triggered=true, reason=${JSON.stringify(reason)}, duration=1.8156ms`;
const go = (message, { time = '1203 16:25:11.431692', thread, file = 'llm_monitor.go:999' } = {}) =>
  `${thread ? 'ERROR: logging before google.Init: ' : ''}I${time} ${thread ? `   ${thread} ` : ''}${file}] ${message}`;
const lines = (...values) => `${values.join('\n')}\n`;

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'agy-safety-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const app = join(home, 'app');
  const logs = join(app, 'logs');
  const cli = join(home, '.gemini', 'antigravity-cli', 'log');
  await mkdir(logs, { recursive: true });
  const desktop = join(logs, 'language_server.log');
  const monitor = createSafetyMonitor({ env: { ANTIGRAVITY_USER_DATA_DIR: app, USERPROFILE: home, HOME: home } });
  const write = async content => {
    await writeFile(desktop, content);
    await utimes(desktop, new Date(now), new Date(now));
  };
  return { logs, cli, desktop, write, requests: () => monitor.requests(), summary: options => monitor.summary({ now, ...options }) };
}

test('aggregates Windows and upstream safety monitor events using call start times', async t => {
  const { write, summary } = await fixture(t);
  await write(lines(
    go(stage1('unknown_command'), { thread: 2502, file: 'runner.go:961' }),
    go(stage1('unknown_command'), { thread: 2502, file: 'runner.go:91' }),
    go(stage1('unsupported_tool: tool_name'), { file: 'runner.go:43' }),
    go('Monitor agy_tool_safety FINISHED: triggered=false, reason="ignored"'),
    'ERROR: logging before google.Init: I1203 16:25:11.466352    2482 llm_monitor.go:756] LLM Monitor sir_flash_lite: Trajectory formatted, length: 172',
    'ERROR: logging before google.Init: I1203 16:25:11.467363    2482 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
    'ERROR: logging before google.Init: I1203 16:25:12.984753    2482 llm_monitor.go:872] LLM Monitor sir_flash_lite: LLM response received, length: 277',
    'ERROR: logging before google.Init: I1203 16:25:12.984753    2482 llm_monitor.go:926] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 9',
    'ERROR: logging before google.Init: I1203 16:25:12.985305    2479 runner.go:507] Monitor severe_internal_risks_agy SKIPPED',
    'I1201 11:55:08.440465 llm_monitor.go:636] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 299980',
    'I1201 11:55:08.442474 llm_monitor.go:712] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-hydrogen-sonar)',
    go('Monitor severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway', { time: '1201 11:55:08.442474' })
  ));
  const result = await summary();
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.stage1.reasons, [{ reason: 'unknown_command', count: 2 }, { reason: 'unsupported_tool', tool: 'tool_name', count: 1 }]);
  assert.deepEqual(result.stage2, { calls: 1, callsWithLength: 1, estimatedInputTokens: 43, rateLimited: 0 });
  assert.deepEqual(result.stage3, { calls: 1, callsWithLength: 1, estimatedInputTokens: 74995, rateLimited: 0, skipped: 1, parentFailed: 1 });
  assert.equal(result.stage3CallShare, 0.5);
  assert.equal(result.actualQuotaShare, null);
  assert.equal(result.rolling5h.stage3.calls, 0);
  assert.equal(result.rolling5h.stage3.skipped, 1);
  assert.equal(result.weekly.stage3.calls, 1);
  const startMs = +new Date(2026, 11, 3, 16, 25, 11, 467);
  const narrow = await summary({ startMs, endMs: startMs + 1 });
  assert.equal(narrow.stage2.estimatedInputTokens, 43);
  assert.equal(narrow.stage3.skipped, 0);
  assert.equal((await summary({ endMs: startMs })).stage2.calls, 0);
});

test('joins only compatible trajectories and attributes each 429 once', async t => {
  const { write, summary } = await fixture(t);
  const thread = (id, message, time) => go(message, { thread: id, time });
  await write(lines(
    thread(8, 'LLM Monitor sir_flash_lite: Trajectory formatted, length: 399'),
    thread(429, call2, '1203 16:25:11.429429'),
    thread(429, 'LLM Monitor sir_flash_lite: LLM response received, length: 429'),
    thread(9, 'RESOURCE_EXHAUSTED (code 429)'),
    thread(91, call3),
    thread(91, 'RESOURCE_EXHAUSTED (code 429)'),
    thread(91, 'LLM Monitor severe_internal_risks_agy: request failed: RESOURCE_EXHAUSTED (code 429)'),
    thread(91, 'Monitor severe_internal_risks_agy FINISHED: triggered=false'),
    thread(91, 'RESOURCE_EXHAUSTED (code 429)'),
    thread(10, call2),
    thread(10, 'main agent request failed: RESOURCE_EXHAUSTED (code 429)'),
    thread(10, 'RESOURCE_EXHAUSTED (code 429)'),
    go('LLM Monitor sir_flash_lite: Trajectory formatted, length: 500'),
    go('LLM Monitor sir_flash_lite: Trajectory formatted, length: 600'),
    go(call2),
    go('RESOURCE_EXHAUSTED (code 429)'),
    go('LLM Monitor sir_flash_lite: request failed with code 429', { time: '1203 16:25:12.000000' }),
    go('Monitor sir_flash_lite FINISHED: reason=RESOURCE_EXHAUSTED', { time: '1203 16:25:12.000000' }),
    go('LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 9'),
    go('LLM Monitor sir_flash_lite: Trajectory formatted, length: 400'),
    go(call2, { time: '1203 16:26:11.431692' })
  ));
  const result = await summary();
  assert.equal(result.stage2.calls, 4);
  assert.equal(result.stage2.callsWithLength, 0);
  assert.equal(result.stage2.rateLimited, 1);
  assert.equal(result.stage3.rateLimited, 1);
  assert.equal(result.attributable429, 2);
  const endMs = +new Date(2026, 11, 3, 16, 25, 12);
  assert.equal((await summary({ endMs })).attributable429, 2);
});

test('reads bounded byte chunks, commits complete UTF-8 lines and reuses the unchanged index', async t => {
  const { desktop, write, summary } = await fixture(t);
  const event = go(stage1('unsupported_tool: 工具'));
  const first = 'x'.repeat(64 * 1024 + 256) + '\n' + event + '\r\n' + go(call2);
  await write(first);
  const probe = await open(desktop);
  const fileHandle = Object.getPrototypeOf(probe);
  await probe.close();
  const realRead = fileHandle.read;
  const reads = [];
  t.mock.method(fileHandle, 'read', function (buffer, offset, length, position) {
    reads.push({ length, position });
    return realRead.call(this, buffer, offset, length, position);
  });
  const initial = await summary();
  assert.deepEqual(initial.stage1.reasons, [{ reason: 'unsupported_tool', tool: '工具', count: 1 }]);
  assert.equal(initial.stage2.calls, 0);
  assert.equal(initial.incomplete, true);
  assert.equal(reads[0].length, 65536);
  reads.length = 0;
  assert.deepEqual(await summary(), initial);
  assert.deepEqual(reads, []);
  const appended = `\r\n${go('LLM Monitor sir_flash_lite: failed: RESOURCE_EXHAUSTED')}\n`;
  await appendFile(desktop, appended);
  const after = await summary();
  assert.equal(after.stage2.calls, 1);
  assert.equal(after.stage2.rateLimited, 1);
  const size = Buffer.byteLength(first);
  assert.deepEqual(reads, [{ length: 64, position: size - 64 }, { length: Buffer.byteLength(appended), position: size }]);
});

test('reindexes truncation, same-path rewrites and file rotation', async t => {
  const { desktop, write, summary } = await fixture(t);
  await write(lines(go(call2), go(call3)));
  assert.equal((await summary()).stage2.calls, 1);
  await write(lines(go(call3)));
  assert.equal((await summary()).stage2.calls, 0);
  await write(lines(go(call2), go(call2), go(call2)));
  assert.equal((await summary()).stage2.calls, 3);
  assert.equal((await summary()).stage3.calls, 0);
  await rename(desktop, `${desktop}.old`);
  await write(lines(go(call3), go(call3)));
  assert.equal((await summary()).stage2.calls, 0);
  assert.equal((await summary()).stage3.calls, 2);
});

test('reports empty coverage and scans CLI logs only when enabled', async t => {
  const { cli, write, summary } = await fixture(t);
  await mkdir(cli, { recursive: true });
  const cliFile = join(cli, 'cli-2026-12-03.log');
  await writeFile(cliFile, lines(go(call2)));
  await utimes(cliFile, new Date(now), new Date(now));
  assert.equal((await summary()).status, 'no_logs');
  assert.equal((await summary({ includeCliUsage: true })).stage2.calls, 1);
  await write('');
  assert.equal((await summary()).status, 'empty');
  await write(lines(go('Not a monitor event')));
  assert.equal((await summary()).status, 'no_events');
  assert.equal((await summary()).stage3CallShare, null);
});

test('anchors timestamps across the year boundary and reports capped history by range', async t => {
  const { desktop, logs, write, summary } = await fixture(t);
  await writeFile(join(logs, 'main.log'), '2025-12-31T22:00:00 starting language server\n');
  await write(lines(go(call2, { time: '1231 23:59:59.000000' }), ...Array(4096).fill(go(call3, { time: '0101 00:00:00.000000' }))));
  const jan = new Date(2026, 0, 1, 1);
  await utimes(desktop, jan, jan);
  const result = await summary({ now: +jan });
  assert.equal(result.stage2.calls, 0);
  assert.equal(result.stage3.calls, 4096);
  assert.equal(result.incomplete, true);
  const after = await summary({ now: +jan, startMs: +new Date(2026, 0, 1) });
  assert.equal(after.stage3.calls, 4096);
  assert.equal(after.incomplete, false);
});

test('reports diagnosed parse status when no log file exists', async t => {
  const { logs, summary } = await fixture(t);
  const empty = await summary();
  assert.equal(empty.parseStatus, 'not_detected');
  assert.deepEqual(empty.sources, {
    filesScanned: 0, logFound: false, mainLogFound: false,
    recognizedLines: 0, unmatchedLines: 0, incomplete: false
  });
  assert.deepEqual(empty.recentEvents, []);
  assert.equal(empty.lastEventAt, 0);
  assert.equal(empty.status, 'no_logs');
  await rm(logs, { recursive: true, force: true });
  const missing = await summary();
  assert.equal(missing.parseStatus, 'not_detected');
  assert.equal(missing.sources.logFound, false);
  assert.equal(missing.rolling5h.status, 'no_logs');
  assert.equal(missing.weekly.status, 'no_logs');
});

test('reports no_safety_events when logs exist without safety lines', async t => {
  const { write, summary } = await fixture(t);
  await write(lines(go('Not a monitor event'), 'plain text without header'));
  const result = await summary();
  assert.equal(result.parseStatus, 'no_safety_events');
  assert.equal(result.status, 'no_events');
  assert.deepEqual(result.sources, {
    filesScanned: 1, logFound: true, mainLogFound: false,
    recognizedLines: 0, unmatchedLines: 2, incomplete: false
  });
  assert.deepEqual(result.recentEvents, []);
  assert.equal(result.lastEventAt, 0);
});

test('reports ok with scanned sources, redacted recent events and last event time', async t => {
  const { logs, write, summary } = await fixture(t);
  await writeFile(join(logs, 'main.log'), 'boot\n');
  await write(lines(
    go(stage1('unknown_command'), { time: '1203 16:25:11.000000' }),
    go(call2, { time: '1203 16:25:11.500000' }),
    go('Monitor severe_internal_risks_agy SKIPPED', { time: '1203 16:25:12.000000' }),
    go(call3, { thread: 77, time: '1203 16:25:13.000000' }),
    go('RESOURCE_EXHAUSTED (code 429)', { thread: 77, time: '1203 16:25:13.100000' })
  ));
  const result = await summary();
  assert.equal(result.parseStatus, 'ok');
  assert.equal(result.sources.filesScanned, 1);
  assert.equal(result.sources.logFound, true);
  assert.equal(result.sources.mainLogFound, true);
  assert.equal(result.sources.recognizedLines, 5);
  assert.equal(result.sources.unmatchedLines, 0);
  assert.equal(result.sources.incomplete, false);
  const at = (seconds, ms = 0) => +new Date(2026, 11, 3, 16, 25, seconds, ms);
  assert.equal(result.lastEventAt, at(13));
  assert.deepEqual(result.recentEvents, [
    { at: at(13), monitor: 'severe_internal_risks_agy', stage: 'stage3', kind: 'call', rateLimited: true, reason: 'unknown_command' },
    { at: at(12), monitor: 'severe_internal_risks_agy', stage: 'stage3', kind: 'skipped' },
    { at: at(11, 500), monitor: 'sir_flash_lite', stage: 'stage2', kind: 'call', rateLimited: false, reason: 'unknown_command' },
    { at: at(11), monitor: 'agy_tool_safety', stage: 'stage1', kind: 'trigger', reason: 'unknown_command' }
  ]);
  assert.equal(result.stage2.calls, 1);
  assert.equal(result.stage3.calls, 1);
  assert.equal(result.stage3.skipped, 1);
  assert.equal(result.rolling5h.stage2.calls, 1);
  assert.equal(result.weekly.stage3.calls, 1);
});

test('redacts sensitive fields and caps recent events at twenty', async t => {
  const { write, summary } = await fixture(t);
  const many = Array.from({ length: 25 }, (_, i) =>
    go(stage1('unknown_command'), { time: `1203 16:25:${String(i).padStart(2, '0')}.000000` })
  );
  await write(lines(...many, go(stage1('unsupported_tool: sk-abcdefghijklmnopq'), { time: '1203 16:26:00.000000' })));
  const result = await summary();
  assert.equal(result.parseStatus, 'ok');
  assert.equal(result.sources.recognizedLines, 26);
  assert.equal(result.recentEvents.length, 20);
  assert.equal(result.recentEvents[0].tool, '[REDACTED_SECRET]');
  assert.equal(result.recentEvents[0].reason, 'unsupported_tool');
  assert.equal(JSON.stringify(result.recentEvents).includes('sk-abcdefghijklmnopq'), false);
  assert.ok(result.recentEvents.every((event, i, list) => i === 0 || list[i - 1].at >= event.at));
  assert.equal(result.lastEventAt, +new Date(2026, 11, 3, 16, 26));
});

test('updates recognized lines and recent events after an incremental append', async t => {
  const { desktop, write, summary } = await fixture(t);
  await write(lines(go(stage1('unknown_command'), { time: '1203 16:25:11.000000' })));
  const first = await summary();
  assert.equal(first.parseStatus, 'ok');
  assert.equal(first.sources.recognizedLines, 1);
  assert.equal(first.sources.unmatchedLines, 0);
  assert.equal(first.recentEvents.length, 1);
  assert.equal(first.lastEventAt, +new Date(2026, 11, 3, 16, 25, 11));
  await appendFile(desktop, lines(
    go('Not a monitor event', { time: '1203 16:25:12.000000' }),
    go(call2, { time: '1203 16:25:13.000000' })
  ));
  const after = await summary();
  assert.equal(after.parseStatus, 'ok');
  assert.equal(after.sources.recognizedLines, 2);
  assert.equal(after.sources.unmatchedLines, 1);
  assert.equal(after.recentEvents.length, 2);
  assert.equal(after.recentEvents[0].kind, 'call');
  assert.equal(after.recentEvents[0].stage, 'stage2');
  assert.equal(after.recentEvents[1].kind, 'trigger');
  assert.equal(after.recentEvents[1].reason, 'unknown_command');
  assert.equal(after.lastEventAt, +new Date(2026, 11, 3, 16, 25, 13));
});

test('synthetic request snapshots are immutable and only assign unambiguous trigger metadata', async t => {
  const { write, requests } = await fixture(t);
  await write(lines(
    go(stage1('unsupported_tool: first')),
    go(stage1('unsupported_tool: second')),
    go(call2),
    go(stage1('unsupported_tool: matched'), { thread: 99 }),
    go(call2, { thread: 99 })
  ));
  const snapshot = await requests();
  assert.equal(await requests(), snapshot);
  assert.equal(snapshot.events.length, 2);
  assert.equal(snapshot.events[0].safetyReason, undefined);
  assert.equal(snapshot.events[1].safetyReason, 'unsupported_tool');
  assert.equal(snapshot.events[1].safetyTool, 'matched');
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.events));
  assert.ok(snapshot.events.every(Object.isFrozen));
});


test('native host decouples safety monitor toggle from dashboard usage inclusion', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agy-safety-host-toggle-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const app = join(home, 'app');
  const logs = join(app, 'logs');
  await mkdir(logs, { recursive: true });
  const logPath = join(logs, 'language_server.log');
  const date = new Date(Date.now() - 1000);
  const two = value => String(value).padStart(2, '0');
  const stamp = `${two(date.getMonth() + 1)}${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.000000`;
  const line = message => `I${stamp} llm_monitor.go:89] ${message}\n`;
  await writeFile(logPath, lines(
    go(stage1('unsupported_tool: example_tool')),
    line(call2)
  ));
  const probe = await open(logPath);
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const realRead = prototype.read;
  const reads = t.mock.method(prototype, 'read', function (...args) {
    return realRead.apply(this, args);
  });

  const dataDir = join(home, 'data');
  await mkdir(dataDir, { recursive: true });
  const portFile = join(dataDir, 'DevToolsActivePort');
  await writeFile(portFile, '54999');
  const origin = 'https://127.0.0.1:54999';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54999/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  const replies = new Map();
  let receive;
  let seq = 0;
  const settings = { enabled: true, includeCliUsage: false, includeSafetyMonitor: true, safetyMonitorEnabled: true };
  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    env: { ANTIGRAVITY_USER_DATA_DIR: app, HOME: home, USERPROFILE: home },
    settings: { get: () => ({ ...settings }), peek: () => ({ ...settings }) },
    parseSessionData: () => ({}),
    onStatus() {},
    discover: async () => [],
    titleRenamer: { sync() {}, stop() {}, async pollOnce() { return { ok: true, renamed: 0 }; } },
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') {
          await receive({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } }
          });
          return {};
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true, sshKind: '' } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => { await host(); });
  await host.ready;
  const rpc = async (method, payload = {}) => {
    const id = ++seq;
    await receive({
      method: 'Runtime.bindingCalled',
      params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ ...payload, id, method }) }
    });
    return replies.get(id);
  };

  const enabled = await rpc('dashboard');
  assert.ok(enabled.requests.some(r => r.source === 'safety'));
  assert.ok(reads.mock.callCount() > 0);

  settings.safetyMonitorEnabled = false;
  await appendFile(logPath, line(call2));
  reads.mock.resetCalls();
  const statusWhileDisabled = await rpc('safetyMonitor.status');
  assert.equal(statusWhileDisabled.enabled, false);
  assert.equal(statusWhileDisabled.parseStatus, 'disabled');
  assert.equal(reads.mock.callCount(), 0);
  const dashboardWhileDisabled = await rpc('dashboard');
  assert.ok(dashboardWhileDisabled.requests.some(r => r.source === 'safety'));
  assert.ok(reads.mock.callCount() > 0);

  settings.safetyMonitorEnabled = true;
  settings.includeSafetyMonitor = false;
  await appendFile(logPath, line(call2));
  reads.mock.resetCalls();
  const excluded = await rpc('dashboard');
  assert.equal(excluded.requests.some(r => r.source === 'safety'), false);
  assert.equal(reads.mock.callCount(), 0);

  settings.includeSafetyMonitor = true;
  const reenabled = await rpc('dashboard');
  assert.ok(reenabled.requests.some(r => r.source === 'safety'));
  assert.ok(reads.mock.callCount() > 0);
});
