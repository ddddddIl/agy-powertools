import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExternalAgentService } from '../lib/external-agent.mjs';
import {
  createOrUpdateBatch,
  listArmedBatchesForSession,
  readBatch,
  reconcileDeadWorkerBatches
} from '../lib/external-wakeup.mjs';
import {
  PUSH_UNAVAILABLE_NOTE,
  TOOLS,
  createExternalAgentMcpServer
} from '../scripts/external-agent-mcp.mjs';
import { isolatedHostEnv } from './external-env-helpers.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url));

function isolatedChildEnv(dataDir) {
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  for (const key of [
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_TRAJECTORY_ID'
  ]) {
    delete env[key];
  }
  return env;
}

const DEFAULT_PROFILE = {
  id: 'profile_default',
  name: 'Default',
  description: 'Default profile',
  target: 'p1::model-default',
  effort: 'high',
  permission: 'default',
  serviceTier: 'priority'
};

function baseSettings(profiles = [DEFAULT_PROFILE], extra = {}) {
  return {
    enabled: true,
    externalSubagents: true,
    externalProfiles: profiles,
    externalDefaultProfileId: profiles[0]?.id || '',
    externalAllowProfileSwitch: false,
    ...extra
  };
}

function writeSettings(dataDir, settings) {
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(settings), 'utf8');
}

async function callMcpTool(mcp, name, args = {}) {
  const res = await mcp.handleToolCall({ name, arguments: args });
  return {
    isError: res.isError,
    payload: JSON.parse(res.content[0].text)
  };
}

async function flushWakes(mcp, rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    if (mcp.inFlightWakes.size > 0) {
      await Promise.allSettled([...mcp.inFlightWakes]);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('MCP exposes only agent_list and agent_run with 5 parameters under 1200 schema chars', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-schema-'));
  try {
    assert.deepEqual(TOOLS.map(tool => tool.name), ['agent_list', 'agent_run']);
    const totalParams = TOOLS.reduce(
      (sum, tool) => sum + Object.keys(tool.inputSchema.properties || {}).length,
      0
    );
    assert.equal(totalParams, 5);

    const listTool = TOOLS.find(tool => tool.name === 'agent_list');
    const runTool = TOOLS.find(tool => tool.name === 'agent_run');
    assert.deepEqual(listTool.inputSchema.properties, {});
    assert.deepEqual(
      Object.keys(runTool.inputSchema.properties).sort(),
      ['cwd', 'profile', 'prompt', 'role', 'sessionId']
    );

    const serialized = JSON.stringify(TOOLS);
    assert.ok(serialized.length < 1200, `schema is ${serialized.length} chars`);
    for (const forbidden of [
      'target',
      'reasoningEffort',
      'permission',
      'serviceTier',
      'async',
      'waitMs',
      'batchId',
      'notifyOnComplete',
      'waitOnly',
      'external_ask',
      'external_worker_run',
      'external_list_workers',
      'external_wait_workers'
    ]) {
      assert.equal(serialized.includes(forbidden), false, `unexpected schema token: ${forbidden}`);
    }

    const mcp = createExternalAgentMcpServer({ service: {}, dataDir, env: isolatedHostEnv() });
    assert.deepEqual(mcp.tools.map(tool => tool.name), ['agent_list', 'agent_run']);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('agent_list exposes only the default profile when switching is locked and all profiles when allowed', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-list-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profiles = [
    {
      id: 'p-default',
      name: 'Default',
      description: 'General work',
      target: 'p1::model-default',
      effort: 'high',
      permission: 'default',
      serviceTier: ''
    },
    {
      id: 'p-review',
      name: 'Review',
      target: 'claude::sonnet',
      effort: 'low',
      permission: 'read-only',
      serviceTier: ''
    }
  ];
  const service = {
    getWorkerStatus: () => ({
      ok: true,
      active: [{ sessionId: 'ext_active_1', role: 'Active Worker', status: 'running', target: 'p1::model-default' }],
      recent: [{ sessionId: 'ext_recent_1', role: 'Recent Worker', status: 'completed', target: 'claude::sonnet' }]
    })
  };
  writeSettings(dataDir, baseSettings(profiles));
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: isolatedHostEnv() });

  const locked = await callMcpTool(mcp, 'agent_list', {});
  assert.equal(locked.isError, false);
  assert.equal(locked.payload.enabled, true);
  assert.equal(locked.payload.allowSwitch, false);
  assert.equal(locked.payload.profiles.length, 1);
  assert.deepEqual(locked.payload.profiles[0], {
    id: 'p-default',
    name: 'Default',
    description: 'General work',
    isDefault: true
  });
  assert.equal('target' in locked.payload.profiles[0], false);
  assert.deepEqual(locked.payload.sessions, [
    { sessionId: 'ext_active_1', role: 'Active Worker', status: 'running', profileName: 'Default' }
  ]);

  writeSettings(dataDir, baseSettings(profiles, { externalAllowProfileSwitch: true }));
  const unlocked = await callMcpTool(mcp, 'agent_list', {});
  assert.equal(unlocked.payload.allowSwitch, true);
  assert.equal(unlocked.payload.profiles.length, 2);
  assert.deepEqual(unlocked.payload.profiles[0], {
    id: 'p-default',
    name: 'Default',
    description: 'General work',
    isDefault: true
  });
  assert.deepEqual(unlocked.payload.profiles[1], {
    id: 'p-review',
    name: 'Review',
    isDefault: false
  });

  writeSettings(dataDir, baseSettings([], { externalDefaultProfileId: '' }));
  const empty = await callMcpTool(mcp, 'agent_list', {});
  assert.equal(empty.payload.enabled, false);
  assert.deepEqual(empty.payload.profiles, []);
  assert.deepEqual(empty.payload.sessions, []);
});

test('agent_list reports failed recent sessions that omit status instead of running', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-list-recent-fail-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings());
  const service = {
    getWorkerStatus: () => ({
      ok: true,
      active: [],
      recent: [
        { sessionId: 'ext_recent_fail_1', role: 'Recent Worker', ok: false, error: 'boom', code: 'E_X', target: DEFAULT_PROFILE.target, profileId: DEFAULT_PROFILE.id },
        { sessionId: 'ext_recent_done_1', role: 'Recent Worker', ok: true, target: DEFAULT_PROFILE.target, profileId: DEFAULT_PROFILE.id }
      ]
    })
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: isolatedHostEnv() });

  const res = await callMcpTool(mcp, 'agent_list', {});
  assert.equal(res.isError, false);
  const failed = res.payload.sessions.find(session => session.sessionId === 'ext_recent_fail_1');
  assert.ok(failed);
  assert.equal(failed.status, 'failed');
  const done = res.payload.sessions.find(session => session.sessionId === 'ext_recent_done_1');
  assert.ok(done);
  assert.equal(done.status, 'completed');
});

