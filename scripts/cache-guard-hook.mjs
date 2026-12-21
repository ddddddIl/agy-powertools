import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as settingsModule from '../lib/settings.mjs';
import {
  DEFAULT_FLUSH_GAP_DELAYS,
  matchesIdleWakeupAtEntry,
  readTranscriptTail,
  recheckTranscriptAfterFlushGap
} from '../lib/idle-wakeup-guard.mjs';

const DAEMON_ARG_KEYS = ['IsDaemon', 'isDaemon', 'run_in_background', 'runInBackground'];
const DEFAULT_GUARD_SETTINGS = Object.freeze({
  idleWakeupGuard: 'block',
  idleWakeupNotify: false,
  daemonAutoPromote: true,
  daemonAutoPromoteMinTimeoutSec: 1800
});

function parsePayload(input) {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return {};
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  }
  return input && typeof input === 'object' && !Array.isArray(input) ? input : null;
}

function pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function resolvePluginDataDir(options = {}) {
  const env = options.env || process.env;
  return options.pluginDataDir || options.dataDir ||
    env.AGY_POWERTOOLS_PLUGIN_DATA_DIR || env.AGY_POWERTOOLS_DATA_DIR || env.AGY_POWERTOOLS_DATA ||
    env.PLUGIN_DATA || env.PLUGIN_DATA_DIR || env.ANTIGRAVITY_PLUGIN_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

function resolveSettingsPath(options = {}) {
  const env = options.env || process.env;
  return options.settingsPath ||
    env.AGY_POWERTOOLS_SETTINGS_PATH || env.AGY_POWERTOOLS_SETTINGS_FILE ||
    env.AGY_POWERTOOLS_CONFIG_PATH ||
    join(resolvePluginDataDir(options), 'settings.json');
}

function readRawSettingsFile(options = {}) {
  try {
    const text = readFileSync(resolveSettingsPath(options), 'utf8');
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function normalizeBoolean(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(value)) return true;
    if (['false', '0', 'no', 'off'].includes(value)) return false;
  }
  return fallback;
}

function normalizeGuardSettings(raw = {}, env = process.env) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const environment = env && typeof env === 'object' ? env : process.env;
  let rawMode = source.idleWakeupGuard;
  if (rawMode === undefined || rawMode === null || rawMode === '') rawMode = environment.AGY_POWERTOOLS_IDLE_WAKEUP_GUARD;
  let idleWakeupGuard = DEFAULT_GUARD_SETTINGS.idleWakeupGuard;
  if (typeof rawMode === 'string') {
    const mode = rawMode.trim().toLowerCase();
    if (mode === 'off' || mode === 'block') idleWakeupGuard = mode;
    else if (mode === 'record' || mode === 'observe') idleWakeupGuard = 'record';
  }

  let rawNotify = source.idleWakeupNotify;
  if (rawNotify === undefined) rawNotify = source.idleWakeupDesktopNotify;
  if (rawNotify === undefined) rawNotify = environment.AGY_POWERTOOLS_IDLE_WAKEUP_NOTIFY;
  const idleWakeupNotify = normalizeBoolean(rawNotify, DEFAULT_GUARD_SETTINGS.idleWakeupNotify);

  let rawPromote = source.daemonAutoPromote;
  if (rawPromote === undefined) rawPromote = environment.AGY_POWERTOOLS_DAEMON_AUTO_PROMOTE;
  const daemonAutoPromote = normalizeBoolean(rawPromote, DEFAULT_GUARD_SETTINGS.daemonAutoPromote);

  let rawThreshold = source.daemonAutoPromoteMinTimeoutSec;
  if (rawThreshold === undefined) rawThreshold = source.daemonAutoPromoteMinTimeoutSeconds;
  if (rawThreshold === undefined) rawThreshold = environment.AGY_POWERTOOLS_DAEMON_AUTO_PROMOTE_MIN_TIMEOUT_SEC;
  let daemonAutoPromoteMinTimeoutSec = DEFAULT_GUARD_SETTINGS.daemonAutoPromoteMinTimeoutSec;
  if (typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)) {
    daemonAutoPromoteMinTimeoutSec = rawThreshold;
  } else if (typeof rawThreshold === 'string' && rawThreshold.trim() !== '' && Number.isFinite(Number(rawThreshold))) {
    daemonAutoPromoteMinTimeoutSec = Number(rawThreshold);
  }

  return { idleWakeupGuard, idleWakeupNotify, daemonAutoPromote, daemonAutoPromoteMinTimeoutSec };
}

