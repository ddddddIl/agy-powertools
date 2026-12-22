import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createCacheGuardRequestHandler, createCacheGuardService, startNativeIntegration } from '../lib/native-host.mjs';
import { getSessionState, recordKeepaliveSent, saveCacheSessionStore } from '../lib/cache-session-state.mjs';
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

function fakeRequest(method, url, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
  req.method = method;
  req.url = url;
  req.headers = headers;
  return req;
}

async function invokeHandler(handler, req) {
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
      return this;
    },
    end(chunk = '') {
      this.body = chunk ? String(chunk) : '';
      resolveDone();
      return this;
    }
  };
  const handled = await handler(req, res);
  if (handled) await done;
  return { handled, status: res.statusCode, headers: res.headers, json: res.body ? JSON.parse(res.body) : null };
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
    cacheAutoKeepaliveMinTokens: 10000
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
  assert.equal(initial.minTokens, 10000);
  assert.equal(initial.roundUsed, 0);
  assert.equal(initial.totalUsed, 0);
  assert.equal(initial.lastRequestTs, latestBustTs);
  assert.equal(initial.lastKeepaliveTs, 0);
  assert.equal(initial.idleBlockedCount, 0);
  assert.equal(initial.idleSavedTokens, 0);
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
});

test('cache guard HTTP handler serves state, override, reset with CORS and JSON errors', async t => {
  const dataDir = makeDir(t);
  const service = createCacheGuardService({
    dataDir,
    settings: makeSettings({ enabled: true, cacheTtlMinutes: 10, cacheAutoKeepalive: true, cacheAutoKeepaliveMaxCount: 2 }),
    parseSessionData: () => ({ steps: bustSteps })
  });
  const handler = createCacheGuardRequestHandler({ service });

  const preflight = await invokeHandler(handler, fakeRequest('OPTIONS', '/api/cache-guard/state', undefined, { origin }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['Access-Control-Allow-Origin'], origin);
  assert.equal(preflight.headers['Access-Control-Allow-Methods'], 'GET, POST, OPTIONS');

  const state = await invokeHandler(handler, fakeRequest('GET', '/api/cache-guard/state?conversationId=conv-http', undefined, { origin }));
  assert.equal(state.status, 200);
  assert.equal(state.json.ok, true);
  assert.equal(state.json.conversationId, 'conv-http');
  assert.equal(state.json.ttlMinutes, 10);
  assert.equal(state.json.enabled, true);
  assert.equal(state.json.maxCount, 2);
  assert.equal(state.json.globalEnabled, true);
  assert.equal(state.json.globalMaxCount, 2);
  assert.equal(state.json.attribution.totalBusts, 1);
  assert.equal(state.headers['Access-Control-Allow-Origin'], origin);

  const postedState = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/state', { conversationId: 'conv-http' }));
  assert.equal(postedState.status, 200);
  assert.equal(Object.hasOwn(postedState.headers, 'Access-Control-Allow-Origin'), false);

  const foreignOrigin = await invokeHandler(handler, fakeRequest('GET', '/api/cache-guard/state?conversationId=conv-http', undefined, { origin: 'https://evil.example' }));
  assert.equal(foreignOrigin.status, 200);
  assert.equal(Object.hasOwn(foreignOrigin.headers, 'Access-Control-Allow-Origin'), false);

  const nullOrigin = await invokeHandler(handler, fakeRequest('OPTIONS', '/api/cache-guard/state', undefined, { origin: 'null' }));
  assert.equal(nullOrigin.status, 204);
  assert.equal(Object.hasOwn(nullOrigin.headers, 'Access-Control-Allow-Origin'), false);

  const nullOriginGet = await invokeHandler(handler, fakeRequest('GET', '/api/cache-guard/state?conversationId=conv-http', undefined, { origin: 'null' }));
  assert.equal(nullOriginGet.status, 200);
  assert.equal(Object.hasOwn(nullOriginGet.headers, 'Access-Control-Allow-Origin'), false);

  const override = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/override', { conversationId: 'conv-http', enabled: false, maxCount: 3 }));
  assert.equal(override.status, 200);
  assert.equal(override.json.override, true);
  assert.equal(override.json.enabled, false);
  assert.equal(override.json.maxCount, 3);
  assert.equal(override.json.globalEnabled, true);
  assert.equal(override.json.globalMaxCount, 2);

  const reset = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/reset', { conversationId: 'conv-http' }));
  assert.equal(reset.status, 200);
  assert.equal(reset.json.override, false);
  assert.equal(reset.json.enabled, true);
  assert.equal(reset.json.maxCount, 2);
  assert.equal(reset.json.globalEnabled, true);
  assert.equal(reset.json.globalMaxCount, 2);

  const invalid = await invokeHandler(handler, fakeRequest('GET', '/api/cache-guard/state?conversationId=../bad'));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.code, 'INVALID_CONVERSATION_ID');

  const badJson = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/override', '{bad'));
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.code, 'INVALID_JSON');

  const badEnabled = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/override', { conversationId: 'conv-http', enabled: 'false' }));
  assert.equal(badEnabled.status, 400);
  assert.equal(badEnabled.json.ok, false);

  const badMaxCount = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/override', { conversationId: 'conv-http', maxCount: 1.5 }));
  assert.equal(badMaxCount.status, 400);
  assert.equal(badMaxCount.json.ok, false);

  const arrayBody = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/override', [1, 2]));
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.json.ok, false);

  const wrongMethod = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/state', { conversationId: 'ok' }));
  assert.equal(wrongMethod.status, 200);
  const getOverride = await invokeHandler(handler, fakeRequest('GET', '/api/cache-guard/override'));
  assert.equal(getOverride.status, 405);
  assert.equal(getOverride.json.code, 'METHOD_NOT_ALLOWED');

  const notOurRoute = await invokeHandler(handler, fakeRequest('GET', '/api/status'));
  assert.equal(notOurRoute.handled, false);
});

