import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createCacheGuardService, startNativeIntegration } from '../lib/native-host.mjs';
import { applyKeepaliveColdUsage, getSessionState, recordKeepaliveSent, saveCacheSessionStore } from '../lib/cache-session-state.mjs';
import { KEEPALIVE_PROMPT } from '../lib/cache-keepalive.mjs';

const origin = 'https://127.0.0.1:54999';

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cache-guard-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSettings(state) {
  return { get: () => ({ ...state }), peek: () => ({ ...state }) };
}

const bustSteps = [
  { step_index: 1, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 2000, created_at: '2026-12-01T10:00:00Z' },
  { step_index: 2, type: 'PLANNER_RESPONSE', model: 'model-b', input_tokens: 10, cache_read_tokens: 100, created_at: '2026-12-01T10:00:10Z' }
];
const latestBustTs = Date.parse('2026-12-01T10:00:10Z');

test('cache guard service returns state, persists override/reset and analyzes attribution', t => {
  const dataDir = makeDir(t);
  const settings = makeSettings({
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: false,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 30,
    cacheAutoKeepaliveMinPercent: 10,
    cacheAutoKeepaliveAllowCold: false
  });
  const service = createCacheGuardService({
    dataDir,
    settings,
    parseSessionData: () => ({ steps: bustSteps })
  });
  const initial = service.state('conv-1');
  assert.equal(initial.ok, true);
  assert.equal(initial.conversationId, 'conv-1');
  assert.equal(initial.ttlMinutes, 5);
  assert.equal(initial.ttlSec, 300);
  assert.equal(initial.override, false);
  assert.equal(initial.enabled, false);
  assert.equal(initial.maxCount, 1);
  assert.equal(initial.globalEnabled, false);
  assert.equal(initial.globalMaxCount, 1);
  assert.equal(initial.leadSec, 30);
  assert.equal(initial.minPercent, 10);
  assert.equal(initial.roundUsed, 0);
  assert.equal(initial.totalUsed, 0);
  assert.equal(initial.lastRequestTs, latestBustTs);
  assert.equal(initial.lastKeepaliveTs, 0);
  assert.equal(initial.idleBlockedCount, 0);
  assert.equal(initial.idleDetectedCount, 0);
  assert.equal(initial.idleSavedTokens, 0);
  assert.equal(initial.allowCold, false);
  assert.equal(initial.consecutiveShortColdMisses, 0);
  assert.equal(initial.coldMissTripped, false);
  assert.equal(initial.attribution.ttlSec, 300);
  assert.equal(initial.attribution.totalBusts, 1);
  assert.equal(initial.attribution.counts.model_switch, 1);

  const overridden = service.override({ conversationId: 'conv-1', enabled: true, maxCount: 4 });
  assert.equal(overridden.override, true);
  assert.equal(overridden.enabled, true);
  assert.equal(overridden.maxCount, 4);
  assert.equal(overridden.globalEnabled, false);
  assert.equal(overridden.globalMaxCount, 1);
  assert.equal(service.state('conv-1').override, true);

  const reset = service.reset({ conversationId: 'conv-1' });
  assert.equal(reset.override, false);
  assert.equal(reset.enabled, false);
  assert.equal(reset.maxCount, 1);
  assert.equal(reset.globalEnabled, false);
  assert.equal(reset.globalMaxCount, 1);

  assert.throws(() => service.override({ conversationId: 'conv-1', enabled: 'false' }), error => error.code === 'INVALID_ENABLED');
  assert.throws(() => service.override({ conversationId: 'conv-1', maxCount: 1.5 }), error => error.code === 'INVALID_MAX_COUNT');
  assert.throws(() => service.override([1, 2]), error => error.code === 'INVALID_BODY');

  assert.throws(() => service.state('../bad'), error => error.code === 'INVALID_CONVERSATION_ID');

  const fallback = createCacheGuardService({
    dataDir,
    settings,
    parseSessionData: () => { throw new Error('unreadable'); }
  });
  const empty = fallback.state('conv-missing');
  assert.equal(empty.ok, true);
  assert.equal(empty.attribution.totalBusts, 0);
  assert.equal(empty.attribution.ttlSec, 300);

  const allowColdService = createCacheGuardService({
    dataDir,
    settings: makeSettings({ enabled: true, cacheTtlMinutes: 5, cacheAutoKeepalive: false, cacheAutoKeepaliveMaxCount: 1, cacheAutoKeepaliveAllowCold: true }),
    parseSessionData: () => ({ steps: bustSteps })
  });
  assert.equal(allowColdService.state('conv-cold-allowed').allowCold, true);
});

