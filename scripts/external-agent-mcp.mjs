import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as externalAgentModule from '../lib/external-agent.mjs';
import {
  allocateRunId,
  createOrUpdateBatch,
  dispatchWakeViaSidecarOrLocal,
  evaluateBatchWakeup,
  listArmedBatchesForSession,
  markBatchAcked,
  normalizeSafeSessionId,
  probeWakeupCapability,
  readExternalNativeWakeupSetting,
  resolveVerifiedWakeOwner,
  suppressBatchesForShutdown
} from '../lib/external-wakeup.mjs';

const {
  createExternalAgentService,
  DEFAULT_WORKER_TIMEOUT_MS,
  isSameWorkerRun,
  normalizeConversationId,
  parseExternalTarget,
  readExternalSubagentSettings,
  resolveParentConversationId
} = externalAgentModule;

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const DISABLED_ERROR_MESSAGE = 'Powertools external subagents are disabled in Settings.';

export const MAX_FINISHED_BACKGROUND_JOBS = 64;
export const PUSH_UNAVAILABLE_NOTE = '当前环境无法自动通知，请稍后调用 agent_run({ sessionId }) 查看结果';

function readPluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '2.18.0';
}

function resolveDataDir() {
  const fromEnv = (process.env.PLUGIN_DATA || process.env.AGY_POWERTOOLS_DATA_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

function profileMatchesQuery(profile, rawQuery) {
  if (!profile || typeof profile !== 'object') return false;
  const query = typeof rawQuery === 'string' ? rawQuery : '';
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (profile.id === query || profile.id === trimmed) return true;
  if (typeof profile.name !== 'string') return false;
  if (profile.name === query || profile.name === trimmed) return true;
  return profile.name.trim().toLowerCase() === trimmed.toLowerCase();
}

function fallbackResolveEffectiveProfile(requestedProfile, settings) {
  const profiles = Array.isArray(settings?.externalProfiles)
    ? settings.externalProfiles.filter(profile => profile && typeof profile === 'object' && typeof profile.id === 'string')
    : [];
  if (!profiles.length) {
    return {
      ok: false,
      code: 'no-profile-configured',
      error: 'No external subagent profile configured in Settings.'
    };
  }
  const defaultId = typeof settings?.externalDefaultProfileId === 'string'
    ? settings.externalDefaultProfileId.trim()
    : '';
  const defaultProfile = profiles.find(profile => profile?.id === defaultId) || profiles[0];
  const allowSwitch = settings?.externalAllowProfileSwitch === true;
  const rawRequested = typeof requestedProfile === 'string' ? requestedProfile : '';
  const requested = rawRequested.trim();
  if (!allowSwitch) {
    const wantsDifferent = Boolean(requested) && !profileMatchesQuery(defaultProfile, rawRequested);
    return { ok: true, profile: defaultProfile, profileLocked: wantsDifferent, allowSwitch: false };
  }
  if (!requested) {
    return { ok: true, profile: defaultProfile, profileLocked: false, allowSwitch: true };
  }
  const found = profiles.find(profile => profileMatchesQuery(profile, rawRequested));
  if (!found) {
    return {
      ok: false,
      code: 'profile-not-found',
      error: `Profile not found: ${requested}`,
      availableProfiles: profiles.map(profile => ({ id: profile.id, name: profile.name }))
    };
  }
  return { ok: true, profile: found, profileLocked: false, allowSwitch: true };
}

const resolveEffectiveProfile = typeof externalAgentModule.resolveEffectiveProfile === 'function'
  ? externalAgentModule.resolveEffectiveProfile
  : fallbackResolveEffectiveProfile;

export const SERVER_INFO = {
  name: 'agy-powertools_external',
  version: readPluginVersion()
};

export const TOOLS = [
  {
    name: 'agent_list',
    description: 'List subagent profiles and active or recent sessions.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'agent_run',
    description: 'Run a background subagent task, resume a session, or query a result.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Task prompt. Required to start or resume; omit to query.'
        },
        cwd: {
          type: 'string',
          description: 'Absolute project path. Required to start.'
        },
        profile: {
          type: 'string',
          description: 'Profile id or name when switching is enabled.'
        },
        role: {
          type: 'string',
          description: 'Short task title.'
        },
        sessionId: {
          type: 'string',
          description: 'Resume with prompt, or query alone.'
        }
      },
      additionalProperties: false
    }
  }
];

function normalizeProfiles(settings) {
  const rawList = Array.isArray(settings?.externalProfiles) ? settings.externalProfiles : [];
  const out = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `profile_${out.length + 1}`;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const target = typeof raw.target === 'string' ? raw.target.trim() : '';
    const effort = typeof raw.effort === 'string' ? raw.effort.trim() : '';
    const permission = typeof raw.permission === 'string' && raw.permission.trim()
      ? raw.permission.trim()
      : 'default';
    const serviceTier = typeof raw.serviceTier === 'string' ? raw.serviceTier.trim() : '';
    out.push({
      ...raw,
      id,
      name,
      ...(description ? { description } : {}),
      target,
      effort,
      permission,
      serviceTier
    });
  }
  return out;
}

function normalizeSettings(settings) {
  return {
    ...settings,
    externalProfiles: normalizeProfiles(settings),
    externalDefaultProfileId: typeof settings?.externalDefaultProfileId === 'string'
      ? settings.externalDefaultProfileId.trim()
      : '',
    externalAllowProfileSwitch: settings?.externalAllowProfileSwitch === true
  };
}