function readSettingsSync(options = {}) {
  const directKeys = [
    'idleWakeupGuard',
    'idleWakeupNotify',
    'idleWakeupDesktopNotify',
    'daemonAutoPromote',
    'daemonAutoPromoteMinTimeoutSec'
  ];
  const directSource = options.settings ?? options.config ??
    (directKeys.some(key => Object.hasOwn(options, key)) ? options : null);
  if (directSource && typeof directSource === 'object' && !Array.isArray(directSource)) {
    return normalizeGuardSettings(directSource, options.env);
  }
  for (const reader of [options.readSettings, options.loadSettings]) {
    if (typeof reader !== 'function') continue;
    try {
      const value = reader();
      if (value && typeof value === 'object' && typeof value.then !== 'function') {
        return normalizeGuardSettings(value, options.env);
      }
    } catch {}
  }
  const env = options.env || process.env;
  const merged = {};
  const explicitSettingsPath = Boolean(
    options.settingsPath || env.AGY_POWERTOOLS_SETTINGS_PATH || env.AGY_POWERTOOLS_SETTINGS_FILE ||
    env.AGY_POWERTOOLS_CONFIG_PATH
  );
  const explicitDataOverride = Boolean(
    options.pluginDataDir || options.dataDir ||
    env.AGY_POWERTOOLS_PLUGIN_DATA_DIR || env.AGY_POWERTOOLS_DATA_DIR || env.AGY_POWERTOOLS_DATA ||
    env.PLUGIN_DATA || env.PLUGIN_DATA_DIR || env.ANTIGRAVITY_PLUGIN_DATA_DIR
  );
  if (!explicitSettingsPath && !explicitDataOverride) {
    try {
      let value;
      if (typeof settingsModule.loadSettings === 'function') value = settingsModule.loadSettings();
      else if (typeof settingsModule.readSettings === 'function') value = settingsModule.readSettings();
      if (value && typeof value === 'object' && typeof value.then !== 'function') Object.assign(merged, value);
    } catch {}
  }
  if (!explicitSettingsPath && Object.keys(merged).length === 0) {
    try {
      if (typeof settingsModule.createSettingsStore === 'function') {
        const value = settingsModule.createSettingsStore(resolvePluginDataDir(options)).get();
        if (value && typeof value === 'object') Object.assign(merged, value);
      }
    } catch {}
  }
  Object.assign(merged, readRawSettingsFile(options));
  return normalizeGuardSettings(merged, env);
}

function resolveConversationIds(payload, env = process.env) {
  const common = payload.common && typeof payload.common === 'object' ? payload.common : {};
  const direct = pickString(
    payload.conversationId, payload.conversation_id,
    payload.cascadeId, payload.cascade_id,
    common.conversationId, common.conversation_id,
    payload.sessionId, payload.session_id,
    env.ANTIGRAVITY_CONVERSATION_ID
  );
  const root = pickString(
    payload.rootConversationId, payload.root_conversation_id,
    common.rootConversationId, common.root_conversation_id,
    payload.parentConversationId, payload.parent_conversation_id,
    common.parentConversationId, common.parent_conversation_id,
    env.ANTIGRAVITY_ROOT_CONVERSATION_ID, env.ANTIGRAVITY_PARENT_CONVERSATION_ID,
    direct
  );
  return { direct, root };
}

function isSubagentPayload(payload, direct, root) {
  const common = payload.common && typeof payload.common === 'object' ? payload.common : {};
  const flags = [
    payload.isSubagent,
    payload.is_subagent,
    payload.subagent,
    common.isSubagent,
    common.is_subagent
  ];
  if (flags.some(value => value === true || value === 'true')) return true;
  const workspaceBucket = /^workspace:/i.test(String(direct || ''));
  return Boolean(
    !workspaceBucket &&
    direct && direct !== 'default' &&
    root && root !== 'default' &&
    direct !== root
  );
}

function isEntryInvocation(payload) {
  const value = payload.invocationNum ?? payload.invocation_num;
  return value === 0 || value === '0';
}

