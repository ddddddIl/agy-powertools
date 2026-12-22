import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  CLAUDE_EFFORTS,
  CLAUDE_MIN_PERMISSION_PROMPTS_VERSION,
  buildClaudeChildEnv,
  buildClaudeResumeCommand,
  clearClaudeCaches,
  compareClaudeSemver,
  detectClaudeBinary,
  isValidClaudeEffort,
  isValidClaudeModel,
  isValidClaudeSessionId,
  listClaudeModels,
  parseClaudeSemver,
  runClaudeExec,
  supportsClaudePermissionPromptsNone
} from '../lib/claude-bridge.mjs';
import { createExternalAgentService, parseExternalTarget } from '../lib/external-agent.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { SUPPORTED_LANGUAGES, getLocalePack } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;

function makeFakeChild({ onStdinEnd, killSpy } = {}) {
  const child = new EventEmitter();
  child.pid = 424242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = sig => {
    child.killed = true;
    killSpy?.(sig);
    setImmediate(() => child.emit('close', null, sig || 'SIGTERM'));
    return true;
  };
  const chunks = [];
  child.stdin.on('data', chunk => chunks.push(Buffer.from(chunk)));
  child.stdin.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    onStdinEnd?.(body, child);
  });
  return child;
}

function makeSandbox(prefix = 'agy-claude-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(dir, 'data');
  const workspace = join(dir, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return {
    dir,
    dataDir,
    workspace,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

function createPanelsHarness(initialOpts = {}, hooks = {}) {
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
    useId: () => 'tip-claude',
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

  const currentOpts = {
    enabled: true,
    language: 'zh-CN',
    externalSubagents: true,
    externalProfiles: [],
    externalDefaultProfileId: '',
    externalAllowProfileSwitch: false,
    externalWorkerTimeoutMinutes: 0,
    externalWorkerIdleTimeoutMinutes: 0,
    betaThinkingTranslate: true,
    betaThinkingEngine: 'ai',
    betaComposerPredict: true,
    betaPromptEnhance: true,
    ...initialOpts
  };

  const context = vm.createContext({
    React,
    Intl,
    URL,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    __agyToZhTw: toZhTw,
    __agyLocalePack: getLocalePack(currentOpts.language),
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
    setTimeout: hooks.setTimeout || (() => 1),
    clearTimeout: hooks.clearTimeout || (() => {}),
    UP: 'row',
    TP: 'card',
    VP: 'section',
    Uy: 'button',
    XP: 'switch',
    k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip',
    navigator: { clipboard: { writeText: async txt => { hooks.onClipboardWrite?.(txt); } } },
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

  const panels = context.__agyPanels({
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
      Object.assign(currentOpts, patch);
      if (patch.language) context.__agyLocalePack = getLocalePack(patch.language);
      hooks.onChange?.(patch);
      return Promise.resolve();
    },
    betaProviders: () => hooks.providers || [],
    betaProvidersList: () => Promise.resolve({ ok: true, providers: hooks.providers || [] }),
    externalWorkers: () => hooks.initialExternalWorkers || null,
    listExternalWorkers: opts => (hooks.listExternalWorkers ? hooks.listExternalWorkers(opts) : Promise.resolve({ ok: true })),
    listCompanionMods: () => Promise.resolve({ ok: true, mods: [] })
  });

  const renderNode = (node, path = 'root') => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, idx) => renderNode(c, `${path}[${idx}]`));
    if (typeof node.type === 'function') {
      const prevComp = activeComponent;
      const prevIdx = hookIdx;
      activeComponent = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      hookIdx = 0;
      const out = node.type(node.props);
      activeComponent = prevComp;
      hookIdx = prevIdx;
      return renderNode(out, `${path}>${node.type.name || 'fn'}`);
    }
    return {
      ...node,
      props: node.props ? Object.fromEntries(Object.entries(node.props).map(([k, v]) => [k, (v && typeof v === 'object' && ('type' in v || Array.isArray(v))) ? renderNode(v, `${path}.${k}`) : v])) : {},
      children: (node.children || []).map((c, idx) => renderNode(c, `${path}.${idx}`))
    };
  };

  const find = (node, testId) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const c of node) {
        const hit = find(c, testId);
        if (hit) return hit;
      }
      return null;
    }
    if (node.props?.['data-testid'] === testId) return node;
    if (node.props) {
      for (const v of Object.values(node.props)) {
        if (v && typeof v === 'object') {
          const hit = find(v, testId);
          if (hit) return hit;
        }
      }
    }
    return find(node.children, testId);
  };

  const collectText = node => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    const parts = [];
    if (node.props?.label) parts.push(collectText(node.props.label));
    if (node.props?.description) parts.push(collectText(node.props.description));
    if (node.props?.title) parts.push(collectText(node.props.title));
    if (node.props?.rightElement) parts.push(collectText(node.props.rightElement));
    if (node.children) parts.push(collectText(node.children));
    return parts.filter(Boolean).join(' ');
  };

  const flushEffects = async () => {
    const items = pendingEffects.splice(0, pendingEffects.length);
    for (const { key, fn } of items) {
      const rec = effectRecords.get(key);
      if (typeof rec?.cleanup === 'function') {
        try { rec.cleanup(); } catch {}
        rec.cleanup = null;
      }
      const cleanup = fn();
      if (typeof cleanup === 'function' && rec) rec.cleanup = cleanup;
    }
    await new Promise(r => setImmediate(r));
  };

  return {
    options: currentOpts,
    setLanguage(lang) {
      currentOpts.language = lang;
      context.__agyLocalePack = getLocalePack(lang);
    },
    renderSettings: () => renderNode(React.createElement(panels.Settings), 'Settings'),
    find,
    collectText,
    flushEffects,
    dispose: () => panels.dispose?.()
  };
}

