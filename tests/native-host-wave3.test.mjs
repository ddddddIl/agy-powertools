import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { atomicJson, installationPaths } from '../lib/lifecycle.mjs';
import { collectPackage, writePackage } from '../lib/package.mjs';
import {
  appendAutoAllowLog,
  nativeBundleHash,
  nativeSource,
  readAutoAllowLog,
  sanitizeAutoAllowLogEntry,
  startNativeIntegration
} from '../lib/native-host.mjs';
import { sshHostScope } from '../lib/credential-vault.mjs';
import { createSettingsStore, SETTINGS_EXPORT_FORMAT, SETTINGS_EXPORT_SCHEMA_VERSION } from '../lib/settings.mjs';

function createMockCdpClient({ origin, sshKind = '', sshHost = '', title = 'Antigravity', isBusy = () => false } = {}) {
  const listeners = new Set();
  const replies = [];
  const evals = [];
  const client = {
    listeners,
    replies,
    evals,
    onEvent(fn) { listeners.add(fn); },
    emit(event) { return Promise.all([...listeners].map(fn => fn(event))); },
    socket: { addEventListener() {}, close() {} },
    async send(method, params = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        evals.push(expr);
        if (expr.includes('navigator.userAgent')) {
          return {
            result: {
              value: {
                ua: 'Mozilla/5.0 Antigravity/2.34.0', isHub: true,
                sshKind,
                sshHost,
                title: sshHost ? `Proj - Antigravity (SSH: ${sshHost})` : title
              }
            }
          };
        }
        if (expr.includes('ssh.getState')) {
          return { result: { value: { sshHost, title: '' } } };
        }
        if (expr.includes('adapter.runningConversationIds()')) {
          return { result: { value: !isBusy() } };
        }
        if (expr.includes('globalThis.__agyPowertoolsReceive')) {
          const m = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
          if (m) replies.push({ id: Number(m[1]), payload: JSON.parse(m[2]) });
          return { result: { value: true } };
        }
        return { result: { value: false } };
      }
      return {};
    }
  };
  return {
    client,
    async attachContext(contextId = 10) {
      await client.emit({
        method: 'Runtime.executionContextCreated',
        params: { context: { id: contextId, origin, auxData: { isDefault: true, frameId: 'main-frame' } } }
      });
    },
    async rpc(id, body, contextId = 10) {
      await client.emit({
        method: 'Runtime.bindingCalled',
        params: { name: '__agyPowertoolsHost', executionContextId: contextId, payload: JSON.stringify({ id, ...body }) }
      });
      return replies.find(r => r.id === id)?.payload;
    }
  };
}

test('local subagent polling caches a full batch by file stamp', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-search-stats-'));
  const previousAppDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  let stop;
  t.after(() => {
    stop?.();
    if (previousAppDataDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = previousAppDataDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const conversationIds = Array.from({ length: 64 }, (_, i) => `sub-${i}`);
  const transcripts = new Map();
  for (const id of conversationIds) {
    const logs = join(dir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const transcript = join(logs, 'transcript.jsonl');
    transcripts.set(id, transcript);
    writeFileSync(transcript, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'say "hello"' }) + '\n');
  }
  mkdirSync(join(dir, 'conversations'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12391\n');
  const origin = 'https://127.0.0.1:5031';
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [
    { id: 'local-1', type: 'page', title: 'Antigravity', url: origin, webSocketDebuggerUrl: 'ws://127.0.0.1:12391/devtools/page/local' }
  ] }));
  const mock = createMockCdpClient({ origin });
  const parseSessionData = t.mock.fn(id => ({
    conversationId: id,
    telemetry: { stepCount: readFileSync(transcripts.get(id), 'utf8').trim().split('\n').length }
  }));
  stop = startNativeIntegration({
    portFile, dataDir: dir, onStatus() {}, parseSessionData,
    discover: async () => ['sampleNativeName'], connect: async () => mock.client
  });
  await stop.ready;
  await mock.attachContext();

  const request = { method: 'subagents.stats', conversationIds };
  const initial = await mock.rpc(1, request);
  assert.equal(Object.keys(initial.items).length, 64);
  assert.equal(parseSessionData.mock.callCount(), 64);
  assert.deepEqual(await mock.rpc(2, request), initial);
  assert.equal(parseSessionData.mock.callCount(), 64);

  appendFileSync(transcripts.get('sub-0'), '{"step_index":1,"type":"PLANNER_RESPONSE","content":"hello again"}\n');
  writeFileSync(join(dir, 'conversations', 'sub-1.db-wal'), 'WAL stamp');
  const updated = await mock.rpc(3, request);
  assert.equal(updated.items['sub-0'].telemetry.stepCount, 2);
  assert.deepEqual(parseSessionData.mock.calls.slice(64).map(call => call.arguments[0]), ['sub-0', 'sub-1']);
});

test('nativeSource parses cleanly with vm.Script, exports project dashboard helpers, and inlines auto-allow helpers', () => {
  const origin = 'https://127.0.0.1:5000';
  const source = nativeSource(origin, ['sampleNativeName']);
  assert.doesNotThrow(() => new vm.Script(source));
  assert.ok(source.includes('function installAutoAllow('));
  assert.ok(source.includes('function classifyApprovalCard('));
  assert.ok(source.includes('function sanitizeAutoAllowLogEntry('));
  assert.ok(source.includes('projectIdentity,summarizeProjects,distributionProjects'));

  // Execute only the dashboard/helper bootstrap IIFE to verify runtime exports
  const ctx = vm.createContext({
    location: { origin },
    window: null,
    top: null,
    document: {},
    setTimeout: () => 0,
    console
  });
  ctx.window = ctx;
  ctx.top = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(source, ctx);

  assert.equal(typeof ctx.__agyDashboard?.projectIdentity, 'function');
  assert.equal(typeof ctx.__agyDashboard?.summarizeProjects, 'function');
  assert.equal(typeof ctx.__agyDashboard?.distributionProjects, 'function');

  const summary = ctx.__agyDashboard.summarizeProjects([
    { projectPath: '/srv/alpha', inputTokens: 100, cacheReadTokens: 50, outputTokens: 20, costUsd: 0.05, timestampMs: Date.now(), conversationId: 'c1' },
    { projectPath: '/srv/beta', inputTokens: 300, cacheReadTokens: 0, outputTokens: 10, costUsd: 0.1, timestampMs: Date.now(), conversationId: 'c2' }
  ]);
  assert.equal(summary.length, 2);
  assert.equal(summary[0].name, 'beta');
  const dist = ctx.__agyDashboard.distributionProjects(summary, { metric: 'tokens', limit: 1 });
  assert.equal(dist.length, 2);
  assert.equal(dist[0].name, 'beta');
  assert.equal(dist[1].id, '__other__');

  // Verify owned host/fs files contain zero forbidden middle dots
  for (const rel of ['lib/native-host.mjs', 'lib/atomic-fs.mjs']) {
    const content = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    for (const dot of ['\u00b7', '\u2022', '\u2027', '\u30fb']) {
      assert.equal(content.includes(dot), false, `${rel} must not contain forbidden middle dot`);
    }
  }
});