function parseInitialNumSteps(payload) {
  const raw = payload.initialNumSteps ?? payload.initial_num_steps;
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function resolveTranscriptPath(payload) {
  const common = payload.common && typeof payload.common === 'object' ? payload.common : {};
  const direct = pickString(
    payload.transcriptPath, payload.transcript_path,
    common.transcriptPath, common.transcript_path
  );
  if (direct) return direct;
  const artifact = pickString(
    payload.artifactDirectoryPath, payload.artifact_directory_path,
    payload.artifactDir, payload.artifact_dir,
    common.artifactDirectoryPath, common.artifact_directory_path
  );
  if (!artifact) return '';
  const candidates = [
    join(artifact, '.system_generated', 'logs', 'transcript.jsonl'),
    join(artifact, '.system_generated', 'logs', 'transcript_full.jsonl'),
    join(artifact, '.system_generated', 'transcript.jsonl'),
    join(artifact, '.system_generated', 'transcript_full.jsonl'),
    join(artifact, 'logs', 'transcript.jsonl'),
    join(artifact, 'logs', 'transcript_full.jsonl'),
    join(artifact, 'transcript.jsonl'),
    join(artifact, 'transcript_full.jsonl')
  ];
  return candidates.find(candidate => existsSync(candidate)) || candidates[0];
}

function normalizeDelayList(raw) {
  if (!Array.isArray(raw)) return null;
  return raw.map(Number).filter(value => Number.isFinite(value) && value >= 0).slice(0, 4);
}

function resolveFlushDelays(options, settings, env) {
  const fromOptions = normalizeDelayList(options.delays) ??
    normalizeDelayList(options.gapDelays) ??
    normalizeDelayList(options.flushDelays) ??
    normalizeDelayList(options.gapDelaysMs) ??
    normalizeDelayList(options.flushGapDelaysMs) ??
    normalizeDelayList(options.recheckDelaysMs);
  if (fromOptions !== null) return fromOptions;
  const fromSettings = normalizeDelayList(settings.idleWakeupFlushDelaysMs) ??
    normalizeDelayList(settings.idleWakeupFlushGapDelaysMs) ??
    normalizeDelayList(settings.idleWakeupRecheckDelaysMs);
  if (fromSettings !== null) return fromSettings;
  const envRaw = env.AGY_POWERTOOLS_IDLE_WAKEUP_FLUSH_DELAYS;
  if (typeof envRaw === 'string' && envRaw.trim()) {
    const parsed = normalizeDelayList(envRaw.split(',').map(part => part.trim()).filter(Boolean));
    if (parsed !== null) return parsed;
  }
  return [...DEFAULT_FLUSH_GAP_DELAYS];
}

function extractStepText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(part => extractStepText(part)).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    for (const key of ['text', 'content', 'user_input', 'userInput', 'value']) {
      const field = value[key];
      if (typeof field === 'string') return field;
      if (Array.isArray(field)) return extractStepText(field);
    }
  }
  return '';
}

function normalizeUserInputText(text) {
  const trimmed = String(text || '').trim();
  const match = trimmed.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  return (match ? match[1] : trimmed).trim();
}

function matchesCarriedUserInput(rawLastUserInput, steps) {
  const rawInput = rawLastUserInput.trim();
  if (!rawInput) return true;
  const prior = [...steps].reverse().find(step => step?.type === 'USER_INPUT');
  const priorText = extractStepText(prior?.user_input ?? prior?.userInput ?? prior?.content ?? prior?.text);
  const priorInput = normalizeUserInputText(priorText);
  return Boolean(priorInput) && priorInput === rawInput;
}

function toNonNegNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    const number = Number(value);
    return number >= 0 ? number : null;
  }
  return null;
}

function firstNumber(...values) {
  for (const value of values) {
    const number = toNonNegNumber(value);
    if (number !== null) return number;
  }
  return null;
}