test('agent_run launches asynchronously, queries running status, delivers output wake, and returns completed result', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-async-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings());

  const pending = new Map();
  const calls = [];
  const apiCalls = [];
  const service = {
    allocateSessionId: () => 'ext_async_1',
    runWorker(opts) {
      calls.push(opts);
      return new Promise(resolve => pending.set(opts.initialSessionId || opts.sessionId, resolve));
    }
  };
  const mcp = createExternalAgentMcpServer({
    service,
    dataDir,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: 'conv-async',
      ANTIGRAVITY_AGENTAPI_EXE: '/mock/bin/antigravity',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49901'
    },
    execFileFn: async (exe, args, opts) => {
      apiCalls.push({ exe, args, opts });
      return { stdout: '', stderr: '' };
    },
    pluginRoot: PLUGIN_ROOT
  });

  const launch = await callMcpTool(mcp, 'agent_run', { prompt: 'Fix bug', cwd, role: 'Fixer' });
  assert.equal(launch.isError, false);
  assert.equal(launch.payload.ok, true);
  assert.equal(launch.payload.status, 'running');
  assert.equal(launch.payload.sessionId, 'ext_async_1');
  assert.deepEqual(launch.payload.profile, { id: 'profile_default', name: 'Default' });
  assert.equal(launch.payload.note, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, DEFAULT_PROFILE.target);
  assert.equal(calls[0].prompt, 'Fix bug');
  assert.equal(calls[0].role, 'Fixer');
  assert.equal(calls[0].cwd, cwd);
  assert.equal(calls[0].permission, DEFAULT_PROFILE.permission);
  assert.equal(calls[0].reasoningEffort, DEFAULT_PROFILE.effort);
  assert.equal(calls[0].serviceTier, DEFAULT_PROFILE.serviceTier);
  assert.equal(calls[0].initialSessionId, 'ext_async_1');
  assert.equal('sessionId' in calls[0], false);

  const running = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_async_1' });
  assert.equal(running.isError, false);
  assert.equal(running.payload.ok, true);
  assert.equal(running.payload.status, 'running');
  assert.equal(running.payload.sessionId, 'ext_async_1');
  assert.equal(running.payload.stillRunning, true);
  assert.equal(running.payload.role, 'Fixer');
  assert.deepEqual(running.payload.profile, { id: 'profile_default', name: 'Default' });

  pending.get('ext_async_1')({
    ok: true,
    status: 'completed',
    sessionId: 'ext_async_1',
    text: 'patched bug',
    durationMs: 2222,
    touchedFiles: ['src/a.js'],
    totalAdded: 3,
    totalRemoved: 1
  });
  await flushWakes(mcp);

  assert.equal(apiCalls.length, 1);
  const envelope = apiCalls[0].args[5];
  assert.equal(envelope.includes('patched bug'), true);
  const meta = JSON.parse(envelope.split('\n').find(line => line.startsWith('{')));
  assert.equal(meta.ready[0].status, 'completed');
  assert.equal(meta.ready[0].durationMs, 2222);
  assert.equal(meta.ready[0].output, 'patched bug');
  assert.match(envelope, /agent_run\(\{ sessionId: "ext_async_1" \}\)/);

  const done = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_async_1' });
  assert.equal(done.isError, false);
  assert.equal(done.payload.ok, true);
  assert.equal(done.payload.status, 'completed');
  assert.equal(done.payload.sessionId, 'ext_async_1');
  assert.equal(done.payload.text, 'patched bug');
  assert.equal(done.payload.finalText, 'patched bug');
  assert.equal(done.payload.durationMs, 2222);
  assert.deepEqual(done.payload.touchedFiles, ['src/a.js']);
  assert.equal(done.payload.totalAdded, 3);
  assert.equal(done.payload.totalRemoved, 1);
  assert.deepEqual(done.payload.profile, { id: 'profile_default', name: 'Default' });
});

test('agent_run passes initialRunId on launch and resume and keeps wake, query, and batch ack consistent', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-runid-sync-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings());

  const sessionId = 'ext_runid_sync_1';
  const pending = [];
  const apiCalls = [];
  const service = {
    allocateSessionId: () => sessionId,
    runWorker(opts) {
      return new Promise(resolve => pending.push({ opts, resolve }));
    }
  };
  const mcp = createExternalAgentMcpServer({
    service,
    dataDir,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: 'conv-runid-sync',
      ANTIGRAVITY_AGENTAPI_EXE: '/mock/bin/antigravity',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49902'
    },
    execFileFn: async (exe, args, opts) => {
      apiCalls.push({ exe, args, opts });
      return { stdout: '', stderr: '' };
    },
    pluginRoot: PLUGIN_ROOT
  });

  const launch = await callMcpTool(mcp, 'agent_run', { prompt: 'First run', cwd });
  assert.equal(launch.isError, false);
  const firstJob = mcp.backgroundJobs.get(sessionId);
  assert.ok(firstJob);
  assert.equal(launch.payload.runId, firstJob.runId);
  assert.equal(pending[0].opts.initialSessionId, sessionId);
  assert.equal(pending[0].opts.initialRunId, firstJob.runId);
  pending[0].resolve({
    ok: true,
    status: 'completed',
    sessionId,
    text: 'first output'
  });
  await flushWakes(mcp);

  const firstMeta = JSON.parse(apiCalls[0].args[5].split('\n').find(line => line.startsWith('{')));
  assert.equal(firstMeta.ready[0].runId, firstJob.runId);
  const firstQuery = await callMcpTool(mcp, 'agent_run', { sessionId });
  assert.equal(firstQuery.isError, false);
  assert.equal(firstQuery.payload.runId, firstJob.runId);
  assert.equal(firstQuery.payload.runId, firstMeta.ready[0].runId);
  assert.equal(readBatch({ dataDir, batchId: firstJob.batchId }).state, 'acked');

  const resume = await callMcpTool(mcp, 'agent_run', { sessionId, prompt: 'Second run' });
  assert.equal(resume.isError, false);
  assert.equal(resume.payload.status, 'running');
  const secondJob = mcp.backgroundJobs.get(sessionId);
  assert.ok(secondJob);
  assert.equal(resume.payload.runId, secondJob.runId);
  assert.notEqual(secondJob.runId, firstJob.runId);
  assert.equal(pending[1].opts.initialRunId, secondJob.runId);
  pending[1].resolve({
    ok: true,
    status: 'completed',
    sessionId,
    runId: secondJob.runId,
    text: 'second output'
  });
  await flushWakes(mcp);

  assert.equal(secondJob.serviceRunId, secondJob.runId);
  const secondMeta = JSON.parse(apiCalls[1].args[5].split('\n').find(line => line.startsWith('{')));
  assert.equal(secondMeta.ready[0].runId, secondJob.runId);
  const secondQuery = await callMcpTool(mcp, 'agent_run', { sessionId });
  assert.equal(secondQuery.isError, false);
  assert.equal(secondQuery.payload.runId, secondJob.runId);
  assert.equal(secondQuery.payload.runId, secondMeta.ready[0].runId);
  assert.equal(readBatch({ dataDir, batchId: secondJob.batchId }).state, 'acked');
});