test('autoAllow.log / autoAllow.history RPCs sanitize entries, rotate JSONL at 200 lines, and reject invalid events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-autoallow-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12391\n');
  const originalFetch = globalThis.fetch;
  const targets = [
    { id: 'local-1', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5031/c/c-1', webSocketDebuggerUrl: 'ws://127.0.0.1:12391/devtools/page/local' }
  ];
  globalThis.fetch = async () => ({ json: async () => targets });
  const mock = createMockCdpClient({ origin: 'https://127.0.0.1:5031' });
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: dir,
      onStatus() {},
      parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 0, maxTokens: 1000, models: [] }, telemetry: {}, turns: [], requests: [], errors: [], progress: { status: 'complete', tasks: [] } }),
      discover: async () => ['sampleNativeName'],
      connect: async () => mock.client
    });
    await stop.ready;
    await mock.attachContext();

    // Empty history initially
    const emptyHist = await mock.rpc(1, { method: 'autoAllow.history' });
    assert.deepEqual(emptyHist, { ok: true, items: [] });

    // Invalid event rejected cleanly
    const bad = await mock.rpc(2, { method: 'autoAllow.log', entry: { event: 'unknown-event' } });
    assert.deepEqual(bad, { ok: false, entry: null });

    // Valid entry strips control characters and forbidden middle dots
    const logged = await mock.rpc(3, {
      method: 'autoAllow.log',
      entry: {
        event: 'approved',
        conversationId: 'conv-1',
        mode: 'options',
        scope: 'once',
        optionKind: 'once',
        turboOnly: true,
        attempt: 1,
        optionText: 'Yes, allow once\n\u00b7clean',
        promptSummary: 'Run\r\ncommand \u2022 safe'
      }
    });
    assert.equal(logged.ok, true);
    assert.equal(logged.entry.event, 'approved');
    assert.equal(logged.entry.conversationId, 'conv-1');
    assert.equal(logged.entry.optionText.includes('\u00b7'), false);
    assert.equal(logged.entry.promptSummary.includes('\u2022'), false);
    assert.equal(logged.entry.promptSummary.includes('\n'), false);

    // Direct helper export sanity
    assert.equal(sanitizeAutoAllowLogEntry({ event: 'skipped', reason: 'not-turbo' }).event, 'skipped');

    // Fill 205 entries to verify rotation to latest 200
    for (let i = 0; i < 205; i++) {
      appendAutoAllowLog(dir, { event: 'skipped', reason: 'not-turbo', promptSummary: `entry-${i}` });
    }
    const allStored = readAutoAllowLog(dir, { limit: 0 });
    assert.equal(allStored.length, 200);
    assert.equal(allStored[0].promptSummary, 'entry-5');
    assert.equal(allStored.at(-1).promptSummary, 'entry-204');

    const hist5 = await mock.rpc(4, { method: 'autoAllow.history', limit: 5 });
    assert.equal(hist5.ok, true);
    assert.equal(hist5.items.length, 5);
    assert.equal(hist5.items[0].promptSummary, 'entry-200');
    assert.equal(hist5.items[4].promptSummary, 'entry-204');

    // Limit > 200 clamped cleanly
    const histMax = await mock.rpc(5, { method: 'autoAllow.history', limit: 999 });
    assert.equal(histMax.ok, true);
    assert.equal(histMax.items.length, 200);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #168 launcher.windowsDirect* RPCs forward options and work with real inspector & overrides', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-winlaunch-'));
  const fakeHome = join(dir, 'home');
  const fakePluginDir = join(dir, 'plugin');
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12392\n');
  const originalFetch = globalThis.fetch;
  const targets = [
    { id: 'local-1', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5032/c/c-win', webSocketDebuggerUrl: 'ws://127.0.0.1:12392/devtools/page/local' }
  ];
  globalThis.fetch = async () => ({ json: async () => targets });
  const mock1 = createMockCdpClient({ origin: 'https://127.0.0.1:5032' });
  const mock2 = createMockCdpClient({ origin: 'https://127.0.0.1:5032' });
  let stop1;
  let stop2;
  try {
    // 1. Real launcher.mjs inspect/reveal on non-win32 returns supported: false cleanly
    stop1 = startNativeIntegration({
      portFile,
      dataDir: dir,
      home: fakeHome,
      pluginDir: fakePluginDir,
      platform: 'linux',
      env: { PATH: '' },
      onStatus() {},
      parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 0, maxTokens: 1000, models: [] }, telemetry: {}, turns: [], requests: [], errors: [], progress: { status: 'complete', tasks: [] } }),
      discover: async () => ['sampleNativeName'],
      connect: async () => mock1.client
    });
    await stop1.ready;
    await mock1.attachContext();

    const linuxStatus = await mock1.rpc(1, { method: 'launcher.windowsDirectStatus' });
    assert.equal(linuxStatus.supported, false);
    assert.equal(linuxStatus.exists, false);
    const linuxReveal = await mock1.rpc(2, { method: 'launcher.windowsDirectReveal' });
    assert.equal(linuxReveal.ok, false);
    assert.equal(linuxReveal.supported, false);
    assert.equal(linuxReveal.reason, 'not-win32');
    await stop1();
    stop1 = null;

    // 2. Override verifies exact parameter forwarding for all 4 Windows Direct Launcher RPCs
    const calls = [];
    const customEnv = { LOCALAPPDATA: join(fakeHome, 'AppData', 'Local') };
    stop2 = startNativeIntegration({
      portFile,
      dataDir: dir,
      home: fakeHome,
      pluginDir: fakePluginDir,
      platform: 'win32',
      env: customEnv,
      onStatus() {},
      parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 0, maxTokens: 1000, models: [] }, telemetry: {}, turns: [], requests: [], errors: [], progress: { status: 'complete', tasks: [] } }),
      windowsLauncher: {
        inspect(opts) { calls.push(['inspect', opts]); return { supported: true, exists: false, optIn: false, shortcutPath: join(fakeHome, 'Desktop', 'Antigravity (Powertools).lnk') }; },
        create(opts) { calls.push(['create', opts]); return { ok: true, supported: true, created: true, exists: true, optIn: true, shortcutPath: join(fakeHome, 'Desktop', 'Antigravity (Powertools).lnk') }; },
        reveal(opts) { calls.push(['reveal', opts]); return { ok: true, supported: true, revealed: true, exists: true, shortcutPath: join(fakeHome, 'Desktop', 'Antigravity (Powertools).lnk') }; },
        remove(opts) { calls.push(['remove', opts]); return { ok: true, supported: true, removed: true, exists: false, optIn: false, shortcutPath: join(fakeHome, 'Desktop', 'Antigravity (Powertools).lnk') }; }
      },
      discover: async () => ['sampleNativeName'],
      connect: async () => mock2.client
    });
    await stop2.ready;
    await mock2.attachContext();

    const st = await mock2.rpc(10, { method: 'launcher.windowsDirectStatus' });
    assert.equal(st.supported, true);
    const cr = await mock2.rpc(11, { method: 'launcher.windowsDirectCreate' });
    assert.equal(cr.ok, true);
    assert.equal(cr.created, true);
    const rv = await mock2.rpc(12, { method: 'launcher.windowsDirectReveal' });
    assert.equal(rv.ok, true);
    assert.equal(rv.revealed, true);
    const rm = await mock2.rpc(13, { method: 'launcher.windowsDirectRemove' });
    assert.equal(rm.ok, true);
    assert.equal(rm.removed, true);

    assert.deepEqual(calls.map(c => c[0]), ['inspect', 'create', 'reveal', 'remove']);
    assert.equal(calls[0][1].platform, 'win32');
    assert.equal(calls[0][1].home, fakeHome);
    assert.equal(calls[0][1].env, customEnv);
    assert.equal(calls[0][1].dataDir, dir);
    assert.equal(calls[0][1].pluginDir, fakePluginDir);
    assert.equal(calls[1][1].pluginDir, fakePluginDir);
    assert.equal(calls[2][1].dataDir, dir);
    assert.equal(calls[3][1].dataDir, dir);
  } finally {
    await stop1?.();
    await stop2?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #175 title auto-renamer has zero idle cost when disabled, renames new titles when enabled, syncs on all settings/provider changes, and stops on shutdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-titlerename-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12393\n');
  const originalFetch = globalThis.fetch;
  const targets = [
    { id: 'local-1', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5033/c/c-title', webSocketDebuggerUrl: 'ws://127.0.0.1:12393/devtools/page/local' }
  ];
  globalThis.fetch = async () => ({ json: async () => targets });

  let serviceFetchCalls = 0;
  let purgeCacheCalls = 0;
  const translateCalls = [];
  const convUpdates = [];
  const convStore = new Map([
    ['old-conv', { id: 'old-conv', metadata: { createTime: new Date(Date.now() - 3600_000).toISOString() }, annotations: { title: 'Old English Title' } }],
    ['new-conv', { id: 'new-conv', metadata: { createTime: new Date(Date.now() + 60_000).toISOString() }, annotations: { title: 'New English Title' } }]
  ]);

  const mock1 = createMockCdpClient({ origin: 'https://127.0.0.1:5033' });
  const mock2 = createMockCdpClient({ origin: 'https://127.0.0.1:5033' });
  let stop1;
  let stop2;
  try {
    // 1. End-to-end with real createConversationTitleAutoRenamer
    stop1 = startNativeIntegration({
      portFile,
      dataDir: dir,
      env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:51234', ANTIGRAVITY_CSRF_TOKEN: 'host-csrf' },
      onStatus() {},
      parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 0, maxTokens: 1000, models: [] }, telemetry: {}, turns: [], requests: [], errors: [], progress: { status: 'complete', tasks: [] } }),
      translator: {
        purgeCache() { purgeCacheCalls += 1; },
        async translate(opts) {
          translateCalls.push(opts);
          return { ok: true, text: `ZH:${opts.text}`, cached: false, skipped: false, engine: opts.engine };
        }
      },
      conversationServiceFetcher: async (url, init) => {
        serviceFetchCalls += 1;
        const method = String(url).split('/').pop();
        const body = JSON.parse(init.body || '{}');
        if (method === 'ListConversations') {
          return { ok: true, status: 200, async json() { return { conversations: [...convStore.values()] }; } };
        }
        if (method === 'GetConversation') {
          return { ok: true, status: 200, async json() { return convStore.get(body.conversationId); } };
        }
        if (method === 'UpdateConversation') {
          convUpdates.push(body);
          const conv = convStore.get(body.conversationId);
          conv.annotations = { ...conv.annotations, ...body.annotations };
          return { ok: true, status: 200, async json() { return conv; } };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      discover: async () => ['sampleNativeName'],
      connect: async () => mock1.client
    });
    await stop1.ready;
    await mock1.attachContext();

    // Disabled by default -> ZERO ConversationService calls and no state file
    assert.equal(serviceFetchCalls, 0);
    assert.equal(existsSync(join(dir, 'title-translate-state.json')), false);

    // Enable betaSidebarTitleTranslate independently
    purgeCacheCalls = 0;
    const enabled = await mock1.rpc(1, {
      method: 'settings.set',
      settings: { language: 'zh-CN', betaThinkingTranslate: false, betaThinkingTrigger: 'manual', betaSidebarTitleTranslate: true }
    });
    assert.equal(enabled.betaSidebarTitleTranslate, true);

    await stop1.pollTitleRenamer();
    assert.equal(convStore.get('old-conv').annotations.title, 'Old English Title');
    assert.equal(convStore.get('new-conv').annotations.title, 'ZH:New English Title');
    assert.equal(convUpdates.length, 1);
    assert.equal(translateCalls.at(-1).useCache, false);
    assert.equal(translateCalls.at(-1).kind, 'title');
    assert.equal(existsSync(join(dir, 'title-translate-state.json')), true);

    // Disabling betaSidebarTitleTranslate must not purge thinking translation cache
    purgeCacheCalls = 0;
    await mock1.rpc(2, { method: 'settings.set', settings: { betaSidebarTitleTranslate: false } });
    assert.equal(purgeCacheCalls, 0);

    await stop1();
    stop1 = null;

    // 2. Lifecycle spy verifying sync() on startup + all 5 mutation RPCs, and stop() on shutdown
    let syncCount = 0;
    let stopCount = 0;
    const retitled = [];
    const dir2 = join(dir, 'spy');
    stop2 = startNativeIntegration({
      portFile,
      dataDir: dir2,
      onStatus() {},
      parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 0, maxTokens: 1000, models: [] }, telemetry: {}, turns: [], requests: [], errors: [], progress: { status: 'complete', tasks: [] } }),
      titleRenamer: {
        sync() { syncCount += 1; },
        stop() { stopCount += 1; },
        async pollOnce() { return { ok: true, renamed: 0 }; },
        async retitleConversation(id) { retitled.push(id); return { ok: true }; }
      },
      aiProvidersStore: {
        list: () => [],
        get: () => null,
        resolveModel: () => ({ ok: false }),
        upsert: p => ({ ok: true, provider: { id: 'p1', ...p }, providers: [{ id: 'p1', ...p }] }),
        remove: () => ({ removed: true, providers: [] })
      },
      discover: async () => ['sampleNativeName'],
      connect: async () => mock2.client
    });
    await stop2.ready;
    await mock2.attachContext();

    assert.equal(syncCount, 1, 'sync() called once on startup');
    assert.equal((await mock2.rpc(90, { method: 'beta.retitleConversation' })).code, 'no-conversation');
    assert.equal((await mock2.rpc(91, { method: 'beta.retitleConversation', conversationId: '../invalid' })).code, 'no-conversation');
    assert.deepEqual(retitled, []);
    assert.equal((await mock2.rpc(92, { method: 'beta.retitleConversation', conversationId: 'explicit-conversation' })).ok, true);
    assert.deepEqual(retitled, ['explicit-conversation']);

    await mock2.rpc(10, { method: 'settings.set', settings: { compact: false } });
    assert.equal(syncCount, 2, 'sync() called on settings.set');

    await mock2.rpc(11, { method: 'settings.reset' });
    assert.equal(syncCount, 3, 'sync() called on settings.reset');

    const importRes = await mock2.rpc(12, {
      method: 'settings.import',
      payload: {
        format: SETTINGS_EXPORT_FORMAT,
        schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
        settings: { compact: true }
      }
    });
    assert.equal(importRes.appliedCount, 1);
    assert.equal(syncCount, 4, 'sync() called on settings.import');

    const savedProv = await mock2.rpc(13, {
      method: 'beta.providerSave',
      provider: { name: 'Local', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '' }
    });
    assert.equal(savedProv.ok, true);
    assert.equal(syncCount, 5, 'sync() called on beta.providerSave');

    const delProv = await mock2.rpc(14, { method: 'beta.providerDelete', providerId: 'p1' });
    assert.equal(delProv.ok, true);
    assert.equal(syncCount, 6, 'sync() called on beta.providerDelete');

    assert.equal(stopCount, 0);
    await stop2();
    stop2 = null;
    assert.equal(stopCount, 1, 'stop() called cleanly on shutdown');
  } finally {
    await stop1?.();
    await stop2?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #171 native host isolates SSH accounts & quota samples, routes all accounts.* RPCs per host, defers auto-switch across shared busy scopes, and preserves v2.18.0 RPCs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-ssh-accts-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12349\n');
  const originalFetch = globalThis.fetch;
  const targets = [
    { id: 'local-1', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5021/c/c-local', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/local' },
    { id: 'ssh-1', type: 'page', title: 'Proj - Antigravity (SSH: myserver)', url: 'https://127.0.0.1:5022/c/c-remote', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/ssh' },
    { id: 'ssh-unresolved', type: 'page', title: 'Loading - Antigravity', url: 'https://127.0.0.1:5023/c/c-pending', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/ssh-unresolved' },
    { id: 'ssh-alias', type: 'page', title: 'Other - Antigravity (SSH: alias)', url: 'https://127.0.0.1:5024/c/c-other', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/ssh-alias' }
  ];
  globalThis.fetch = async () => ({ json: async () => targets });

  const localCalls = [];
  const sshCalls = [];
  const clientsByEndpoint = new Map();
  const now = Date.now();
  const serverScopes = ['a'.repeat(64)];
  let aliasScopes = serverScopes;
  let aliasBusy = true;
  let remoteRev = 'initial-ssh-revision';
  const stateRevisions = [];
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: dir,
      env: { ANTIGRAVITY_APP_DATA_DIR: join(dir, 'local-app-data') },
      onStatus() {},
      parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 0, maxTokens: 1000, models: [] }, telemetry: {}, turns: [], requests: [], errors: [], progress: { status: 'complete', tasks: [] } }),
      detectProxies: async () => ({ ok: true, candidates: [{ url: 'http://127.0.0.1:7890' }] }),
      externalAgent: {
        async listWorkers() { return { ok: true, workers: [{ id: 'codex' }] }; },
        getWorkerStatus() { return { ok: true, sessions: [] }; }
      },
      accountsStore: {
        list() { localCalls.push('list'); return { activeId: 'local-a', accounts: [{ id: 'local-a', email: 'local@example.com' }], vaultSupported: true }; },
        syncActive() { localCalls.push('syncActive'); return { activeId: 'local-a', accounts: [], vaultSupported: true, canRecordQuota: true, confirmedQuotaEmail: 'local@example.com' }; },
        canRecordQuota() { return true; }
      },
      remoteTelemetry: {
        async state(_host, { knownRev }) {
          stateRevisions.push(knownRev);
          if (knownRev === remoteRev) return { unchanged: true, rev: remoteRev };
          return {
            rev: remoteRev,
            conversationId: 'c-remote',
            contextWindow: { usedTokens: 100, maxTokens: 1000, models: [] },
            telemetry: {},
            turns: [],
            requests: [],
            errors: [],
            progress: { status: 'complete', tasks: [] },
            remoteAccount: { email: 'remote@example.com', tokenMtimeMs: now - 30_000 },
            remoteAccountTimeline: [{ email: 'remote@example.com', sinceMs: now - 30_000 }]
          };
        },
        async accountInspect() { return { credentialScopes: aliasScopes }; },
        async dashboard() {
          return {
            remoteAccount: { email: 'remote@example.com', tokenMtimeMs: now - 30_000 },
            remoteAccountTimeline: [{ email: 'remote@example.com', sinceMs: now - 30_000 }],
            requests: [
              { id: 'before-login', model: 'Gemini 4 Neon (High)', inputTokens: 1000, timestampMs: now - 60_000 },
              { id: 'after-login', model: 'Gemini 4 Neon (High)', inputTokens: 1000, timestampMs: now - 1000 }
            ]
          };
        }
      },
      sshHostAccountsStore: {
        async list(host) { sshCalls.push(['list', host]); return { isRemoteSsh: true, sshHost: host, sshManaged: true, vaultSupported: true, activeId: 'ssh-a', accounts: [{ id: 'ssh-a', email: 'remote@example.com' }] }; },
        async syncActive(host, snap, opts) { sshCalls.push(['syncActive', host, snap?.email, opts?.windowStartedAtMs]); return { isRemoteSsh: true, sshHost: host, sshManaged: true, vaultSupported: true, activeId: 'ssh-a', accounts: [{ id: 'ssh-a', email: snap?.email || '' }] }; },
        async prepareAdd(host, opts) { sshCalls.push(['prepareAdd', host, opts?.pendingAlias]); return { ok: true, sshHost: host }; },
        async completeAdd(host, opts) { sshCalls.push(['completeAdd', host, opts?.email]); return { ok: true, sshHost: host, sshReconnectRequired: true }; },
        async switchAccount(host, id, { auto, canAutoSwitch }) {
          if (auto && !await canAutoSwitch(serverScopes)) return { autoSwitchDeferred: true };
          sshCalls.push(['switchAccount', host, id]);
          return { ok: true, sshReconnectRequired: true, sshHost: host, isRemoteSsh: true, sshManaged: true, activeId: id, accounts: [] };
        },
        async renameAccount(host, id, alias) { sshCalls.push(['renameAccount', host, id, alias]); return { ok: true }; },
        async setDisabled(host, id, disabled) { sshCalls.push(['setDisabled', host, id, disabled]); return { ok: true }; },
        async reorderAccounts(host, ids) { sshCalls.push(['reorderAccounts', host, ids]); return { ok: true }; },
        async refreshCredentials(host, opts) { sshCalls.push(['refreshCredentials', host, opts?.accountId]); return { ok: true }; },
        async refreshLocalQuotas(host, opts) { sshCalls.push(['refreshLocalQuotas', host, opts?.accountId]); return { ok: true }; },
        async removeAccount(host, id) { sshCalls.push(['removeAccount', host, id]); return { ok: true }; },
        async pickAutoSwitch(host, group, { activeModel, canAutoSwitch }) {
          if (!await canAutoSwitch(serverScopes)) return { candidate: null, candidates: [], autoSwitchDeferred: true };
          sshCalls.push(['pickAutoSwitch', host, group, activeModel]);
          return { candidate: { id: 'ssh-b' }, candidates: [{ id: 'ssh-b' }], isRemoteSsh: true, sshHost: host, sshManaged: true };
        },
        canRecordQuota() { return true; }
      },
      discover: async () => ['sampleNativeName'],
      connect: async endpoint => {
        const isSsh = endpoint.endsWith('/ssh');
        const isAlias = endpoint.endsWith('/ssh-alias');
        const sshHost = isAlias ? 'alias' : (isSsh ? 'myserver' : '');
        const isUnresolved = endpoint.endsWith('/ssh-unresolved');
        const originMap = {
          '/local': 'https://127.0.0.1:5021',
          '/ssh': 'https://127.0.0.1:5022',
          '/ssh-unresolved': 'https://127.0.0.1:5023',
          '/ssh-alias': 'https://127.0.0.1:5024'
        };
        const suffix = Object.keys(originMap).find(k => endpoint.endsWith(k));
        const mock = createMockCdpClient({
          origin: originMap[suffix],
          sshKind: (sshHost || isUnresolved) ? 'ssh' : '',
          sshHost,
          isBusy: () => isAlias && aliasBusy
        });
        clientsByEndpoint.set(endpoint, mock);
        return mock.client;
      }
    });

    await stop.ready;
    const localMock = clientsByEndpoint.get('ws://127.0.0.1:12349/devtools/page/local');
    const sshMock = clientsByEndpoint.get('ws://127.0.0.1:12349/devtools/page/ssh');
    const unresolvedMock = clientsByEndpoint.get('ws://127.0.0.1:12349/devtools/page/ssh-unresolved');
    const aliasMock = clientsByEndpoint.get('ws://127.0.0.1:12349/devtools/page/ssh-alias');
    for (const m of [localMock, sshMock, unresolvedMock, aliasMock]) {
      await m.attachContext();
    }

    // Enable multiAccount
    await localMock.rpc(1, { method: 'settings.set', settings: { multiAccount: true } });

    const localList = await localMock.rpc(2, { method: 'accounts.list' });
    assert.equal(localList.accounts[0].email, 'local@example.com');

    const sshList = await sshMock.rpc(3, { method: 'accounts.list' });
    assert.equal(sshList.isRemoteSsh, true);
    assert.equal(sshList.sshHost, 'myserver');
    assert.equal(sshList.sshManaged, true);
    assert.equal(sshList.accounts[0].email, 'remote@example.com');

    const sshSync = await sshMock.rpc(4, { method: 'accounts.syncActive', snapshot: { email: 'remote@example.com' }, windowStartedAtMs: now - 5000 });
    assert.equal(sshSync.sshHost, 'myserver');

    const sshSwitch = await sshMock.rpc(5, { method: 'accounts.switch', accountId: 'ssh-b' });
    assert.equal(sshSwitch.sshReconnectRequired, true);
    assert.equal(sshSwitch.sshHost, 'myserver');

    // Unresolved SSH window MUST NOT fall through to local accountsStore!
    const localCallsBefore = localCalls.length;
    const unresolvedList = await unresolvedMock.rpc(6, { method: 'accounts.list' });
    assert.equal(unresolvedList.isRemoteSsh, true);
    assert.equal(unresolvedList.sshManaged, false);
    assert.equal(localCalls.length, localCallsBefore);
    const unresolvedSwitch = await unresolvedMock.rpc(7, { method: 'accounts.switch', accountId: 'local-a' });
    assert.match(unresolvedSwitch.error, /SSH/);
    assert.equal(localCalls.length, localCallsBefore);
    const unresolvedState = await unresolvedMock.rpc(70, { method: 'state', conversationId: 'c-pending' });
    assert.match(unresolvedState.error, /SSH/);

    // Auto-switch safety across shared busy SSH scopes
    const autoSwitch = { method: 'accounts.switch', accountId: 'ssh-a', auto: true };
    assert.equal((await sshMock.rpc(8, autoSwitch)).autoSwitchDeferred, true);
    assert.equal((await sshMock.rpc(80, { method: 'accounts.autoSwitchCandidate', depletedGroupKey: 'gemini' })).autoSwitchDeferred, true);
    aliasScopes = ['b'.repeat(64)];
    assert.equal((await sshMock.rpc(9, autoSwitch)).sshReconnectRequired, true);
    aliasScopes = serverScopes;
    aliasBusy = false;
    assert.equal((await sshMock.rpc(10, autoSwitch)).sshReconnectRequired, true);
    const cand = await sshMock.rpc(81, { method: 'accounts.autoSwitchCandidate', depletedGroupKey: 'gemini', activeModel: 'gemini-4' });
    assert.equal(cand.candidate.id, 'ssh-b');

    // Remaining SSH accounts.* RPC routing coverage
    assert.equal((await sshMock.rpc(82, { method: 'accounts.prepareAdd', pendingAlias: 'work' })).ok, true);
    assert.equal((await sshMock.rpc(83, { method: 'accounts.completeAdd', email: 'new@example.com' })).ok, true);
    assert.equal((await sshMock.rpc(84, { method: 'accounts.rename', accountId: 'ssh-a', alias: 'Main' })).ok, true);
    assert.equal((await sshMock.rpc(85, { method: 'accounts.setDisabled', accountId: 'ssh-a', disabled: true })).ok, true);
    assert.equal((await sshMock.rpc(86, { method: 'accounts.reorder', orderedIds: ['ssh-b', 'ssh-a'] })).ok, true);
    assert.equal((await sshMock.rpc(87, { method: 'accounts.refreshCredentials', accountId: 'ssh-a' })).ok, true);
    assert.equal((await sshMock.rpc(88, { method: 'accounts.refreshLocalQuotas', accountId: 'ssh-a' })).ok, true);
    assert.equal((await sshMock.rpc(89, { method: 'accounts.remove', accountId: 'ssh-b' })).ok, true);

    assert.deepEqual(sshCalls.slice(0, 5), [
      ['list', 'myserver'],
      ['syncActive', 'myserver', 'remote@example.com', now - 5000],
      ['switchAccount', 'myserver', 'ssh-b'],
      ['switchAccount', 'myserver', 'ssh-a'],
      ['switchAccount', 'myserver', 'ssh-a']
    ]);

    // SSH state strips remoteAccountTimeline & includes remoteAccountEmail
    const sshState = await sshMock.rpc(90, { method: 'state', conversationId: 'c-remote', accountKey: 'remote@example.com' });
    assert.equal(sshState.remoteAccountEmail, 'remote@example.com');
    assert.equal(Object.hasOwn(sshState, 'remoteAccountTimeline'), false);
    const poll = (id, knownRev) => sshMock.rpc(id, { method: 'state', conversationId: 'c-remote', accountKey: 'remote@example.com', knownRev });
    assert.deepEqual(await poll(901, sshState.stateRev), { unchanged: true, conversationId: 'c-remote', stateRev: sshState.stateRev });
    await sshMock.rpc(902, { method: 'settings.set', settings: { compact: false } });
    const settingsChanged = await poll(903, sshState.stateRev);
    assert.equal(settingsChanged.settings.compact, false);
    assert.notEqual(settingsChanged.stateRev, sshState.stateRev);
    remoteRev = 'new-ssh-revision';
    const remoteChanged = await poll(904, settingsChanged.stateRev);
    assert.notEqual(remoteChanged.stateRev, settingsChanged.stateRev);
    assert.deepEqual(stateRevisions, [undefined, 'initial-ssh-revision', 'initial-ssh-revision', 'initial-ssh-revision']);


    // Per-host SSH quota isolation & attribution
    await localMock.rpc(11, { method: 'accounts.syncActive', snapshot: { email: 'local@example.com' } });
    const quota = (bucketId, accountKey) => ({
      method: 'quota.observe', accountKey,
      groups: [{ displayName: 'Gemini', buckets: [{ bucketId, remainingFraction: 0.5, resetTimeMs: now + 600_000 }] }]
    });
    const remoteQuota = await sshMock.rpc(12, quota('gemini-remote', 'remote@example.com'));
    assert.equal(remoteQuota.estimates[0].observedRequests, 1);
    await aliasMock.rpc(13, quota('gemini-alias', 'remote@example.com'));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'account-timeline.json'), 'utf8')).map(row => row.email), ['local@example.com']);
    for (const [host, id] of [['myserver', 'gemini-remote'], ['alias', 'gemini-alias']]) {
      const samples = JSON.parse(readFileSync(join(dir, 'ssh-quota', sshHostScope(host), 'quota-samples.json'), 'utf8'));
      assert.deepEqual(samples.map(row => row.id), [`remote@example.com::${id}`]);
    }
    const dash = await sshMock.rpc(14, { method: 'dashboard', accountKey: 'remote@example.com' });
    assert.equal(dash.isRemoteSsh, true);
    assert.equal(dash.activeAccountEmail, 'remote@example.com');
    assert.deepEqual(dash.accountEmails, ['remote@example.com']);
    assert.equal(Object.hasOwn(dash, 'remoteAccountTimeline'), false);
    assert.deepEqual(dash.quotaSamples.map(row => row.bucketId), ['gemini-remote']);
    assert.equal(dash.requests.find(r => r.id === 'after-login')?.accountEmail, 'remote@example.com');
    assert.equal(dash.requests.find(r => r.id === 'before-login')?.accountEmail, undefined);

    // SSH-window checks for proxy / file / sync & v2.18.0 RPC preservation
    const sshProxyDetect = await sshMock.rpc(15, { method: 'proxy.detect' });
    assert.deepEqual(sshProxyDetect, { ok: false, code: 'SSH_UNSUPPORTED' });
    const localProxyDetect = await localMock.rpc(16, { method: 'proxy.detect' });
    assert.equal(localProxyDetect.ok, true);
    const workersList = await localMock.rpc(17, { method: 'external.workers.list' });
    assert.equal(workersList.ok, true);
    assert.equal(workersList.workers[0].id, 'codex');
    const providersList = await localMock.rpc(18, { method: 'beta.providersList' });
    assert.equal(providersList.ok, true);
    assert.deepEqual(providersList.providers, []);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nativeSource and startNativeIntegration fingerprint bundles with bundleHash so same-version hot-installs reload live UI and health rejects stale hashes', async () => {
  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const expectedHash = nativeBundleHash();
  assert.match(expectedHash, /^[a-f0-9]{16}$/);

  const origin = 'https://127.0.0.1:5055';
  const source = nativeSource(origin, ['sampleNativeName']);
  assert.ok(source.includes(`globalThis.__agyBundleHash=${JSON.stringify(expectedHash)};`));

  // 1. Same version + SAME bundleHash + healthy -> outer guard stays idempotent (no dispose/boot)
  let sameDisposed = false;
  const sameCtx = vm.createContext({
    location: { origin },
    window: null,
    top: null,
    document: {},
    setTimeout: () => 0,
    console,
    __agyPowertools: { version: pkgVersion, bundleHash: expectedHash, status: { healthy: true }, dispose() { sameDisposed = true; } }
  });
  sameCtx.window = sameCtx; sameCtx.top = sameCtx; sameCtx.globalThis = sameCtx;
  vm.runInContext(source, sameCtx);
  assert.equal(sameDisposed, false);
  assert.equal(sameCtx.__agyBundleHash, undefined);

  // 2. Same version + STALE/MISSING bundleHash -> outer guard enters boot, sets __agyBundleHash, and disposes old instance
  let staleDisposed = false;
  const staleCtx = vm.createContext({
    location: { origin },
    window: null,
    top: null,
    document: { head: {}, body: {} },
    ReactDOM: { createRoot() {} },
    createFileRoute() {},
    setTimeout: () => 0,
    console: { ...console, error() {} },
    __agyPowertools: { version: pkgVersion, bundleHash: '0000000000000000', status: { healthy: true }, dispose() { staleDisposed = true; } }
  });
  staleCtx.window = staleCtx; staleCtx.top = staleCtx; staleCtx.globalThis = staleCtx;
  vm.runInContext(source, staleCtx);
  assert.equal(staleCtx.__agyBundleHash, expectedHash);
  assert.equal(staleDisposed, true);

  // 3. startNativeIntegration health() rejects stale same-version bundleHash and poll() restores when bundleHash mismatches
  const dir = mkdtempSync(join(tmpdir(), 'agy-bundle-hash-host-'));
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '12455\n/devtools/browser/test\n');
  const originalFetch = globalThis.fetch;
  let reportedHash = '0000000000000000';
  let scopeHookFailure;
  let restoreEvals = 0;
  let stop;
  try {
    globalThis.fetch = async url => {
      if (String(url).includes('/json/list')) {
        return {
          ok: true,
          async json() {
            return [{
              id: 'win-hash',
              type: 'page',
              title: 'Antigravity',
              url: `${origin}/workspace`,
              webSocketDebuggerUrl: 'ws://127.0.0.1:12455/devtools/page/win-hash'
            }];
          }
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    stop = startNativeIntegration({
      parseSessionData: () => ({}),
      portFile,
      dataDir: dir,
      onStatus() {},
      discover: async () => ['sampleNativeName'],
      connect: async () => ({
        socket: { addEventListener() {}, close() {} },
        onEvent() {},
        async send(method, params = {}) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
          if (method === 'Runtime.evaluate') {
            const expr = String(params.expression || '');
            if (expr.includes(`globalThis.__agyBundleHash=${JSON.stringify(expectedHash)};`)) {
              restoreEvals += 1;
              if (restoreEvals >= 2) reportedHash = expectedHash;
              return { result: { value: true } };
            }
            if (expr.includes('navigator.userAgent') && expr.includes('isHub')) {
              return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.34.0', isHub: true, sshKind: '', sshHost: '', title: 'Antigravity' } } };
            }
            if (expr.includes('compatibilityError')) {
              assert.ok(expr.includes('status?.scopeHookFailure'));
              return {
                result: {
                  value: {
                    version: pkgVersion,
                    bundleHash: reportedHash,
                    healthy: !scopeHookFailure,
                    scopeHookFailure,
                    mounted: 1,
                    conversationId: 'c-1',
                    compatibilityError: '',
                    clientVersion: '2.34.0'
                  }
                }
              };
            }
            if (expr.includes('__agyPowertoolsPending')) {
              assert.ok(expr.includes(JSON.stringify(expectedHash)), 'poll restore check must compare against expectedBundleHash');
              assert.ok(expr.includes('status?.renderHealthy??'));
              return { result: { value: { restore: reportedHash !== expectedHash, cssReady: true, cssRev: 0, cssActive: false } } };
            }
          }
          return {};
        }
      })
    });
    await stop.ready;
    assert.equal(restoreEvals, 1, 'initial attach injects nativeSource once');

    const staleHealth = await stop.health();
    assert.equal(staleHealth.bundleHash, expectedHash);
    assert.equal(staleHealth.healthy, false, 'stale same-version bundleHash must not report healthy');
    assert.equal(staleHealth.windows[0].healthy, false);
    assert.equal(staleHealth.windows[0].bundleHash, '0000000000000000');

    await stop.check();
    assert.equal(restoreEvals, 2, 'poll check must re-inject nativeSource when bundleHash mismatches');

    const freshHealth = await stop.health();
    assert.equal(freshHealth.healthy, true);
    assert.equal(freshHealth.bundleHash, expectedHash);
    assert.equal(freshHealth.windows[0].healthy, true);
    assert.equal(freshHealth.windows[0].bundleHash, expectedHash);

    scopeHookFailure = { failed: ['menu'], reason: 'partial_install' };
    const degradedHealth = await stop.health();
    assert.equal(degradedHealth.healthy, false);
    assert.equal(degradedHealth.windows[0].healthy, false);
    assert.deepEqual(degradedHealth.windows[0].scopeHookFailure, scopeHookFailure);
    await stop.check();
    assert.equal(restoreEvals, 2, 'scope hook failures preserve the mounted renderer during host polls');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('betaTranslateTargetLang resolves host RPC fallbacks and aborts in-flight requests on target change without purging disk cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-target-lang-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12399\n');
  const originalFetch = globalThis.fetch;
  const targets = [
    { id: 'local-1', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5039/c/c-lang', webSocketDebuggerUrl: 'ws://127.0.0.1:12399/devtools/page/local' }
  ];
  globalThis.fetch = async () => ({ json: async () => targets });

  let purgeCalls = 0;
  let abortedInFlight = false;
  let releasePending = null;
  const seenThinkingTargets = [];
  const seenBatchTargets = [];

  const mock = createMockCdpClient({ origin: 'https://127.0.0.1:5039' });
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: dir,
      onStatus() {},
      parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 0, maxTokens: 1000, models: [] }, telemetry: {}, turns: [], requests: [], errors: [], progress: { status: 'complete', tasks: [] } }),
      translator: {
        purgeCache() { purgeCalls += 1; },
        async translate(opts) {
          seenThinkingTargets.push(opts.targetLang);
          if (opts.text === 'HOLD') {
            return await new Promise((resolve, reject) => {
              releasePending = resolve;
              opts.signal?.addEventListener('abort', () => {
                abortedInFlight = true;
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              }, { once: true });
            });
          }
          return { ok: true, text: `[${opts.targetLang}] ${opts.text}`, cached: false, skipped: false, engine: opts.engine };
        },
        async translateBatch(opts) {
          seenBatchTargets.push(opts.targetLang);
          return {
            ok: true,
            engine: opts.engine,
            results: (opts.texts || []).map(t => ({ text: `[${opts.targetLang}] ${t}`, cached: false, skipped: false }))
          };
        }
      },
      discover: async () => ['sampleNativeName'],
      connect: async () => mock.client
    });
    await stop.ready;
    await mock.attachContext();

    await mock.rpc(1, {
      method: 'settings.set',
      settings: { language: 'zh-CN', betaThinkingTranslate: true, betaActivityTranslate: true, betaTranslateTargetLang: 'ja' }
    });

    // Omitting request.targetLang falls back to resolveTranslateTargetLang(settings) => 'ja'
    const trRes = await mock.rpc(2, { method: 'beta.translateThinking', text: 'Inspect cache' });
    assert.equal(trRes.ok, true);
    assert.equal(trRes.text, '[ja] Inspect cache');
    const batchRes = await mock.rpc(3, { method: 'beta.translateBatch', texts: ['Check tests'] });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.results[0].text, '[ja] Check tests');
    assert.deepEqual(seenThinkingTargets, ['ja']);
    assert.deepEqual(seenBatchTargets, ['ja']);

    // Switching betaTranslateTargetLang while a request is in-flight aborts the request WITHOUT purging cache
    const heldPromise = mock.rpc(4, { method: 'beta.translateThinking', reqId: 'hold-1', text: 'HOLD' });
    await new Promise(r => setImmediate(r));
    purgeCalls = 0;
    await mock.rpc(5, { method: 'settings.set', settings: { betaTranslateTargetLang: 'en' } });
    const heldReply = await heldPromise;
    assert.equal(abortedInFlight, true);
    assert.equal(heldReply.aborted, true);
    assert.equal(purgeCalls, 0, 'changing betaTranslateTargetLang must preserve disk translation cache');
    void releasePending;

    // Resetting betaTranslateTargetLang back to '' falls back to UI language (zh-CN)
    await mock.rpc(6, { method: 'settings.set', settings: { betaTranslateTargetLang: '' } });
    const fallbackRes = await mock.rpc(7, { method: 'beta.translateThinking', text: 'Inspect cache' });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.text, '[zh-CN] Inspect cache');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local and SSH windows share animation settings but WebDAV RPCs require local beta', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-motion-windows-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12349\n');
  const originalFetch = globalThis.fetch;
  const localOrigin = 'https://127.0.0.1:5021';
  const sshOrigin = 'https://127.0.0.1:5022';
  const local = createMockCdpClient({ origin: localOrigin });
  const ssh = createMockCdpClient({ origin: sshOrigin, sshKind: 'ssh', sshHost: 'myserver' });
  globalThis.fetch = async () => ({ json: async () => [
    { id: 'local', type: 'page', title: 'Local - Antigravity', url: localOrigin + '/c/local', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/local' },
    { id: 'ssh', type: 'page', title: 'Remote - Antigravity (SSH: myserver)', url: sshOrigin + '/c/remote', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/ssh' }
  ] });

  let stop;
  try {
    stop = startNativeIntegration({
      portFile, dataDir: dir, onStatus() {},
      parseSessionData: () => ({}),
      discover: async () => ['sampleNativeName'],
      connect: async endpoint => (endpoint.endsWith('/ssh') ? ssh : local).client
    });
    await stop.ready;
    await Promise.all([local.attachContext(), ssh.attachContext()]);
    assert.equal((await local.rpc(1, { method: 'settings.set', settings: { animationFps: 45 } })).animationFps, 45);
    assert.equal((await ssh.rpc(2, { method: 'settings.set', settings: { animationFps: 15 } })).animationFps, 15);
    assert.deepEqual(await local.rpc(3, { method: 'webdav.status' }), { enabled: false, passwordSaved: false });
    const configuration = { method: 'webdav.configure', settings: { webdavEnabled: true } };
    assert.equal((await local.rpc(4, configuration)).errorCode, 'webdavDisabled');
    await local.rpc(5, { method: 'settings.set', settings: { updateChannel: 'beta' } });
    assert.equal((await ssh.rpc(3, configuration)).errorCode, 'webdavSsh');
    assert.equal((await local.rpc(6, configuration)).settings.webdavEnabled, true);
    assert.deepEqual(await local.rpc(7, { method: 'webdav.status' }), { enabled: true, passwordSaved: false });
    assert.equal((await ssh.rpc(4, { method: 'webdav.status' })).errorCode, 'webdavSsh');
    for (const window of [local, ssh]) {
      assert.ok(window.client.evals.includes('globalThis.__agyPowertools?.setAnimationFps?.(45)'));
      assert.ok(window.client.evals.includes('globalThis.__agyPowertools?.setAnimationFps?.(15)'));
    }
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});


test('settings RPCs synchronize installed MCP and skills', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-optional-settings-'));
  const paths = installationPaths(home);
  let stop;
  t.after(async () => { await stop?.(); rmSync(home, { recursive: true, force: true }); });
  const receipt = writePackage(collectPackage(resolve('.')), paths.installed);
  atomicJson(join(paths.installed, '.agy-install.json'), receipt);
  mkdirSync(paths.data, { recursive: true });
  const origin = 'https://127.0.0.1:5031';
  const mock = createMockCdpClient({ origin });
  const portFile = join(paths.data, 'debug-port');
  writeFileSync(portFile, '7654\n');
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [
    { id: 'optional-settings', type: 'page', title: 'Antigravity', url: origin, webSocketDebuggerUrl: 'ws://127.0.0.1:7654/devtools/page/local' }
  ] }));
  stop = startNativeIntegration({
    home, pluginDir: paths.installed, dataDir: paths.data, portFile,
    parseSessionData: async () => null, onStatus() {}, wsl: false,
    discover: async () => ['sampleNativeName'], connect: async () => mock.client
  });
  await stop.ready;
  await mock.attachContext();
  const installed = path => existsSync(join(paths.installed, path));
  assert.equal(installed('mcp_config.json'), false);
  assert.equal(installed('rules/AGENTS.md'), false);
  await mock.rpc(1, { method: 'settings.set', settings: {
    externalSubagents: true,
    externalProfiles: [{ id: 'profile_default', name: 'Default', description: '', target: 'codex::default', effort: '', permission: 'read-only', serviceTier: '' }],
    externalDefaultProfileId: 'profile_default'
  } });
  assert.equal(installed('mcp_config.json'), true);
  assert.equal(installed('skills/external-subagent/SKILL.md'), true);
  assert.equal(installed('rules/AGENTS.md'), false);
  const imported = await mock.rpc(2, { method: 'settings.import', payload: {
    format: SETTINGS_EXPORT_FORMAT, schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
    settings: { responseBranch: false }
  } });
  assert.equal(imported.settings.responseBranch, false);
  assert.equal(installed('skills/branch-session/SKILL.md'), false);
  assert.equal(installed('rules/AGENTS.md'), false);
  await mock.rpc(3, { method: 'settings.reset' });
  assert.equal(installed('mcp_config.json'), false);
  assert.equal(installed('skills/external-subagent/SKILL.md'), false);
  assert.equal(installed('skills/branch-session/SKILL.md'), true);
});

