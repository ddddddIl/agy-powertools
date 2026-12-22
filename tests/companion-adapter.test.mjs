import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  SUBAGENT_ADAPTER_FILENAME,
  SUBAGENT_ADAPTER_MAX_BYTES,
  discoverCompanionSubagentAdapters,
  isValidCompanionAdapterId,
  listCompanionMods,
  validateSubagentAdapterManifest
} from '../lib/companion-mods.mjs';
import {
  buildCompanionAdapterEnv,
  clampCompanionPermission,
  clearCompanionAdapterCaches,
  probeCompanionAdapter,
  runCompanionAdapterExec
} from '../lib/companion-adapter-bridge.mjs';
import {
  createExternalAgentService,
  parseExternalTarget
} from '../lib/external-agent.mjs';
import {
  createSettingsStore,
  exportSettingsPayload,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import { createExternalAgentMcpServer } from '../scripts/external-agent-mcp.mjs';
import { isolatedHostEnv } from './external-env-helpers.mjs';
import { SUPPORTED_LANGUAGES, getLocalePack } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;

function makeTempDir(prefix = 'agy-adapter-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

function createFixtureMod(pluginsDir, modId, {
  adapterManifest,
  adapterCode,
  pluginManifest = {}
} = {}) {
  const modDir = join(pluginsDir, modId);
  mkdirSync(modDir, { recursive: true });
  writeFileSync(join(modDir, 'plugin.json'), JSON.stringify({
    name: modId,
    displayName: pluginManifest.displayName || 'Fixture Adapter Mod',
    version: pluginManifest.version || '1.0.0',
    author: pluginManifest.author || 'tester',
    description: pluginManifest.description || 'Fixture companion adapter mod'
  }), 'utf8');
  if (adapterManifest !== undefined) {
    writeFileSync(
      join(modDir, SUBAGENT_ADAPTER_FILENAME),
      typeof adapterManifest === 'string' ? adapterManifest : JSON.stringify(adapterManifest, null, 2),
      'utf8'
    );
  }
  if (adapterCode !== undefined) {
    const entryName = (adapterManifest && typeof adapterManifest === 'object' && adapterManifest.entry)
      ? adapterManifest.entry
      : 'adapter.mjs';
    const entryTarget = join(modDir, entryName);
    mkdirSync(join(entryTarget, '..'), { recursive: true });
    writeFileSync(entryTarget, adapterCode, 'utf8');
  }
  return modDir;
}

const FIXTURE_ADAPTER_CODE = `
import { appendFileSync } from 'node:fs';

const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const req = JSON.parse(raw || '{}');

if (process.env.FIXTURE_SENTINEL) {
  appendFileSync(process.env.FIXTURE_SENTINEL, req.action + '\\n', 'utf8');
}

if (req.action === 'probe') {
  emit({
    available: true,
    version: '2.4.1',
    defaultModel: 'cursor-auto',
    defaultEffort: 'medium',
    models: [
      { model: 'cursor-auto', displayName: 'Cursor Auto', contextWindow: 200000, supportedEfforts: ['low', 'medium', 'high'] },
      { model: 'claude-4-sonnet', displayName: 'Claude 4 Sonnet', contextWindow: 200000, supportedEfforts: ['medium', 'high'] }
    ]
  });
} else if (req.action === 'run') {
  if (req.prompt.includes('__HOLD__')) {
    emit({ type: 'init', sessionId: 'cur_hold_1', model: req.model || 'cursor-auto' });
    emit({ type: 'phase', phase: 'thinking' });
    setInterval(() => {}, 1000);
  } else {
    const sid = req.sessionId ? req.sessionId : 'cur_sess_001';
    const model = req.model || 'cursor-auto';
    emit({ type: 'init', sessionId: sid, model, contextWindow: 200000 });
    emit({ type: 'phase', phase: 'thinking' });
    emit({ type: 'thinking', text: 'Inspecting workspace' });
    emit({ type: 'tool_start', id: 't1', name: 'edit_file', path: 'src/demo.js' });
    emit({ type: 'tool_end', id: 't1', ok: true, path: 'src/demo.js', added: 5, removed: 1 });
    const leaked = Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.AGY_POWERTOOLS_SECRET || process.env.NODE_OPTIONS);
    const body = JSON.stringify({
      prompt: req.prompt,
      permission: req.permission,
      model,
      effort: req.reasoningEffort || '',
      resumedFrom: req.sessionId || '',
      ephemeral: Boolean(req.ephemeral),
      leaked
    });
    emit({ type: 'delta', text: body.slice(0, 12) });
    emit({ type: 'delta', text: body.slice(12) });
    emit({ type: 'usage', inputTokens: 1000, outputTokens: 250, cachedInputTokens: 200, totalTokens: 1250 });
    emit({
      type: 'done',
      text: body,
      sessionId: sid,
      model,
      resumeCommand: 'cursor-agent --resume ' + sid
    });
  }
}
`;

test('subagent adapter manifest validation enforces security boundaries', () => {
  assert.equal(isValidCompanionAdapterId('cursor-cli'), true);
  assert.equal(isValidCompanionAdapterId('aider'), true);
  assert.equal(isValidCompanionAdapterId('codex'), false);
  assert.equal(isValidCompanionAdapterId('claude'), false);
  assert.equal(isValidCompanionAdapterId('default'), false);
  assert.equal(isValidCompanionAdapterId('Bad_Id'), false);

  const tmp = makeTempDir('agy-adapter-manifest-');
  try {
    const pluginsDir = join(tmp.dir, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });

    // 1. Valid mod with subagent-adapter.json
    createFixtureMod(pluginsDir, 'agy-powertools-mods-cursor', {
      adapterManifest: {
        schemaVersion: 1,
        id: 'cursor-cli',
        displayName: 'Cursor CLI',
        runtime: 'node',
        entry: 'adapter.mjs',
        defaultModel: 'cursor-auto',
        capabilities: {
          streaming: true,
          resume: true,
          efforts: ['low', 'medium', 'high'],
          permissions: ['read-only', 'workspace-write']
        }
      },
      adapterCode: 'export {};\n'
    });

    // 2. Path escape rejected
    createFixtureMod(pluginsDir, 'agy-powertools-mods-escape', {
      adapterManifest: {
        schemaVersion: 1,
        id: 'escape-test',
        runtime: 'node',
        entry: '../outside.mjs'
      }
    });

    // 3. Unsupported runtime rejected
    createFixtureMod(pluginsDir, 'agy-powertools-mods-shell', {
      adapterManifest: {
        schemaVersion: 1,
        id: 'shell-test',
        runtime: 'bash',
        entry: 'adapter.mjs'
      },
      adapterCode: 'export {};\n'
    });

    // 4. Reserved adapter ID rejected
    createFixtureMod(pluginsDir, 'agy-powertools-mods-reserved', {
      adapterManifest: {
        schemaVersion: 1,
        id: 'codex',
        runtime: 'node',
        entry: 'adapter.mjs'
      },
      adapterCode: 'export {};\n'
    });

    // 5. Oversized manifest rejected
    createFixtureMod(pluginsDir, 'agy-powertools-mods-huge', {
      adapterManifest: ' '.repeat(SUBAGENT_ADAPTER_MAX_BYTES + 64)
    });

    // 6. Symlink entry rejected (best-effort on platforms allowing file symlinks)
    const outsideFile = join(tmp.dir, 'outside.mjs');
    writeFileSync(outsideFile, 'console.log("pwn");\n', 'utf8');
    const symModDir = createFixtureMod(pluginsDir, 'agy-powertools-mods-symlink', {
      adapterManifest: {
        schemaVersion: 1,
        id: 'symlink-test',
        runtime: 'node',
        entry: 'link.mjs'
      }
    });
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, join(symModDir, 'link.mjs'));
      symlinkCreated = true;
    } catch {}

    const discovered = discoverCompanionSubagentAdapters({ pluginsDir, trustedModIds: [] });
    assert.equal(discovered.adapters.length, 1);
    assert.equal(discovered.adapters[0].id, 'cursor-cli');
    assert.equal(discovered.adapters[0].modId, 'agy-powertools-mods-cursor');
    assert.equal(discovered.adapters[0].trusted, false);
    assert.ok(discovered.adapters[0].entryPath.endsWith('adapter.mjs'));

    const reasonsByMod = new Map(discovered.skipped.map(item => [item.id, item.reason]));
    assert.equal(reasonsByMod.get('agy-powertools-mods-escape'), 'entry-path-escape');
    assert.equal(reasonsByMod.get('agy-powertools-mods-shell'), 'unsupported-adapter-runtime');
    assert.equal(reasonsByMod.get('agy-powertools-mods-reserved'), 'invalid-adapter-id');
    assert.equal(reasonsByMod.get('agy-powertools-mods-huge'), 'adapter-manifest-too-large');
    if (symlinkCreated) {
      assert.equal(reasonsByMod.get('agy-powertools-mods-symlink'), 'entry-symlink-rejected');
    }

    // Public listCompanionMods omits raw entryPath
    const listed = listCompanionMods({ pluginsDir });
    const cursorMod = listed.mods.find(m => m.id === 'agy-powertools-mods-cursor');
    assert.ok(cursorMod?.subagentAdapter);
    assert.equal(cursorMod.subagentAdapter.id, 'cursor-cli');
    assert.equal(cursorMod.subagentAdapter.entryPath, undefined);

    // Direct validateSubagentAdapterManifest check for invalid extension
    const extCheck = validateSubagentAdapterManifest({
      schemaVersion: 1,
      id: 'ext-check',
      runtime: 'node',
      entry: 'run.sh'
    }, { realModRoot: symModDir });
    assert.equal(extCheck.ok, false);
    assert.equal(extCheck.reason, 'unsupported-entry-extension');
  } finally {
    tmp.clean();
  }
});