test('Claude Code semver parsing and --permission-prompts none >= 2.1.259 capability guard', () => {
  assert.equal(CLAUDE_MIN_PERMISSION_PROMPTS_VERSION, '2.1.259');
  assert.deepEqual(parseClaudeSemver('2.1.259 (Claude Code)'), {
    major: 2,
    minor: 1,
    patch: 259,
    prerelease: '',
    version: '2.1.259'
  });
  assert.deepEqual(parseClaudeSemver('v2.1.259-beta.1+build.4'), {
    major: 2,
    minor: 1,
    patch: 259,
    prerelease: 'beta.1',
    version: '2.1.259-beta.1'
  });
  assert.equal(parseClaudeSemver(''), null);
  assert.equal(parseClaudeSemver('Claude Code dev build'), null);

  assert.equal(compareClaudeSemver('2.1.258', '2.1.259'), -1);
  assert.equal(compareClaudeSemver('2.1.259-beta.1', '2.1.259'), -1);
  assert.equal(compareClaudeSemver('2.1.259', '2.1.259'), 0);
  assert.equal(compareClaudeSemver('2.1.336', '2.1.259'), 1);
  assert.equal(compareClaudeSemver('2.2.0', '2.1.259'), 1);
  assert.equal(compareClaudeSemver('3.0.0', '2.1.259'), 1);

  for (const unsupported of ['2.1.258', '2.1.259-rc.1', '2.1.0', '2.0.999', '1.9.999', '', 'unknown']) {
    assert.equal(supportsClaudePermissionPromptsNone(unsupported), false, `Expected ${unsupported} to be unsupported`);
  }
  for (const supported of ['2.1.259', '2.1.259 (Claude Code)', '2.1.260', '2.1.336', '2.2.0', '3.0.0']) {
    assert.equal(supportsClaudePermissionPromptsNone(supported), true, `Expected ${supported} to be supported`);
  }

  assert.equal(isValidClaudeModel('sonnet'), true);
  assert.equal(isValidClaudeModel('claude-opus-4-6'), true);
  assert.equal(isValidClaudeModel('--dangerously-skip-permissions'), false);
  assert.equal(isValidClaudeModel('bad\nmodel'), false);
  assert.equal(isValidClaudeEffort('high'), true);
  assert.equal(isValidClaudeEffort('ultra'), false);
  assert.equal(isValidClaudeSessionId('sess_abc-123'), true);
  assert.equal(isValidClaudeSessionId('--resume'), false);
  assert.equal(buildClaudeResumeCommand('sess_abc-123', { fromPath: true }), 'claude --resume sess_abc-123');
});

test('runClaudeExec rejects workspace-exec on Claude Code < 2.1.259 without spawning and allows >= 2.1.259', async () => {
  let spawnCount = 0;
  const failIfSpawned = () => {
    spawnCount += 1;
    throw new Error('Should not spawn Claude worker when version guard rejects');
  };

  // 1. Explicit unsupported cliVersion (< 2.1.259) rejects before spawning
  await assert.rejects(
    () => runClaudeExec({
      binPath: '/usr/local/bin/claude',
      cliVersion: '2.1.258',
      prompt: 'Run tests',
      permission: 'workspace-exec',
      spawnFn: failIfSpawned
    }),
    err => err.code === 'claude-version-unsupported'
      && err.requiredVersion === '2.1.259'
      && err.detectedVersion === '2.1.258'
      && err.message.includes('2.1.259')
  );
  assert.equal(spawnCount, 0);

  // 2. Omitted cliVersion auto-probes --version and rejects < 2.1.259
  let probedArgs = null;
  await assert.rejects(
    () => runClaudeExec({
      binPath: '/usr/local/bin/claude',
      prompt: 'Run tests',
      permission: 'workspace-exec',
      execFileFn: async (cmd, args) => {
        probedArgs = [cmd, ...args];
        return { stdout: '2.1.250 (Claude Code)\n', stderr: '' };
      },
      spawnFn: failIfSpawned
    }),
    err => err.code === 'claude-version-unsupported' && err.detectedVersion === '2.1.250'
  );
  assert.deepEqual(probedArgs, ['/usr/local/bin/claude', '--version']);
  assert.equal(spawnCount, 0);

  // 3. Unparseable/failed --version probe also rejects workspace-exec fail-closed
  await assert.rejects(
    () => runClaudeExec({
      binPath: '/usr/local/bin/claude',
      prompt: 'Run tests',
      permission: 'workspace-exec',
      execFileFn: async () => ({ stdout: 'custom-unversioned-build', stderr: '' }),
      spawnFn: failIfSpawned
    }),
    err => err.code === 'claude-version-unsupported' && err.detectedVersion === ''
  );
  assert.equal(spawnCount, 0);

  // 4. Version >= 2.1.259 passes --permission-prompts none
  const spawnedArgs = [];
  const res = await runClaudeExec({
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.259',
    prompt: 'Run tests',
    permission: 'workspace-exec',
    spawnFn: (cmd, args, opts) => {
      spawnedArgs.push({ cmd, args, opts });
      return makeFakeChild({
        onStdinEnd: (_stdin, child) => {
          child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 10, output_tokens: 5 } })}\n`);
          child.stdout.end();
          child.emit('close', 0);
        }
      });
    }
  });
  assert.equal(res.text, 'OK');
  assert.equal(spawnedArgs.length, 1);
  assert.equal(spawnedArgs[0].opts.shell, false);
  assert.ok(spawnedArgs[0].args.includes('--permission-prompts'));
  assert.equal(spawnedArgs[0].args[spawnedArgs[0].args.indexOf('--permission-prompts') + 1], 'none');

  // 5. read-only / workspace-write still succeed on < 2.1.259 without --permission-prompts
  const roArgs = [];
  const roRes = await runClaudeExec({
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.100',
    prompt: 'Inspect repo',
    permission: 'workspace-write',
    spawnFn: (cmd, args) => {
      roArgs.push(args);
      return makeFakeChild({
        onStdinEnd: (_stdin, child) => {
          child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Edited', usage: { input_tokens: 10, output_tokens: 5 } })}\n`);
          child.stdout.end();
          child.emit('close', 0);
        }
      });
    }
  });
  assert.equal(roRes.text, 'Edited');
  assert.equal(roArgs[0].includes('--permission-prompts'), false);
  assert.ok(roArgs[0].includes('--disallowedTools'));
});