test('MCP disk fallback keeps wake, query, batch ack, and watchdog runId consistent after background job eviction', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-runid-disk-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profile = {
    id: 'profile_disk',
    name: 'Disk',
    description: '',
    target: 'prov_disk::model-disk',
    effort: '',
    permission: 'read-only',
    serviceTier: ''
  };
  writeSettings(dataDir, baseSettings([profile], { externalDefaultProfileId: profile.id }));

  const provider = {
    id: 'prov_disk',
    name: 'Disk Provider',
    protocol: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    models: ['model-disk']
  };
  const providerStore = {
    list: () => [provider],
    get: id => (id === provider.id ? provider : null),
    resolveModel: ref => {
      const [pid, model] = ref.split('::');
      if (pid !== provider.id) return { ok: false, code: 'provider-not-found', error: 'Not found' };
      return {
        ok: true,
        provider: { id: provider.id, name: provider.name, protocol: 'openai' },
        protocol: 'openai',
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model
      };
    },
    resolveModelAsync: async ref => providerStore.resolveModel(ref)
  };

  const pendingTurns = [];
  const runOpts = [];
  let pendingWorkerPromise = null;
  const baseService = createExternalAgentService({
    dataDir,
    home: dataDir,
    env: {},
    providerStore,
    listCodexModelsFn: async () => ({
      available: false,
      path: '',
      version: '',
      source: '',
      fromPath: false,
      hasCodexHome: false,
      defaultModel: '',
      defaultEffort: '',
      defaultContextWindow: null,
      models: []
    }),
    completeAgentTurnFn: callOpts => new Promise(resolve => {
      pendingTurns.push({ resolve, signal: callOpts.signal });
    })
  });
  const service = {
    allocateSessionId: target => baseService.allocateSessionId(target),
    runWorker: opts => {
      runOpts.push(opts);
      pendingWorkerPromise = baseService.runWorker(opts);
      return pendingWorkerPromise;
    },
    getWorkerStatus: opts => baseService.getWorkerStatus(opts),
    getSessionDetail: opts => baseService.getSessionDetail(opts),
    abortWorker: opts => baseService.abortWorker(opts)
  };
  const apiCalls = [];
  const mcp = createExternalAgentMcpServer({
    service,
    dataDir,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: 'conv-disk-runid',
      ANTIGRAVITY_AGENTAPI_EXE: '/mock/bin/antigravity',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49905'
    },
    execFileFn: async (exe, args, opts) => {
      apiCalls.push({ exe, args, opts });
      return { stdout: '', stderr: '' };
    },
    pluginRoot: PLUGIN_ROOT
  });

  const launch = await callMcpTool(mcp, 'agent_run', { prompt: 'Complete on disk', cwd, role: 'Disk Worker' });
  assert.equal(launch.isError, false);
  assert.equal(launch.payload.status, 'running');
  const sessionId = launch.payload.sessionId;
  const job = mcp.backgroundJobs.get(sessionId);
  assert.ok(job);
  const jobRunId = job.runId;
  assert.equal(runOpts[0].initialSessionId, sessionId);
  assert.equal(runOpts[0].initialRunId, jobRunId);
  const batchId = job.batchId;
  const armedBatch = readBatch({ dataDir, batchId });
  assert.equal(armedBatch.state, 'armed');
  assert.equal(armedBatch.members[0].sessionId, sessionId);
  assert.equal(armedBatch.members[0].runId, jobRunId);

  for (let i = 0; i < 200 && pendingTurns.length < 1; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(pendingTurns.length, 1);

  mcp.backgroundJobs.clear();
  pendingTurns[0].resolve({ ok: true, thinking: '', text: 'disk output', toolCalls: [] });
  await pendingWorkerPromise;
  await flushWakes(mcp);

  const liveRecord = JSON.parse(
    readFileSync(join(dataDir, 'external-workers', 'live-status', `${sessionId}.json`), 'utf8')
  ).record;
  const sessionRecord = JSON.parse(
    readFileSync(join(dataDir, 'external-workers', 'sessions', `${sessionId}.json`), 'utf8')
  );
  assert.equal(liveRecord.runId, jobRunId);
  assert.equal(sessionRecord.runId, jobRunId);

  assert.equal(apiCalls.length, 1);
  const envelope = apiCalls[0].args[5];
  const meta = JSON.parse(envelope.split('\n').find(line => line.startsWith('{')));
  assert.equal(meta.ready.length, 1);
  assert.equal(meta.ready[0].sessionId, sessionId);
  assert.equal(meta.ready[0].runId, jobRunId);
  assert.equal(meta.ready[0].output, 'disk output');
  assert.equal(readBatch({ dataDir, batchId }).state, 'sent');

  const diskQuery = await callMcpTool(mcp, 'agent_run', { sessionId });
  assert.equal(diskQuery.isError, false);
  assert.equal(diskQuery.payload.status, 'completed');
  assert.equal(diskQuery.payload.runId, jobRunId);
  assert.equal(diskQuery.payload.text, 'disk output');
  const ackedBatch = readBatch({ dataDir, batchId });
  assert.equal(ackedBatch.state, 'acked');
  assert.equal(ackedBatch.ackedSessionIds.includes(sessionId), true);

  const secondLaunch = await callMcpTool(mcp, 'agent_run', { prompt: 'Crash before finish', cwd });
  assert.equal(secondLaunch.isError, false);
  const secondSessionId = secondLaunch.payload.sessionId;
  const secondJob = mcp.backgroundJobs.get(secondSessionId);
  assert.ok(secondJob);
  const secondRunId = secondJob.runId;
  assert.equal(runOpts[1].initialRunId, secondRunId);
  const secondBatchId = secondJob.batchId;
  for (let i = 0; i < 200 && pendingTurns.length < 2; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(pendingTurns.length, 2);

  const livePath = join(dataDir, 'external-workers', 'live-status', `${secondSessionId}.json`);
  const liveWrapper = JSON.parse(readFileSync(livePath, 'utf8'));
  assert.equal(liveWrapper.record.runId, secondRunId);
  const deadPid = 999_991;
  liveWrapper.record.pid = deadPid;
  writeFileSync(livePath, JSON.stringify(liveWrapper), 'utf8');

  const recovered = await reconcileDeadWorkerBatches({
    dataDir,
    env: {},
    isPidAlive: pid => pid !== deadPid
  });
  assert.deepEqual(recovered.recorded, [{ batchId: secondBatchId, sessionId: secondSessionId, status: 'stale' }]);
  const recoveredBatch = readBatch({ dataDir, batchId: secondBatchId });
  assert.equal(recoveredBatch.ready[0].runId, secondRunId);

  pendingTurns[1].resolve({ ok: true, thinking: '', text: 'late output', toolCalls: [] });
  await pendingWorkerPromise;
  await flushWakes(mcp);
});