test('cache guard service handles oversized transcripts without parsing them', t => {
  const dataDir = makeDir(t);
  const appDataDir = join(dataDir, 'app-data');
  const logsDir = join(appDataDir, 'brain', 'conv-oversized', '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const transcriptPath = join(logsDir, 'transcript.jsonl');
  writeFileSync(transcriptPath, '');
  truncateSync(transcriptPath, 16 * 1024 * 1024 + 1);
  const service = createCacheGuardService({
    dataDir,
    appDataDir,
    settings: makeSettings({ enabled: true, cacheTtlMinutes: 5, cacheAutoKeepalive: false, cacheAutoKeepaliveMaxCount: 1 }),
    parseSessionData: id => ({ conversationId: id, steps: [] })
  });
  const state = service.state('conv-oversized');
  assert.equal(state.ok, true);
  assert.equal(state.attribution.totalBusts, 0);
  assert.equal(state.attribution.ttlSec, 300);
  if (state.attribution.status !== undefined) {
    assert.equal(state.attribution.status, 'transcript_too_large');
  }
});

test('state observation records real request timestamps and resets round count on a new user round', t => {
  const dataDir = makeDir(t);
  const statePath = join(dataDir, 'cache-session-state.json');
  let steps = [
    { step_index: 10, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'first question' },
    { step_index: 11, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 2000, created_at: '2026-12-01T10:00:05Z' }
  ];
  const service = createCacheGuardService({
    dataDir,
    settings: makeSettings({ enabled: true, cacheTtlMinutes: 5, cacheAutoKeepalive: false, cacheAutoKeepaliveMaxCount: 1 }),
    parseSessionData: () => ({ steps })
  });

  const first = service.state('conv-observed');
  assert.equal(first.lastRequestTs, Date.parse('2026-12-01T10:00:05Z'));
  assert.equal(first.roundUsed, 0);
  const firstPersisted = getSessionState(statePath, 'conv-observed');
  assert.equal(firstPersisted.lastRequestTs, Date.parse('2026-12-01T10:00:05Z'));
  assert.equal(firstPersisted.lastUserAnchor, 'user-step:10');

  const keepaliveTs = Date.parse('2026-12-01T10:00:06Z');
  recordKeepaliveSent(statePath, 'conv-observed', { ts: keepaliveTs });
  assert.equal(getSessionState(statePath, 'conv-observed').roundUsed, 1);
  assert.equal(service.state('conv-observed').roundUsed, 1);
  assert.equal(getSessionState(statePath, 'conv-observed').lastRequestTs, keepaliveTs);
  assert.equal(getSessionState(statePath, 'conv-observed').lastUserAnchor, 'user-step:10');

  steps = [
    ...steps,
    { step_index: 12, type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: KEEPALIVE_PROMPT },
    { step_index: 13, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 2000, created_at: '2026-12-01T10:01:04Z' }
  ];
  const afterKeepaliveTranscript = service.state('conv-observed');
  assert.equal(afterKeepaliveTranscript.roundUsed, 1);
  assert.equal(afterKeepaliveTranscript.lastRequestTs, Date.parse('2026-12-01T10:01:04Z'));
  assert.equal(getSessionState(statePath, 'conv-observed').lastUserAnchor, 'user-step:10');

  steps = [
    ...steps,
    { step_index: 20, type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: 'second question' },
    { step_index: 21, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 2000, created_at: '2026-12-01T10:02:07Z' }
  ];
  const second = service.state('conv-observed');
  assert.equal(second.roundUsed, 0);
  assert.equal(second.lastRequestTs, Date.parse('2026-12-01T10:02:07Z'));
  const secondPersisted = getSessionState(statePath, 'conv-observed');
  assert.equal(secondPersisted.lastUserAnchor, 'user-step:20');
  assert.equal(secondPersisted.lastRequestTs, Date.parse('2026-12-01T10:02:07Z'));
});

async function startHost(t, { dataDir, settingsState, parseSessionData, sendKeepalivePrompt, keepaliveTickMs = 50, env = {}, onStatus, safetyNotify, safetyNotifyNow, safetyNotifyCooldownMs }) {
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '54999');
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54999/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  const replies = new Map();
  const statuses = [];
  let receive;
  let seq = 0;
  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    env,
    parseSessionData: parseSessionData || (() => ({})),
    settings: makeSettings(settingsState),
    sendKeepalivePrompt,
    keepaliveTickMs,
    safetyNotify,
    safetyNotifyNow,
    safetyNotifyCooldownMs,
    onStatus: message => {
      statuses.push(String(message));
      onStatus?.(message);
    },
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
  await host.ready;
  t.after(async () => { await host(); });
  const rpc = async (method, payload = {}) => {
    const id = ++seq;
    await receive({
      method: 'Runtime.bindingCalled',
      params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ ...payload, id, method }) }
    });
    return replies.get(id);
  };
  return { host, rpc, statuses };
}

test('safetyMonitor.status RPC is independent of includeSafetyMonitor and skips scans when disabled', async t => {
  const home = makeDir(t);
  const dataDir = makeDir(t);
  const app = join(home, 'app');
  const logs = join(app, 'logs');
  mkdirSync(logs, { recursive: true });
  const logPath = join(logs, 'language_server.log');
  const now = new Date();
  const two = value => String(value).padStart(2, '0');
  const stamp = `${two(now.getMonth() + 1)}${two(now.getDate())} ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}.000000`;
  const line = message => `I${stamp} llm_monitor.go:89] ${message}`;
  writeFileSync(logPath, [
    line('Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: sk-abcdefghijklmnopq", duration=1ms'),
    line('LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)')
  ].join('\n') + '\n');
  const cliDir = join(home, '.gemini', 'antigravity-cli', 'log');
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(join(cliDir, 'cli-current.log'), [
    line('LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)'),
    line('LLM Monitor sir_flash_lite: failed: RESOURCE_EXHAUSTED')
  ].join('\n') + '\n');
  const probe = await open(logPath);
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const realRead = prototype.read;
  const reads = t.mock.method(prototype, 'read', function (...args) {
    return realRead.apply(this, args);
  });

  const settingsState = {
    enabled: true,
    includeCliUsage: false,
    includeSafetyMonitor: false,
    safetyMonitorEnabled: true
  };
  const { host, rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: () => ({ steps: [] }),
    env: { ANTIGRAVITY_USER_DATA_DIR: app, HOME: home, USERPROFILE: home }
  });

  const status = await rpc('safetyMonitor.status');
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true);
  assert.equal(status.parseStatus, 'ok');
  assert.deepEqual(Object.keys(status.sources).sort(), [
    'clearedCount', 'filesScanned', 'incomplete', 'logFound', 'mainLogFound',
    'oversizedLines', 'recognizedLines', 'restoredFromPersistence', 'truncated', 'unmatchedLines'
  ]);
  assert.equal(status.sources.restoredFromPersistence, false);
  assert.equal(status.incomplete, false);
  assert.equal(typeof status.risk.level, 'string');
  assert.equal(typeof status.risk.code, 'string');
  assert.equal(typeof status.risk.params, 'object');
  assert.ok(Array.isArray(status.risk.actions));
  assert.ok(Array.isArray(status.stage1.reasons));
  assert.equal(status.stage2.calls, 2);
  assert.equal(status.stage2.rateLimited, 1);
  assert.equal(status.stage3.calls, 0);
  assert.equal(status.attributable429, 1);
  assert.ok(Array.isArray(status.recentEvents));
  assert.ok(status.lastEventAt > 0);
  assert.equal(status.sources.filesScanned, 2);
  assert.equal(status.sources.logFound, true);
  assert.equal(status.rolling5h.stage2.calls, 2);
  assert.equal(status.weekly.stage3.skipped, 0);
  assert.equal(status.metrics.regularChecks.used, 2);
  assert.equal(status.metrics.regularChecks.limit, 4400);
  assert.equal(status.streamRequests.hiddenSharePct, null);
  assert.equal(status.clearedCount, 0);
  assert.ok(reads.mock.callCount() > 0);

  const report = await rpc('safetyMonitor.report');
  assert.equal(report.ok, true);
  assert.ok(report.markdown.includes('后台安检排查报告'));
  assert.ok(report.markdown.includes('常规安检'));
  assert.ok(report.markdown.includes('后台隐藏请求占比'));
  assert.equal(report.markdown.includes('RESOURCE_EXHAUSTED'), false);
  assert.equal(report.markdown.includes('sk-abcdefghijklmnopq'), false);
  assert.equal(JSON.stringify(status).includes('sk-abcdefghijklmnopq'), false);

  const directStatus = await host.safetyMonitor.status();
  assert.equal(directStatus.enabled, true);
  assert.equal(directStatus.parseStatus, 'ok');
  const directReport = await host.safetyMonitor.report({ language: 'en' });
  assert.equal(directReport.ok, true);
  assert.ok(directReport.markdown.includes('Background Safety Check Report'));
  for (const [language, expected, forbidden] of [
    ['zh-TW', ['背景安檢排查報告', '常規安檢'], '后台安检排查报告'],
    ['ja', ['バックグラウンド安全チェックレポート', '通常チェック'], null],
    ['fr', ['Rapport de contrôle de sécurité en arrière-plan', 'Contrôles courants'], null],
    ['de', ['Bericht zur Sicherheitsprüfung im Hintergrund', 'Regelmäßige Prüfungen'], null]
  ]) {
    const localized = await host.safetyMonitor.report({ language });
    assert.equal(localized.ok, true, language);
    for (const text of expected) assert.ok(localized.markdown.includes(text), `${language}: ${text}`);
    if (forbidden) assert.equal(localized.markdown.includes(forbidden), false, `${language}: simplified heading leaked`);
    if (language !== 'ja' && language !== 'zh-TW') {
      assert.equal(/[一-鿿぀-ヿ]/.test(localized.markdown), false, `${language}: CJK or kana leaked`);
    }
  }

  reads.mock.resetCalls();
  const unavailable = await host.safetyMonitor.status({ remote: true });
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(unavailable.ok, true);
  assert.equal(unavailable.enabled, true);
  assert.equal(unavailable.parseStatus, 'unavailable');
  assert.equal(unavailable.reason, 'remote');
  assert.deepEqual(unavailable.risk, { level: 'none', code: 'none', params: {}, actions: [] });
  assert.deepEqual(Object.keys(unavailable.sources).sort(), [
    'clearedCount', 'filesScanned', 'incomplete', 'logFound', 'mainLogFound',
    'oversizedLines', 'recognizedLines', 'restoredFromPersistence', 'truncated', 'unmatchedLines'
  ]);
  assert.equal(unavailable.incomplete, false);
  assert.deepEqual(unavailable.recentEvents, []);
  assert.equal(unavailable.lastEventAt, 0);
  assert.equal(unavailable.stage1, null);
  assert.equal(unavailable.stage2, null);
  assert.equal(unavailable.stage3, null);
  assert.equal(unavailable.attributable429, 0);
  assert.equal(unavailable.rolling5h, null);
  assert.equal(unavailable.weekly, null);
  const unavailableReport = await host.safetyMonitor.report({ remote: true });
  assert.equal(unavailableReport.ok, true);
  assert.equal(unavailableReport.markdown, '');

  settingsState.safetyMonitorEnabled = false;
  reads.mock.resetCalls();
  const disabled = await rpc('safetyMonitor.status');
  assert.equal(disabled.ok, true);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.parseStatus, 'disabled');
  assert.deepEqual(disabled.risk, { level: 'none', code: 'none', params: {}, actions: [] });
  assert.deepEqual(disabled.recentEvents, []);
  assert.equal(disabled.lastEventAt, 0);
  assert.equal(disabled.incomplete, false);
  assert.equal(disabled.sources.restoredFromPersistence, false);
  assert.equal(disabled.stage1, null);
  assert.equal(disabled.stage2, null);
  assert.equal(disabled.stage3, null);
  assert.equal(disabled.attributable429, 0);
  assert.equal(disabled.rolling5h, null);
  assert.equal(disabled.weekly, null);
  assert.equal(reads.mock.callCount(), 0);
  const disabledReport = await rpc('safetyMonitor.report');
  assert.equal(disabledReport.ok, true);
  assert.equal(disabledReport.markdown, '');
  assert.equal(reads.mock.callCount(), 0);
});