test('cache guard HTTP handler rejects oversized bodies with 413 and keeps the connection drainable', async t => {
  const dataDir = makeDir(t);
  const service = createCacheGuardService({
    dataDir,
    settings: makeSettings({ enabled: true, cacheTtlMinutes: 5, cacheAutoKeepalive: false, cacheAutoKeepaliveMaxCount: 1 }),
    parseSessionData: () => ({ steps: [] })
  });
  const handler = createCacheGuardRequestHandler({ service });
  const oversized = await invokeHandler(handler, fakeRequest('POST', '/api/cache-guard/override', { conversationId: 'conv-big', enabled: true, padding: 'x'.repeat(70 * 1024) }));
  assert.equal(oversized.status, 413);
  assert.equal(oversized.json.ok, false);
  assert.equal(oversized.json.code, 'BODY_TOO_LARGE');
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

async function startHost(t, { dataDir, settingsState, parseSessionData, sendKeepalivePrompt, keepaliveTickMs = 50, env = {}, onStatus }) {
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
    line('Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: demo", duration=1ms'),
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
    'filesScanned', 'incomplete', 'logFound', 'mainLogFound', 'recognizedLines', 'restoredFromPersistence', 'unmatchedLines'
  ]);
  assert.equal(status.sources.restoredFromPersistence, false);
  assert.equal(status.incomplete, false);
  assert.equal(typeof status.risk.level, 'string');
  assert.equal(typeof status.risk.code, 'string');
  assert.equal(typeof status.risk.summary, 'string');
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
  assert.ok(reads.mock.callCount() > 0);

  const http = await invokeHandler(host.cacheGuard.handleHttpRequest, fakeRequest('GET', '/api/safety-monitor/status'));
  assert.equal(http.status, 200);
  assert.equal(http.json.enabled, true);
  assert.equal(http.json.parseStatus, 'ok');

  reads.mock.resetCalls();
  const unavailable = await host.safetyMonitor.status({ remote: true });
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(unavailable.ok, true);
  assert.equal(unavailable.enabled, true);
  assert.equal(unavailable.parseStatus, 'unavailable');
  assert.equal(unavailable.reason, 'remote');
  assert.deepEqual(unavailable.risk, { level: 'none', code: 'none', summary: '', actions: [] });
  assert.deepEqual(Object.keys(unavailable.sources).sort(), [
    'filesScanned', 'incomplete', 'logFound', 'mainLogFound', 'recognizedLines', 'restoredFromPersistence', 'unmatchedLines'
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

  settingsState.safetyMonitorEnabled = false;
  reads.mock.resetCalls();
  const disabled = await rpc('safetyMonitor.status');
  assert.equal(disabled.ok, true);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.parseStatus, 'disabled');
  assert.deepEqual(disabled.risk, { level: 'none', code: 'none', summary: '', actions: [] });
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
});

test('host RPC cacheGuard.state/override/reset share session state and HTTP handler', async t => {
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

  const http = await invokeHandler(host.cacheGuard.handleHttpRequest, fakeRequest('GET', '/api/cache-guard/state?conversationId=conv-rpc'));
  assert.equal(http.json.maxCount, 5);
  assert.equal(http.json.globalEnabled, false);
  assert.equal(http.json.globalMaxCount, 1);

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
    cacheAutoKeepaliveMinTokens: 0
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
    cacheAutoKeepaliveMinTokens: 0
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
    cacheAutoKeepaliveMinTokens: 0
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