test('local account RPCs serialize async prefetch and backup with switch and prepareAdd', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-account-queue-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12391\n');
  const origin = 'https://127.0.0.1:5031';
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [
    { id: 'local-queue', type: 'page', title: 'Antigravity', url: origin, webSocketDebuggerUrl: 'ws://127.0.0.1:12391/devtools/page/local' }
  ] }));
  const mock = createMockCdpClient({ origin });
  const events = [];
  const prefetch = Promise.withResolvers(), backup = Promise.withResolvers();
  const started = Promise.withResolvers(), backupStarted = Promise.withResolvers();
  const stop = startNativeIntegration({
    portFile, dataDir: dir, onStatus() {}, parseSessionData: () => null,
    discover: async () => ['sampleNativeName'], connect: async () => mock.client,
    accountsStore: {
      async refreshCredentialsAsync() {
        events.push('prefetch');
        started.resolve();
        await prefetch.promise;
        events.push('backup');
        backupStarted.resolve();
        await backup.promise;
        return { ok: true };
      },
      prepareAdd() { events.push('prepare'); return { ok: true }; },
      switchAccount() { events.push('switch'); return { ok: true }; }
    }
  });
  try {
    await stop.ready;
    await mock.attachContext();
    await mock.rpc(1, { method: 'settings.set', settings: { multiAccount: true } });
    const refresh = mock.rpc(2, { method: 'accounts.refreshCredentials' });
    await Promise.race([started.promise, refresh.then(result => assert.fail(JSON.stringify(result)))]);
    const switched = mock.rpc(3, { method: 'accounts.switch', accountId: 'beta' });
    const prepare = mock.rpc(4, { method: 'accounts.prepareAdd' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['prefetch']);
    prefetch.resolve();
    await backupStarted.promise;
    assert.deepEqual(events, ['prefetch', 'backup']);
    backup.resolve();
    assert.deepEqual(await Promise.all([refresh, switched, prepare]), [{ ok: true }, { ok: true }, { ok: true }]);
    assert.deepEqual(events, ['prefetch', 'backup', 'switch', 'prepare']);
  } finally {
    prefetch.resolve();
    backup.resolve();
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex quota RPC is opt-in and observed worker completion publishes a dedicated quota update', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-codex-quota-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12391\n');
  const origin = 'https://127.0.0.1:5031';
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [
    { id: 'local-quota', type: 'page', title: 'Antigravity', url: origin, webSocketDebuggerUrl: 'ws://127.0.0.1:12391/devtools/page/local' }
  ] }));
  const mock = createMockCdpClient({ origin });
  const now = new Date();
  const day = join(dir, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  mkdirSync(day, { recursive: true });
  const rollout = join(day, 'rollout-test.jsonl');
  const appendQuota = (timestamp, used) => appendFileSync(rollout, JSON.stringify({ timestamp: new Date(timestamp).toISOString(), payload: { rate_limits: {
    limit_id: 'codex', primary: { window_minutes: 300, used_percent: used }
  } } }) + '\n');
  appendQuota(now.getTime() - 1000, 25);
  const settings = createSettingsStore(dir);
  const stop = startNativeIntegration({
    portFile, dataDir: dir, onStatus() {}, parseSessionData: () => null, settings,
    env: { ...process.env, CODEX_HOME: dir }, discover: async () => ['sampleNativeName'], connect: async () => mock.client
  });
  try {
    await stop.ready;
    await mock.attachContext();
    settings.set({ overviewCodexQuota: true });
    assert.deepEqual(await mock.rpc(1, { method: 'codexQuota.read', force: true }), { codexQuota: null });
    await mock.rpc(2, { method: 'external.workers.status' });
    assert.equal(mock.client.evals.filter(expr => expr.startsWith('globalThis.__agyPowertoolsSetCodexQuota?.')).length, 0);
    settings.set({ overviewQuota: true });
    assert.deepEqual(await mock.rpc(3, { method: 'codexQuota.read' }), { codexQuota: { fiveHour: { remainingFraction: 0.75, resetsAt: null } } });
    appendQuota(now.getTime(), 50);
    const status = await mock.rpc(4, { method: 'external.workers.status' });
    assert.equal(Object.hasOwn(status, 'codexQuota'), false);
    const statusDir = join(dir, 'external-workers', 'live-status');
    mkdirSync(statusDir, { recursive: true });
    writeFileSync(join(statusDir, 'codex-quota-worker.json'), JSON.stringify({ updatedAt: Date.now(), record: {
      sessionId: 'codex-quota-worker', backend: 'codex', finishedAt: Date.now(), status: 'completed'
    } }));
    const deadline = Date.now() + 7000;
    while (!mock.client.evals.some(expr => expr.startsWith('globalThis.__agyPowertoolsSetCodexQuota?.')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(mock.client.evals.filter(expr => expr.startsWith('globalThis.__agyPowertoolsSetCodexQuota?.')), [
      'globalThis.__agyPowertoolsSetCodexQuota?.({"fiveHour":{"remainingFraction":0.5,"resetsAt":null}})'
    ]);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #661: compatibility error for current version+bundleHash stops poll() from re-injecting nativeSource indefinitely', async () => {
  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const expectedHash = nativeBundleHash();
  const origin = 'http://127.0.0.1:41999';
  const dir = mkdtempSync(join(tmpdir(), 'agy-compat-loop-'));
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '12456\n/devtools/browser/test\n');
  const originalFetch = globalThis.fetch;

  let bridgeCalls = 0;
  const rendererGlobals = {
    location: { origin },
    document: { readyState: 'complete', head: {}, body: {} },
    ReactDOM: { createRoot() {} },
    createFileRoute: () => () => ({}),
    console: { error() {} },
    navigator: { userAgent: 'Mozilla/5.0 Antigravity/2.41.1' },
    setTimeout,
    clearTimeout,
    __agyPowertoolsHost(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'native.bridgeScope') {
        bridgeCalls += 1;
        queueMicrotask(() => rendererGlobals.__agyPowertoolsReceive?.(msg.id, { ok: true }));
      }
    }
  };
  rendererGlobals.window = rendererGlobals;
  rendererGlobals.top = rendererGlobals;
  rendererGlobals.globalThis = rendererGlobals;
  const rendererCtx = vm.createContext(rendererGlobals);

  let nativeInjects = 0;
  let pollChecks = 0;
  let stop;
  try {
    globalThis.fetch = async url => {
      if (String(url).includes('/json/list')) {
        return {
          ok: true,
          async json() {
            return [{
              id: 'win-compat',
              type: 'page',
              title: 'Antigravity',
              url: `${origin}/workspace`,
              webSocketDebuggerUrl: 'ws://127.0.0.1:12456/devtools/page/win-compat'
            }];
          }
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    stop = startNativeIntegration({
      parseSessionData: () => ({}),
      portFile,
      dataDir: dir,
      onStatus() {},
      discover: async () => [],
      connect: async () => ({
        socket: { addEventListener() {}, close() {} },
        onEvent() {},
        async send(method, params = {}) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
          if (method === 'Runtime.evaluate') {
            const expr = String(params.expression || '');
            if (expr.includes('navigator.userAgent') && expr.includes('isHub')) {
              return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.41.1', isHub: true, sshKind: '', sshHost: '', title: 'Antigravity' } } };
            }
            if (expr.includes(`globalThis.__agyBundleHash=${JSON.stringify(expectedHash)};`)) {
              nativeInjects += 1;
              const value = vm.runInContext(expr, rendererCtx);
              return { result: { value } };
            }
            if (expr.includes('__agyPowertoolsPending')) {
              pollChecks += 1;
              const value = vm.runInContext(`(${expr})`, rendererCtx);
              return { result: { value } };
            }
            if (expr.includes('compatibilityError')) {
              const value = vm.runInContext(`(${expr})`, rendererCtx);
              return { result: { value } };
            }
          }
          return {};
        }
      })
    });
    await stop.ready;
    for (let i = 0; i < 20 && rendererGlobals.__agyNativeBootPending; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(nativeInjects, 1, 'initial attach injects nativeSource once');
    assert.equal(bridgeCalls, 1, 'initial failed resolve triggers native.bridgeScope once');
    assert.equal(rendererGlobals.__agyNativeBootPending, undefined);
    assert.match(rendererGlobals.__agyCompatibilityError || '', /^Antigravity compatibility:/);
    assert.equal(rendererGlobals.__agyCompatibilityErrorVersion, pkgVersion);
    assert.equal(rendererGlobals.__agyCompatibilityErrorBundleHash, expectedHash);

    await stop.check();
    await stop.check();
    assert.ok(pollChecks >= 2, 'subsequent poll checks ran');
    assert.equal(nativeInjects, 1, 'poll() must NOT re-inject nativeSource after compatibility error for same version+bundleHash');
    assert.equal(bridgeCalls, 1, 'native.bridgeScope must NOT be triggered repeatedly');

    const health = await stop.health();
    assert.equal(health.healthy, false);
    assert.match(health.compatibilityError, /^Antigravity compatibility:/);

    const directSource = nativeSource(origin, [], { dataDir: dir });
    assert.equal(vm.runInContext(directSource, rendererCtx), undefined);
    assert.equal(rendererGlobals.__agyNativeBootPending, undefined);
    assert.equal(bridgeCalls, 1);

    rendererGlobals.__agyCompatibilityErrorBundleHash = 'different-hash';
    await stop.check();
    for (let i = 0; i < 20 && rendererGlobals.__agyNativeBootPending; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(nativeInjects, 2, 'poll() must retry when compatibility error came from a different bundleHash');
    assert.equal(bridgeCalls, 2);
    assert.equal(rendererGlobals.__agyCompatibilityErrorBundleHash, expectedHash);
    await stop.check();
    assert.equal(nativeInjects, 2, 'after failing again on the new bundleHash, poll() stops retrying');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #661: transient bridge failure retries up to 3 attempts then blocks without false restore logs', async () => {
  const expectedHash = nativeBundleHash();
  const origin = 'http://127.0.0.1:41998';
  const dir = mkdtempSync(join(tmpdir(), 'agy-compat-transient-'));
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '12457\n/devtools/browser/test\n');
  const originalFetch = globalThis.fetch;

  let bridgeCalls = 0;
  const rendererGlobals = {
    location: { origin },
    document: { readyState: 'complete', head: {}, body: {} },
    ReactDOM: { createRoot() {} },
    createFileRoute: () => () => ({}),
    console: { error() {} },
    navigator: { userAgent: 'Mozilla/5.0 Antigravity/2.41.1' },
    setTimeout,
    clearTimeout,
    __agyPowertoolsHost(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'native.bridgeScope') {
        bridgeCalls += 1;
        queueMicrotask(() => rendererGlobals.__agyPowertoolsReceive?.(msg.id, { ok: false, reason: 'transient_timeout' }));
      }
    }
  };
  rendererGlobals.window = rendererGlobals;
  rendererGlobals.top = rendererGlobals;
  rendererGlobals.globalThis = rendererGlobals;
  const rendererCtx = vm.createContext(rendererGlobals);

  const statuses = [];
  let nativeInjects = 0;
  let stop;
  try {
    globalThis.fetch = async url => {
      if (String(url).includes('/json/list')) {
        return {
          ok: true,
          async json() {
            return [{
              id: 'win-transient',
              type: 'page',
              title: 'Antigravity',
              url: `${origin}/workspace`,
              webSocketDebuggerUrl: 'ws://127.0.0.1:12457/devtools/page/win-transient'
            }];
          }
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    stop = startNativeIntegration({
      parseSessionData: () => ({}),
      portFile,
      dataDir: dir,
      onStatus(msg) { statuses.push(msg); },
      discover: async () => [],
      connect: async () => ({
        socket: { addEventListener() {}, close() {} },
        onEvent() {},
        async send(method, params = {}) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
          if (method === 'Runtime.evaluate') {
            const expr = String(params.expression || '');
            if (expr.includes('navigator.userAgent') && expr.includes('isHub')) {
              return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.41.1', isHub: true, sshKind: '', sshHost: '', title: 'Antigravity' } } };
            }
            if (expr.includes(`globalThis.__agyBundleHash=${JSON.stringify(expectedHash)};`)) {
              nativeInjects += 1;
              const value = vm.runInContext(expr, rendererCtx);
              return { result: { value } };
            }
            if (expr.includes('__agyPowertoolsPending') || expr.includes('compatibilityError')) {
              const value = vm.runInContext(`(${expr})`, rendererCtx);
              return { result: { value } };
            }
          }
          return {};
        }
      })
    });
    await stop.ready;
    const settleBoot = async () => {
      for (let i = 0; i < 20 && rendererGlobals.__agyNativeBootPending; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    await settleBoot();
    assert.equal(nativeInjects, 1);
    assert.equal(bridgeCalls, 1);
    assert.equal(rendererGlobals.__agyCompatibilityErrorCount, 1);
    assert.equal(rendererGlobals.__agyCompatibilityBlocked, false);

    await stop.check();
    await settleBoot();
    assert.equal(nativeInjects, 2);
    assert.equal(bridgeCalls, 2);
    assert.equal(rendererGlobals.__agyCompatibilityErrorCount, 2);
    assert.equal(rendererGlobals.__agyCompatibilityBlocked, false);

    await stop.check();
    await settleBoot();
    assert.equal(nativeInjects, 3);
    assert.equal(bridgeCalls, 3);
    assert.equal(rendererGlobals.__agyCompatibilityErrorCount, 3);
    assert.equal(rendererGlobals.__agyCompatibilityBlocked, true);

    assert.equal(statuses.filter(msg => msg.includes('已恢复原生输入框控件')).length, 1);

    await stop.check();
    await stop.check();
    assert.equal(nativeInjects, 3);
    assert.equal(bridgeCalls, 3);
    assert.equal(statuses.filter(msg => msg.includes('已恢复原生输入框控件')).length, 1);

    assert.equal(vm.runInContext(nativeSource(origin, [], { dataDir: dir }), rendererCtx), undefined);

    const health = await stop.health();
    assert.equal(health.healthy, false);
    assert.match(health.compatibilityError, /transient_timeout/);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createStopRaceClient() {
  const flags = { closed: 0, sends: [] };
  return {
    flags,
    client: {
      socket: { addEventListener() {}, close() { flags.closed += 1; } },
      onEvent() {},
      async send(method) {
        flags.sends.push(method);
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
        if (method === 'Runtime.evaluate') {
          return { result: { value: { ua: 'Antigravity/2.41.1', isHub: true, sshKind: '', sshHost: '', title: 'Antigravity' } } };
        }
        return {};
      }
    }
  };
}

test('stop() aborts an in-flight poll() discovery fetch and settles without attaching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-stop-poll-fetch-'));
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '12391\n');
  const originalFetch = globalThis.fetch;
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  let capturedSignal = null;
  let connectCalls = 0;
  globalThis.fetch = async (_url, options = {}) => {
    capturedSignal = options.signal;
    started.resolve();
    return new Promise((_resolve, reject) => {
      const fail = () => {
        aborted.resolve();
        reject(capturedSignal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
      };
      if (capturedSignal?.aborted) fail();
      else capturedSignal?.addEventListener('abort', fail, { once: true });
    });
  };
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: dir,
      wsl: false,
      onStatus() {},
      parseSessionData: () => ({}),
      discover: async () => [],
      connect: async () => {
        connectCalls += 1;
        throw new Error('connect must not run after stop');
      }
    });
    await started.promise;
    const startedAt = Date.now();
    const stopPromise = stop();
    await aborted.promise;
    await stopPromise;
    await stop.ready;
    assert.ok(capturedSignal?.aborted, 'discovery fetch signal must abort on stop()');
    assert.equal(connectCalls, 0);
    assert.ok(Date.now() - startedAt < 1000, 'stop() must abort pending discovery promptly');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [kind, target] of [
  ['hub', { id: 'hub', type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:5031/c/stop-race', webSocketDebuggerUrl: 'ws://127.0.0.1:12391/devtools/page/hub' }],
  ['swarm', { id: 'swarm', type: 'iframe', title: 'Swarm', url: 'plugin://swarm--swarm_board-1', webSocketDebuggerUrl: 'ws://127.0.0.1:12391/devtools/page/swarm' }]
]) {
  test(`stop() racing with an in-flight ${kind} attach closes the late socket without registering or injecting`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `agy-stop-${kind}-attach-`));
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '12391\n');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, json: async () => [target] });
    const connectStarted = Promise.withResolvers();
    const connectResult = Promise.withResolvers();
    let connectCalls = 0;
    let stop;
    try {
      stop = startNativeIntegration({
        portFile,
        dataDir: dir,
        wsl: false,
        onStatus() {},
        parseSessionData: () => ({}),
        discover: async () => [],
        connect: async () => {
          connectCalls += 1;
          connectStarted.resolve();
          return connectResult.promise;
        }
      });
      await connectStarted.promise;
      let stopSettled = false;
      const stopPromise = stop().then(() => { stopSettled = true; });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(stopSettled, false, 'stop() must wait for the in-flight poll() to unwind');
      const late = createStopRaceClient();
      connectResult.resolve(late.client);
      await stopPromise;
      await stop.ready;
      assert.equal(connectCalls, 1);
      assert.ok(late.flags.closed >= 1, 'late attach socket must be closed');
      assert.deepEqual(late.flags.sends, [], 'late attach must not run CDP setup or script injection after stop');
      await stop.check();
      assert.equal(connectCalls, 1, 'poll() after stop must not reconnect');
    } finally {
      connectResult.resolve(createStopRaceClient().client);
      await stop?.();
      globalThis.fetch = originalFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('stop() racing with in-flight WSL bridge discovery closes and clears the bridge without leaking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-stop-wsl-bridge-'));
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '12391\n');
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('ECONNREFUSED');
  };
  const endpointStarted = Promise.withResolvers();
  const endpointResult = Promise.withResolvers();
  let bridgeCreated = 0;
  let bridgeClosed = 0;
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: dir,
      wsl: true,
      onStatus() {},
      parseSessionData: () => ({}),
      discover: async () => [],
      createCdpBridge: () => {
        bridgeCreated += 1;
        return {
          async endpointFor() {
            endpointStarted.resolve();
            return endpointResult.promise;
          },
          rewriteTargets(targets) { return targets; },
          async close() { bridgeClosed += 1; }
        };
      },
      connect: async () => { throw new Error('connect must not run after stop'); }
    });
    await endpointStarted.promise;
    let stopSettled = false;
    const stopPromise = stop().then(() => { stopSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(stopSettled, false, 'stop() must wait for the in-flight poll() to unwind');
    endpointResult.resolve({ host: '127.0.0.1', port: 12345 });
    await stopPromise;
    await stop.ready;
    assert.equal(bridgeCreated, 1);
    assert.equal(bridgeClosed, 1, 'in-flight WSL bridge must be closed on stop()');
    assert.equal(fetchCalls, 1, 'poll() must not issue a WSL fetch after stop()');
    await stop.check();
    assert.equal(bridgeCreated, 1, 'poll() after stop() must not recreate the WSL bridge');
  } finally {
    endpointResult.resolve({ host: '127.0.0.1', port: 12345 });
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

function startStopRaceHub(t, client) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-stop-hub-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '12391');
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => [{
    id: 'hub', type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:5031/c/stop-race',
    webSocketDebuggerUrl: 'ws://127.0.0.1:12391/devtools/page/hub'
  }] }));
  const stop = startNativeIntegration({
    portFile, dataDir, wsl: false, onStatus() {}, parseSessionData: () => ({}),
    discover: async () => [], connect: async () => client
  });
  t.after(async () => {
    await stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return stop;
}

for (const method of ['Page.getFrameTree', 'Runtime.enable']) {
  test(`stop() closes a probe blocked in ${method} before waiting for poll()`, async t => {
    const { client, flags } = createStopRaceClient();
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const send = client.send;
    client.send = async name => {
      if (name !== method) return send(name);
      started.resolve();
      return pending.promise;
    };
    const stop = startStopRaceHub(t, client);
    await started.promise;
    const stopping = stop();
    const closed = flags.closed;
    pending.reject(new Error('socket closed'));
    await stopping;
    await stop.ready;
    assert.ok(closed > 0);
    assert.ok(!flags.sends.includes('Runtime.evaluate'));
  });
}

test('stop() disposes the page before registration replies and awaits late script removal', async t => {
  const { client, flags } = createStopRaceClient();
  const registration = Promise.withResolvers();
  const evaluated = Promise.withResolvers();
  const removal = Promise.withResolvers();
  const events = [];
  const send = client.send;
  let source;
  client.send = async (method, params = {}) => {
    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      source = params.source;
      return registration.promise;
    }
    if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
      events.push(['remove', params.identifier]);
      if (!params.identifier) throw new Error('missing identifier');
      return removal.promise;
    }
    if (method === 'Runtime.evaluate') {
      if (source && params.expression === source) evaluated.resolve();
      else if (params.expression.includes('localStorage.removeItem')) {
        events.push('purge');
        throw new Error('navigation failed');
      } else if (params.expression === 'globalThis.__agyPowertools?.dispose()') events.push('dispose');
    }
    return send(method);
  };
  const stop = startStopRaceHub(t, client);
  await evaluated.promise;
  const stopping = stop({ purge: true });
  await new Promise(resolve => setImmediate(resolve));
  const beforeRegistration = events.slice();
  registration.resolve({ identifier: 'late' });
  await new Promise(resolve => setImmediate(resolve));
  const closedEarly = flags.closed;
  removal.reject(new Error('script already gone'));
  await stopping;
  await stop.ready;
  assert.deepEqual(beforeRegistration, ['purge', 'dispose']);
  assert.deepEqual(events, ['purge', 'dispose', ['remove', 'late']]);
  assert.equal(closedEarly, 0);
  assert.ok(flags.closed > 0);
});