test('safety alert notifications respect the opt-in setting, risk threshold, and cooldown', async t => {
  const home = makeDir(t);
  const dataDir = makeDir(t);
  const app = join(home, 'app');
  const logs = join(app, 'logs');
  mkdirSync(logs, { recursive: true });
  const logPath = join(logs, 'language_server.log');
  const now = new Date();
  const two = value => String(value).padStart(2, '0');
  const stamp = `${two(now.getMonth() + 1)}${two(now.getDate())} ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}.000000`;
  const line = message => `I${stamp}   77 llm_monitor.go:89] ${message}
`;
  writeFileSync(logPath, [
    line('LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)'),
    line('HTTP 429 Too Many Requests')
  ].join(''));
  const settingsState = {
    enabled: true,
    includeCliUsage: false,
    includeSafetyMonitor: false,
    safetyMonitorEnabled: true,
    safetyMonitorAlertNotify: true,
    language: 'zh-CN'
  };
  const alerts = [];
  let clock = 1_000_000;
  const { rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: () => ({ steps: [] }),
    env: { ANTIGRAVITY_USER_DATA_DIR: app, HOME: home, USERPROFILE: home },
    safetyNotify: payload => alerts.push(payload),
    safetyNotifyNow: () => clock,
    safetyNotifyCooldownMs: 60_000
  });

  const first = await rpc('safetyMonitor.status');
  assert.equal(first.risk.level, 'warn');
  assert.equal(first.risk.code, 'rate_limited');
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].body.includes('限流'));
  await rpc('safetyMonitor.status');
  assert.equal(alerts.length, 1, 'same risk must not repeat inside the cooldown');
  clock += 60_000;
  await rpc('safetyMonitor.status');
  assert.equal(alerts.length, 2);

  settingsState.safetyMonitorAlertNotify = false;
  clock += 60_000;
  await rpc('safetyMonitor.status');
  assert.equal(alerts.length, 2, 'notifications stay off when the setting is off');
});