function readSettings(dataDir) {
  const settings = readExternalSubagentSettings(dataDir);
  if (Array.isArray(settings?.externalProfiles)) {
    return normalizeSettings(settings);
  }
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
  } catch {}
  return normalizeSettings({
    ...settings,
    externalProfiles: Array.isArray(raw?.externalProfiles) ? raw.externalProfiles : [],
    externalDefaultProfileId: typeof raw?.externalDefaultProfileId === 'string' ? raw.externalDefaultProfileId : '',
    externalAllowProfileSwitch: raw?.externalAllowProfileSwitch === true
  });
}

function isSubagentsEnabled(settings) {
  return settings?.enabled !== false && settings?.externalSubagents === true;
}

function toProfileData(profile) {
  const permission = typeof profile?.permission === 'string' && profile.permission.trim()
    ? profile.permission.trim()
    : 'default';
  return {
    ...(profile && typeof profile === 'object' ? profile : {}),
    id: typeof profile?.id === 'string' ? profile.id : '',
    name: typeof profile?.name === 'string' ? profile.name : '',
    description: typeof profile?.description === 'string' ? profile.description : '',
    target: typeof profile?.target === 'string' ? profile.target.trim() : '',
    effort: typeof profile?.effort === 'string' ? profile.effort.trim() : '',
    permission,
    serviceTier: typeof profile?.serviceTier === 'string' ? profile.serviceTier.trim() : ''
  };
}

function profileRef(profile, fallbackName = '') {
  const id = typeof profile?.id === 'string' ? profile.id : '';
  const name = typeof profile?.name === 'string' && profile.name
    ? profile.name
    : (typeof fallbackName === 'string' ? fallbackName : '');
  return { id, name };
}

function publicProfile(profile, isDefault) {
  const data = toProfileData(profile);
  return {
    id: data.id,
    name: data.name,
    ...(data.description ? { description: data.description } : {}),
    isDefault: Boolean(isDefault)
  };
}

function resolveDefaultProfile(settings) {
  const res = resolveEffectiveProfile('', settings);
  if (res?.ok && res.profile) return toProfileData(res.profile);
  const profiles = normalizeProfiles(settings);
  if (!profiles.length) return null;
  const wanted = typeof settings?.externalDefaultProfileId === 'string'
    ? settings.externalDefaultProfileId.trim()
    : '';
  return toProfileData(profiles.find(p => p.id === wanted) || profiles[0]);
}

function resolveSessionProfile(settings, record) {
  const profiles = normalizeProfiles(settings);
  if (!profiles.length) return null;
  const rec = record || {};
  const recProfile = rec.profile && typeof rec.profile === 'object' ? rec.profile : null;
  const pid = typeof rec.profileId === 'string' && rec.profileId.trim()
    ? rec.profileId.trim()
    : (typeof recProfile?.id === 'string' ? recProfile.id.trim() : '');
  const pname = typeof rec.profileName === 'string' && rec.profileName.trim()
    ? rec.profileName.trim()
    : (typeof recProfile?.name === 'string' ? recProfile.name.trim() : '');
  if (pid) {
    const found = profiles.find(p => p.id === pid);
    if (found) return found;
  }
  if (pname) {
    const found = profiles.find(p => p.name === pname);
    if (found) return found;
  }
  const target = typeof rec.target === 'string' ? rec.target.trim() : '';
  if (target) {
    const sameTarget = profiles.filter(p => p.target === target);
    if (sameTarget.length === 1) return sameTarget[0];
    if (sameTarget.length > 1) {
      const effort = typeof rec.reasoningEffort === 'string' ? rec.reasoningEffort : '';
      const permission = typeof rec.permission === 'string' ? rec.permission : '';
      const serviceTier = typeof rec.serviceTier === 'string' ? rec.serviceTier : '';
      const exact = sameTarget.find(
        p => (p.effort || '') === effort
          && (p.permission || '') === permission
          && (p.serviceTier || '') === serviceTier
      );
      return exact || sameTarget[0];
    }
  }
  return null;
}