test('agent_run locks the default profile when switching is off, honors switching when on, and rejects invalid profiles', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-profiles-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profiles = [
    {
      id: 'p-def',
      name: 'Default',
      target: 'codex::default',
      effort: 'high',
      permission: 'default',
      serviceTier: 'priority'
    },
    {
      id: 'p-review',
      name: 'Review',
      target: 'claude::sonnet',
      effort: 'low',
      permission: 'read-only',
      serviceTier: ''
    }
  ];
  writeSettings(dataDir, baseSettings(profiles, { externalDefaultProfileId: 'p-def' }));
  const calls = [];
  const service = {
    runWorker(opts) {
      calls.push(opts);
      return new Promise(() => {});
    }
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });

  const locked = await callMcpTool(mcp, 'agent_run', { prompt: 'Work', cwd, profile: 'p-review' });
  assert.equal(locked.isError, false);
  assert.equal(locked.payload.ok, true);
  assert.equal(locked.payload.profile.id, 'p-def');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, 'codex::default');
  assert.equal(calls[0].reasoningEffort, 'high');
  assert.equal(calls[0].permission, 'default');
  assert.equal(calls[0].serviceTier, 'priority');

  const lockedByName = await callMcpTool(mcp, 'agent_run', { prompt: 'Work 2', cwd, profile: 'Review' });
  assert.equal(lockedByName.payload.profile.id, 'p-def');
  assert.equal(calls[1].target, 'codex::default');

  writeSettings(dataDir, baseSettings(profiles, {
    externalDefaultProfileId: 'p-def',
    externalAllowProfileSwitch: true
  }));
  const switched = await callMcpTool(mcp, 'agent_run', { prompt: 'Review code', cwd, profile: 'Review' });
  assert.equal(switched.isError, false);
  assert.deepEqual(switched.payload.profile, { id: 'p-review', name: 'Review' });
  assert.equal(calls[2].target, 'claude::sonnet');
  assert.equal(calls[2].reasoningEffort, 'low');
  assert.equal(calls[2].permission, 'read-only');
  assert.equal(calls[2].serviceTier, '');
  const switchedById = await callMcpTool(mcp, 'agent_run', { prompt: 'Default work', cwd, profile: 'p-def' });
  assert.deepEqual(switchedById.payload.profile, { id: 'p-def', name: 'Default' });
  assert.equal(calls[3].target, 'codex::default');
  const defaulted = await callMcpTool(mcp, 'agent_run', { prompt: 'No profile', cwd });
  assert.deepEqual(defaulted.payload.profile, { id: 'p-def', name: 'Default' });
  assert.equal(calls.length, 5);

  const missing = await callMcpTool(mcp, 'agent_run', { prompt: 'Bad profile', cwd, profile: 'missing' });
  assert.equal(missing.isError, true);
  assert.equal(missing.payload.ok, false);
  assert.equal(missing.payload.code, 'profile-not-found');
  assert.deepEqual(missing.payload.availableProfiles, [
    { id: 'p-def', name: 'Default' },
    { id: 'p-review', name: 'Review' }
  ]);
  assert.equal(calls.length, 5);

  const noCwd = await callMcpTool(mcp, 'agent_run', { prompt: 'No cwd' });
  assert.equal(noCwd.isError, true);
  assert.equal(noCwd.payload.code, 'cwd-required');
  const noPrompt = await callMcpTool(mcp, 'agent_run', { cwd });
  assert.equal(noPrompt.isError, true);
  assert.equal(noPrompt.payload.code, 'prompt-required');

  writeSettings(dataDir, baseSettings([], { externalDefaultProfileId: '' }));
  const noProfile = await callMcpTool(mcp, 'agent_run', { prompt: 'No profiles', cwd });
  assert.equal(noProfile.isError, true);
  assert.equal(noProfile.payload.code, 'disabled');

  writeSettings(dataDir, baseSettings(profiles, { externalDefaultProfileId: 'p-def', externalSubagents: false }));
  const disabledList = await callMcpTool(mcp, 'agent_list', {});
  assert.equal(disabledList.payload.enabled, false);
  const disabled = await callMcpTool(mcp, 'agent_run', { prompt: 'Disabled', cwd });
  assert.equal(disabled.isError, true);
  assert.equal(disabled.payload.code, 'disabled');
});

test('agent_run resumes a session with its original profile and sessionId', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-resume-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profiles = [
    {
      id: 'p-def',
      name: 'Default',
      target: 'codex::default',
      effort: 'high',
      permission: 'default',
      serviceTier: ''
    },
    {
      id: 'p-claude',
      name: 'Claude',
      target: 'claude::sonnet',
      effort: 'low',
      permission: 'read-only',
      serviceTier: ''
    }
  ];
  writeSettings(dataDir, baseSettings(profiles, {
    externalDefaultProfileId: 'p-def',
    externalAllowProfileSwitch: false
  }));
  const calls = [];
  const resolvers = [];
  const sessionRecord = {
    sessionId: 'ext_resume_1',
    role: 'Original',
    target: 'claude::sonnet',
    status: 'completed',
    cwd,
    permission: 'read-only',
    reasoningEffort: 'low',
    turns: [{ status: 'completed', finalText: 'first output', durationMs: 100 }]
  };
  const service = {
    getWorkerStatus: ({ sessionId } = {}) => sessionId === 'ext_resume_1'
      ? ({
          ok: true,
          found: true,
          worker: {
            sessionId: 'ext_resume_1',
            role: 'Original',
            target: 'claude::sonnet',
            status: 'completed',
            cwd
          }
        })
      : ({ ok: false, found: false }),
    getSessionDetail: ({ sessionId } = {}) => sessionId === 'ext_resume_1'
      ? ({ ok: true, session: sessionRecord })
      : ({ ok: false, code: 'session-not-found' }),
    runWorker(opts) {
      calls.push(opts);
      return new Promise(resolve => resolvers.push(resolve));
    }
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });

  const lockedResume = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_resume_1', prompt: 'Follow up' });
  assert.equal(lockedResume.isError, true);
  assert.equal(lockedResume.payload.code, 'profile-locked');
  assert.equal(lockedResume.payload.error.includes('Claude'), false);
  assert.equal(calls.length, 0);

  writeSettings(dataDir, baseSettings(profiles, {
    externalDefaultProfileId: 'p-def',
    externalAllowProfileSwitch: true
  }));
  const resume = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_resume_1', prompt: 'Follow up' });
  assert.equal(resume.isError, false);
  assert.equal(resume.payload.ok, true);
  assert.equal(resume.payload.status, 'running');
  assert.equal(resume.payload.sessionId, 'ext_resume_1');
  assert.deepEqual(resume.payload.profile, { id: 'p-claude', name: 'Claude' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 'ext_resume_1');
  assert.equal(calls[0].prompt, 'Follow up');
  assert.equal(calls[0].role, 'Original');
  assert.equal(calls[0].cwd, cwd);
  assert.equal('target' in calls[0], false);
  assert.equal(calls[0].permission, 'read-only');
  assert.equal('reasoningEffort' in calls[0], false);
  assert.equal('serviceTier' in calls[0], false);

  const busy = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_resume_1', prompt: 'Again' });
  assert.equal(busy.isError, true);
  assert.equal(busy.payload.code, 'session-busy');

  resolvers[0]({
    ok: true,
    status: 'completed',
    sessionId: 'ext_resume_1',
    text: 'follow up done',
    durationMs: 50
  });
  await new Promise(resolve => setImmediate(resolve));
  const done = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_resume_1' });
  assert.equal(done.payload.status, 'completed');
  assert.equal(done.payload.text, 'follow up done');
  assert.deepEqual(done.payload.profile, { id: 'p-claude', name: 'Claude' });

  const missing = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_missing_1', prompt: 'Nope' });
  assert.equal(missing.isError, true);
  assert.equal(missing.payload.code, 'session-not-found');
});

test('agent_run returns a fallback note when push wakeup cannot be armed', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-note-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings());
  const service = {
    runWorker() {
      return new Promise(() => {});
    }
  };

  const mcpUnverified = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });
  const resUnverified = await callMcpTool(mcpUnverified, 'agent_run', { prompt: 'Work', cwd });
  assert.equal(resUnverified.isError, false);
  assert.equal(resUnverified.payload.ok, true);
  assert.equal(resUnverified.payload.note, PUSH_UNAVAILABLE_NOTE);
  assert.match(resUnverified.payload.note, /当前环境无法自动通知/);
  assert.match(resUnverified.payload.note, /agent_run\(\{ sessionId \}\)/);
  assert.equal(listArmedBatchesForSession({
    dataDir,
    sessionId: resUnverified.payload.sessionId
  }).length, 0);

  const mcpNoTransport = createExternalAgentMcpServer({
    service,
    dataDir,
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-note' },
    pluginRoot: PLUGIN_ROOT
  });
  const resNoTransport = await callMcpTool(mcpNoTransport, 'agent_run', { prompt: 'Work 2', cwd });
  assert.equal(resNoTransport.payload.ok, true);
  assert.equal(resNoTransport.payload.note, PUSH_UNAVAILABLE_NOTE);

  writeSettings(dataDir, baseSettings([DEFAULT_PROFILE], { externalNativeWakeup: false }));
  const mcpSettingOff = createExternalAgentMcpServer({
    service,
    dataDir,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: 'conv-note-2',
      ANTIGRAVITY_AGENTAPI_EXE: '/mock/bin/antigravity',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49902'
    },
    execFileFn: async () => ({ stdout: '', stderr: '' }),
    pluginRoot: PLUGIN_ROOT
  });
  const resSettingOff = await callMcpTool(mcpSettingOff, 'agent_run', { prompt: 'Work 3', cwd });
  assert.equal(resSettingOff.payload.ok, true);
  assert.equal(resSettingOff.payload.note, PUSH_UNAVAILABLE_NOTE);
  assert.equal(listArmedBatchesForSession({
    dataDir,
    sessionId: resSettingOff.payload.sessionId
  }).length, 0);
});