test('safety notifications and reports localize titles, risk text, and markdown across all dashboard languages', async t => {
  const home = makeDir(t);
  const dataDir = makeDir(t);
  const app = join(home, 'app');
  const logs = join(app, 'logs');
  mkdirSync(logs, { recursive: true });
  const logPath = join(logs, 'language_server.log');
  const now = new Date();
  const two = value => String(value).padStart(2, '0');
  const stamp = `${two(now.getMonth() + 1)}${two(now.getDate())} ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}.000000`;
  const line = message => `I${stamp}   77 llm_monitor.go:89] ${message}\n`;
  writeFileSync(logPath, [
    line('LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)'),
    line('HTTP 429 Too Many Requests')
  ].join(''));
  const settingsState = {
    enabled: true,
    includeCliUsage: false,
    includeSafetyMonitor: false,
    safetyMonitorEnabled: true,
    safetyMonitorAlertNotify: true,
    language: 'zh-CN'
  };
  const alerts = [];
  let clock = 1_000_000;
  const { rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: () => ({ steps: [] }),
    env: { ANTIGRAVITY_USER_DATA_DIR: app, HOME: home, USERPROFILE: home },
    safetyNotify: payload => alerts.push(payload),
    safetyNotifyNow: () => clock,
    safetyNotifyCooldownMs: 0
  });
  const expected = {
    'zh-CN': { title: '需要留意', body: '限流', heading: '后台安检排查报告', report: '常规安检' },
    'zh-TW': { title: '需要留意', body: '限流', heading: '背景安檢排查報告', report: '常規安檢' },
    en: { title: 'Worth watching', body: 'rate-limited', heading: 'Background Safety Check Report', report: 'Routine checks' },
    ja: { title: '注意が必要', body: '制限されました', heading: 'バックグラウンド安全チェックレポート', report: '通常チェック' },
    fr: { title: 'À surveiller', body: 'limités', heading: 'Rapport de contrôle de sécurité en arrière-plan', report: 'Contrôles courants' },
    de: { title: 'Beobachten', body: 'begrenzt', heading: 'Bericht zur Sicherheitsprüfung im Hintergrund', report: 'Regelmäßige Prüfungen' },
    ko: { title: '주의 필요', body: '속도 제한', heading: '백그라운드 안전 검사 보고서', report: '일반 검사' },
    es: { title: 'Conviene vigilar', body: 'limitadas', heading: 'Informe de comprobación de seguridad en segundo plano', report: 'Comprobaciones rutinarias' },
    ru: { title: 'Стоит наблюдать', body: 'ограничены', heading: 'Отчёт о фоновой проверке безопасности', report: 'Обычные проверки' },
    vi: { title: 'Cần chú ý', body: 'bị giới hạn', heading: 'Báo cáo kiểm tra an toàn chạy nền', report: 'Kiểm tra thường' },
    'pt-BR': { title: 'Vale acompanhar', body: 'limitadas', heading: 'Relatório de verificação de segurança em segundo plano', report: 'Verificações rotineiras' },
    tr: { title: 'Dikkat edilmeli', body: 'sınırlandı', heading: 'Arka plan güvenlik denetimi raporu', report: 'Rutin denetimler' },
    th: { title: 'ควรจับตา', body: 'ถูกจำกัดอัตรา', heading: 'รายงานการตรวจสอบความปลอดภัยเบื้องหลัง', report: 'การตรวจสอบทั่วไป' }
  };
  let zhCnBody = '';
  for (const [language, words] of Object.entries(expected)) {
    settingsState.language = language;
    clock += 1000;
    const status = await rpc('safetyMonitor.status');
    assert.equal(status.risk.level, 'warn', language);
    const alert = alerts.at(-1);
    assert.ok(alert, `${language}: missing notification`);
    assert.equal(alert.title, words.title, `${language}: title`);
    assert.ok(alert.body.includes(words.body), `${language}: body keyword`);
    if (language === 'zh-CN') zhCnBody = alert.body;
    if (language === 'zh-TW') {
      assert.notEqual(alert.body, zhCnBody, 'zh-TW body must use traditional characters');
      assert.ok(/[小時繼續]/.test(alert.body), 'zh-TW body must use traditional characters');
    }
    const report = await rpc('safetyMonitor.report', { language });
    assert.equal(report.ok, true, language);
    assert.ok(report.markdown.startsWith(`# ${words.heading}`), `${language}: report heading`);
    assert.ok(report.markdown.includes(words.report), `${language}: report keyword`);
    if (language === 'zh-TW') {
      assert.equal(report.markdown.includes('后台安检排查报告'), false, 'zh-TW report keeps simplified heading');
    }
    if (!['zh-CN', 'zh-TW', 'ja'].includes(language)) {
      assert.equal(/[一-鿿぀-ヿ]/.test(alert.title + alert.body + report.markdown), false, `${language}: CJK or kana leaked`);
    }
  }
});

test('host RPC cacheGuard.state/override/reset share session state without HTTP handler', async t => {
  const dataDir = makeDir(t);
  const settingsState = { enabled: true, cacheTtlMinutes: 5, cacheAutoKeepalive: false, cacheAutoKeepaliveMaxCount: 1 };
  const { host, rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({ conversationId: id, steps: bustSteps })
  });

  const initial = await rpc('cacheGuard.state', { conversationId: 'conv-rpc' });
  assert.equal(initial.ok, true);
  assert.equal(initial.attribution.totalBusts, 1);
  assert.equal(initial.override, false);
  assert.equal(initial.globalEnabled, false);
  assert.equal(initial.globalMaxCount, 1);
  assert.equal(initial.lastRequestTs, latestBustTs);

  const overridden = await rpc('cacheGuard.override', { conversationId: 'conv-rpc', enabled: true, maxCount: 5 });
  assert.equal(overridden.ok, true);
  assert.equal(overridden.override, true);
  assert.equal(overridden.enabled, true);
  assert.equal(overridden.maxCount, 5);
  assert.equal(overridden.globalEnabled, false);
  assert.equal(overridden.globalMaxCount, 1);

  const viaPath = await rpc('GET /api/cache-guard/state', { conversationId: 'conv-rpc' });
  assert.equal(viaPath.ok, true);
  assert.equal(viaPath.override, true);
  assert.equal(viaPath.maxCount, 5);

  assert.equal(Object.hasOwn(host.cacheGuard, 'handleHttpRequest'), false);
  assert.equal(initial.allowCold, false);
  assert.equal(initial.consecutiveShortColdMisses, 0);
  assert.equal(initial.coldMissTripped, false);
  assert.equal(initial.idleDetectedCount, 0);

  const reset = await rpc('cacheGuard.reset', { conversationId: 'conv-rpc' });
  assert.equal(reset.override, false);
  assert.equal(reset.enabled, false);
  assert.equal(reset.maxCount, 1);
  assert.equal(reset.globalEnabled, false);
  assert.equal(reset.globalMaxCount, 1);
});

test('session refresh observation persists request timestamp and resets round count for a new user round', async t => {
  const dataDir = makeDir(t);
  const statePath = join(dataDir, 'cache-session-state.json');
  let steps = [
    { step_index: 10, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'first question' },
    { step_index: 11, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 2000, created_at: '2026-12-01T10:00:05Z' }
  ];
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-refresh': {
        override: false,
        enabled: false,
        maxCount: 1,
        roundUsed: 1,
        totalUsed: 1,
        lastUserAnchor: 'user-step:10',
        lastKeepaliveTs: 0,
        lastRequestTs: Date.parse('2026-12-01T10:00:06Z'),
        idleBlockedCount: 0,
        idleSavedTokens: 0
      }
    }
  }, statePath);
  const settingsState = { enabled: true, cacheTtlMinutes: 5, cacheAutoKeepalive: false, cacheAutoKeepaliveMaxCount: 1 };
  const { host, rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({ conversationId: id, steps, turns: [], requests: [] })
  });

  await rpc('state', { conversationId: 'conv-refresh' });
  let persisted = getSessionState(statePath, 'conv-refresh');
  assert.equal(persisted.roundUsed, 1);
  assert.equal(persisted.lastUserAnchor, 'user-step:10');
  assert.equal(persisted.lastRequestTs, Date.parse('2026-12-01T10:00:06Z'));

  steps = [
    ...steps,
    { step_index: 20, type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: 'second question' },
    { step_index: 21, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 2000, created_at: '2026-12-01T10:02:07Z' }
  ];
  await rpc('state', { conversationId: 'conv-refresh' });
  persisted = getSessionState(statePath, 'conv-refresh');
  assert.equal(persisted.roundUsed, 0);
  assert.equal(persisted.lastUserAnchor, 'user-step:20');
  assert.equal(persisted.lastRequestTs, Date.parse('2026-12-01T10:02:07Z'));
  await host();
});