test('trustedCompanionAdapters setting is validated, non-portable, and mod:* target parses cleanly', () => {
  const tmp = makeTempDir('agy-adapter-settings-');
  try {
    const store = createSettingsStore(tmp.dir);
    assert.deepEqual(store.get().trustedCompanionAdapters, []);

    const updated = store.set({
      trustedCompanionAdapters: ['agy-powertools-mods-cursor', 'agy-powertools-mods-cursor'],
      externalProfiles: [{
        id: 'p1',
        name: 'Companion',
        target: 'mod:cursor-cli::claude-4-sonnet',
        effort: 'medium',
        permission: 'default',
        serviceTier: ''
      }],
      externalDefaultProfileId: 'p1'
    });
    assert.deepEqual(updated.trustedCompanionAdapters, ['agy-powertools-mods-cursor']);
    assert.equal(updated.externalProfiles.length, 1);
    assert.equal(updated.externalProfiles[0].target, 'mod:cursor-cli::claude-4-sonnet');
    assert.equal(updated.externalProfiles[0].effort, 'medium');
    assert.equal(updated.externalProfiles[0].permission, 'default');
    assert.equal(updated.externalDefaultProfileId, 'p1');

    assert.throws(() => store.set({ trustedCompanionAdapters: ['not-a-valid-mod'] }));
    assert.throws(() => store.set({
      externalProfiles: [{ id: 'bad', name: 'Bad', target: 'mod:codex::default', effort: '', permission: 'default', serviceTier: '' }]
    }));

    // Export excludes trustedCompanionAdapters
    const exported = exportSettingsPayload(updated, { pluginVersion: '2.20.0' });
    assert.equal('trustedCompanionAdapters' in exported.settings, false);

    // Import refuses trustedCompanionAdapters even if injected in JSON payload
    const sanitized = sanitizeImportedSettings({
      format: 'agy-powertools-settings',
      schemaVersion: 1,
      settings: {
        compact: false,
        trustedCompanionAdapters: ['agy-powertools-mods-cursor']
      }
    });
    assert.equal('trustedCompanionAdapters' in sanitized.patch, false);
    assert.ok(sanitized.skippedKeys.includes('trustedCompanionAdapters'));

    // parseExternalTarget
    const defTarget = parseExternalTarget('mod:cursor-cli::default');
    assert.equal(defTarget.kind, 'companion');
    assert.equal(defTarget.adapterId, 'cursor-cli');
    assert.equal(defTarget.isDefault, true);
    assert.equal(defTarget.model, '');
    assert.equal(defTarget.canonical, 'mod:cursor-cli::default');

    const modelTarget = parseExternalTarget('mod:cursor-cli::claude-4-sonnet');
    assert.equal(modelTarget.kind, 'companion');
    assert.equal(modelTarget.model, 'claude-4-sonnet');
    assert.equal(modelTarget.isDefault, false);

    assert.equal(parseExternalTarget('mod:codex::default').kind, 'invalid');
    assert.equal(parseExternalTarget('mod:cursor-cli::-bad').kind, 'invalid');
  } finally {
    tmp.clean();
  }
});