test('MCP stdio shutdown cancels an in-flight call and its worker without clobbering another process', { timeout: 10_000 }, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-shutdown-'));
  const cwd = join(dataDir, 'workspace');
  mkdirSync(cwd);
  const children = [];
  const requests = [];
  const upstream = createServer((req, res) => {
    req.resume();
    requests.push(res);
    upstream.emit('worker-request');
  });
  t.after(async () => {
    for (const child of children) {
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
      }
    }
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  writeFileSync(join(dataDir, 'ai-providers.json'), JSON.stringify({
    providers: [{
      id: 'prov_local',
      name: 'Local fixture',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:' + upstream.address().port + '/v1',
      apiKey: 'fixture',
      models: ['gpt-test']
    }]
  }));
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
    enabled: true,
    externalSubagents: true,
    externalProfiles: [{
      id: 'profile_default',
      name: 'Default',
      target: 'prov_local::gpt-test',
      effort: '',
      permission: 'read-only',
      serviceTier: ''
    }],
    externalDefaultProfileId: 'profile_default',
    externalAllowProfileSwitch: false,
    externalWorkerTarget: 'prov_local::gpt-test',
    externalPermission: 'read-only'
  }));

  const startWorker = () => {
    const entry = fileURLToPath(new URL('../scripts/external-agent-mcp.mjs', import.meta.url));
    const child = spawn(process.execPath, [entry], {
      env: isolatedChildEnv(dataDir),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    children.push(child);
    child.stdout.resume();
    child.stderr.resume();
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'agent_run', arguments: { prompt: 'Wait for provider', cwd } }
    }) + '\n');
    return child;
  };
  const reader = createExternalAgentService({ dataDir });
  const waiting = startWorker();
  await once(upstream, 'worker-request');
  const background = startWorker();
  await once(upstream, 'worker-request');

  const active = reader.getWorkerStatus().active;
  assert.equal(active.length, 2);
  assert.deepEqual(new Set(active.map(worker => worker.pid)), new Set([waiting.pid, background.pid]));
  const waitingClosed = once(waiting, 'close');
  waiting.stdin.end();
  assert.deepEqual(await waitingClosed, [0, null]);
  const statusFiles = readdirSync(join(dataDir, 'external-workers', 'live-status'));
  assert.deepEqual(statusFiles.sort(), active.map(worker => worker.sessionId + '.json').sort());
  const afterClose = reader.getWorkerStatus();
  assert.deepEqual(afterClose.active.map(worker => worker.pid), [background.pid]);
  assert.deepEqual(afterClose.recent.map(worker => [worker.pid, worker.status]), [[waiting.pid, 'aborted']]);
  assert.equal(reader.getSessionDetail({ sessionId: afterClose.recent[0].sessionId }).session.status, 'aborted');

  const backgroundClosed = once(background, 'close');
  if (process.platform === 'win32') background.stdin.end();
  else background.kill('SIGTERM');
  assert.deepEqual(await backgroundClosed, [0, null]);
  const finished = reader.getWorkerStatus();
  assert.deepEqual(finished.active, []);
  assert.deepEqual(finished.recent.map(worker => worker.status), ['aborted', 'aborted']);
  assert.ok(requests.every(res => res.destroyed));

  await t.test('the watchdog recovers an armed batch after an abrupt MCP host exit', async () => {
    const host = startWorker();
    await once(upstream, 'worker-request');
    const [worker] = reader.getWorkerStatus().active;
    assert.equal(worker.pid, host.pid);
    const batchId = 'batch_mcp_crash_hardening';
    const batch = createOrUpdateBatch({
      dataDir,
      batchId,
      members: [{ sessionId: worker.sessionId, runId: worker.runId }],
      ownerConversationId: 'conv-crash-hardening',
      ownerVerified: true,
      notifyOnComplete: true
    });
    assert.equal(batch.state, 'armed');

    const closed = once(host, 'close');
    assert.equal(host.kill('SIGKILL'), true);
    await closed;
    assert.equal(readBatch({ dataDir, batchId }).state, 'armed');
    const recovered = await reconcileDeadWorkerBatches({ dataDir, env: {} });
    assert.deepEqual(recovered.recorded, [{ batchId, sessionId: worker.sessionId, status: 'stale' }]);
  });
});

test('Issue #496: agent_run query and agent_list report dead-host sessions as stale instead of running', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-dead-host-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings([{
    id: 'profile_default',
    name: 'Default',
    target: 'codex::gpt-test',
    effort: '',
    permission: 'read-only',
    serviceTier: ''
  }]));

  const liveDir = join(dataDir, 'external-workers', 'live-status');
  const sessionsDir = join(dataDir, 'external-workers', 'sessions');
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const deadSid = 'codex_mcp_dead_496';
  const startedAt = Date.now() - 30_000;
  writeFileSync(join(liveDir, `${deadSid}.json`), JSON.stringify({
    updatedAt: startedAt + 1000,
    record: {
      sessionId: deadSid,
      runId: 'run_mcp_dead_496',
      profileId: 'profile_default',
      pid: 999_991,
      backend: 'codex',
      role: 'Dead MCP Worker',
      target: 'codex::gpt-test',
      cwd: dataDir,
      permission: 'read-only',
      status: 'running',
      phase: 'running',
      step: 1,
      startedAt,
      updatedAt: startedAt + 1000,
      finishedAt: null,
      durationMs: 0
    }
  }));
  writeFileSync(join(sessionsDir, `${deadSid}.json`), JSON.stringify({
    version: 2,
    backend: 'codex',
    sessionId: deadSid,
    runId: 'run_mcp_dead_496',
    profileId: 'profile_default',
    role: 'Dead MCP Worker',
    target: 'codex::gpt-test',
    cwd: dataDir,
    permission: 'read-only',
    status: 'running',
    phase: 'running',
    step: 1,
    startedAt,
    updatedAt: startedAt + 1000,
    finishedAt: null,
    durationMs: 0,
    turns: [{ status: 'running', prompt: 'Inspect repo', startedAt, finishedAt: null, durationMs: 0 }]
  }));

  const service = createExternalAgentService({ dataDir });
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: isolatedHostEnv() });

  const queryRes = await callMcpTool(mcp, 'agent_run', { sessionId: deadSid });
  assert.equal(queryRes.isError, true);
  assert.equal(queryRes.payload.ok, false);
  assert.equal(queryRes.payload.status, 'stale');
  assert.equal(queryRes.payload.code, 'worker-stale');

  const listRes = await callMcpTool(mcp, 'agent_list', {});
  assert.equal(listRes.isError, false);
  assert.equal(listRes.payload.enabled, true);
  const entry = listRes.payload.sessions.find(session => session.sessionId === deadSid);
  assert.ok(entry);
  assert.equal(entry.status, 'stale');
  assert.equal(entry.role, 'Dead MCP Worker');
});