test('host state RPC alone registers keepalive candidates without cacheGuard.state and triggers inside the lead window', async t => {
  const dataDir = makeDir(t);
  const now = Date.now();
  const statePath = join(dataDir, 'cache-session-state.json');
  const makeSteps = ts => [
    { step_index: 10, type: 'USER_INPUT', created_at: new Date(ts - 60_000).toISOString(), content: 'hello' },
    { step_index: 11, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 2000, created_at: new Date(ts).toISOString() }
  ];
  const stepsByConversation = {
    'conv-rpc-early': makeSteps(now - 100_000),
    'conv-rpc-eligible': makeSteps(now - 280_000)
  };
  const sent = [];
  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0,
    cacheAutoKeepaliveAllowCold: false
  };
  const { host, rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({
      conversationId: id,
      contextWindow: { usedTokens: 500 },
      progress: { status: 'complete', archived: false },
      steps: stepsByConversation[id] || []
    }),
    sendKeepalivePrompt: async payload => {
      sent.push(payload);
      return { ok: true };
    },
    keepaliveTickMs: 60_000
  });
  assert.equal(getSessionState(statePath, 'conv-rpc-eligible').lastRequestTs, 0);
  await rpc('state', { conversationId: 'conv-rpc-early' });
  await rpc('state', { conversationId: 'conv-rpc-eligible' });
  const results = await host.cacheGuard.tickKeepalive();
  const early = results.find(item => item.conversationId === 'conv-rpc-early');
  const eligible = results.find(item => item.conversationId === 'conv-rpc-eligible');
  assert.equal(early?.sent, false);
  assert.equal(early?.reason, 'too_early');
  assert.equal(eligible?.sent, true);
  assert.deepEqual(sent, [{ conversationId: 'conv-rpc-eligible', prompt: KEEPALIVE_PROMPT }]);
  const persisted = getSessionState(statePath, 'conv-rpc-eligible');
  assert.equal(persisted.roundUsed, 1);
  assert.ok(persisted.lastRequestTs > 0);
  await host();
});

test('keepalive scheduler sends through injected local sender and never records its own timestamp as user anchor', async t => {
  const dataDir = makeDir(t);
  const now = Date.now();
  const statePath = join(dataDir, 'cache-session-state.json');
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-keep': {
        override: true,
        enabled: true,
        maxCount: 2,
        roundUsed: 0,
        totalUsed: 0,
        lastUserAnchor: 'user-anchor-1',
        lastKeepaliveTs: 0,
        lastRequestTs: now - 280_000,
        idleBlockedCount: 0,
        idleSavedTokens: 0
      }
    }
  }, statePath);
  const sent = [];
  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: false,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0
  };
  let resolveSent;
  const sentPromise = new Promise(resolve => { resolveSent = resolve; });
  const { host, rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 500 }, steps: [] }),
    sendKeepalivePrompt: async payload => {
      sent.push(payload);
      resolveSent();
      return { ok: true };
    },
    keepaliveTickMs: 30
  });

  const state = await rpc('cacheGuard.state', { conversationId: 'conv-keep' });
  assert.equal(state.ok, true);
  assert.equal(state.override, true);
  assert.equal(state.enabled, true);

  await Promise.race([
    sentPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('keepalive not sent')), 2000))
  ]);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { conversationId: 'conv-keep', prompt: KEEPALIVE_PROMPT });

  const deadline = Date.now() + 1000;
  let persisted = getSessionState(statePath, 'conv-keep');
  while (persisted.roundUsed < 1 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
    persisted = getSessionState(statePath, 'conv-keep');
  }
  assert.equal(persisted.roundUsed, 1);
  assert.equal(persisted.totalUsed, 1);
  assert.ok(persisted.lastKeepaliveTs > 0);
  assert.equal(persisted.lastUserAnchor, 'user-anchor-1');
  assert.notEqual(persisted.lastUserAnchor, persisted.lastKeepaliveTs);

  const afterSend = await rpc('cacheGuard.state', { conversationId: 'conv-keep' });
  assert.equal(afterSend.lastKeepaliveResult.ok, true);
  assert.ok(afterSend.lastKeepaliveResult.at > 0);

  await host();
});

test('keepalive degrades safely when no local session sender is available', async t => {
  const dataDir = makeDir(t);
  const now = Date.now();
  const statePath = join(dataDir, 'cache-session-state.json');
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-no-sender': {
        override: true,
        enabled: true,
        maxCount: 2,
        roundUsed: 0,
        totalUsed: 0,
        lastUserAnchor: null,
        lastKeepaliveTs: 0,
        lastRequestTs: now - 280_000,
        idleBlockedCount: 0,
        idleSavedTokens: 0
      }
    }
  }, statePath);
  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0
  };
  const { host, rpc, statuses } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 500 }, steps: [] }),
    keepaliveTickMs: 30
  });
  const state = await rpc('cacheGuard.state', { conversationId: 'conv-no-sender' });
  assert.equal(state.ok, true);
  assert.equal(state.lastKeepaliveResult, null);
  const results = await host.cacheGuard.tickKeepalive();
  assert.equal(results.length, 1);
  assert.equal(results[0].sent, false);
  assert.equal(results[0].error?.code, 'KEEPALIVE_SEND_UNAVAILABLE');
  await new Promise(resolve => setTimeout(resolve, 120));
  const persisted = getSessionState(statePath, 'conv-no-sender');
  assert.equal(persisted.roundUsed, 0);
  assert.equal(persisted.totalUsed, 0);
  const stillAlive = await rpc('cacheGuard.state', { conversationId: 'conv-no-sender' });
  assert.equal(stillAlive.ok, true);
  assert.equal(stillAlive.lastKeepaliveResult.ok, false);
  assert.equal(stillAlive.lastKeepaliveResult.code, 'KEEPALIVE_SEND_UNAVAILABLE');
  assert.ok(stillAlive.lastKeepaliveResult.at > 0);
  assert.ok(stillAlive.lastKeepaliveResult.message.includes('发送函数'));
  const failureLogs = statuses.filter(line => line.includes('自动续温发送失败') && line.includes('conv-no-sender'));
  assert.equal(failureLogs.length, 1);
  await host.cacheGuard.tickKeepalive();
  await host.cacheGuard.tickKeepalive();
  const throttledLogs = statuses.filter(line => line.includes('自动续温发送失败') && line.includes('conv-no-sender'));
  assert.equal(throttledLogs.length, 1);
  await host();
});