test('runClaudeExec default permission omits permission flags, skips workspace-exec version checks, and omits empty or default model/effort', async () => {
  for (const model of ['', 'default']) {
    let probedVersion = false;
    let seenArgs = null;
    const res = await runClaudeExec({
      binPath: '/usr/local/bin/claude',
      prompt: 'Use local CLI configuration',
      permission: 'default',
      model,
      reasoningEffort: '',
      execFileFn: async () => {
        probedVersion = true;
        throw new Error('version probe must not run for default permission');
      },
      spawnFn: (cmd, args, opts) => {
        seenArgs = args;
        assert.equal(opts.shell, false);
        return makeFakeChild({
          onStdinEnd: (_stdin, child) => {
            child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1 } })}\n`);
            child.stdout.end();
            child.emit('close', 0);
          }
        });
      }
    });
    assert.equal(res.text, 'OK');
    assert.equal(probedVersion, false);
    for (const flag of [
      '--permission-mode',
      '--disallowedTools',
      '--dangerously-skip-permissions',
      '--permission-prompts',
      '--model',
      '--effort',
      '--resume'
    ]) {
      assert.equal(seenArgs.includes(flag), false, `unexpected ${flag} for model=${JSON.stringify(model)}`);
    }
  }
});

test('runClaudeExec validates the permission enum and passes each valid mode through directly', async () => {
  let spawnCount = 0;
  const failIfSpawned = () => {
    spawnCount += 1;
    throw new Error('Should not spawn Claude worker for invalid permission');
  };
  for (const permission of ['bogus', 'root', '']) {
    await assert.rejects(
      () => runClaudeExec({
        binPath: '/usr/local/bin/claude',
        cliVersion: '2.1.336',
        prompt: 'Blocked permission',
        permission,
        spawnFn: failIfSpawned
      }),
      err => err.code === 'unsupported-permission'
    );
  }
  assert.equal(spawnCount, 0);

  for (const [permission, expectedFlag] of [
    ['read-only', '--disallowedTools'],
    ['workspace-write', '--permission-mode'],
    ['workspace-exec', '--permission-prompts'],
    ['full-access', '--dangerously-skip-permissions']
  ]) {
    const seenArgs = [];
    const res = await runClaudeExec({
      binPath: '/usr/local/bin/claude',
      cliVersion: '2.1.336',
      prompt: `Run with ${permission}`,
      permission,
      spawnFn: (cmd, args) => {
        seenArgs.push(args);
        return makeFakeChild({
          onStdinEnd: (_stdin, child) => {
            child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1 } })}\n`);
            child.stdout.end();
            child.emit('close', 0);
          }
        });
      }
    });
    assert.equal(res.text, 'OK');
    assert.ok(seenArgs[0].includes(expectedFlag), `expected ${expectedFlag} for ${permission}`);
  }
});

test('runClaudeExec isolates stream-json state by (parent_tool_use_id, message.id) across interleaved parent and nested subagent events', async () => {
  const progressSnapshots = [];
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'main_sess_01', model: 'claude-opus-4-6' }),
    // Main session starts msg_shared
    JSON.stringify({
      type: 'stream_event',
      session_id: 'main_sess_01',
      event: {
        type: 'message_start',
        message: {
          id: 'msg_shared',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 10 }
        }
      }
    }),
    // Main session invokes nested Task subagent tool
    JSON.stringify({
      type: 'assistant',
      session_id: 'main_sess_01',
      message: {
        id: 'msg_shared',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 40 },
        content: [{ type: 'tool_use', id: 'toolu_sub_1', name: 'Agent', input: { prompt: 'subtask' } }]
      }
    }),
    // Nested subagent starts with SAME message.id "msg_shared" and different model + smaller usage!
    JSON.stringify({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_sub_1',
      session_id: 'sub_sess_99',
      event: {
        type: 'message_start',
        message: {
          id: 'msg_shared',
          model: 'claude-haiku-4-5',
          usage: { input_tokens: 120, cache_read_input_tokens: 0, output_tokens: 15 }
        }
      }
    }),
    JSON.stringify({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_sub_1',
      event: {
        type: 'message_delta',
        usage: { output_tokens: 65 }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: 'toolu_sub_1',
      message: {
        id: 'msg_shared',
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 120, output_tokens: 65 },
        content: [{ type: 'text', text: 'CHILD_INTERNAL_TEXT_MUST_NOT_LEAK' }]
      }
    }),
    JSON.stringify({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_sub_1',
      event: { type: 'message_stop' }
    }),
    // Main session receives message_delta AFTER child stopped -> must STILL resolve main's activeMessageId ("msg_shared")!
    JSON.stringify({
      type: 'stream_event',
      session_id: 'main_sess_01',
      event: {
        type: 'message_delta',
        usage: { output_tokens: 250 }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      session_id: 'main_sess_01',
      message: {
        id: 'msg_shared',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 250 },
        content: [{ type: 'text', text: 'MAIN_PARENT_ANSWER' }]
      }
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'MAIN_PARENT_ANSWER',
      duration_ms: 1500,
      duration_api_ms: 1000,
      modelUsage: {
        'claude-opus-4-6': { contextWindow: 1_000_000 },
        'claude-haiku-4-5': { contextWindow: 200_000 }
      }
    })
  ];

  let tick = 1000;
  const result = await runClaudeExec({
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.336',
    prompt: 'Analyze repo',
    permission: 'read-only',
    now: () => (tick += 300),
    onProgress: snap => progressSnapshots.push(snap),
    spawnFn: () => makeFakeChild({
      onStdinEnd: (_stdin, child) => {
        for (const line of lines) child.stdout.write(`${line}\n`);
        child.stdout.end();
        child.emit('close', 0);
      }
    })
  });

  // Parent session model, sessionId, answer text, and lastUsage must NEVER be overwritten by child subagent!
  assert.equal(result.model, 'claude-opus-4-6');
  assert.equal(result.claudeSessionId, 'main_sess_01');
  assert.equal(result.text, 'MAIN_PARENT_ANSWER');
  assert.equal(result.text.includes('CHILD_INTERNAL_TEXT'), false);
  assert.equal(progressSnapshots.every(s => s.model === 'claude-opus-4-6'), true);
  assert.equal(progressSnapshots.every(s => s.claudeSessionId === 'main_sess_01'), true);

  // Parent lastUsage must equal main message usage (1000 + 2000 + 500 = 3500 input, 250 output = 3750 total)
  assert.deepEqual(result.lastUsage, {
    inputTokens: 3500,
    outputTokens: 250,
    cachedInputTokens: 2000,
    cacheCreationInputTokens: 500,
    totalTokens: 3750
  });
  // Context window reflects main session's activeModel (1,000,000) & main lastUsage (3750), NOT child haiku (200,000 / 185)!
  assert.equal(result.contextWindow.maxTokens, 1_000_000);
  assert.equal(result.contextWindow.usedTokens, 3750);
  assert.equal(result.contextWindow.maxSource, 'runtime');
  // Aggregate usage sums BOTH main (3500/250) and child (120/65) cleanly without clobbering on colliding msg_shared ID!
  assert.deepEqual(result.usage, {
    inputTokens: 3620,
    outputTokens: 315,
    cachedInputTokens: 2000,
    cacheCreationInputTokens: 500,
    totalTokens: 3935
  });
});