test('agent_run query reports the dead second run without using the first run result', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-resumed-dead-host-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings());
  const liveDir = join(dataDir, 'external-workers', 'live-status');
  const sessionsDir = join(dataDir, 'external-workers', 'sessions');
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(sessionsDir);
  const sessionId = 'codex_resumed_dead';
  const startedAt = Date.now() - 10_000;
  const oldResult = {
    sessionId,
    runId: 'run_completed_first',
    profileId: 'profile_default',
    target: DEFAULT_PROFILE.target,
    status: 'completed',
    backend: 'codex',
    startedAt,
    finishedAt: startedAt + 1000,
    updatedAt: startedAt + 1000,
    turns: [{ status: 'completed', startedAt, finishedAt: startedAt + 1000, finalText: 'First run output' }]
  };
  writeFileSync(join(sessionsDir, `${sessionId}.json`), JSON.stringify(oldResult));
  writeFileSync(join(liveDir, `${sessionId}.json`), JSON.stringify({
    record: {
      sessionId,
      runId: 'run_crashed_second',
      profileId: 'profile_default',
      target: DEFAULT_PROFILE.target,
      status: 'running',
      backend: 'codex',
      pid: process.pid,
      startedAt,
      updatedAt: startedAt + 2000
    }
  }));
  const service = createExternalAgentService({ dataDir });
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: isolatedHostEnv() });
  const queryRes = await callMcpTool(mcp, 'agent_run', { sessionId });
  const result = queryRes.payload;
  assert.equal(queryRes.isError, true);
  assert.equal(result.status, 'stale');
  assert.equal(result.runId, 'run_crashed_second');
  assert.equal(result.code, 'worker-stale');
  assert.match(result.error, /host process exited/);
  assert.doesNotMatch(JSON.stringify(result), /First run output/);
  assert.equal(service.getSessionDetail({ sessionId }).session.runId, 'run_completed_first');
});

test('agent_run resume preserves original permission and profile identity and ignores model overrides', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-resume-preserve-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profiles = [
    {
      id: 'p-def',
      name: 'Default',
      target: 'codex::default',
      effort: 'high',
      permission: 'default',
      serviceTier: ''
    },
    {
      id: 'p-claude-full',
      name: 'Claude Full',
      target: 'claude::sonnet',
      effort: 'high',
      permission: 'workspace-write',
      serviceTier: ''
    }
  ];
  writeSettings(dataDir, baseSettings(profiles, {
    externalDefaultProfileId: 'p-def',
    externalAllowProfileSwitch: true
  }));
  const sessionRecord = {
    sessionId: 'claude_full_resume',
    runId: 'run_claude_full_resume',
    role: 'Claude Worker',
    target: 'claude::sonnet',
    profileId: 'p-claude-full',
    profileName: 'Claude Full',
    status: 'completed',
    cwd,
    permission: 'full-access',
    reasoningEffort: 'high',
    turns: [{ status: 'completed', finalText: 'done', durationMs: 5 }]
  };
  const calls = [];
  const service = {
    getWorkerStatus: ({ sessionId } = {}) => sessionId === sessionRecord.sessionId
      ? ({
          ok: true,
          found: true,
          worker: {
            sessionId: sessionRecord.sessionId,
            runId: sessionRecord.runId,
            role: sessionRecord.role,
            target: sessionRecord.target,
            status: 'completed',
            cwd
          }
        })
      : ({ ok: false, found: false }),
    getSessionDetail: ({ sessionId } = {}) => sessionId === sessionRecord.sessionId
      ? ({ ok: true, session: sessionRecord })
      : ({ ok: false, code: 'session-not-found' }),
    runWorker(opts) {
      calls.push(opts);
      return new Promise(() => {});
    }
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });

  const res = await callMcpTool(mcp, 'agent_run', {
    sessionId: sessionRecord.sessionId,
    prompt: 'Continue',
    profile: 'p-def',
    target: 'codex::evil',
    permission: 'read-only',
    reasoningEffort: 'low',
    serviceTier: 'flex'
  });
  assert.equal(res.isError, false);
  assert.equal(res.payload.ok, true);
  assert.deepEqual(res.payload.profile, { id: 'p-claude-full', name: 'Claude Full' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, sessionRecord.sessionId);
  assert.equal(calls[0].prompt, 'Continue');
  assert.equal(calls[0].permission, 'workspace-write');
  assert.equal('target' in calls[0], false);
  assert.equal('reasoningEffort' in calls[0], false);
  assert.equal('serviceTier' in calls[0], false);
});

test('agent_run resume keeps the original session identity instead of falling back to the default profile', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-resume-retired-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings([{
    id: 'p-def',
    name: 'Default',
    target: 'codex::default',
    effort: 'high',
    permission: 'default',
    serviceTier: ''
  }], {
    externalDefaultProfileId: 'p-def',
    externalAllowProfileSwitch: false
  }));
  const sessionRecord = {
    sessionId: 'claude_retired_resume',
    runId: 'run_claude_retired_resume',
    role: 'Retired Worker',
    target: 'claude::haiku',
    profileId: 'p-retired',
    profileName: 'Retired Claude',
    status: 'completed',
    cwd,
    permission: 'read-only',
    turns: [{ status: 'completed', finalText: 'old output', durationMs: 5 }]
  };
  const calls = [];
  const service = {
    getWorkerStatus: ({ sessionId } = {}) => sessionId === sessionRecord.sessionId
      ? ({
          ok: true,
          found: true,
          worker: {
            sessionId: sessionRecord.sessionId,
            runId: sessionRecord.runId,
            role: sessionRecord.role,
            target: sessionRecord.target,
            status: 'completed',
            cwd
          }
        })
      : ({ ok: false, found: false }),
    getSessionDetail: ({ sessionId } = {}) => sessionId === sessionRecord.sessionId
      ? ({ ok: true, session: sessionRecord })
      : ({ ok: false, code: 'session-not-found' }),
    runWorker(opts) {
      calls.push(opts);
      return new Promise(() => {});
    }
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });

  const lockedRes = await callMcpTool(mcp, 'agent_run', {
    sessionId: sessionRecord.sessionId,
    prompt: 'Continue anyway'
  });
  assert.equal(lockedRes.isError, true);
  assert.equal(lockedRes.payload.code, 'profile-locked');
  assert.equal(lockedRes.payload.error.includes('Retired'), false);
  assert.equal(calls.length, 0);

  writeSettings(dataDir, baseSettings([{
    id: 'p-def',
    name: 'Default',
    target: 'codex::default',
    effort: 'high',
    permission: 'default',
    serviceTier: ''
  }], {
    externalDefaultProfileId: 'p-def',
    externalAllowProfileSwitch: true
  }));
  const res = await callMcpTool(mcp, 'agent_run', {
    sessionId: sessionRecord.sessionId,
    prompt: 'Continue anyway'
  });
  assert.equal(res.isError, false);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.status, 'running');
  assert.deepEqual(res.payload.profile, { id: 'p-retired', name: 'Retired Claude' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, sessionRecord.sessionId);
  assert.equal(calls[0].permission, 'read-only');
  assert.equal('target' in calls[0], false);
});