test('keepalive sender failure updates lastKeepaliveResult and throttles logs per error code', async t => {
  const dataDir = makeDir(t);
  const now = Date.now();
  const statePath = join(dataDir, 'cache-session-state.json');
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-fail': {
        override: true,
        enabled: true,
        maxCount: 2,
        roundUsed: 0,
        totalUsed: 0,
        lastUserAnchor: null,
        lastRequestTs: now - 280_000,
        idleBlockedCount: 0,
        idleSavedTokens: 0
      }
    }
  }, statePath);
  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0
  };
  let failureCode = 'AGENTAPI_FAILED';
  const { host, rpc, statuses } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 500 }, steps: [] }),
    sendKeepalivePrompt: async () => ({ ok: false, code: failureCode, error: 'agentapi send-message failed (1)' }),
    keepaliveTickMs: 10_000
  });
  assert.equal((await rpc('cacheGuard.state', { conversationId: 'conv-fail' })).lastKeepaliveResult, null);
  const failed = await host.cacheGuard.tickKeepalive();
  assert.equal(failed[0].sent, false);
  assert.equal(failed[0].error?.code, 'AGENTAPI_FAILED');
  const firstState = await rpc('cacheGuard.state', { conversationId: 'conv-fail' });
  assert.equal(firstState.lastKeepaliveResult.ok, false);
  assert.equal(firstState.lastKeepaliveResult.code, 'AGENTAPI_FAILED');
  assert.equal(firstState.lastKeepaliveResult.message, 'agentapi send-message failed (1)');
  assert.ok(firstState.lastKeepaliveResult.at > 0);
  await host.cacheGuard.tickKeepalive();
  const sameCodeLogs = statuses.filter(line => line.includes('自动续温发送失败') && line.includes('AGENTAPI_FAILED'));
  assert.equal(sameCodeLogs.length, 1);

  failureCode = 'AGENTAPI_NOT_STARTED';
  const failedAgain = await host.cacheGuard.tickKeepalive();
  assert.equal(failedAgain[0].error?.code, 'AGENTAPI_NOT_STARTED');
  const nextState = await rpc('cacheGuard.state', { conversationId: 'conv-fail' });
  assert.equal(nextState.lastKeepaliveResult.code, 'AGENTAPI_NOT_STARTED');
  const distinctLogs = statuses.filter(line => line.includes('自动续温发送失败') && line.includes('AGENTAPI_NOT_STARTED'));
  assert.equal(distinctLogs.length, 1);
  await host();
});


test('cache guard service observes keepalive round cold misses, resets on cache hits and clears pending state', t => {
  const dataDir = makeDir(t);
  const appDataDir = join(dataDir, 'app-data');
  const statePath = join(dataDir, 'cache-session-state.json');
  const sentAt1 = Date.parse('2026-12-01T10:00:05Z');
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-cold': {
        override: true,
        enabled: true,
        maxCount: 3,
        roundUsed: 0,
        totalUsed: 0,
        lastUserAnchor: 'user-step:10',
        lastKeepaliveTs: 0,
        lastRequestTs: sentAt1,
        idleBlockedCount: 0,
        idleSavedTokens: 0,
        consecutiveShortColdMisses: 0,
        coldMissTripped: false,
        pendingColdCheck: { sentAt: sentAt1 },
        pendingAckUntilTs: sentAt1 + 60_000,
        idleDetectedCount: 0
      }
    }
  }, statePath);
  let steps = [
    { step_index: 10, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'user question' },
    { step_index: 11, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 2000, created_at: '2026-12-01T10:00:01Z' },
    { step_index: 12, type: 'USER_INPUT', created_at: '2026-12-01T10:00:06Z', content: KEEPALIVE_PROMPT },
    { step_index: 13, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 100, cache_read_tokens: 0, created_at: '2026-12-01T10:00:10Z' }
  ];
  const settings = makeSettings({
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: false,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0,
    cacheAutoKeepaliveAllowCold: false
  });
  const service = createCacheGuardService({
    dataDir,
    appDataDir,
    settings,
    parseSessionData: id => ({ conversationId: id, steps })
  });

  const firstMiss = service.state('conv-cold');
  assert.equal(firstMiss.consecutiveShortColdMisses, 1);
  assert.equal(firstMiss.coldMissTripped, false);
  assert.equal(firstMiss.lastRequestTs, Date.parse('2026-12-01T10:00:10Z'));
  let persisted = getSessionState(statePath, 'conv-cold');
  assert.equal(persisted.pendingColdCheck, null);
  assert.equal(persisted.pendingAckUntilTs, 0);
  assert.equal(persisted.consecutiveShortColdMisses, 1);

  const sentAt2 = Date.parse('2026-12-01T10:00:15Z');
  recordKeepaliveSent(statePath, 'conv-cold', { ts: sentAt2, pendingAckMs: 60_000 });
  steps = [
    ...steps,
    { step_index: 14, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 50, cache_read_tokens: 0, created_at: '2026-12-01T10:00:20Z' }
  ];
  const secondMiss = service.state('conv-cold');
  assert.equal(secondMiss.consecutiveShortColdMisses, 2);
  assert.equal(secondMiss.coldMissTripped, true);
  persisted = getSessionState(statePath, 'conv-cold');
  assert.equal(persisted.coldMissTripped, true);
  assert.equal(persisted.pendingColdCheck, null);
  assert.equal(persisted.pendingAckUntilTs, 0);

  const sentAt3 = Date.parse('2026-12-01T10:00:25Z');
  recordKeepaliveSent(statePath, 'conv-cold', { ts: sentAt3, pendingAckMs: 60_000 });
  steps = [
    ...steps,
    { step_index: 15, type: 'PLANNER_RESPONSE', model: 'model-a', input_tokens: 10, cache_read_tokens: 1500, created_at: '2026-12-01T10:00:30Z' }
  ];
  const hit = service.state('conv-cold');
  assert.equal(hit.consecutiveShortColdMisses, 0);
  assert.equal(hit.coldMissTripped, false);
  assert.equal(getSessionState(statePath, 'conv-cold').pendingColdCheck, null);
});

test('host keepalive tick skips cold tripped sessions by default and resumes when allowCold is enabled', async t => {
  const dataDir = makeDir(t);
  const now = Date.now();
  const statePath = join(dataDir, 'cache-session-state.json');
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-cold-tick': {
        override: true,
        enabled: true,
        maxCount: 3,
        roundUsed: 0,
        totalUsed: 0,
        lastUserAnchor: null,
        lastKeepaliveTs: 0,
        lastRequestTs: now - 280_000,
        idleBlockedCount: 0,
        idleSavedTokens: 0,
        consecutiveShortColdMisses: 2,
        coldMissTripped: true,
        pendingColdCheck: null,
        pendingAckUntilTs: 0,
        idleDetectedCount: 0
      }
    }
  }, statePath);
  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0,
    cacheAutoKeepaliveAllowCold: false
  };
  const sent = [];
  const { host, rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 500 }, steps: [] }),
    sendKeepalivePrompt: async payload => {
      sent.push(payload);
      return { ok: true };
    },
    keepaliveTickMs: 60_000
  });
  const initial = await rpc('cacheGuard.state', { conversationId: 'conv-cold-tick' });
  assert.equal(initial.allowCold, false);
  assert.equal(initial.consecutiveShortColdMisses, 2);
  assert.equal(initial.coldMissTripped, true);

  const blocked = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 0);
  assert.equal(blocked[0].sent, false);
  assert.equal(blocked[0].reason, 'cold_miss_tripped');

  settingsState.cacheAutoKeepaliveAllowCold = true;
  const allowed = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 1);
  assert.equal(allowed[0].sent, true);
  const after = await rpc('cacheGuard.state', { conversationId: 'conv-cold-tick' });
  assert.equal(after.allowCold, true);
  await host();
});