test('runClaudeExec enforces stdin-only prompt delivery, env hygiene, stdout line cap, abort/timeout cleanup, and Windows .cmd resolution', async () => {
  const childEnv = buildClaudeChildEnv({
    PATH: '/usr/bin',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    NO_COLOR: '0',
    HOME: '/home/tester'
  });
  assert.equal('CLAUDECODE' in childEnv, false);
  assert.equal('CLAUDE_CODE_ENTRYPOINT' in childEnv, false);
  assert.equal(childEnv.NO_COLOR, '1');
  assert.equal(childEnv.HOME, '/home/tester');

  // 1. Prompt delivered via stdin only (never in argv), Windows .cmd resolves to cli.js with ELECTRON_RUN_AS_NODE=1 & shell=false
  const secretPrompt = '--dangerously-skip-permissions $(rm -rf /) && echo PWNED';
  let receivedStdin = '';
  let capturedSpawn = null;
  const winCmdRes = await runClaudeExec({
    binPath: 'C:\\Users\\demo\\AppData\\Roaming\\npm\\claude.cmd',
    cliVersion: '2.1.336',
    platform: 'win32',
    prompt: secretPrompt,
    permission: 'read-only',
    isRunnableFn: () => false,
    isExistingFileFn: p => p.endsWith('cli.js'),
    spawnFn: (cmd, args, opts) => {
      capturedSpawn = { cmd, args, opts };
      return makeFakeChild({
        onStdinEnd: (stdinText, child) => {
          receivedStdin = stdinText;
          child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'safe', usage: { input_tokens: 5, output_tokens: 2 } })}\n`);
          child.stdout.end();
          child.emit('close', 0);
        }
      });
    }
  });
  assert.equal(winCmdRes.text, 'safe');
  assert.equal(receivedStdin, secretPrompt);
  assert.equal(capturedSpawn.cmd, process.execPath);
  assert.ok(capturedSpawn.args[0].endsWith('cli.js'));
  assert.equal(capturedSpawn.opts.shell, false);
  assert.equal(capturedSpawn.opts.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(capturedSpawn.args.some(a => a.includes('PWNED') || a.includes('--dangerously-skip-permissions')), false);

  // 2. Per-line stdout byte cap kills process and rejects with claude-output-too-large
  let capKilled = false;
  await assert.rejects(
    () => runClaudeExec({
      binPath: '/usr/local/bin/claude',
      cliVersion: '2.1.336',
      prompt: 'hi',
      permission: 'read-only',
      maxLineBytes: 128,
      spawnFn: () => makeFakeChild({
        killSpy: () => { capKilled = true; },
        onStdinEnd: (_stdin, child) => {
          child.stdout.write(`${'A'.repeat(200)}\n`);
        }
      })
    }),
    err => err.code === 'claude-output-too-large'
  );
  assert.equal(capKilled, true);

  // 3. AbortSignal kills child cleanly and rejects with ABORT_ERR
  const ac = new AbortController();
  let abortKilled = false;
  await assert.rejects(
    () => runClaudeExec({
      binPath: '/usr/local/bin/claude',
      cliVersion: '2.1.336',
      prompt: 'long task',
      permission: 'read-only',
      signal: ac.signal,
      spawnFn: () => makeFakeChild({
        killSpy: () => { abortKilled = true; },
        onStdinEnd: () => {
          setTimeout(() => ac.abort(), 15);
        }
      })
    }),
    err => err.code === 'ABORT_ERR'
  );
  assert.equal(abortKilled, true);

  // 3b. Idle timeout kills child cleanly and rejects with TIMEOUT
  let timeoutKilled = false;
  await assert.rejects(
    () => runClaudeExec({
      binPath: '/usr/local/bin/claude',
      cliVersion: '2.1.336',
      prompt: 'stalled task',
      permission: 'read-only',
      timeoutMs: 5000,
      idleTimeoutMs: 25,
      spawnFn: () => makeFakeChild({
        killSpy: () => { timeoutKilled = true; }
      })
    }),
    err => err.code === 'TIMEOUT'
  );
  assert.equal(timeoutKilled, true);

  // 4. Unknown permission is rejected before spawning
  await assert.rejects(
    () => runClaudeExec({
      binPath: '/usr/local/bin/claude',
      cliVersion: '2.1.336',
      prompt: 'invalid permission',
      permission: 'root',
      spawnFn: () => { throw new Error('must not spawn on invalid permission'); }
    }),
    err => err.code === 'unsupported-permission'
  );
});

test('runClaudeExec disables hidden default timeouts, applies explicit timeouts, and rejects invalid timeout values', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const baseOpts = {
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.336',
    prompt: 'wait for completion',
    permission: 'read-only'
  };
  const makeChild = opts => {
    const child = makeFakeChild(opts);
    child.pid = undefined;
    return child;
  };
  const completeSuccess = child => {
    child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1 } })}\n`);
    child.stdout.end();
    child.emit('close', 0);
  };

  for (const timeouts of [{}, { timeoutMs: 0, idleTimeoutMs: 0 }]) {
    let killed = false;
    const child = makeChild({ killSpy: () => { killed = true; } });
    const pending = runClaudeExec({ ...baseOpts, ...timeouts, spawnFn: () => child });
    t.mock.timers.tick(200_000);
    assert.equal(killed, false, 'no hidden timeout may terminate the task');
    completeSuccess(child);
    const res = await pending;
    assert.equal(res.text, 'OK');
  }

  let totalKilled = false;
  const totalChild = makeChild({ killSpy: () => { totalKilled = true; } });
  const totalPending = runClaudeExec({
    ...baseOpts,
    timeoutMs: 60,
    idleTimeoutMs: 0,
    spawnFn: () => totalChild
  });
  t.mock.timers.tick(60);
  await assert.rejects(totalPending, err => err.code === 'TIMEOUT' && err.name === 'TimeoutError');
  assert.equal(totalKilled, true);

  let idleKilled = false;
  const idleChild = makeChild({ killSpy: () => { idleKilled = true; } });
  const idlePending = runClaudeExec({
    ...baseOpts,
    timeoutMs: 0,
    idleTimeoutMs: 25,
    spawnFn: () => idleChild
  });
  t.mock.timers.tick(25);
  await assert.rejects(idlePending, err => err.code === 'TIMEOUT' && err.name === 'TimeoutError');
  assert.equal(idleKilled, true);

  let hugeKilled = false;
  const hugeChild = makeChild({ killSpy: () => { hugeKilled = true; } });
  const hugePending = runClaudeExec({
    ...baseOpts,
    timeoutMs: 525600 * 60_000,
    idleTimeoutMs: 525600 * 60_000,
    spawnFn: () => hugeChild
  });
  t.mock.timers.tick(1000);
  assert.equal(hugeKilled, false, 'oversized timeouts must clamp instead of overflowing to 1ms');
  completeSuccess(hugeChild);
  const hugeRes = await hugePending;
  assert.equal(hugeRes.text, 'OK');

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
      () => runClaudeExec({ ...baseOpts, ...invalid, spawnFn: noSpawn }),
      err => err.code === 'invalid-timeout'
    );
  }
  assert.equal(spawnCount, 0);
});