test('bridge env scrubbing and permission clamping prevent privilege escalation', () => {
  const scrubbed = buildCompanionAdapterEnv({
    PATH: '/usr/bin',
    HOME: '/home/dev',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    AGY_POWERTOOLS_SECRET: 'secret-pt',
    AGY_SWITCH_TOKEN: 'secret-sw',
    AGY_UPDATE_PLAN: 'secret-upd',
    NODE_OPTIONS: '--require=/tmp/evil.js'
  });
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(scrubbed.NO_COLOR, '1');
  assert.equal(scrubbed.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(scrubbed.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(scrubbed.AGY_POWERTOOLS_SECRET, undefined);
  assert.equal(scrubbed.AGY_SWITCH_TOKEN, undefined);
  assert.equal(scrubbed.AGY_UPDATE_PLAN, undefined);
  assert.equal(scrubbed.NODE_OPTIONS, undefined);

  assert.equal(clampCompanionPermission('workspace-exec', ['read-only', 'workspace-write', 'workspace-exec']), 'workspace-exec');
  assert.equal(clampCompanionPermission('default', ['read-only', 'workspace-write']), 'read-only');
  assert.equal(clampCompanionPermission('workspace-write', null), 'workspace-write');
  assert.equal(clampCompanionPermission('default', []), 'read-only');
  assert.throws(
    () => clampCompanionPermission('full-access', ['read-only', 'workspace-write', 'workspace-exec']),
    err => err?.code === 'unsupported-permission'
  );
  assert.throws(
    () => clampCompanionPermission('read-only', ['workspace-exec', 'full-access']),
    err => err?.code === 'unsupported-permission'
  );
  assert.throws(
    () => clampCompanionPermission('default', ['workspace-write']),
    err => err?.code === 'unsupported-permission'
  );
});

test('runCompanionAdapterExec disables hidden timeouts by default, applies explicit timeouts without a one-hour cap, and rejects invalid values', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const adapter = {
    id: 'cursor-cli',
    modId: 'agy-powertools-mods-cursor',
    entryPath: join(tmpdir(), 'fake-adapter.mjs'),
    defaultModel: 'cursor-auto',
    capabilities: { permissions: ['read-only'] }
  };
  const makeChild = ({ killSpy } = {}) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      killSpy?.();
      setImmediate(() => {
        child.exitCode = 1;
        child.emit('exit', 1);
        child.emit('close', 1);
      });
      return true;
    };
    return child;
  };
  const finishChild = child => {
    child.stdout.write(`${JSON.stringify({ type: 'done', text: 'finished' })}\n`);
    child.stdout.end();
    child.exitCode = 0;
    child.emit('close', 0);
  };
  const baseOpts = {
    adapter,
    prompt: 'wait for completion',
    permission: 'read-only'
  };

  for (const timeouts of [{}, { timeoutMs: 0, idleTimeoutMs: 0 }]) {
    let killed = false;
    const child = makeChild({ killSpy: () => { killed = true; } });
    const pending = runCompanionAdapterExec({ ...baseOpts, ...timeouts, spawnFn: () => child });
    t.mock.timers.tick(2_000_000);
    assert.equal(killed, false, 'no hidden timeout may terminate the companion adapter');
    finishChild(child);
    const res = await pending;
    assert.equal(res.text, 'finished');
  }

  let totalKilled = false;
  const totalChild = makeChild({ killSpy: () => { totalKilled = true; } });
  const totalPending = runCompanionAdapterExec({
    ...baseOpts,
    timeoutMs: 60,
    idleTimeoutMs: 0,
    spawnFn: () => totalChild
  });
  t.mock.timers.tick(60);
  await assert.rejects(totalPending, err => err.code === 'TIMEOUT');
  assert.equal(totalKilled, true);

  let idleKilled = false;
  const idleChild = makeChild({ killSpy: () => { idleKilled = true; } });
  const idlePending = runCompanionAdapterExec({
    ...baseOpts,
    timeoutMs: 0,
    idleTimeoutMs: 60,
    spawnFn: () => idleChild
  });
  t.mock.timers.tick(60);
  await assert.rejects(idlePending, err => err.code === 'TIMEOUT');
  assert.equal(idleKilled, true);

  let longKilled = false;
  const longChild = makeChild({ killSpy: () => { longKilled = true; } });
  const longPending = runCompanionAdapterExec({
    ...baseOpts,
    timeoutMs: 7_200_000,
    idleTimeoutMs: 0,
    spawnFn: () => longChild
  });
  t.mock.timers.tick(3_600_000);
  assert.equal(longKilled, false, 'positive timeoutMs must not be capped to one hour');
  t.mock.timers.tick(3_600_000);
  await assert.rejects(longPending, err => err.code === 'TIMEOUT');
  assert.equal(longKilled, true);

  let hugeKilled = false;
  const hugeChild = makeChild({ killSpy: () => { hugeKilled = true; } });
  const hugePending = runCompanionAdapterExec({
    ...baseOpts,
    timeoutMs: 525600 * 60_000,
    idleTimeoutMs: 525600 * 60_000,
    spawnFn: () => hugeChild
  });
  t.mock.timers.tick(1000);
  assert.equal(hugeKilled, false, 'oversized timeouts must clamp instead of overflowing to 1ms');
  finishChild(hugeChild);
  const hugeRes = await hugePending;
  assert.equal(hugeRes.text, 'finished');

  let spawnCount = 0;
  const noSpawn = () => {
    spawnCount += 1;
    throw new Error('invalid timeout must not spawn');
  };
  for (const invalid of [
    { timeoutMs: -1 },
    { timeoutMs: Number.NaN },
    { timeoutMs: Number.POSITIVE_INFINITY },
    { idleTimeoutMs: -1 },
    { idleTimeoutMs: Number.NaN },
    { idleTimeoutMs: Number.POSITIVE_INFINITY }
  ]) {
    await assert.rejects(
      () => runCompanionAdapterExec({ ...baseOpts, ...invalid, spawnFn: noSpawn }),
      err => err.code === 'invalid-timeout'
    );
  }
  assert.equal(spawnCount, 0);
});