test('host keepalive tick verifies latest parsed conversation state instead of renderer snapshot', async t => {
  const dataDir = makeDir(t);
  const now = Date.now();
  const statePath = join(dataDir, 'cache-session-state.json');
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-verify': {
        override: true,
        enabled: true,
        maxCount: 5,
        roundUsed: 0,
        totalUsed: 0,
        lastUserAnchor: null,
        lastKeepaliveTs: 0,
        lastRequestTs: now - 280_000,
        idleBlockedCount: 0,
        idleSavedTokens: 0,
        consecutiveShortColdMisses: 0,
        coldMissTripped: false,
        pendingColdCheck: null,
        pendingAckUntilTs: 0,
        idleDetectedCount: 0
      }
    }
  }, statePath);
  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: false,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0,
    cacheAutoKeepaliveAllowCold: false
  };
  let parsed = {
    conversationId: 'conv-verify',
    contextWindow: { usedTokens: 500 },
    steps: [],
    progress: { status: 'complete', archived: false }
  };
  let failParse = false;
  const sent = [];
  const { host, rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => {
      if (failParse) throw new Error('unreadable session');
      return { ...parsed, conversationId: id };
    },
    sendKeepalivePrompt: async payload => {
      sent.push(payload);
      return { ok: true };
    },
    keepaliveTickMs: 60_000
  });
  const initial = await rpc('cacheGuard.state', { conversationId: 'conv-verify' });
  assert.equal(initial.ok, true);
  assert.equal(initial.allowCold, false);

  parsed = { ...parsed, progress: { status: 'running', archived: false } };
  let results = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 0);
  assert.equal(results[0].sent, false);
  assert.equal(results[0].reason, 'running');

  parsed = { ...parsed, progress: { status: 'canceling', archived: false } };
  results = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 0);
  assert.equal(results[0].reason, 'running');

  parsed = { ...parsed, progress: { status: 'complete', archived: true }, isSubagent: false, terminated: false };
  results = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 0);
  assert.equal(results[0].reason, 'archived');

  parsed = { ...parsed, progress: { status: 'complete', archived: false }, isSubagent: true, terminated: false };
  results = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 0);
  assert.equal(results[0].reason, 'subagent');

  parsed = { ...parsed, progress: { status: 'complete', archived: false }, isSubagent: false, terminated: true };
  results = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 0);
  assert.equal(results[0].reason, 'terminated');

  parsed = { ...parsed, progress: { status: 'complete', archived: false }, isSubagent: false, terminated: false, killed: true };
  results = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 0);
  assert.equal(results[0].reason, 'terminated');

  failParse = true;
  results = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 0);
  assert.equal(results[0].sent, false);
  assert.equal(results[0].reason, 'unverified');

  failParse = false;
  parsed = {
    conversationId: 'conv-verify',
    contextWindow: { usedTokens: 500 },
    steps: [],
    progress: { status: 'complete', archived: false },
    isSubagent: false,
    terminated: false,
    killed: false
  };
  results = await host.cacheGuard.tickKeepalive();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].conversationId, 'conv-verify');
  assert.equal(results[0].sent, true);
  await host();
});

test('host keepalive surfaces recordKeepaliveSent persistence failures without swallowing them', async t => {
  const dataDir = makeDir(t);
  const now = Date.now();
  const statePath = join(dataDir, 'cache-session-state.json');
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-record-fail': {
        override: true,
        enabled: true,
        maxCount: 3,
        roundUsed: 0,
        totalUsed: 0,
        lastUserAnchor: null,
        lastKeepaliveTs: 0,
        lastRequestTs: now - 280_000,
        idleBlockedCount: 0,
        idleSavedTokens: 0,
        consecutiveShortColdMisses: 0,
        coldMissTripped: false,
        pendingColdCheck: null,
        pendingAckUntilTs: 0,
        idleDetectedCount: 0
      }
    }
  }, statePath);
  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0,
    cacheAutoKeepaliveAllowCold: false
  };
  const sent = [];
  const { host, rpc, statuses } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 500 }, steps: [] }),
    sendKeepalivePrompt: async payload => {
      sent.push(payload);
      return { ok: true };
    },
    keepaliveTickMs: 60_000
  });
  const initial = await rpc('cacheGuard.state', { conversationId: 'conv-record-fail' });
  assert.equal(initial.ok, true);

  chmodSync(statePath, 0o444);
  let results;
  try {
    results = await host.cacheGuard.tickKeepalive();
  } finally {
    chmodSync(statePath, 0o666);
  }
  assert.equal(sent.length, 1);
  assert.equal(results.length, 1);
  assert.equal(results[0].sent, false);
  assert.equal(results[0].error?.code, 'KEEPALIVE_RECORD_FAILED');
  const after = await rpc('cacheGuard.state', { conversationId: 'conv-record-fail' });
  assert.equal(after.lastKeepaliveResult.ok, false);
  assert.equal(after.lastKeepaliveResult.code, 'KEEPALIVE_RECORD_FAILED');
  assert.ok(statuses.some(line => line.includes('自动续温发送失败') && line.includes('KEEPALIVE_RECORD_FAILED')));
  await host();
});

test('host keepalive maps independent sender skip error codes into lastKeepaliveResult', async t => {
  const dataDir = makeDir(t);
  const now = Date.now();
  const statePath = join(dataDir, 'cache-session-state.json');
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-skip': {
        override: true,
        enabled: true,
        maxCount: 3,
        roundUsed: 0,
        totalUsed: 0,
        lastUserAnchor: null,
        lastKeepaliveTs: 0,
        lastRequestTs: now - 280_000,
        idleBlockedCount: 0,
        idleSavedTokens: 0,
        consecutiveShortColdMisses: 0,
        coldMissTripped: false,
        pendingColdCheck: null,
        pendingAckUntilTs: 0,
        idleDetectedCount: 0
      }
    }
  }, statePath);
  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0,
    cacheAutoKeepaliveAllowCold: false
  };
  const { host, rpc } = await startHost(t, {
    dataDir,
    settingsState,
    parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 500 }, steps: [] }),
    sendKeepalivePrompt: async () => ({
      ok: false,
      code: 'keepalive-skipped-archived',
      error: 'Archived conversation keepalive suppressed'
    }),
    keepaliveTickMs: 60_000
  });
  const stateBefore = await rpc('cacheGuard.state', { conversationId: 'conv-skip' });
  assert.equal(stateBefore.ok, true);
  const results = await host.cacheGuard.tickKeepalive();
  assert.equal(results[0].sent, false);
  assert.equal(results[0].error?.code, 'keepalive-skipped-archived');
  const state = await rpc('cacheGuard.state', { conversationId: 'conv-skip' });
  assert.equal(state.lastKeepaliveResult.ok, false);
  assert.equal(state.lastKeepaliveResult.code, 'keepalive-skipped-archived');
  assert.equal(state.lastKeepaliveResult.message, 'Archived conversation keepalive suppressed');
  await host();
});