test('detectClaudeBinary caches probes and listClaudeModels reads Claude settings & capabilities', async () => {
  clearClaudeCaches();
  let execCalls = 0;
  const binPath = process.platform === 'win32' ? 'C:\\tools\\claude.exe' : '/usr/local/bin/claude';
  const env = process.platform === 'win32'
    ? { PATH: 'C:\\tools', CLAUDE_CONFIG_DIR: 'C:\\claude-cfg' }
    : { PATH: '/usr/local/bin', CLAUDE_CONFIG_DIR: '/tmp/claude-cfg' };
  const deps = {
    home: process.platform === 'win32' ? 'C:\\Users\\demo' : '/home/demo',
    env,
    platform: process.platform,
    isRunnableFn: file => file.toLowerCase() === binPath.toLowerCase(),
    execFileFn: async () => {
      execCalls += 1;
      return { stdout: '2.1.336 (Claude Code)\n', stderr: '' };
    },
    readFileFn: () => JSON.stringify({ model: 'claude-sonnet-4-6', effortLevel: 'high' })
  };

  const first = await listClaudeModels(deps);
  assert.equal(first.available, true);
  assert.equal(first.version, '2.1.336');
  assert.equal(first.capabilities.permissionPromptsNone, true);
  assert.equal(first.defaultModel, 'claude-sonnet-4-6');
  assert.equal(first.defaultEffort, 'high');
  assert.deepEqual(first.models.map(m => m.model), ['default', 'opus', 'sonnet', 'haiku', 'claude-sonnet-4-6']);
  assert.deepEqual(first.models[0].supportedReasoningEfforts, [...CLAUDE_EFFORTS]);
  assert.equal(execCalls, 1);

  // Second call hits binary cache
  const cached = await detectClaudeBinary(deps);
  assert.equal(cached.version, '2.1.336');
  assert.equal(execCalls, 1);

  // Force bypasses cache
  await detectClaudeBinary({ ...deps, force: true });
  assert.equal(execCalls, 2);
  clearClaudeCaches();
});

test('ExternalAgentService strictly performs on-demand Claude discovery (0 Claude probes for non-Claude catalog calls)', async () => {
  const s = makeSandbox('agy-claude-ondemand-');
  try {
    createSettingsStore(s.dataDir).set({
      enabled: true,
      externalSubagents: true,
      externalProfiles: [{ id: 'p1', name: 'P', target: 'codex::default', effort: '', permission: 'workspace-write', serviceTier: '' }],
      externalDefaultProfileId: 'p1'
    });
    let claudeProbes = 0;
    let codexProbes = 0;
    const svc = createExternalAgentService({
      dataDir: s.dataDir,
      listCodexModelsFn: async () => {
        codexProbes += 1;
        return { available: true, version: '0.118.0', source: 'cli', path: '/bin/codex', defaultModel: 'gpt-5', defaultEffort: '', models: [] };
      },
      listClaudeModelsFn: async () => {
        claudeProbes += 1;
        return {
          available: true,
          version: '2.1.336',
          source: 'claude-cli',
          path: '/usr/local/bin/claude',
          fromPath: true,
          capabilities: { permissionPromptsNone: true },
          defaultModel: 'sonnet',
          defaultEffort: 'medium',
          models: [
            { model: 'default', isDefault: true, supportedReasoningEfforts: [...CLAUDE_EFFORTS] },
            { model: 'sonnet', isDefault: false, supportedReasoningEfforts: [...CLAUDE_EFFORTS] }
          ]
        };
      }
    });

    // 1. Default listWorkers() & forceCodexCatalog MUST NOT probe Claude CLI!
    const initial = await svc.listWorkers();
    assert.equal(initial.ok, true);
    assert.equal(codexProbes, 1);
    assert.equal(claudeProbes, 0, 'listWorkers() must NEVER probe Claude when target is not claude::*');
    assert.equal(initial.claude.probed, false);
    assert.equal(initial.claude.available, false);

    const codexRefresh = await svc.listWorkers({ forceCodexCatalog: true });
    assert.equal(codexRefresh.ok, true);
    assert.equal(claudeProbes, 0, 'forceCodexCatalog must NEVER probe Claude');
    assert.equal(codexRefresh.claude.probed, false);

    // 2. Explicit includeClaudeCatalog / forceClaudeCatalog / forceCatalog probes Claude on demand
    const inspected = await svc.listWorkers({ includeClaudeCatalog: true });
    assert.equal(claudeProbes, 1);
    assert.equal(inspected.claude.probed, true);
    assert.equal(inspected.claude.available, true);
    assert.equal(inspected.claude.version, '2.1.336');
    assert.equal(inspected.claude.capabilities.permissionPromptsNone, true);

    const forced = await svc.listWorkers({ forceCatalog: true });
    assert.equal(claudeProbes, 2);
    assert.equal(forced.claude.probed, true);

    // 3. When user selects a claude::* target in settings, listWorkers() probes Claude cleanly
    createSettingsStore(s.dataDir).set({
      externalProfiles: [{ id: 'p1', name: 'P', target: 'claude::sonnet', effort: '', permission: 'default', serviceTier: '' }],
      externalDefaultProfileId: 'p1'
    });
    const configuredClaude = await svc.listWorkers();
    assert.equal(claudeProbes, 3);
    assert.equal(configuredClaude.claude.probed, true);
    assert.equal(parseExternalTarget('claude::sonnet').kind, 'claude');

    // 4. ask() targeting claude::* forwards the profile permission & ephemeral=true when requested
    const askCalls = [];
    const askSvc = createExternalAgentService({
      dataDir: s.dataDir,
      listClaudeModelsFn: async () => ({
        available: true,
        version: '2.1.336',
        source: 'claude-cli',
        path: '/usr/local/bin/claude',
        fromPath: true,
        capabilities: { permissionPromptsNone: true },
        defaultModel: 'sonnet',
        defaultEffort: '',
        models: [{ model: 'sonnet', isDefault: false, supportedReasoningEfforts: [...CLAUDE_EFFORTS] }]
      }),
      runClaudeExecFn: async opts => {
        askCalls.push(opts);
        return {
          text: 'claude ask answer',
          model: 'claude-sonnet-4-6',
          claudeSessionId: opts.ephemeral ? '' : 'sess_ask_1',
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          durationMs: 80
        };
      }
    });
    const askRes = await askSvc.ask({ target: 'claude::sonnet', prompt: 'Explain this', ephemeral: true });
    assert.equal(askRes.ok, true);
    assert.equal(askRes.backend, 'claude');
    assert.equal(askRes.text, 'claude ask answer');
    assert.equal(askRes.ephemeral, true);
    assert.equal(askRes.claudeSessionId, '');
    assert.equal(askCalls[0].permission, 'default');
    assert.equal(askCalls[0].ephemeral, true);
  } finally {
    s.clean();
  }
});