function estimateStepContextTokens(step) {
  if (!step || typeof step !== 'object') return 0;
  const usage = [step.usage, step.usageMetadata, step.usage_metadata, step.message?.usage]
    .find(value => value && typeof value === 'object') || {};
  const direct = firstNumber(step.context_tokens, step.contextTokens, usage.context_tokens, usage.contextTokens);
  if (direct !== null && direct > 0) return Math.round(direct);
  const cacheRead = firstNumber(
    step.cache_read_tokens,
    step.cacheReadTokens,
    step.cache_read_input_tokens,
    usage.cache_read_tokens,
    usage.cacheReadTokens,
    usage.cache_read_input_tokens,
    usage.cachedContentTokenCount,
    usage.cached_content_token_count,
    usage.prompt_cache_hit_tokens,
    usage.input_tokens_details?.cached_tokens,
    usage.prompt_tokens_details?.cached_tokens
  ) ?? 0;
  const cacheCreate = firstNumber(
    step.cache_creation_tokens,
    step.cacheCreationTokens,
    step.cache_creation_input_tokens,
    usage.cache_creation_tokens,
    usage.cacheCreationTokens,
    usage.cache_creation_input_tokens
  ) ?? 0;
  const input = firstNumber(
    step.input_tokens,
    step.inputTokens,
    usage.input_tokens,
    usage.inputTokens,
    step.prompt_tokens,
    usage.prompt_tokens,
    usage.promptTokens,
    step.promptTokenCount,
    usage.promptTokenCount,
    usage.prompt_token_count
  );
  if (input !== null) return Math.round(input + cacheRead + cacheCreate);
  return Math.round(cacheRead + cacheCreate);
}

async function recordIdleWakeupBlockedSafe(conversationId, savedTokens, ts, options = {}) {
  try {
    const injected = options.cacheSessionState || options.sessionStateModule;
    const mod = injected || await import('../lib/cache-session-state.mjs');
    if (!mod || typeof mod.recordIdleWakeupBlocked !== 'function') return;
    const statePath = typeof mod.defaultSessionStatePath === 'function'
      ? mod.defaultSessionStatePath()
      : options.sessionStatePath;
    const result = mod.recordIdleWakeupBlocked(statePath, conversationId, { savedTokens, ts });
    if (result && typeof result.then === 'function') await result;
  } catch {}
}