function fallbackAllocateSessionId(target = '') {
  const kind = parseExternalTarget(target).kind;
  const prefix = kind === 'codex' || kind === 'claude' ? kind : (kind === 'companion' ? 'mod' : 'ext');
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function attachRunId(res, fallbackRunId) {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return res;
  if (res.runId || !fallbackRunId || !res.sessionId) return res;
  return { ...res, runId: fallbackRunId };
}

function normalizeOutcomeStatus(session, worker, fallback = 'completed') {
  const sessionStatus = typeof session?.status === 'string' ? session.status.trim() : '';
  const workerStatus = typeof worker?.status === 'string' ? worker.status.trim() : '';
  const failed = worker?.ok === false || session?.ok === false;
  if (sessionStatus && sessionStatus !== 'running') return sessionStatus;
  if (workerStatus && workerStatus !== 'running') return workerStatus;
  if (failed) return 'failed';
  if (sessionStatus === 'running' || workerStatus === 'running') return 'running';
  return fallback;
}

function isFailureStatus(status) {
  return Boolean(status) && status !== 'completed' && status !== 'running' && status !== 'missing';
}

function isRunningWorker(worker) {
  return normalizeOutcomeStatus(null, worker, 'completed') === 'running';
}

function extractResultOutput(res, { includeError = true, status = '' } = {}) {
  if (!res || typeof res !== 'object') return '';
  if (typeof res.text === 'string' && res.text) return res.text;
  if (typeof res.finalText === 'string' && res.finalText) return res.finalText;
  if (typeof res.summary === 'string' && res.summary) return res.summary;
  const resolvedStatus = status || normalizeOutcomeStatus(null, res);
  if (includeError && isFailureStatus(resolvedStatus) && typeof res.error === 'string' && res.error.trim()) {
    return res.error.trim();
  }
  return '';
}

function profileFromSessionRecord(record) {
  const rec = record && typeof record === 'object' ? record : {};
  const recProfile = rec.profile && typeof rec.profile === 'object' ? rec.profile : {};
  const id = (typeof rec.profileId === 'string' && rec.profileId.trim())
    || (typeof recProfile.id === 'string' ? recProfile.id.trim() : '');
  const name = (typeof rec.profileName === 'string' && rec.profileName.trim())
    || (typeof recProfile.name === 'string' ? recProfile.name.trim() : '');
  const target = typeof rec.target === 'string' ? rec.target.trim() : '';
  const permission = (typeof rec.permission === 'string' && rec.permission.trim())
    || (typeof rec.effectivePermission === 'string' && rec.effectivePermission.trim())
    || '';
  return { id, name: name || target, target, permission };
}

function compactRunningPayload(sessionId, worker = null, job = null, profile = null, nowMs = Date.now()) {
  const startedAt = Number(worker?.startedAt) || Number(job?.startedAt) || nowMs;
  const elapsed = Math.max(0, nowMs - startedAt);
  const durationMs = Math.max(Number(worker?.durationMs) || 0, elapsed);
  const role = worker?.role || job?.role || 'External Worker';
  const phase = worker?.phase || job?.phase || 'running';
  const step = Number(worker?.step ?? job?.step);
  return {
    ok: true,
    status: 'running',
    sessionId,
    role,
    ...(profile ? { profile: profileRef(profile) } : {}),
    phase,
    ...(Number.isFinite(step) && step > 0 ? { step } : {}),
    durationMs,
    stillRunning: true
  };
}

function normalizeSessionResult(sessionId, session = null, worker = null, { profile = null, fallbackProfileName = '' } = {}) {
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const status = normalizeOutcomeStatus(session, worker);
  const ok = status === 'completed';
  const finalText = (typeof lastTurn?.finalText === 'string' && lastTurn.finalText)
    ? lastTurn.finalText
    : extractResultOutput(worker, { includeError: false, status });
  const errorMsg = (typeof session?.error === 'string' && session.error)
    || (typeof lastTurn?.error === 'string' && lastTurn.error)
    || (typeof worker?.error === 'string' && worker.error)
    || (!ok ? `Worker ended with status: ${status}` : '');
  const explicitCode = (typeof session?.code === 'string' && session.code)
    || (typeof worker?.code === 'string' && worker.code)
    || '';
  const code = !ok
    ? (explicitCode || (status === 'aborted'
      ? 'ABORT_ERR'
      : (status === 'timeout'
        ? 'TIMEOUT'
        : (status === 'stale' ? 'worker-stale' : 'worker-failed'))))
    : undefined;
  const touchedFiles = Array.isArray(session?.touchedFiles)
    ? session.touchedFiles
    : (Array.isArray(worker?.touchedFiles) ? worker.touchedFiles : []);
  const totalAdded = Number.isFinite(session?.totalAdded)
    ? session.totalAdded
    : (Number.isFinite(worker?.totalAdded) ? worker.totalAdded : 0);
  const totalRemoved = Number.isFinite(session?.totalRemoved)
    ? session.totalRemoved
    : (Number.isFinite(worker?.totalRemoved) ? worker.totalRemoved : 0);
  const durationMs = Number(lastTurn?.durationMs ?? session?.durationMs ?? worker?.durationMs ?? 0) || 0;
  const steps = Number(session?.step ?? lastTurn?.steps?.length ?? worker?.steps ?? worker?.step ?? 0) || 0;
  const usage = session?.usage || worker?.usage || null;
  const cwd = session?.cwd || worker?.cwd || '';
  const model = session?.model || worker?.model || '';
  const target = session?.target || worker?.target || '';
  const runId = session?.runId || worker?.runId || '';
  return {
    ok,
    status,
    sessionId: session?.sessionId || worker?.sessionId || sessionId,
    ...(runId ? { runId } : {}),
    role: session?.role || worker?.role || 'External Worker',
    profile: profile ? profileRef(profile) : profileRef(null, fallbackProfileName),
    text: finalText,
    finalText,
    touchedFiles,
    totalAdded,
    totalRemoved,
    durationMs,
    ...(steps > 0 ? { steps } : {}),
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(target ? { target } : {}),
    ...(usage ? { usage } : {}),
    ...(!ok ? { code, error: errorMsg } : {})
  };
}

export function createExternalAgentMcpServer({
  service: injectedService,
  dataDir = resolveDataDir(),
  runtimeDir = join(dataDir, 'runtime'),
  env = process.env,
  fetchFn = globalThis.fetch,
  execFileFn,
  pluginRoot = PLUGIN_ROOT,
  now = () => Date.now(),
  writeMessage: writeMessageFn,
  maxFinishedJobs = MAX_FINISHED_BACKGROUND_JOBS
} = {}) {
  const service = injectedService || createExternalAgentService({ dataDir });
  const backgroundJobs = new Map();
  const inFlightRequests = new Map();
  const ownedBatchIds = new Set();
  const inFlightWakes = new Set();
  let shuttingDown = false;

  const writeMessage = typeof writeMessageFn === 'function'
    ? writeMessageFn
    : (msg => {
        try {
          process.stdout.write(JSON.stringify(msg) + '\n');
        } catch {}
      });

  function sendResult(id, result) {
    writeMessage({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message, data) {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    writeMessage({ jsonrpc: '2.0', id, error: err });
  }

  function pruneBackgroundJobs() {
    const cap = Math.max(1, Number(maxFinishedJobs) || MAX_FINISHED_BACKGROUND_JOBS);
    let finishedCount = 0;
    for (const job of backgroundJobs.values()) {
      if (job.done) finishedCount += 1;
    }
    if (finishedCount <= cap) return;
    for (const [sid, job] of backgroundJobs.entries()) {
      if (finishedCount <= cap) break;
      if (!job.done) continue;
      backgroundJobs.delete(sid);
      finishedCount -= 1;
    }
  }

  function readLiveWorker(sessionId) {
    if (typeof service.getWorkerStatus !== 'function') return null;
    try {
      const res = service.getWorkerStatus({ sessionId });
      return res?.found ? res.worker : null;
    } catch {
      return null;
    }
  }

  function readDiskDetail(sessionId, worker = null) {
    if (typeof service.getSessionDetail !== 'function') return null;
    try {
      const res = service.getSessionDetail({ sessionId });
      if (!res?.ok || (worker && !isSameWorkerRun(worker, res.session))) return null;
      return res.session;
    } catch {
      return null;
    }
  }

  function collectMemberStatusForWake(member) {
    const sid = normalizeSafeSessionId(member?.sessionId);
    if (!sid) return null;
    const job = backgroundJobs.get(sid);
    if (job) {
      if (job.done) {
        const res = job.result || {};
        const status = normalizeOutcomeStatus(null, res);
        const durationMs = Number.isFinite(Number(res.durationMs))
          ? Math.max(0, Number(res.durationMs))
          : Math.max(0, (job.finishedAt ?? now()) - job.startedAt);
        return {
          sessionId: sid,
          status,
          runId: job.runId || res.runId || member.runId || '',
          altRunId: job.serviceRunId || res.runId || '',
          role: res.role || job.role || member.role || 'External Worker',
          durationMs,
          output: extractResultOutput(res)
        };
      }
      const live = readLiveWorker(sid);
      return {
        sessionId: sid,
        status: 'running',
        runId: job.runId || member.runId || '',
        altRunId: job.serviceRunId || '',
        role: live?.role || job.role || member.role || 'External Worker'
      };
    }
    const live = readLiveWorker(sid);
    if (isRunningWorker(live)) {
      return {
        sessionId: sid,
        status: 'running',
        runId: live.runId || member.runId || '',
        role: live.role || member.role || 'External Worker'
      };
    }
    const disk = readDiskDetail(sid, live);
    if (live || disk) {
      const status = normalizeOutcomeStatus(disk, live);
      const turns = Array.isArray(disk?.turns) ? disk.turns : [];
      const lastTurn = turns.length ? turns[turns.length - 1] : null;
      const errorMsg = (typeof lastTurn?.error === 'string' && lastTurn.error)
        || (typeof disk?.error === 'string' && disk.error)
        || (typeof live?.error === 'string' && live.error)
        || '';
      const output = (typeof lastTurn?.finalText === 'string' && lastTurn.finalText)
        || (typeof disk?.summary === 'string' && disk.summary)
        || (isFailureStatus(status) ? errorMsg : '');
      const durationMs = Number(lastTurn?.durationMs ?? disk?.durationMs ?? live?.durationMs);
      return {
        sessionId: sid,
        status,
        runId: disk?.runId || live?.runId || member.runId || '',
        role: disk?.role || live?.role || member.role || 'External Worker',
        ...(Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {}),
        ...(output ? { output } : {})
      };
    }
    return {
      sessionId: sid,
      status: 'missing',
      runId: member.runId || '',
      role: member.role || 'External Worker'
    };
  }

  function scheduleWakeEvaluation(job) {
    if (shuttingDown) return;
    if (!job.batchId) return;
    const task = (async () => {
      await Promise.resolve();
      await Promise.resolve();
      if (shuttingDown) return;
      const armedBatches = listArmedBatchesForSession({
        dataDir,
        sessionId: job.sessionId,
        runId: job.runId
      });
      if (!armedBatches.length) return;
      for (const batch of armedBatches) {
        if (shuttingDown) return;
        const memberStatuses = {};
        for (const m of Array.isArray(batch.members) ? batch.members : []) {
          const st = collectMemberStatusForWake(m);
          if (st) memberStatuses[st.sessionId] = st;
        }
        const evalRes = evaluateBatchWakeup({
          dataDir,
          batchId: batch.batchId,
          memberStatuses,
          now
        });
        if (!evalRes.shouldDispatch || shuttingDown) continue;
        await dispatchWakeViaSidecarOrLocal({
          dataDir,
          runtimeDir,
          batchId: evalRes.batchId,
          generation: evalRes.generation,
          wakeToken: evalRes.wakeToken,
          env,
          fetchFn,
          execFileFn,
          now
        });
      }
    })().catch(() => {});
    inFlightWakes.add(task);
    task.finally(() => inFlightWakes.delete(task));
  }

  async function armJobWake(job) {
    try {
      if (shuttingDown) {
        return { batchId: '', wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'shutdown' };
      }
      const settingEnabled = readExternalNativeWakeupSetting(dataDir);
      let wakeFallbackReason = '';
      let canPush = false;
      if (!settingEnabled) {
        wakeFallbackReason = 'setting_disabled';
      } else if (!job.ownerVerified || !job.verifiedOwnerId) {
        wakeFallbackReason = 'owner_unverified';
      } else {
        const cap = await probeWakeupCapability({ dataDir, runtimeDir, env, fetchFn, pluginRoot });
        if (cap.nativePushAvailable) {
          canPush = true;
        } else {
          wakeFallbackReason = cap.sidecarAvailable ? 'agentapi_unavailable' : 'sidecar_unavailable';
        }
      }
      if (!canPush) {
        return { batchId: '', wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason };
      }
      const batch = createOrUpdateBatch({
        dataDir,
        members: [{ sessionId: job.sessionId, runId: job.runId, role: job.role }],
        until: 'all',
        ownerConversationId: job.verifiedOwnerId,
        ownerVerified: true,
        notifyOnComplete: true,
        autoSingleWorker: true,
        now
      });
      if (!batch?.batchId) {
        return { batchId: '', wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'batch-create-failed' };
      }
      job.batchId = batch.batchId;
      ownedBatchIds.add(batch.batchId);
      return { batchId: batch.batchId, wakeArmed: true, wakeMode: 'push', wakeFallbackReason: '' };
    } catch {
      return {
        batchId: '',
        wakeArmed: false,
        wakeMode: 'schedule_fallback',
        wakeFallbackReason: 'wake-arm-failed',
        note: PUSH_UNAVAILABLE_NOTE
      };
    }
  }

  function createJob({
    sessionId,
    role,
    target,
    profile,
    parentConversationId,
    ownerVerified,
    verifiedOwnerId,
    ownerSource
  }) {
    const job = {
      sessionId,
      runId: allocateRunId(),
      serviceRunId: '',
      parentConversationId,
      ownerVerified,
      verifiedOwnerId,
      ownerSource,
      batchId: '',
      autoSingleBatch: true,
      activeWaiters: 0,
      startedAt: now(),
      finishedAt: null,
      role,
      target,
      profile,
      phase: 'running',
      step: 0,
      done: false,
      yielded: true,
      result: null,
      error: null,
      progressListeners: new Set(),
      promise: null
    };
    backgroundJobs.delete(sessionId);
    backgroundJobs.set(sessionId, job);
    return job;
  }

  function forwardJobProgress(job, evt) {
    if (evt?.runId && !job.serviceRunId) job.serviceRunId = evt.runId;
    if (evt?.phase) job.phase = evt.phase;
    if (Number.isFinite(Number(evt?.step))) job.step = Number(evt.step);
  }

  function startJobPromise(job, runOpts) {
    let rawPromise;
    try {
      rawPromise = Promise.resolve(service.runWorker(runOpts));
    } catch (err) {
      rawPromise = Promise.reject(err);
    }
    job.promise = rawPromise.then(
      res => {
        if (res?.runId) job.serviceRunId = res.runId;
        const finalRes = attachRunId(res, job.runId);
        job.done = true;
        job.finishedAt = now();
        job.result = finalRes;
        pruneBackgroundJobs();
        scheduleWakeEvaluation(job);
        return finalRes;
      },
      err => {
        const errPayload = {
          ok: false,
          sessionId: job.sessionId,
          runId: job.runId,
          status: 'failed',
          code: err?.code || 'worker-exception',
          error: err?.message || String(err)
        };
        job.done = true;
        job.finishedAt = now();
        job.error = err;
        job.result = errPayload;
        pruneBackgroundJobs();
        scheduleWakeEvaluation(job);
        return errPayload;
      }
    );
  }

  async function finishLaunch({ job, profile, fallbackProfileName = '' }) {
    const wakeInfo = job.done
      ? { wakeArmed: false, note: '' }
      : await armJobWake(job);
    if (job.done) {
      if (wakeInfo.wakeArmed && wakeInfo.batchId) {
        try {
          suppressBatchesForShutdown({ dataDir, batchIds: [wakeInfo.batchId], now });
        } catch {}
        ownedBatchIds.delete(wakeInfo.batchId);
      }
      const result = job.result && typeof job.result === 'object'
        ? job.result
        : { ok: false, status: 'failed', error: 'Worker finished without a result' };
      return normalizeSessionResult(job.sessionId, null, result, {
        profile,
        fallbackProfileName
      });
    }
    return {
      ok: true,
      status: 'running',
      sessionId: job.sessionId,
      profile: profileRef(profile, fallbackProfileName),
      ...(wakeInfo.wakeArmed ? {} : { note: wakeInfo.note || PUSH_UNAVAILABLE_NOTE })
    };
  }

  async function collectSessions(settings) {
    const profiles = normalizeProfiles(settings);
    const profileNameFor = (record, fallbackProfile = null) => {
      if (typeof record?.profileName === 'string' && record.profileName.trim()) return record.profileName.trim();
      if (record?.profile && typeof record.profile.name === 'string' && record.profile.name.trim()) {
        return record.profile.name.trim();
      }
      const pid = record?.profileId || record?.profile?.id || '';
      if (pid) {
        const match = profiles.find(p => p.id === pid);
        if (match) return match.name;
      }
      if (fallbackProfile?.name) return fallbackProfile.name;
      const target = typeof record?.target === 'string' ? record.target.trim() : '';
      if (target) {
        const match = profiles.find(p => p.target === target);
        if (match) return match.name;
      }
      return resolveSessionProfile(settings, record)?.name || '';
    };
    const entries = [];
    const seen = new Set();
    const add = (record, statusOverride = '') => {
      const sid = normalizeSafeSessionId(record?.sessionId);
      if (!sid || seen.has(sid)) return;
      seen.add(sid);
      const rawStatus = statusOverride || (typeof record?.status === 'string' ? record.status : '');
      const status = normalizeOutcomeStatus({ status: rawStatus, ok: record?.ok }, null, 'completed');
      entries.push({
        sessionId: sid,
        role: typeof record?.role === 'string' && record.role.trim()
          ? record.role.trim().slice(0, 80)
          : 'External Worker',
        status,
        profileName: profileNameFor(record)
      });
    };
    for (const [sid, job] of backgroundJobs.entries()) {
      if (!job.done) {
        add({
          sessionId: sid,
          role: job.role,
          status: 'running',
          target: job.target,
          profileName: job.profile?.name,
          profile: job.profile
        });
      }
    }
    let serviceActive = [];
    let serviceRecent = [];
    if (typeof service?.getWorkerStatus === 'function') {
      try {
        const snap = service.getWorkerStatus({});
        serviceActive = Array.isArray(snap?.active) ? snap.active : [];
        serviceRecent = Array.isArray(snap?.recent) ? snap.recent : [];
      } catch {}
    } else if (typeof service?.listWorkers === 'function') {
      try {
        const res = await service.listWorkers({});
        serviceActive = Array.isArray(res?.activeWorkers) ? res.activeWorkers : [];
        serviceRecent = Array.isArray(res?.recentWorkers) ? res.recentWorkers : [];
      } catch {}
    }
    for (const worker of serviceActive) {
      add(worker, normalizeOutcomeStatus(worker, null, 'running'));
    }
    for (const worker of serviceRecent) add(worker);
    for (const [sid, job] of backgroundJobs.entries()) {
      if (!job.done) continue;
      const res = job.result || {};
      add({
        sessionId: sid,
        role: job.role,
        status: normalizeOutcomeStatus(null, res),
        target: job.target,
        profileName: job.profile?.name,
        profile: job.profile
      });
    }
    return entries.slice(0, 20);
  }

  async function handleAgentList() {
    const settings = readSettings(dataDir);
    const enabled = isSubagentsEnabled(settings);
    const allowSwitch = settings.externalAllowProfileSwitch === true;
    const allProfiles = normalizeProfiles(settings);
    const defaultProfile = resolveDefaultProfile(settings);
    let profiles;
    if (allowSwitch) {
      const defaultId = defaultProfile?.id || '';
      profiles = allProfiles.map(p => publicProfile(p, p.id === defaultId));
    } else {
      profiles = defaultProfile ? [publicProfile(defaultProfile, true)] : [];
    }
    const sessions = await collectSessions(settings);
    return { enabled, allowSwitch, profiles, sessions };
  }

  async function handleAgentQuery(sessionId, args) {
    const settings = readSettings(dataDir);
    const job = backgroundJobs.get(sessionId);
    if (job) {
      if (!job.done) {
        return compactRunningPayload(sessionId, readLiveWorker(sessionId), job, job.profile, now());
      }
      try {
        markBatchAcked({ dataDir, sessionId, runId: job.runId, now });
      } catch {}
      const profile = job.profile || resolveSessionProfile(settings, job.result || {});
      return normalizeSessionResult(sessionId, null, job.result, {
        profile,
        fallbackProfileName: typeof job.result?.profileName === 'string' ? job.result.profileName : ''
      });
    }
    const statusRes = typeof service.getWorkerStatus === 'function'
      ? service.getWorkerStatus({ sessionId })
      : null;
    const worker = statusRes?.found ? statusRes.worker : null;
    const diskDetail = isRunningWorker(worker) ? null : readDiskDetail(sessionId, worker);
    if (!statusRes?.found && !diskDetail) {
      return {
        ok: false,
        code: 'session-not-found',
        error: statusRes?.error || `Worker session not found: ${sessionId}`
      };
    }
    const currentStatus = normalizeOutcomeStatus(diskDetail, worker);
    const matched = resolveSessionProfile(settings, diskDetail || worker);
    if (currentStatus === 'running') {
      return compactRunningPayload(sessionId, worker || diskDetail, null, matched, now());
    }
    try {
      markBatchAcked({
        dataDir,
        sessionId,
        runId: diskDetail?.runId || worker?.runId || '',
        now
      });
    } catch {}
    return normalizeSessionResult(sessionId, diskDetail, worker, {
      profile: matched,
      fallbackProfileName: typeof (diskDetail || worker)?.profileName === 'string'
        ? (diskDetail || worker).profileName
        : ''
    });
  }

  async function handleAgentLaunch({ settings, prompt, cwd, args, meta }) {
    const resolved = resolveEffectiveProfile(typeof args?.profile === 'string' ? args.profile : '', settings);
    if (!resolved?.ok) {
      return {
        ok: false,
        code: resolved?.code || 'profile-error',
        error: resolved?.error || 'Unable to resolve subagent profile',
        ...(Array.isArray(resolved?.availableProfiles) ? { availableProfiles: resolved.availableProfiles } : {})
      };
    }
    const profile = toProfileData(resolved.profile);
    const jobRole = typeof args?.role === 'string' && args.role.trim()
      ? args.role.trim().slice(0, 80)
      : 'External Worker';
    const jobSessionId = typeof service.allocateSessionId === 'function'
      ? service.allocateSessionId(profile.target)
      : fallbackAllocateSessionId(profile.target);
    const wakeOwner = resolveVerifiedWakeOwner({
      dataDir,
      toolName: 'agent_run',
      prompt,
      cwd,
      role: jobRole,
      meta,
      env,
      now
    });
    const resolvedParentConversationId = (wakeOwner.verified && wakeOwner.source === 'pre-tool-hook' ? wakeOwner.conversationId : '')
      || resolveParentConversationId({
        meta,
        toolName: 'agent_run',
        prompt,
        role: jobRole,
        cwd,
        allowActiveIdFallback: true,
        dataDir,
        env
      });
    const effectiveOwnerVerified = wakeOwner.verified === true && (
      wakeOwner.source === 'pre-tool-hook' ||
      resolvedParentConversationId === wakeOwner.conversationId
    );
    const effectiveVerifiedOwnerId = effectiveOwnerVerified ? wakeOwner.conversationId : '';
    const job = createJob({
      sessionId: jobSessionId,
      role: jobRole,
      target: profile.target,
      profile,
      parentConversationId: resolvedParentConversationId,
      ownerVerified: effectiveOwnerVerified,
      verifiedOwnerId: effectiveVerifiedOwnerId,
      ownerSource: effectiveOwnerVerified ? (wakeOwner.source || '') : ''
    });
    const runOpts = {
      target: profile.target,
      profile: profile.id,
      prompt,
      initialSessionId: jobSessionId,
      initialRunId: job.runId,
      ...(resolvedParentConversationId ? { parentConversationId: resolvedParentConversationId } : {}),
      ...(meta ? { meta } : {}),
      role: jobRole,
      cwd,
      permission: profile.permission,
      reasoningEffort: profile.effort,
      serviceTier: profile.serviceTier,
      timeoutMs: DEFAULT_WORKER_TIMEOUT_MS,
      onProgress: evt => forwardJobProgress(job, evt)
    };
    startJobPromise(job, runOpts);
    return await finishLaunch({ job, profile });
  }

  async function handleAgentResume({ settings, sessionId, prompt, args, meta }) {
    const existingJob = backgroundJobs.get(sessionId);
    if (existingJob && !existingJob.done) {
      return { ok: false, code: 'session-busy', error: `Session ${sessionId} is currently running` };
    }
    const statusRes = typeof service.getWorkerStatus === 'function'
      ? service.getWorkerStatus({ sessionId })
      : null;
    const worker = statusRes?.found ? statusRes.worker : null;
    if (isRunningWorker(worker)) {
      return { ok: false, code: 'session-busy', error: `Session ${sessionId} is currently running` };
    }
    const diskDetail = isRunningWorker(worker) ? null : readDiskDetail(sessionId, worker);
    const hasLookup = typeof service.getWorkerStatus === 'function' || typeof service.getSessionDetail === 'function';
    if (hasLookup && !worker && !diskDetail) {
      return {
        ok: false,
        code: 'session-not-found',
        error: statusRes?.error || `Worker session not found: ${sessionId}`
      };
    }
    const priorResult = existingJob?.done && existingJob.result && typeof existingJob.result === 'object'
      ? existingJob.result
      : null;
    const record = diskDetail || worker || priorResult || {};
    const matchedProfile = existingJob?.profile || resolveSessionProfile(settings, record);
    const profileData = matchedProfile ? toProfileData(matchedProfile) : null;
    const recordProfile = profileFromSessionRecord(record);
    const reportedProfile = profileData
      || (recordProfile.id || recordProfile.name || recordProfile.target ? recordProfile : null);
    if (!reportedProfile) {
      return {
        ok: false,
        code: 'profile-not-found',
        error: `Unable to resolve the original profile for session ${sessionId}`
      };
    }
    const resumePermission = recordProfile.permission || profileData?.permission || '';
    const rawCwd = typeof args?.cwd === 'string' ? args.cwd.trim() : '';
    const effectiveCwd = rawCwd || (typeof record.cwd === 'string' ? record.cwd.trim() : '');
    const claimRole = typeof args?.role === 'string' ? args.role.trim().slice(0, 80) : '';
    const jobRole = claimRole
      || (typeof record.role === 'string' && record.role.trim() ? record.role.trim().slice(0, 80) : 'External Worker');
    const jobTarget = profileData?.target || recordProfile.target;
    const wakeOwner = resolveVerifiedWakeOwner({
      dataDir,
      toolName: 'agent_run',
      prompt,
      cwd: rawCwd,
      role: claimRole,
      sessionId,
      meta,
      env,
      now
    });
    const existingResumeParent = normalizeConversationId(record.parentConversationId || '');
    const resolvedParentConversationId = (wakeOwner.verified && wakeOwner.source === 'pre-tool-hook' ? wakeOwner.conversationId : '')
      || existingResumeParent
      || resolveParentConversationId({
        meta,
        toolName: 'agent_run',
        prompt,
        role: jobRole,
        cwd: rawCwd,
        allowActiveIdFallback: Boolean(rawCwd),
        sessionId,
        dataDir,
        env
      });
    const effectiveOwnerVerified = wakeOwner.verified === true && (
      wakeOwner.source === 'pre-tool-hook' ||
      resolvedParentConversationId === wakeOwner.conversationId
    );
    const effectiveVerifiedOwnerId = effectiveOwnerVerified ? wakeOwner.conversationId : '';
    try {
      markBatchAcked({ dataDir, sessionId, now });
    } catch {}
    const job = createJob({
      sessionId,
      role: jobRole,
      target: jobTarget,
      profile: profileData || reportedProfile,
      parentConversationId: resolvedParentConversationId,
      ownerVerified: effectiveOwnerVerified,
      verifiedOwnerId: effectiveVerifiedOwnerId,
      ownerSource: effectiveOwnerVerified ? (wakeOwner.source || '') : ''
    });
    const runOpts = {
      prompt,
      sessionId,
      initialRunId: job.runId,
      ...(resolvedParentConversationId ? { parentConversationId: resolvedParentConversationId } : {}),
      ...(meta ? { meta } : {}),
      role: jobRole,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(resumePermission ? { permission: resumePermission } : {}),
      timeoutMs: DEFAULT_WORKER_TIMEOUT_MS,
      onProgress: evt => forwardJobProgress(job, evt)
    };
    startJobPromise(job, runOpts);
    return await finishLaunch({
      job,
      profile: reportedProfile,
      fallbackProfileName: recordProfile.name || recordProfile.target || ''
    });
  }

  async function handleAgentRun(args, { meta = null } = {}) {
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
    const prompt = typeof args?.prompt === 'string' ? args.prompt : '';
    const hasPrompt = prompt.trim().length > 0;
    if (sessionId && !hasPrompt) {
      return await handleAgentQuery(sessionId, args);
    }
    if (!hasPrompt) {
      return { ok: false, code: 'prompt-required', error: 'prompt is required to start or resume a task' };
    }
    const settings = readSettings(dataDir);
    if (!isSubagentsEnabled(settings)) {
      return { ok: false, code: 'disabled', error: DISABLED_ERROR_MESSAGE };
    }
    if (sessionId) {
      return await handleAgentResume({ settings, sessionId, prompt, args, meta });
    }
    const cwd = typeof args?.cwd === 'string' ? args.cwd.trim() : '';
    if (!cwd) {
      return { ok: false, code: 'cwd-required', error: 'cwd is required to start a task' };
    }
    return await handleAgentLaunch({ settings, prompt, cwd, args, meta });
  }

  async function handleToolCall(params, signal) {
    const name = typeof params?.name === 'string' ? params.name : '';
    const args = (params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
      ? params.arguments
      : {};
    const meta = (params?._meta && typeof params._meta === 'object') ? params._meta : null;

    try {
      let payload;
      if (name === 'agent_list') {
        payload = await handleAgentList();
      } else if (name === 'agent_run') {
        payload = await handleAgentRun(args, { meta });
      } else {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'unknown-tool', error: `Unknown tool: ${name}` }) }]
        };
      }

      return {
        isError: payload?.ok === false,
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
      };
    } catch (err) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: err?.code || 'tool-exception',
            error: err?.message || String(err)
          }, null, 2)
        }]
      };
    }
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      sendError(null, -32600, 'Invalid Request');
      return;
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const reqId = params.requestId;
        const controller = inFlightRequests.get(reqId);
        if (controller) {
          try { controller.abort(new Error(params.reason || 'Cancelled by client')); } catch {}
        }
      }
      return;
    }

    if (method === 'initialize') {
      const requestedVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : '2024-11-05';
      sendResult(id, {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: {}
        },
        serverInfo: SERVER_INFO
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const controller = new AbortController();
      inFlightRequests.set(id, controller);
      try {
        const toolResult = await handleToolCall(params, controller.signal);
        sendResult(id, toolResult);
      } catch (err) {
        sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }]
        });
      } finally {
        inFlightRequests.delete(id);
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  }

  async function shutdown({ abortActive = true, graceMs = 150, settleTimeoutMs = 500 } = {}) {
    shuttingDown = true;
    try {
      suppressBatchesForShutdown({
        dataDir,
        sessionIds: [...backgroundJobs.keys()],
        batchIds: [...ownedBatchIds],
        now
      });
    } catch {}

    for (const controller of inFlightRequests.values()) {
      try { controller.abort(new Error('Server shutting down')); } catch {}
    }

    const activeJobs = [...backgroundJobs.values()].filter(j => !j.done);
    if (!activeJobs.length) return;

    if (graceMs > 0) {
      await settleWithin(Promise.allSettled(activeJobs.map(j => j.promise)), graceMs);
    }

    const remaining = activeJobs.filter(j => !j.done);
    if (!remaining.length) return;

    if (abortActive && typeof service.abortWorker === 'function') {
      for (const job of remaining) {
        try { service.abortWorker({ sessionId: job.sessionId }); } catch {}
      }
      await settleWithin(Promise.allSettled(remaining.map(j => j.promise)), settleTimeoutMs);
    }
  }

  return {
    serverInfo: SERVER_INFO,
    tools: TOOLS,
    backgroundJobs,
    inFlightWakes,
    handleToolCall,
    dispatchMessage,
    shutdown
  };
}

function normalizeRealPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = normalizeRealPath(fileURLToPath(import.meta.url));
    const entryPath = normalizeRealPath(process.argv[1]);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

async function settleWithin(promise, timeoutMs) {
  let timer;
  try {
    await Promise.race([promise, new Promise(resolvePromise => {
      timer = setTimeout(resolvePromise, timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function startStdioServer() {
  const server = createExternalAgentMcpServer({
    dataDir: resolveDataDir()
  });

  const inFlightDispatches = new Set();
  let shutdownTask;

  const trackDispatch = parsed => {
    if (shutdownTask) return;
    const task = server.dispatchMessage(parsed).catch(err => {
      if (parsed && Object.hasOwn(parsed, 'id')) {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: err?.message || 'Internal error' }
          }) + '\n');
        } catch {}
      }
    });
    inFlightDispatches.add(task);
    task.finally(() => inFlightDispatches.delete(task));
    return task;
  };

  const finishStdioShutdown = () => {
    shutdownTask ??= (async () => {
      try {
        await server.shutdown({ abortActive: true, graceMs: 0, settleTimeoutMs: 3000 });
      } catch {}
      await settleWithin(Promise.allSettled([...inFlightDispatches]), 2000);
      await settleWithin(new Promise(resolvePromise => process.stdout.write('', resolvePromise)), 500);
    })().finally(() => process.exit(0));
    return shutdownTask;
  };

  process.stdout.on('error', () => {});

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          }) + '\n');
        } catch {}
        continue;
      }
      trackDispatch(parsed);
    }
  });

  process.stdin.on('end', () => {
    const trailing = buffer.trim();
    if (trailing) {
      try {
        const parsed = JSON.parse(trailing);
        trackDispatch(parsed);
      } catch {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          }) + '\n');
        } catch {}
      }
    }
    finishStdioShutdown().catch(() => {});
  });

  const handleSignal = () => { finishStdioShutdown().catch(() => {}); };
  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);
}

if (isMainModule()) {
  startStdioServer();
}