test('agent_run returns immediate completed and failed results with their real status', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-immediate-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings());
  const outcomes = [
    Promise.resolve({ ok: true, status: 'completed', text: 'immediate ok', durationMs: 9 }),
    Promise.resolve({ ok: false, error: 'Provider rejected the request', code: 'E_PROVIDER' }),
    Promise.reject(Object.assign(new Error('spawn failed'), { code: 'E_SPAWN' }))
  ];
  let counter = 0;
  const service = {
    allocateSessionId: () => `ext_immediate_${++counter}`,
    runWorker() {
      return outcomes.shift();
    }
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });

  const completed = await callMcpTool(mcp, 'agent_run', { prompt: 'Fast ok', cwd });
  assert.equal(completed.isError, false);
  assert.equal(completed.payload.ok, true);
  assert.equal(completed.payload.status, 'completed');
  assert.equal(completed.payload.sessionId, 'ext_immediate_1');
  assert.equal(completed.payload.text, 'immediate ok');
  assert.equal(completed.payload.durationMs, 9);
  assert.equal(completed.payload.note, undefined);
  assert.equal(completed.payload.runId, mcp.backgroundJobs.get('ext_immediate_1').runId);

  const failed = await callMcpTool(mcp, 'agent_run', { prompt: 'Fast fail', cwd });
  assert.equal(failed.isError, true);
  assert.equal(failed.payload.ok, false);
  assert.equal(failed.payload.status, 'failed');
  assert.equal(failed.payload.sessionId, 'ext_immediate_2');
  assert.equal(failed.payload.code, 'E_PROVIDER');
  assert.equal(failed.payload.error, 'Provider rejected the request');
  assert.equal(failed.payload.runId, mcp.backgroundJobs.get('ext_immediate_2').runId);

  const rejected = await callMcpTool(mcp, 'agent_run', { prompt: 'Fast reject', cwd });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.payload.ok, false);
  assert.equal(rejected.payload.status, 'failed');
  assert.equal(rejected.payload.code, 'E_SPAWN');
  assert.equal(rejected.payload.error, 'spawn failed');
  assert.equal(rejected.payload.runId, mcp.backgroundJobs.get('ext_immediate_3').runId);
});

test('agent_run query reports ok:false without status as failed and preserves code and error', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-query-fail-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings());
  let resolveJob;
  const service = {
    allocateSessionId: () => 'ext_query_failed_1',
    runWorker() {
      return new Promise(resolve => {
        resolveJob = resolve;
      });
    }
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });
  const launch = await callMcpTool(mcp, 'agent_run', { prompt: 'Will fail', cwd });
  assert.equal(launch.payload.ok, true);
  assert.equal(launch.payload.status, 'running');

  resolveJob({ ok: false, error: 'Compilation failed', code: 'E_COMPILE' });
  await new Promise(resolve => setImmediate(resolve));

  const query = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_query_failed_1' });
  assert.equal(query.isError, true);
  assert.equal(query.payload.ok, false);
  assert.equal(query.payload.status, 'failed');
  assert.equal(query.payload.code, 'E_COMPILE');
  assert.equal(query.payload.error, 'Compilation failed');
  assert.equal(query.payload.text, '');

  const list = await callMcpTool(mcp, 'agent_list', {});
  const entry = list.payload.sessions.find(session => session.sessionId === 'ext_query_failed_1');
  assert.ok(entry);
  assert.equal(entry.status, 'failed');

  const lookupFailMcp = createExternalAgentMcpServer({
    service: {
      getWorkerStatus: ({ sessionId } = {}) => sessionId === 'ext_lookup_failed_1'
        ? ({
            ok: true,
            found: true,
            worker: {
              sessionId: 'ext_lookup_failed_1',
              role: 'Crashing Worker',
              ok: false,
              error: 'Worker crashed',
              code: 'E_CRASH',
              target: DEFAULT_PROFILE.target,
              profileId: DEFAULT_PROFILE.id
            }
          })
        : ({ ok: false, found: false })
    },
    dataDir,
    env: {},
    pluginRoot: PLUGIN_ROOT
  });
  const lookup = await callMcpTool(lookupFailMcp, 'agent_run', { sessionId: 'ext_lookup_failed_1' });
  assert.equal(lookup.isError, true);
  assert.equal(lookup.payload.ok, false);
  assert.equal(lookup.payload.status, 'failed');
  assert.equal(lookup.payload.code, 'E_CRASH');
  assert.equal(lookup.payload.error, 'Worker crashed');
});

test('agent_run degrades to a note when arming wakeup throws', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-wake-arm-fail-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings());
  mkdirSync(join(dataDir, 'external-wakeup'), { recursive: true });
  writeFileSync(join(dataDir, 'external-wakeup', 'batches'), 'not a directory', 'utf8');
  const calls = [];
  const service = {
    allocateSessionId: () => 'ext_wake_arm_fail',
    runWorker(opts) {
      calls.push(opts);
      return new Promise(() => {});
    }
  };
  const mcp = createExternalAgentMcpServer({
    service,
    dataDir,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: 'conv-wake-arm-fail',
      ANTIGRAVITY_AGENTAPI_EXE: '/mock/bin/antigravity',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49905'
    },
    execFileFn: async () => ({ stdout: '', stderr: '' }),
    pluginRoot: PLUGIN_ROOT
  });

  const res = await callMcpTool(mcp, 'agent_run', { prompt: 'Work', cwd });
  assert.equal(res.isError, false);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.status, 'running');
  assert.equal(res.payload.sessionId, 'ext_wake_arm_fail');
  assert.equal(res.payload.note, PUSH_UNAVAILABLE_NOTE);
  assert.equal(calls.length, 1);
});

test('agent_run matches profile names case-insensitively in the fallback resolver', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-profile-case-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profiles = [
    {
      id: 'p-def',
      name: 'Default',
      target: 'codex::default',
      effort: 'high',
      permission: 'default',
      serviceTier: ''
    },
    {
      id: 'p-review',
      name: 'Review',
      target: 'claude::sonnet',
      effort: 'low',
      permission: 'read-only',
      serviceTier: ''
    }
  ];
  writeSettings(dataDir, baseSettings(profiles, {
    externalDefaultProfileId: 'p-def',
    externalAllowProfileSwitch: true
  }));
  const calls = [];
  const service = {
    runWorker(opts) {
      calls.push(opts);
      return new Promise(() => {});
    }
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });

  const byName = await callMcpTool(mcp, 'agent_run', { prompt: 'Case', cwd, profile: '  rEvIeW  ' });
  assert.equal(byName.isError, false);
  assert.deepEqual(byName.payload.profile, { id: 'p-review', name: 'Review' });
  assert.equal(calls[0].target, 'claude::sonnet');

  const byId = await callMcpTool(mcp, 'agent_run', { prompt: 'Trimmed', cwd, profile: ' p-def ' });
  assert.equal(byId.isError, false);
  assert.deepEqual(byId.payload.profile, { id: 'p-def', name: 'Default' });
  assert.equal(calls[1].target, 'codex::default');
});