function sanitizeNotificationText(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function notifyIdleWakeup(conversationId, options = {}) {
  const title = 'agy-powertools';
  const body = '已拦截后台空闲唤醒';
  const payload = { title, body, conversationId };
  if (typeof options.notify === 'function') {
    try {
      const result = options.notify(payload);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {}
    return;
  }
  try {
    const platform = options.platform || process.platform;
    const spawnImpl = options.spawn || spawn;
    let command = '';
    let args = [];
    if (platform === 'darwin') {
      const safeTitle = sanitizeNotificationText(title).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const safeBody = sanitizeNotificationText(body).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      command = 'osascript';
      args = ['-e', `display notification "${safeBody}" with title "${safeTitle}"`];
    } else if (platform === 'win32') {
      const safeTitle = sanitizeNotificationText(title).replace(/'/g, "''");
      const safeBody = sanitizeNotificationText(body).replace(/'/g, "''");
      const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(5000,'${safeTitle}','${safeBody}','Info'); Start-Sleep -Milliseconds 5500; $n.Dispose()`;
      command = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script];
    } else {
      command = 'notify-send';
      args = [sanitizeNotificationText(title), sanitizeNotificationText(body)];
    }
    const child = spawnImpl(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
  } catch {}
}

function resolveTimestamp(options = {}) {
  const raw = options.ts;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  return Date.now();
}

export async function handlePreInvocation(input, options = {}) {
  try {
    const payload = parsePayload(input);
    if (!payload) return {};
    const settings = readSettingsSync(options);
    if (settings.idleWakeupGuard === 'off') return {};
    if (!isEntryInvocation(payload)) return {};
    const env = options.env || process.env;
    const { direct: conversationId, root } = resolveConversationIds(payload, env);
    if (!conversationId || conversationId === 'default') return {};
    if (isSubagentPayload(payload, conversationId, root)) return {};
    const transcriptPath = resolveTranscriptPath(payload);
    if (!transcriptPath || !existsSync(transcriptPath)) return {};
    const initialNumSteps = parseInitialNumSteps(payload);
    const delays = resolveFlushDelays(options, settings, env);
    const readSteps = () => readTranscriptTail(transcriptPath, 131072, {
      preserveMalformed: true,
      hardCapBytes: 2 * 1024 * 1024
    });
    const steps = readSteps();
    const sleep = typeof options.sleep === 'function' ? options.sleep : undefined;
    const checked = recheckTranscriptAfterFlushGap(steps, initialNumSteps, readSteps, sleep, { delays });
    if (!matchesIdleWakeupAtEntry(checked, initialNumSteps, transcriptPath, conversationId)) return {};
    const rawLastUserInput = payload.lastUserInput ??
      payload.last_user_input ??
      payload.common?.lastUserInput ??
      payload.common?.last_user_input ??
      '';
    if (typeof rawLastUserInput !== 'string') return {};
    if (!matchesCarriedUserInput(rawLastUserInput, checked.steps)) return {};
    const lastPlanner = checked.steps.findLast(step => step?.type === 'PLANNER_RESPONSE');
    const savedTokens = estimateStepContextTokens(lastPlanner);
    const ts = resolveTimestamp(options);
    await recordIdleWakeupBlockedSafe(conversationId, savedTokens, ts, options);
    if (settings.idleWakeupGuard === 'block') {
      if (settings.idleWakeupNotify) notifyIdleWakeup(conversationId, options);
      return { terminationBehavior: 'terminate' };
    }
    return {};
  } catch {
    return {};
  }
}

function parseArgsObject(raw) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function canonicalRunCommand(name) {
  if (typeof name !== 'string') return '';
  const lower = name.trim().toLowerCase();
  if (!lower) return '';
  if (lower === 'run_command' || /(?:^|[_:/. -])run_command$/.test(lower)) return 'run_command';
  return '';
}

function extractToolCall(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const call = payload.toolCall ?? payload.tool_call ?? payload;
  const callObject = call && typeof call === 'object' ? call : payload;
  const rawName = callObject.name ?? callObject.toolName ?? callObject.tool_name ??
    payload.toolName ?? payload.tool_name ?? payload.name;
  const rawInput = callObject.args ?? callObject.arguments ?? callObject.toolInput ?? callObject.tool_input ??
    payload.toolInput ?? payload.tool_input ?? payload.args ?? payload.arguments;
  const args = rawInput == null ? {} : parseArgsObject(rawInput);
  if (!args) return null;
  const direct = canonicalRunCommand(rawName);
  if (direct) return { toolName: direct, args };
  const lowerName = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
  if (lowerName !== 'call_mcp_tool' && lowerName !== 'mcp_tool') return { toolName: '', args };
  const nestedName = args.ToolName ?? args.toolName ?? args.tool_name ?? args.name ?? args.mcpToolName ?? args.tool;
  if (canonicalRunCommand(nestedName) !== 'run_command') return { toolName: '', args };
  const nestedInput = args.Arguments ?? args.arguments ?? args.args ?? args.input;
  const nestedArgs = nestedInput == null ? args : parseArgsObject(nestedInput);
  return nestedArgs ? { toolName: 'run_command', args: nestedArgs } : null;
}

export function handlePreToolUse(input, options = {}) {
  try {
    const payload = parsePayload(input);
    if (!payload) return { decision: 'allow' };
    const settings = readSettingsSync(options);
    if (!settings.daemonAutoPromote || !(settings.daemonAutoPromoteMinTimeoutSec > 0)) {
      return { decision: 'allow' };
    }
    const matched = extractToolCall(payload);
    if (!matched || matched.toolName !== 'run_command') return { decision: 'allow' };
    const args = matched.args;
    if (DAEMON_ARG_KEYS.some(key => Object.hasOwn(args, key))) return { decision: 'allow' };
    const timeout = args.NotificationTimeoutSeconds ?? args.notificationTimeoutSeconds;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout)) return { decision: 'allow' };
    if (timeout < settings.daemonAutoPromoteMinTimeoutSec) return { decision: 'allow' };
    return { decision: 'allow', overwrite: { IsDaemon: true } };
  } catch {
    return { decision: 'allow' };
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const current = fileURLToPath(import.meta.url);
    const normalize = value => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
    return normalize(entry) === normalize(current);
  } catch {
    return false;
  }
}

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

async function main() {
  const event = process.argv[2] || '';
  let output;
  try {
    const raw = await readStdinText();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    if (event === 'PreToolUse') output = handlePreToolUse(payload);
    else if (event === 'PreInvocation') output = await handlePreInvocation(payload);
    else output = {};
  } catch {
    output = event === 'PreToolUse' ? { decision: 'allow' } : {};
  }
  process.stdout.write(JSON.stringify(output) + '\n');
}

if (isDirectRun()) await main();