test('real companion adapter end-to-end: zero auto-exec until trusted, probe, ask, worker, resume, abort, MCP', async () => {
  clearCompanionAdapterCaches();
  const tmp = makeTempDir('agy-adapter-e2e-');
  try {
    const dataDir = join(tmp.dir, 'data');
    const pluginsDir = join(tmp.dir, 'plugins');
    const workspaceDir = join(tmp.dir, 'workspace');
    const sentinelFile = join(tmp.dir, 'invoked.log');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(pluginsDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    createFixtureMod(pluginsDir, 'agy-powertools-mods-cursor', {
      adapterManifest: {
        schemaVersion: 1,
        id: 'cursor-cli',
        displayName: 'Cursor CLI',
        runtime: 'node',
        entry: 'adapter.mjs',
        defaultModel: 'cursor-auto',
        capabilities: {
          streaming: true,
          resume: true,
          efforts: ['low', 'medium', 'high'],
          permissions: ['read-only', 'workspace-write', 'workspace-exec']
        }
      },
      adapterCode: FIXTURE_ADAPTER_CODE
    });

    const settingsStore = createSettingsStore(dataDir);
    settingsStore.set({
      enabled: true,
      externalSubagents: true,
      externalProfiles: [
        { id: 'p1', name: 'Cursor', target: 'mod:cursor-cli::default', effort: '', permission: 'workspace-write', serviceTier: '' },
        { id: 'p2', name: 'Sonnet review', target: 'mod:cursor-cli::claude-4-sonnet', effort: 'high', permission: 'read-only', serviceTier: '' },
        { id: 'p3', name: 'Unsupported', target: 'mod:cursor-cli::cursor-auto', effort: '', permission: 'full-access', serviceTier: '' },
        { id: 'p4', name: 'Implement', target: 'mod:cursor-cli::cursor-auto', effort: 'medium', permission: 'workspace-write', serviceTier: '' }
      ],
      externalDefaultProfileId: 'p1',
      externalAllowProfileSwitch: true,
      trustedCompanionAdapters: []
    });

    const testEnv = {
      ...process.env,
      FIXTURE_SENTINEL: sentinelFile,
      ANTIGRAVITY_CSRF_TOKEN: 'must-not-leak',
      AGY_POWERTOOLS_SECRET: 'must-not-leak',
      NODE_OPTIONS: '--max-old-space-size=4096'
    };

    const service = createExternalAgentService({
      dataDir,
      pluginsDir,
      env: testEnv,
      listCodexModelsFn: async () => ({ available: false, models: [] }),
      listClaudeModelsFn: async () => ({ available: false, models: [] })
    });

    // 1. Untrusted adapter MUST NEVER be probed or executed
    const untrustedList = await service.listWorkers({ includeCompanionCatalog: true });
    assert.equal(untrustedList.ok, true);
    assert.equal(untrustedList.companions.length, 1);
    assert.equal(untrustedList.companions[0].id, 'cursor-cli');
    assert.equal(untrustedList.companions[0].trusted, false);
    assert.equal(untrustedList.companions[0].probed, false);
    assert.equal(untrustedList.companions[0].available, false);
    assert.equal(existsSync(sentinelFile), false, 'Untrusted adapter must never be spawned during discovery');

    const untrustedAsk = await service.ask({ target: 'mod:cursor-cli::default', prompt: 'hello' });
    assert.equal(untrustedAsk.ok, false);
    assert.equal(untrustedAsk.code, 'companion-adapter-untrusted');
    assert.equal(existsSync(sentinelFile), false);

    const untrustedRun = await service.runWorker({
      target: 'mod:cursor-cli::default',
      prompt: 'check repo',
      cwd: workspaceDir
    });
    assert.equal(untrustedRun.ok, false);
    assert.equal(untrustedRun.code, 'companion-adapter-untrusted');
    assert.equal(existsSync(sentinelFile), false);

    // 2. Trust the companion mod explicitly -> probe succeeds
    settingsStore.set({ trustedCompanionAdapters: ['agy-powertools-mods-cursor'] });
    const trustedList = await service.listWorkers({ includeCompanionCatalog: true });
    assert.equal(trustedList.companions[0].trusted, true);
    assert.equal(trustedList.companions[0].probed, true);
    assert.equal(trustedList.companions[0].available, true);
    assert.equal(trustedList.companions[0].version, '2.4.1');
    assert.equal(trustedList.companions[0].defaultModel, 'cursor-auto');
    assert.equal(trustedList.companions[0].models.length, 2);
    assert.equal(trustedList.configured.backend, 'companion');
    assert.equal(trustedList.configured.providerName, 'Cursor CLI');

    // 3. Single-turn ask() runs read-only and scrubs internal env
    const askRes = await service.ask({
      target: 'mod:cursor-cli::claude-4-sonnet',
      prompt: 'explain this',
      reasoningEffort: 'high',
      profile: 'p2'
    });
    assert.equal(askRes.ok, true);
    assert.equal(askRes.backend, 'companion');
    assert.equal(askRes.adapterId, 'cursor-cli');
    assert.equal(askRes.providerName, 'Cursor CLI');
    const askEcho = JSON.parse(askRes.text);
    assert.equal(askEcho.permission, 'read-only');
    assert.equal(askEcho.model, 'claude-4-sonnet');
    assert.equal(askEcho.effort, 'high');
    assert.equal(askEcho.leaked, false);

    // 4. Worker run rejects permissions the adapter does not declare, then passes a declared permission through
    const unsupportedRun = await service.runWorker({
      target: 'mod:cursor-cli::cursor-auto',
      prompt: 'implement feature',
      cwd: workspaceDir,
      permission: 'full-access',
      profile: 'p3'
    });
    assert.equal(unsupportedRun.ok, false);
    assert.equal(unsupportedRun.code, 'unsupported-permission');

    const progressEvents = [];
    const runRes = await service.runWorker({
      target: 'mod:cursor-cli::cursor-auto',
      prompt: 'implement feature',
      role: 'Cursor Engineer',
      cwd: workspaceDir,
      permission: 'workspace-write',
      reasoningEffort: 'medium',
      profile: 'p4',
      onProgress: evt => progressEvents.push(evt)
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.backend, 'companion');
    assert.equal(runRes.adapterId, 'cursor-cli');
    assert.equal(runRes.adapterSessionId, 'cur_sess_001');
    assert.equal(runRes.effectivePermission, 'workspace-write');
    assert.equal(runRes.totalAdded, 5);
    assert.equal(runRes.totalRemoved, 1);
    assert.equal(runRes.touchedFiles[0]?.path, 'src/demo.js');
    assert.equal(runRes.resumeCommand, 'cursor-agent --resume cur_sess_001');
    assert.ok(progressEvents.length >= 2);
    const runEcho = JSON.parse(runRes.text);
    assert.equal(runEcho.permission, 'workspace-write');
    assert.equal(runEcho.resumedFrom, '');

    // 5. Continue worker uses the saved adapterSessionId and keeps the locked profile permission.
    const resumeRes = await service.continueWorker({
      sessionId: runRes.sessionId,
      prompt: 'follow up',
      cwd: workspaceDir,
      permission: 'workspace-exec'
    });
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.effectivePermission, 'workspace-write');
    const resumeEcho = JSON.parse(resumeRes.text);
    assert.equal(resumeEcho.resumedFrom, 'cur_sess_001');
    assert.equal(resumeEcho.permission, 'workspace-write');

    const detail = service.getSessionDetail({ sessionId: runRes.sessionId });
    assert.equal(detail.ok, true);
    assert.equal(detail.session.backend, 'companion');
    assert.equal(detail.session.permission, 'workspace-write');
    assert.equal(detail.session.turns.length, 2);

    // 6. Abort running companion worker cleanly
    const ac = new AbortController();
    const holdPromise = service.runWorker({
      target: 'mod:cursor-cli::default',
      prompt: '__HOLD__',
      cwd: workspaceDir,
      signal: ac.signal,
      onProgress: evt => {
        if (evt.phase === 'thinking') ac.abort();
      }
    });
    const holdRes = await holdPromise;
    assert.equal(holdRes.ok, false);
    assert.equal(holdRes.status, 'aborted');

    // 7. MCP server integration with mod: target profile
    const messages = [];
    const mcp = createExternalAgentMcpServer({
      service,
      dataDir,
      env: isolatedHostEnv(),
      writeMessage: msg => messages.push(msg)
    });
    await mcp.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'agent_list', arguments: {} }
    });
    const listReply = JSON.parse(messages.at(-1).result.content[0].text);
    assert.equal(listReply.ok, undefined);
    assert.equal(listReply.enabled, true);
    assert.equal(listReply.allowSwitch, true);
    assert.equal(listReply.profiles.length, 4);
    assert.equal(listReply.profiles[0].isDefault, true);

    await mcp.dispatchMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'agent_run',
        arguments: {
          prompt: 'mcp task',
          cwd: workspaceDir
        }
      }
    });
    let mcpRunReply = JSON.parse(messages.at(-1).result.content[0].text);
    for (let i = 0; i < 200 && (mcpRunReply.stillRunning || mcpRunReply.status === 'running'); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
      await mcp.dispatchMessage({
        jsonrpc: '2.0',
        id: 100 + i,
        method: 'tools/call',
        params: { name: 'agent_run', arguments: { sessionId: mcpRunReply.sessionId } }
      });
      mcpRunReply = JSON.parse(messages.at(-1).result.content[0].text);
    }
    assert.equal(mcpRunReply.ok, true);
    assert.equal(mcpRunReply.status, 'completed');
    assert.equal(service.getSessionDetail({ sessionId: mcpRunReply.sessionId }).session.backend, 'companion');

    // 8. Revoking trust immediately blocks resume
    settingsStore.set({ trustedCompanionAdapters: [] });
    const blockedResume = await service.continueWorker({
      sessionId: runRes.sessionId,
      prompt: 'should be blocked',
      cwd: workspaceDir
    });
    assert.equal(blockedResume.ok, false);
    assert.equal(blockedResume.code, 'companion-adapter-untrusted');

    // Verify probe cache behaves cleanly on explicit probe call
    clearCompanionAdapterCaches();
    const adapters = discoverCompanionSubagentAdapters({ pluginsDir, trustedModIds: ['agy-powertools-mods-cursor'] }).adapters;
    const directProbe = await probeCompanionAdapter(adapters[0], { env: testEnv, force: true });
    assert.equal(directProbe.available, true);
  } finally {
    clearCompanionAdapterCaches();
    tmp.clean();
  }
});