test('empty profiles disable query and resume branches while locked queries reject other-profile sessions without leaking names', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-visibility-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  writeSettings(dataDir, baseSettings([], { externalDefaultProfileId: '' }));
  let runCalls = 0;
  const service = {
    runWorker() { runCalls += 1; return new Promise(() => {}); },
    getWorkerStatus: () => ({ ok: false, found: false }),
    getSessionDetail: () => ({ ok: false, code: 'session-not-found' })
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });

  for (const args of [
    { sessionId: 'ext_query_disabled' },
    { sessionId: 'ext_resume_disabled', prompt: 'Continue' },
    { prompt: 'Launch', cwd }
  ]) {
    const res = await callMcpTool(mcp, 'agent_run', args);
    assert.equal(res.isError, true);
    assert.equal(res.payload.code, 'disabled');
  }
  assert.equal(runCalls, 0);

  const profiles = [
    { id: 'p-def', name: 'Default', target: 'codex::default', effort: '', permission: 'read-only', serviceTier: '' },
    { id: 'p-other', name: 'Secret Profile', target: 'claude::sonnet', effort: '', permission: 'read-only', serviceTier: '' }
  ];
  writeSettings(dataDir, baseSettings(profiles, { externalDefaultProfileId: 'p-def', externalAllowProfileSwitch: false }));
  const otherSession = {
    sessionId: 'ext_other_profile_session',
    role: 'Other Worker',
    target: 'claude::sonnet',
    profileId: 'p-other',
    profileName: 'Secret Profile',
    status: 'completed',
    cwd
  };
  const visibleService = {
    runWorker() { runCalls += 1; return new Promise(() => {}); },
    getWorkerStatus: () => ({ ok: true, found: true, worker: otherSession, active: [], recent: [] }),
    getSessionDetail: () => ({ ok: true, session: otherSession })
  };
  const lockedMcp = createExternalAgentMcpServer({ service: visibleService, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });
  const lockedQuery = await callMcpTool(lockedMcp, 'agent_run', { sessionId: otherSession.sessionId });
  assert.equal(lockedQuery.isError, true);
  assert.equal(lockedQuery.payload.code, 'profile-locked');
  assert.equal(JSON.stringify(lockedQuery.payload).includes('Secret Profile'), false);
  assert.equal(runCalls, 0);

  const list = await callMcpTool(lockedMcp, 'agent_list', {});
  assert.deepEqual(list.payload.sessions, []);
  assert.equal(JSON.stringify(list.payload).includes('Secret Profile'), false);
});

test('MCP timeout settings flow to the worker, persist timeout status, and allow resuming with the saved CLI session', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-timeout-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profile = {
    id: 'profile_timeout',
    name: 'Timeout',
    description: '',
    target: 'claude::sonnet',
    effort: '',
    permission: 'read-only',
    serviceTier: ''
  };
  writeSettings(dataDir, baseSettings([profile], {
    externalDefaultProfileId: profile.id,
    externalWorkerTimeoutMinutes: 30,
    externalWorkerIdleTimeoutMinutes: 4
  }));
  const claudeSessionId = 'claude_12345678-1234-1234-1234-123456789abc';
  const calls = [];
  const service = createExternalAgentService({
    dataDir,
    home: dataDir,
    listClaudeModelsFn: async () => ({
      available: true,
      path: '/stub/claude',
      version: '2.1.336',
      source: 'claude-cli',
      fromPath: true,
      defaultModel: '',
      defaultEffort: '',
      models: []
    }),
    runClaudeExecFn: async opts => {
      calls.push(opts);
      if (calls.length === 1) {
        opts.onProgress?.({ phase: 'running', claudeSessionId });
        throw Object.assign(new Error('Claude Code timed out after 1800000ms'), { code: 'TIMEOUT', name: 'TimeoutError' });
      }
      return {
        ok: true,
        model: 'claude-sonnet',
        text: 'resumed after timeout',
        claudeSessionId: opts.sessionId || claudeSessionId,
        steps: 0,
        usage: { inputTokens: 1, outputTokens: 1 },
        touchedFiles: [],
        durationMs: 7
      };
    }
  });
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });

  const launch = await callMcpTool(mcp, 'agent_run', { prompt: 'Long task', cwd });
  assert.equal(launch.isError, false);
  assert.equal(launch.payload.ok, true);
  assert.equal(launch.payload.status, 'running');
  const sessionId = launch.payload.sessionId;
  assert.ok(sessionId);
  await mcp.backgroundJobs.get(sessionId).promise;

  assert.equal(calls.length, 1);
  assert.equal(calls[0].timeoutMs, 1_800_000);
  assert.equal(calls[0].idleTimeoutMs, 240_000);
  const sessionRecord = JSON.parse(readFileSync(join(dataDir, 'external-workers', 'sessions', `${sessionId}.json`), 'utf8'));
  assert.equal(sessionRecord.status, 'timeout');
  assert.equal(sessionRecord.turns.at(-1).status, 'timeout');
  assert.equal(sessionRecord.claudeSessionId, claudeSessionId);
  const liveRecord = JSON.parse(readFileSync(join(dataDir, 'external-workers', 'live-status', `${sessionId}.json`), 'utf8'));
  assert.equal(liveRecord.record.status, 'timeout');

  const query = await callMcpTool(mcp, 'agent_run', { sessionId });
  assert.equal(query.isError, true);
  assert.equal(query.payload.ok, false);
  assert.equal(query.payload.status, 'timeout');
  assert.equal(query.payload.code, 'TIMEOUT');

  const resume = await callMcpTool(mcp, 'agent_run', { sessionId, prompt: 'Continue' });
  assert.equal(resume.isError, false);
  assert.equal(resume.payload.sessionId, sessionId);
  await mcp.backgroundJobs.get(sessionId).promise;
  assert.equal(calls.length, 2);
  assert.equal(calls[1].sessionId, claudeSessionId);
  assert.equal(calls[1].timeoutMs, 1_800_000);
  assert.equal(calls[1].idleTimeoutMs, 240_000);

  const final = await callMcpTool(mcp, 'agent_run', { sessionId });
  assert.equal(final.isError, false);
  assert.equal(final.payload.ok, true);
  assert.equal(final.payload.status, 'completed');
  assert.equal(final.payload.text, 'resumed after timeout');
});

test('MCP forwards timeout settings and preserves timeout status when a background worker rejects with TimeoutError', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-timeout-reject-'));
  const cwd = join(dataDir, 'ws');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeSettings(dataDir, baseSettings([DEFAULT_PROFILE], {
    externalDefaultProfileId: DEFAULT_PROFILE.id,
    externalWorkerTimeoutMinutes: 30,
    externalWorkerIdleTimeoutMinutes: 2
  }));
  let rejectWorker;
  const runCalls = [];
  const service = {
    allocateSessionId: () => 'ext_timeout_reject_1',
    runWorker(opts) {
      runCalls.push(opts);
      return new Promise((_, reject) => { rejectWorker = reject; });
    }
  };
  const mcp = createExternalAgentMcpServer({ service, dataDir, env: {}, pluginRoot: PLUGIN_ROOT });
  const launch = await callMcpTool(mcp, 'agent_run', { prompt: 'Timeout worker', cwd });
  assert.equal(launch.isError, false);
  assert.equal(launch.payload.status, 'running');
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].timeoutMs, 1_800_000);
  assert.equal(runCalls[0].idleTimeoutMs, 120_000);

  rejectWorker(Object.assign(new Error('worker timed out'), { name: 'TimeoutError' }));
  await mcp.backgroundJobs.get('ext_timeout_reject_1').promise;

  const query = await callMcpTool(mcp, 'agent_run', { sessionId: 'ext_timeout_reject_1' });
  assert.equal(query.isError, true);
  assert.equal(query.payload.ok, false);
  assert.equal(query.payload.status, 'timeout');
  assert.equal(query.payload.code, 'TIMEOUT');
  assert.equal(query.payload.error, 'worker timed out');
});