test('host suppresses keepalive for archived annotations, recovers when unarchived, and stops retrying skipped conversations', async t => {
  const dataDir = makeDir(t);
  const appDataDir = makeDir(t);
  const annDir = join(appDataDir, 'annotations');
  mkdirSync(annDir, { recursive: true });
  const annPath = join(annDir, 'conv-ann-arch.pbtxt');
  writeFileSync(annPath, 'title:"Chat"  archived:true  archival_status_timestamp:{seconds:1798036918  nanos:1}', 'utf8');

  const statePath = join(dataDir, 'cache-session-state.json');
  const now = Date.now();
  const baseSession = {
    override: true,
    enabled: true,
    maxCount: 3,
    roundUsed: 0,
    totalUsed: 0,
    lastUserAnchor: null,
    lastKeepaliveTs: 0,
    lastRequestTs: now - 280_000,
    idleBlockedCount: 0,
    idleSavedTokens: 0,
    consecutiveShortColdMisses: 0,
    coldMissTripped: false,
    pendingColdCheck: null,
    pendingAckUntilTs: 0,
    idleDetectedCount: 0
  };
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-ann-arch': { ...baseSession },
      'conv-skip-once': { ...baseSession }
    }
  }, statePath);

  const settingsState = {
    enabled: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 0,
    cacheAutoKeepaliveAllowCold: false
  };
  const sendCalls = [];
  const { host, rpc } = await startHost(t, {
    dataDir,
    env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    settingsState,
    parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 500 }, steps: [] }),
    sendKeepalivePrompt: async ({ conversationId }) => {
      sendCalls.push(conversationId);
      if (conversationId === 'conv-skip-once') {
        return {
          ok: false,
          code: 'keepalive-skipped-archived',
          skipped: true,
          error: 'Archived conversation keepalive suppressed'
        };
      }
      return { ok: true };
    },
    keepaliveTickMs: 60_000
  });

  await rpc('cacheGuard.state', { conversationId: 'conv-ann-arch' });
  await rpc('cacheGuard.state', { conversationId: 'conv-skip-once' });

  const first = await host.cacheGuard.tickKeepalive();
  assert.equal(first.find(item => item.conversationId === 'conv-ann-arch').reason, 'archived');
  assert.equal(first.find(item => item.conversationId === 'conv-ann-arch').sent, false);
  assert.equal(first.find(item => item.conversationId === 'conv-skip-once').error?.code, 'keepalive-skipped-archived');
  assert.deepEqual(sendCalls, ['conv-skip-once']);

  const second = await host.cacheGuard.tickKeepalive();
  assert.equal(second.find(item => item.conversationId === 'conv-skip-once').reason, 'archived');
  assert.equal(second.find(item => item.conversationId === 'conv-skip-once').sent, false);
  assert.deepEqual(sendCalls, ['conv-skip-once']);

  writeFileSync(annPath, 'title:"Chat"  archived:false  archival_status_timestamp:{seconds:1798037000  nanos:1}', 'utf8');
  const third = await host.cacheGuard.tickKeepalive();
  assert.equal(third.find(item => item.conversationId === 'conv-ann-arch').sent, true);
  assert.deepEqual(sendCalls, ['conv-skip-once', 'conv-ann-arch']);

  await host();
});

test('host marks skipped candidate when sender throws skip error code and keeps local archived precedence', async t => {
  const dataDir = makeDir(t);
  const appDataDir = makeDir(t);
  const annDir = join(appDataDir, 'annotations');
  mkdirSync(annDir, { recursive: true });
  writeFileSync(join(annDir, 'conv-conflict.pbtxt'), 'title:"Conflict"  archived:true', 'utf8');

  const statePath = join(dataDir, 'cache-session-state.json');
  const now = Date.now();
  const baseSession = {
    override: true,
    enabled: true,
    maxCount: 3,
    roundUsed: 0,
    totalUsed: 0,
    lastUserAnchor: null,
    lastKeepaliveTs: 0,
    lastRequestTs: now - 280_000,
    idleBlockedCount: 0,
    idleSavedTokens: 0,
    consecutiveShortColdMisses: 0,
    coldMissTripped: false,
    pendingColdCheck: null,
    pendingAckUntilTs: 0,
    idleDetectedCount: 0
  };
  saveCacheSessionStore({
    version: 1,
    sessions: {
      'conv-conflict': { ...baseSession },
      'conv-throw-term': { ...baseSession }
    }
  }, statePath);

  const sendCalls = [];
  const { host, rpc } = await startHost(t, {
    dataDir,
    env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    settingsState: {
      enabled: true,
      cacheTtlMinutes: 5,
      cacheAutoKeepalive: true,
      cacheAutoKeepaliveMaxCount: 1,
      cacheAutoKeepaliveLeadSec: 60,
      cacheAutoKeepaliveMinPercent: 0,
      cacheAutoKeepaliveAllowCold: false
    },
    parseSessionData: id => ({ conversationId: id, progress: { archived: false }, contextWindow: { usedTokens: 500 }, steps: [] }),
    sendKeepalivePrompt: async ({ conversationId }) => {
      sendCalls.push(conversationId);
      throw Object.assign(new Error('Terminated conversation keepalive suppressed'), { code: 'keepalive-skipped-terminated' });
    },
    keepaliveTickMs: 60_000
  });

  await rpc('cacheGuard.state', { conversationId: 'conv-conflict' });
  await rpc('cacheGuard.state', { conversationId: 'conv-throw-term' });

  const first = await host.cacheGuard.tickKeepalive();
  assert.equal(first.find(item => item.conversationId === 'conv-conflict').reason, 'archived');
  assert.equal(first.find(item => item.conversationId === 'conv-throw-term').error?.code, 'keepalive-skipped-terminated');
  assert.deepEqual(sendCalls, ['conv-throw-term']);

  const second = await host.cacheGuard.tickKeepalive();
  assert.equal(second.find(item => item.conversationId === 'conv-throw-term').reason, 'terminated');
  assert.deepEqual(sendCalls, ['conv-throw-term']);

  await host();
});