test('UI renders companion adapter trust toggle, picker rail, and 13-language locales cleanly', async () => {
  const componentStates = new Map();
  let activeComponent = 'default';
  let hookIdx = 0;
  const effectRecords = new Map();
  const pendingEffects = [];
  const React = {
    Component: class Component {
      constructor(props) { this.props = props; this.state = {}; }
    },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    useId: () => 'tip-adapter',
    useRef: initial => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      return componentStates.get(activeComponent)[hookIdx++] ??= { current: initial };
    },
    useState: init => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      const states = componentStates.get(activeComponent);
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], val => { states[i] = typeof val === 'function' ? val(states[i]) : val; }];
    },
    useEffect: (fn, deps) => {
      const key = `${activeComponent}:${hookIdx++}`;
      const prev = effectRecords.get(key);
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps)
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        effectRecords.set(key, { deps: Array.isArray(deps) ? [...deps] : null, cleanup: prev?.cleanup });
        pendingEffects.push({ key, fn });
      }
    },
    useSyncExternalStore: (_, getSnap) => getSnap()
  };

  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const i18nCode = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const cacheBreakevenCode = readFileSync(new URL('../lib/cache-breakeven.mjs', import.meta.url), 'utf8')
    .replaceAll('export const', 'const')
    .replaceAll('export function', 'function');

  const changeCalls = [];
  const listWorkersCalls = [];
  const currentOpts = {
    enabled: true,
    language: 'zh-CN',
    externalSubagents: true,
    externalProfiles: [],
    externalDefaultProfileId: '',
    trustedCompanionAdapters: []
  };

  const mockCompanionMod = {
    id: 'agy-powertools-mods-cursor',
    name: 'Cursor CLI Bridge',
    author: 'dev',
    repoUrl: 'https://github.com/dev/agy-powertools-mods-cursor',
    source: 'local',
    installed: true,
    installedVersion: '1.0.0',
    summary: { 'zh-CN': 'Cursor CLI 适配器', en: 'Cursor CLI adapter' },
    subagentAdapter: {
      schemaVersion: 1,
      id: 'cursor-cli',
      displayName: 'Cursor CLI',
      runtime: 'node',
      entry: 'adapter.mjs',
      defaultModel: 'cursor-auto',
      capabilities: { streaming: true, resume: true, images: false, efforts: ['low', 'high'], permissions: ['read-only', 'workspace-write'] }
    }
  };

  const context = vm.createContext({
    React,
    Intl,
    URL,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    __agyToZhTw: toZhTw,
    __agyLocalePack: getLocalePack('zh-CN'),
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname: '/' },
    document: {
      nodeType: 9,
      createTreeWalker: () => ({ nextNode: () => null }),
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
      querySelector: () => null,
      querySelectorAll: () => []
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    UP: 'row',
    TP: 'card',
    VP: 'section',
    Uy: 'button',
    XP: 'switch',
    k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip',
    navigator: { clipboard: { writeText: async () => {} } },
    HC: 'popover',
    IC: 'popover-trigger',
    JC: 'popover-content',
    kT: 'select',
    lT: 'select-trigger',
    mT: 'select-menu',
    nT: 'select-item'
  });

  vm.runInContext(`(() => {
    ${dashboardCode}
    ${helperCode}
    globalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, summarizeProjects, distributionProjects };
    globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate, weeklyPaceSummary };
    globalThis.__agyQuota = { weeklyPaceSummary };
  })();`, context);
  vm.runInContext(i18nCode, context);
  vm.runInContext(readFileSync(new URL('../lib/native-external-effective.js', import.meta.url), 'utf8'), context);
  vm.runInContext(cacheBreakevenCode, context);
  vm.runInContext(panelsCode, context);

  const env = {
    version: '2.25.0',
    platform: 'win32',
    t: v => v,
    defaults: currentOpts,
    options: () => currentOpts,
    settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 200000 } }),
    accounts: () => null,
    account: () => null,
    dashboard: () => null,
    proxyStatus: () => null,
    capabilities: () => ({}),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: () => Promise.resolve({ ok: true }),
    change: patch => {
      changeCalls.push(patch);
      Object.assign(currentOpts, patch);
      return Promise.resolve();
    },
    betaProviders: () => [],
    betaProvidersList: () => Promise.resolve({ ok: true, providers: [] }),
    listCompanionMods: async () => ({ ok: true, mods: [mockCompanionMod] }),
    externalWorkers: () => ({
      codex: { available: false, models: [] },
      claude: { available: false, probed: false, models: [] },
      companions: currentOpts.trustedCompanionAdapters.includes('agy-powertools-mods-cursor')
        ? [{
            id: 'cursor-cli',
            modId: 'agy-powertools-mods-cursor',
            displayName: 'Cursor CLI',
            version: '2.4.1',
            defaultModel: 'cursor-auto',
            trusted: true,
            probed: true,
            available: true,
            capabilities: { efforts: ['low', 'high'], permissions: ['read-only', 'workspace-write'] },
            models: [{ model: 'cursor-auto', displayName: 'Cursor Auto', supportedReasoningLevels: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' }] }]
          }]
        : []
    }),
    listExternalWorkers: async opts => {
      listWorkersCalls.push(opts || {});
      return {
        ok: true,
        codex: { available: false, models: [] },
        claude: { available: false, probed: false, models: [] },
        companions: env.externalWorkers().companions
      };
    }
  };

  const panels = context.__agyPanels(env);

  function renderTree(node, path = 'root') {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, idx) => renderTree(c, `${path}[${idx}]`));
    if (typeof node.type === 'function') {
      const prevComp = activeComponent;
      const prevIdx = hookIdx;
      activeComponent = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      hookIdx = 0;
      const out = node.type(node.props);
      activeComponent = prevComp;
      hookIdx = prevIdx;
      return renderTree(out, `${path}>${node.type.name || 'fn'}`);
    }
    return {
      ...node,
      props: node.props ? Object.fromEntries(Object.entries(node.props).map(([k, v]) => [k, (v && typeof v === 'object' && ('type' in v || Array.isArray(v))) ? renderTree(v, `${path}.${k}`) : v])) : {},
      children: (node.children || []).map((c, idx) => renderTree(c, `${path}.${idx}`))
    };
  }

  async function flushEffects() {
    const items = pendingEffects.splice(0, pendingEffects.length);
    for (const { fn } of items) {
      fn();
    }
    await new Promise(r => setImmediate(r));
  }

  function findByTestId(node, id) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findByTestId(child, id);
        if (hit) return hit;
      }
      return null;
    }
    if (node.props?.['data-testid'] === id) return node;
    if (node.props) {
      for (const v of Object.values(node.props)) {
        if (v && typeof v === 'object') {
          const hit = findByTestId(v, id);
          if (hit) return hit;
        }
      }
    }
    return findByTestId(node.children || [], id);
  }

  function collectText(node) {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (!node || typeof node !== 'object') return '';
    if (Array.isArray(node)) return node.map(collectText).join('');
    return (node.children || []).map(collectText).join('');
  }

  // Render settings page and open Advanced tab
  let tree = renderTree(React.createElement(panels.Settings, {}));
  await flushEffects();
  findByTestId(tree, 'agy-settings-cat-beta').props.onClick();
  tree = renderTree(React.createElement(panels.Settings, {}));
  await flushEffects();
  tree = renderTree(React.createElement(panels.Settings, {}));

  const badge = findByTestId(tree, 'agy-mod-adapter-badge-agy-powertools-mods-cursor');
  assert.ok(badge, 'Adapter badge should appear on installed companion mod card');
  assert.equal(collectText(badge), '子智能体适配器');

  // Open mod popover and toggle trust ON
  const actionBtn = findByTestId(tree, 'agy-mod-action-agy-powertools-mods-cursor');
  actionBtn.props.onClick({ stopPropagation() {} });
  tree = renderTree(React.createElement(panels.Settings, {}));
  const trustSwitch = findByTestId(tree, 'agy-mod-adapter-trust-agy-powertools-mods-cursor');
  assert.ok(trustSwitch, 'Trust switch should render inside companion mod popover');
  assert.equal(trustSwitch.props.checked, false);

  trustSwitch.props.onCheckedChange(true);
  assert.deepEqual(Array.from(currentOpts.trustedCompanionAdapters), ['agy-powertools-mods-cursor']);

  // Re-render: badge turns trusted and profile form's UnifiedModelPicker shows companion rail + model option
  tree = renderTree(React.createElement(panels.Settings, {}));
  await flushEffects();
  tree = renderTree(React.createElement(panels.Settings, {}));
  assert.equal(collectText(findByTestId(tree, 'agy-mod-adapter-badge-agy-powertools-mods-cursor')), '子智能体已启用');
  const addProfileBtn = findByTestId(tree, 'agy-setting-externalProfile-add');
  assert.ok(addProfileBtn, 'Profile empty state add button should render');
  addProfileBtn.props.onClick();
  tree = renderTree(React.createElement(panels.Settings, {}));
  assert.ok(findByTestId(tree, 'agy-ext-picker-rail-mod:cursor-cli'), 'Trusted companion rail should render in model picker');
  assert.ok(findByTestId(tree, 'agy-setting-externalWorkerTarget-option-mod:cursor-cli::default'));
  assert.ok(findByTestId(tree, 'agy-setting-externalWorkerTarget-option-mod:cursor-cli::cursor-auto'));

  // Select companion model in profile form then revoke trust cleanly
  findByTestId(tree, 'agy-setting-externalWorkerTarget-option-mod:cursor-cli::cursor-auto').props.onClick();
  tree = renderTree(React.createElement(panels.Settings, {}));
  assert.ok(collectText(findByTestId(tree, 'agy-setting-externalWorkerTarget')).includes('cursor-auto'));
  findByTestId(tree, 'agy-mod-adapter-trust-agy-powertools-mods-cursor').props.onCheckedChange(false);
  assert.deepEqual(Array.from(currentOpts.trustedCompanionAdapters), []);
  assert.deepEqual(Array.from(currentOpts.externalProfiles), []);
  panels.dispose?.();

  // Verify 13-language localization parity for all new adapter keys & zero forbidden dots
  const newKeys = [
    'Companion mod',
    'Subagent adapter',
    'Subagent enabled',
    'Enable as subagent backend',
    'When enabled, Powertools runs this adapter locally as a Node subprocess. Only trust plugins whose source you have reviewed.',
    'Adapter default',
    'Checking companion adapter…',
    'Companion adapter unavailable',
    'Confirm the companion tool is installed and signed in locally, then click refresh to retry.',
    'The selected companion adapter is not trusted yet. Enable it under Plugins for Powertools first.'
  ];
  for (const lang of SUPPORTED_LANGUAGES.filter(l => !['zh-CN', 'zh-TW', 'en'].includes(l))) {
    const pack = getLocalePack(lang);
    assert.ok(pack, `Missing locale pack for ${lang}`);
    for (const key of newKeys) {
      const val = pack.uiEntries[key];
      assert.equal(typeof val, 'string', `Missing "${key}" in ${lang}`);
      assert.ok(val.trim().length > 0, `Empty "${key}" in ${lang}`);
      assert.equal(FORBIDDEN_DOT_RE.test(val), false, `Forbidden dot in ${lang} for "${key}": ${val}`);
    }
  }
});