test('ExternalAgentService enforces consistent ephemeral:true contract on Claude CLI and Powertools local disk records', async () => {
  const s = makeSandbox('agy-claude-ephemeral-');
  try {
    createSettingsStore(s.dataDir).set({
      enabled: true,
      externalSubagents: true,
      externalProfiles: [{ id: 'p1', name: 'P', target: 'claude::sonnet', effort: '', permission: 'workspace-write', serviceTier: '' }],
      externalDefaultProfileId: 'p1'
    });
    const execCalls = [];
    const svc = createExternalAgentService({
      dataDir: s.dataDir,
      listClaudeModelsFn: async () => ({
        available: true,
        version: '2.1.336',
        source: 'claude-cli',
        path: '/usr/local/bin/claude',
        fromPath: true,
        capabilities: { permissionPromptsNone: true },
        defaultModel: 'sonnet',
        defaultEffort: '',
        models: [{ model: 'sonnet', isDefault: false, supportedReasoningEfforts: [...CLAUDE_EFFORTS] }]
      }),
      runClaudeExecFn: async opts => {
        execCalls.push(opts);
        opts.onProgress?.({
          phase: 'answering',
          eventType: 'assistant',
          step: 1,
          steps: [{ index: 1, thinking: 'SECRET_THINKING_999', text: 'SECRET_ANSWER_888' }],
          text: 'SECRET_ANSWER_888',
          model: 'claude-sonnet-4-6',
          claudeSessionId: opts.ephemeral ? '' : 'claude_sess_real',
          usage: { inputTokens: 200, outputTokens: 50, cachedInputTokens: 0, totalTokens: 250 }
        });
        return {
          phase: 'completed',
          eventType: 'result',
          step: 1,
          steps: [{ index: 1, thinking: 'SECRET_THINKING_999', text: 'SECRET_ANSWER_888' }],
          text: 'SECRET_ANSWER_888',
          model: 'claude-sonnet-4-6',
          claudeSessionId: opts.ephemeral ? '' : 'claude_sess_real',
          resumeCommand: opts.ephemeral ? '' : 'claude --resume claude_sess_real',
          usage: { inputTokens: 200, outputTokens: 50, cachedInputTokens: 0, totalTokens: 250 },
          touchedFiles: [],
          durationMs: 420
        };
      }
    });

    const res = await svc.runWorker({
      target: 'claude::sonnet',
      cwd: s.workspace,
      prompt: 'TOP_SECRET_PROMPT_777',
      permission: 'read-only',
      ephemeral: true
    });
    assert.equal(res.ok, true);
    assert.equal(res.backend, 'claude');
    assert.equal(res.ephemeral, true);
    assert.equal(res.resumable, false);
    assert.equal(res.claudeSessionId, '');
    assert.equal(res.resumeCommand, '');
    assert.equal(res.text, 'SECRET_ANSWER_888');
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].ephemeral, true);

    // Verify persisted session & live JSON on disk contain ZERO prompt/steps/thinking/output body!
    const sessionRaw = readFileSync(join(s.dataDir, 'external-workers', 'sessions', `${res.sessionId}.json`), 'utf8');
    const liveRaw = readFileSync(join(s.dataDir, 'external-workers', 'live-status', `${res.sessionId}.json`), 'utf8');
    for (const [label, raw] of [['session', sessionRaw], ['live', liveRaw]]) {
      assert.equal(raw.includes('TOP_SECRET_PROMPT_777'), false, `${label} record must omit prompt when ephemeral=true`);
      assert.equal(raw.includes('SECRET_THINKING_999'), false, `${label} record must omit step thinking when ephemeral=true`);
      assert.equal(raw.includes('SECRET_ANSWER_888'), false, `${label} record must omit answer body when ephemeral=true`);
      assert.equal(raw.includes('claude_sess_real'), false, `${label} record must omit claudeSessionId when ephemeral=true`);
    }
    const sessionJson = JSON.parse(sessionRaw);
    const liveJson = JSON.parse(liveRaw);
    assert.equal(sessionJson.ephemeral, true);
    assert.equal(sessionJson.resumable, false);
    assert.deepEqual(sessionJson.turns, []);
    assert.equal(sessionJson.claudeSessionId, '');
    assert.equal(sessionJson.resumeCommand, '');
    assert.equal(liveJson.summary || '', '');

    // Attempting to resume an ephemeral session fails cleanly
    const resumed = await svc.continueWorker({
      sessionId: res.sessionId,
      prompt: 'Can we continue?'
    });
    assert.equal(resumed.ok, false);
    assert.equal(resumed.code, 'ephemeral-session-not-resumable');
  } finally {
    s.clean();
  }
});

test('ExternalAgentService passes configured permission through on initial run and resume', async () => {
  const s = makeSandbox('agy-claude-perm-');
  try {
    const store = createSettingsStore(s.dataDir);
    store.set({
      enabled: true,
      externalSubagents: true,
      externalProfiles: [{ id: 'p1', name: 'P', target: 'claude::opus', effort: '', permission: 'full-access', serviceTier: '' }],
      externalDefaultProfileId: 'p1'
    });
    const execCalls = [];
    const svc = createExternalAgentService({
      dataDir: s.dataDir,
      listClaudeModelsFn: async () => ({
        available: true,
        version: '2.1.336',
        source: 'claude-cli',
        path: '/usr/local/bin/claude',
        fromPath: true,
        capabilities: { permissionPromptsNone: true },
        defaultModel: 'opus',
        defaultEffort: '',
        models: [{ model: 'opus', isDefault: false, supportedReasoningEfforts: [...CLAUDE_EFFORTS] }]
      }),
      runClaudeExecFn: async opts => {
        execCalls.push({ permission: opts.permission, sessionId: opts.sessionId });
        return {
          phase: 'completed',
          eventType: 'result',
          step: 1,
          steps: [],
          text: 'done',
          model: 'claude-opus-4-6',
          claudeSessionId: 'claude_sess_perm_1',
          resumeCommand: 'claude --resume claude_sess_perm_1',
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
          touchedFiles: [],
          durationMs: 120
        };
      }
    });

    // 1. Omitted permission uses the configured permission directly
    const implicitRun = await svc.runWorker({
      target: 'claude::opus',
      cwd: s.workspace,
      prompt: 'Check files'
    });
    assert.equal(implicitRun.ok, true);
    assert.equal(implicitRun.effectivePermission, 'full-access');
    assert.equal(execCalls.at(-1).permission, 'full-access');

    // 2. Explicit full-access passes through unchanged
    const fullRun = await svc.runWorker({
      target: 'claude::opus',
      cwd: s.workspace,
      prompt: 'Run unrestricted task',
      permission: 'full-access'
    });
    assert.equal(fullRun.ok, true);
    assert.equal(fullRun.effectivePermission, 'full-access');
    assert.equal(execCalls.at(-1).permission, 'full-access');

    // 3. Resuming inherits the saved permission without downgrading
    const defaultResume = await svc.continueWorker({
      sessionId: fullRun.sessionId,
      prompt: 'Follow-up check'
    });
    assert.equal(defaultResume.ok, true);
    assert.equal(defaultResume.effectivePermission, 'full-access');
    assert.equal(execCalls.at(-1).permission, 'full-access');
    assert.equal(execCalls.at(-1).sessionId, 'claude_sess_perm_1');

    // 4. Explicit permission on resume passes through unchanged
    const explicitFullResume = await svc.continueWorker({
      sessionId: fullRun.sessionId,
      prompt: 'Explicit full-access follow-up',
      permission: 'full-access'
    });
    assert.equal(explicitFullResume.ok, true);
    assert.equal(explicitFullResume.effectivePermission, 'full-access');
    assert.equal(execCalls.at(-1).permission, 'full-access');

    // 5. Lowering the locked profile permission clamps explicit resume permissions
    store.set({
      externalProfiles: [{ id: 'p1', name: 'P', target: 'claude::opus', effort: '', permission: 'read-only', serviceTier: '' }],
      externalDefaultProfileId: 'p1'
    });
    const explicitResume = await svc.continueWorker({
      sessionId: fullRun.sessionId,
      prompt: 'Respect profile permission after default changed',
      permission: 'full-access'
    });
    assert.equal(explicitResume.ok, true);
    assert.equal(explicitResume.effectivePermission, 'read-only');
    assert.equal(execCalls.at(-1).permission, 'read-only');
  } finally {
    s.clean();
  }
});