test('companion adapter bridge separates single-step lastUsage context from cumulative usage and preserves backward compatibility', async () => {
  const tmp = makeTempDir('agy-adapter-usage-');
  try {
    const pluginsDir = join(tmp.dir, 'plugins');
    const workspaceDir = join(tmp.dir, 'workspace');
    mkdirSync(pluginsDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    const usageAdapterCode = `
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const req = JSON.parse(raw || '{}');
if (req.action !== 'run') process.exit(0);

emit({ type: 'init', sessionId: 'usage_sess_1', model: req.model || 'test-model', contextWindow: 200000 });

if (req.prompt === 'multi-step') {
  emit({
    type: 'usage',
    inputTokens: 12000,
    outputTokens: 2000,
    cachedInputTokens: 6000,
    totalTokens: 14000,
    lastUsage: { inputTokens: 12000, outputTokens: 2000, cachedInputTokens: 6000 }
  });
  emit({
    type: 'usage',
    usage: { inputTokens: 45000, outputTokens: 8000, cachedInputTokens: 30000, totalTokens: 53000 },
    lastUsage: { inputTokens: 18000, outputTokens: 3500, cachedInputTokens: 14400, totalTokens: 1000 }
  });
  // Zero/empty usage events must not clobber cumulative usage or lastUsage
  emit({
    type: 'usage',
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    lastUsage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }
  });
  emit({
    type: 'done',
    text: 'multi-step complete',
    usage: { inputTokens: 0, outputTokens: 0 },
    lastUsage: {}
  });
} else if (req.prompt === 'context-alias') {
  emit({
    type: 'usage',
    inputTokens: 80000,
    outputTokens: 10000,
    cachedInputTokens: 50000,
    lastUsage: [],
    contextUsage: { inputTokens: 25000, outputTokens: 5000, cachedInputTokens: 20000 }
  });
  emit({
    type: 'done',
    text: 'alias complete',
    usage: { inputTokens: 90000, outputTokens: 12000, cachedInputTokens: 60000, totalTokens: 50000 },
    contextUsage: { inputTokens: 30000, outputTokens: 4000, cachedInputTokens: 35000 }
  });
} else if (req.prompt === 'legacy') {
  emit({ type: 'usage', inputTokens: 1000, outputTokens: 400, cachedInputTokens: 250, totalTokens: 1400 });
  emit({ type: 'done', text: 'legacy complete' });
} else if (req.prompt === 'total-only') {
  emit({ type: 'usage', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 3200 });
  emit({ type: 'done', text: 'total-only complete' });
}
`;

    createFixtureMod(pluginsDir, 'agy-powertools-mods-usage', {
      adapterManifest: {
        schemaVersion: 1,
        id: 'usage-test',
        displayName: 'Usage Test Adapter',
        runtime: 'node',
        entry: 'adapter.mjs',
        defaultModel: 'test-model',
        capabilities: {
          streaming: true,
          resume: true,
          permissions: ['read-only']
        }
      },
      adapterCode: usageAdapterCode
    });

    const adapter = discoverCompanionSubagentAdapters({
      pluginsDir,
      trustedModIds: ['agy-powertools-mods-usage']
    }).adapters[0];
    assert.ok(adapter);

    // 1. Multi-step lastUsage vs cumulative usage, excluding outputTokens, and ignoring zero events
    const multiSnapshots = [];
    const multiRes = await runCompanionAdapterExec({
      adapter,
      prompt: 'multi-step',
      cwd: workspaceDir,
      permission: 'read-only',
      onProgress: snap => multiSnapshots.push(snap)
    });
    assert.deepEqual(multiRes.usage, {
      inputTokens: 45000,
      outputTokens: 8000,
      cachedInputTokens: 30000,
      totalTokens: 53000
    });
    assert.deepEqual(multiRes.lastUsage, {
      inputTokens: 18000,
      outputTokens: 3500,
      cachedInputTokens: 14400,
      totalTokens: 21500
    });
    assert.equal(multiRes.contextWindow.usedTokens, 18000);
    assert.equal(multiRes.contextWindow.cachedTokens, 14400);
    assert.equal(multiRes.contextWindow.usedPercent, 9);
    assert.equal(multiRes.contextWindow.usageSource, 'reported');
    assert.equal(multiSnapshots[0].eventType, 'init');
    assert.equal(multiSnapshots[0].contextWindow.usedTokens, 0);
    assert.equal(multiSnapshots[0].contextWindow.usageSource, 'estimate');

    // 2. contextUsage alias fallback + done updates + totalTokens floor + cachedTokens clamp
    const aliasRes = await runCompanionAdapterExec({
      adapter,
      prompt: 'context-alias',
      cwd: workspaceDir,
      permission: 'read-only',
    });
    assert.deepEqual(aliasRes.usage, {
      inputTokens: 90000,
      outputTokens: 12000,
      cachedInputTokens: 60000,
      totalTokens: 102000
    });
    assert.deepEqual(aliasRes.lastUsage, {
      inputTokens: 30000,
      outputTokens: 4000,
      cachedInputTokens: 35000,
      totalTokens: 34000
    });
    assert.equal(aliasRes.contextWindow.usedTokens, 30000);
    assert.equal(aliasRes.contextWindow.cachedTokens, 30000);
    assert.equal(aliasRes.contextWindow.usedPercent, 15);
    assert.equal(aliasRes.contextWindow.usageSource, 'reported');

    // 3. Legacy adapter without lastUsage falls back to usage.inputTokens (excludes outputTokens)
    const legacyRes = await runCompanionAdapterExec({
      adapter,
      prompt: 'legacy',
      cwd: workspaceDir,
      permission: 'read-only',
    });
    assert.equal(legacyRes.lastUsage, undefined);
    assert.deepEqual(legacyRes.usage, {
      inputTokens: 1000,
      outputTokens: 400,
      cachedInputTokens: 250,
      totalTokens: 1400
    });
    assert.equal(legacyRes.contextWindow.usedTokens, 1000);
    assert.equal(legacyRes.contextWindow.cachedTokens, 250);
    assert.equal(legacyRes.contextWindow.usedPercent, 0.5);
    assert.equal(legacyRes.contextWindow.usageSource, 'reported');

    // 4. Adapter reporting only totalTokens (inputTokens: 0) falls back to totalTokens
    const totalOnlyRes = await runCompanionAdapterExec({
      adapter,
      prompt: 'total-only',
      cwd: workspaceDir,
      permission: 'read-only',
    });
    assert.equal(totalOnlyRes.contextWindow.usedTokens, 3200);
    assert.equal(totalOnlyRes.contextWindow.cachedTokens, 0);
    assert.equal(totalOnlyRes.contextWindow.usageSource, 'reported');
  } finally {
    tmp.clean();
  }
});