test('UnifiedModelPicker integrates Claude Code ONLY for External Subagents, probes on demand, shows honest MCP/hooks & version warnings, and renders 13 languages without middle dots', async () => {
  const listCalls = [];
  const changes = [];
  const providers = [{ id: 'prov-relay', name: 'OpenAI Relay', protocol: 'openai', models: ['gpt-5-mini'] }];
  const ui = createPanelsHarness(
    {
      language: 'zh-CN',
      externalSubagents: true,
      externalProfiles: [],
      externalDefaultProfileId: '',
      betaThinkingTranslate: true,
      betaThinkingEngine: 'ai',
      betaComposerPredict: true,
      betaPromptEnhance: true
    },
    {
      providers,
      onChange: patch => changes.push(patch),
      listExternalWorkers: async opts => {
        listCalls.push({ ...(opts || {}) });
        const includeClaude = Boolean(opts?.includeClaudeCatalog || opts?.forceClaudeCatalog || opts?.forceCatalog);
        return {
          ok: true,
          enabled: true,
          codex: {
            available: true,
            version: '0.118.0',
            source: 'cli',
            defaultModel: 'gpt-5',
            defaultEffort: 'medium',
            models: [{ model: 'default', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'] }]
          },
          claude: includeClaude
            ? {
                available: true,
                probed: true,
                version: '2.1.250',
                source: 'claude-cli',
                capabilities: { permissionPromptsNone: false },
                defaultModel: 'sonnet',
                defaultEffort: 'medium',
                models: [
                  { model: 'default', isDefault: true, supportedReasoningEfforts: [...CLAUDE_EFFORTS] },
                  { model: 'opus', isDefault: false, supportedReasoningEfforts: [...CLAUDE_EFFORTS] },
                  { model: 'sonnet', isDefault: false, supportedReasoningEfforts: [...CLAUDE_EFFORTS] },
                  { model: 'haiku', isDefault: false, supportedReasoningEfforts: [...CLAUDE_EFFORTS] }
                ]
              }
            : { available: false, probed: false, version: '', source: '', capabilities: { permissionPromptsNone: false }, defaultModel: '', defaultEffort: '', models: [] },
          providers
        };
      }
    }
  );

  try {
    // 1. Open Advanced tab -> initial catalog load does NOT probe Claude when target is ''
    let tree = ui.renderSettings();
    ui.find(tree, 'agy-settings-cat-beta').props.onClick();
    tree = ui.renderSettings();
    await ui.flushEffects();
    tree = ui.renderSettings();
    assert.equal(listCalls.length, 1);
    assert.equal(Boolean(listCalls[0].includeClaudeCatalog), false);
    assert.equal(Boolean(listCalls[0].forceClaudeCatalog), false);

    // 2. API-only pickers (Translation / Predict / Enhance) MUST NEVER expose Claude Code rail!
    ui.find(tree, 'agy-model-assign-trigger-translate').props.onClick();
    tree = ui.renderSettings();
    const translatePicker = ui.find(tree, 'agy-model-assign-picker-translate');
    assert.ok(translatePicker);
    assert.equal(ui.find(translatePicker, 'agy-ext-picker-rail-claude'), null, 'Translation picker must stay API-only');
    assert.equal(ui.find(translatePicker, 'agy-ext-picker-rail-codex'), null, 'Translation picker must stay API-only');
    // Also check Predict and Enhance pickers stay API-only
    for (const slot of ['predict', 'enhance']) {
      ui.find(tree, `agy-model-assign-trigger-${slot}`).props.onClick();
      tree = ui.renderSettings();
      const slotPicker = ui.find(tree, `agy-model-assign-picker-${slot}`);
      assert.ok(slotPicker, `${slot} picker must open`);
      assert.equal(ui.find(slotPicker, 'agy-ext-picker-rail-claude'), null, `${slot} picker must stay API-only`);
      assert.equal(ui.find(slotPicker, 'agy-ext-picker-rail-codex'), null, `${slot} picker must stay API-only`);
    }

    // 3. External Subagents UnifiedModelPicker exposes Claude Code rail alongside Codex & Custom Providers
    let drawer = ui.find(tree, 'agy-setting-row-externalSubagentsOptions');
    ui.find(drawer, 'agy-setting-externalProfile-add').props.onClick();
    tree = ui.renderSettings();
    drawer = ui.find(tree, 'agy-setting-row-externalSubagentsOptions');
    ui.find(drawer, 'agy-setting-externalWorkerTarget').props.onClick();
    tree = ui.renderSettings();
    let picker = ui.find(tree, 'agy-external-target-picker');
    assert.ok(ui.find(picker, 'agy-ext-picker-rail-codex'));
    assert.ok(ui.find(picker, 'agy-ext-picker-rail-claude'));
    assert.equal(ui.find(picker, 'agy-ext-picker-rail-codex').props['data-pt-tip'], 'Codex CLI');
    assert.equal(ui.find(picker, 'agy-ext-picker-rail-claude').props['data-pt-tip'], 'Claude Code');

    // Clicking Refresh on Codex rail probes ONLY Codex (never Claude!)
    ui.find(picker, 'agy-ext-picker-rail-codex').props.onClick();
    tree = ui.renderSettings();
    picker = ui.find(tree, 'agy-external-target-picker');
    assert.equal(ui.collectText(ui.find(picker, 'agy-ext-picker-section-codex')).trim(), 'Codex CLI');
    ui.find(picker, 'agy-ext-catalog-refresh').props.onClick();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(listCalls.at(-1), { forceCodexCatalog: true });

    // 4. Clicking Claude rail triggers on-demand Claude discovery
    ui.find(picker, 'agy-ext-picker-rail-claude').props.onClick();
    await new Promise(r => setImmediate(r));
    tree = ui.renderSettings();
    assert.equal(listCalls.at(-1).includeClaudeCatalog, true);
    picker = ui.find(tree, 'agy-external-target-picker');
    const claudeSec = ui.find(picker, 'agy-ext-picker-section-claude');
    assert.ok(claudeSec);
    assert.equal(ui.collectText(claudeSec).trim(), 'Claude Code');
    assert.equal(ui.find(picker, 'agy-ext-picker-rail-claude').props['data-pt-tip'], 'Claude Code');
    assert.ok(ui.find(picker, 'agy-setting-externalWorkerTarget-option-claude::default'));
    assert.ok(ui.find(picker, 'agy-setting-externalWorkerTarget-option-claude::sonnet'));
    // Honest disclosure about local MCP servers & hooks appears inside picker
    const pickerNote = ui.find(picker, 'agy-ext-picker-claude-notice');
    assert.ok(pickerNote, 'Honest local MCP/hooks disclosure must render in Claude picker');
    assert.match(ui.collectText(pickerNote), /MCP/);

    // 5. Selecting claude::sonnet updates target, reveals Claude efforts, honest permission note, and < 2.1.259 workspace-exec warning!
    ui.find(picker, 'agy-setting-externalWorkerTarget-option-claude::sonnet').props.onClick();
    tree = ui.renderSettings();
    await ui.flushEffects();
    tree = ui.renderSettings();
    assert.ok(ui.collectText(ui.find(tree, 'agy-setting-externalWorkerTarget')).includes('sonnet'));
    assert.equal(ui.find(tree, 'agy-setting-externalPermission-claude-version-warning'), null, 'Use default permission must not show version warning');
    const permNote = ui.find(tree, 'agy-setting-externalPermission-claude-note');
    assert.ok(permNote, 'Honest local MCP/hooks permission hint must render for claude::* targets');
    ui.find(tree, 'agy-setting-externalPermission').props.onClick();
    tree = ui.renderSettings();
    ui.find(tree, 'agy-setting-externalPermission-workspace-exec').props.onClick();
    tree = ui.renderSettings();
    const versionWarn = ui.find(tree, 'agy-setting-externalPermission-claude-version-warning');
    assert.ok(versionWarn, '< 2.1.259 warning must appear when permission is workspace-exec');
    assert.match(ui.collectText(versionWarn), /2\.1\.259/);
    picker = ui.find(tree, 'agy-external-target-picker');
    for (const lvl of CLAUDE_EFFORTS) {
      assert.ok(ui.find(picker, `agy-setting-externalWorkerEffort-${lvl}`), `Claude effort ${lvl} must render`);
    }
    ui.find(picker, 'agy-setting-externalWorkerEffort-high').props.onClick();
    tree = ui.renderSettings();
    assert.equal(ui.collectText(ui.find(tree, 'agy-setting-externalWorkerTarget-effort-badge')).trim(), 'high');

    // 6. All 13 languages render Claude picker + version warning + MCP notice with ZERO forbidden middle dots!
    for (const lang of SUPPORTED_LANGUAGES) {
      ui.setLanguage(lang);
      const langTree = ui.renderSettings();
      const textOut = ui.collectText(langTree);
      assert.equal(FORBIDDEN_DOT_RE.test(textOut), false, `Forbidden middle dot found in External Subagents UI for locale ${lang}`);
      assert.ok(ui.find(langTree, 'agy-setting-externalPermission-claude-note'), `Claude MCP note missing for locale ${lang}`);
      assert.ok(ui.find(langTree, 'agy-setting-externalPermission-claude-version-warning'), `Claude version warning missing for locale ${lang}`);
    }
  } finally {
    ui.dispose();
  }
});
