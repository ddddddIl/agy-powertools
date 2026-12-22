import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { atomicWriteJson } from './atomic-fs.mjs';
import { antigravityUserDataDir } from './paths.mjs';
import { redactSensitiveText } from './sensitive-text.mjs';
import { localizeLocaleText, matchLocale } from './locales/index.mjs';
import { toZhTw } from './zh-tw.mjs';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const RETENTION_MS = 24 * HOUR;
const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_COLD_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_EVENTS = 4096;
const MAX_CLI_FILES = 16;
const BOUNDARY_BYTES = 64;
const NEARBY_MS = 10_000;
const INVOCATION_MS = 120_000;
const RECENT_EVENT_LIMIT = 20;
const STATE_VERSION = 1;
const MAX_SEEN_EVENTS = 8192;
const MAX_RECENT_HEAVY = 256;
const MAX_STATE_FILES = 32;
const NOTIFY_COOLDOWN_MS = 30 * MINUTE;
const NOTIFY_RETENTION_MS = 7 * DAY;
const MAX_NOTIFY_RECORDS = 16;
const MONITORS = 'sir_flash_lite|severe_internal_risks_agy';
const HEADER = /^(?:ERROR: logging before google\.Init: )?[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\d*\s+(?:(\d+)\s+)?\S+\.go:\d+\] (.*)$/;
const GLOG_HEADER = /(?:ERROR: logging before google\.Init: )?[IWEF]\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+(?:\d+\s+)?[A-Za-z0-9_.-]+\.go:\d+\]/g;
const MONITOR_LINE = new RegExp(`^(?:LLM Monitor (${MONITORS}): (.*)|Monitor (${MONITORS})(?: |: )(.*))$`);
const TOOL_FINISH = /^Monitor agy_tool_safety FINISHED: triggered=(true|false)(?:, reason=("(?:[^"\\]|\\.)*"|[^,]+))?(?:,.*)?$/;
const RATE_LIMIT = /\bRESOURCE_EXHAUSTED\b|\bToo Many Requests\b|\b(?:code|status(?: code)?|http)[\s:=]+429\b|^429(?:\s|$)/i;
const GENERIC_RATE_LIMIT = /^(?:(?:LLM (?:call|request) failed: |error: )?(?:rpc error: )?(?:code\s*[:=]?\s*|(?:http|status(?: code)?)[\s:=]+))?(?:RESOURCE_EXHAUSTED\b|429\b|Too Many Requests\b)/i;
const DURATION = /(?:^|[,\s])duration=([0-9.]+(?:ns|µs|us|ms|s))\b/;
const PARENT_FAILED = /parent\s+sir_flash_lite\s+failed,\s*running it anyway/i;
const EVALUATION = /^Evaluation complete\. Triggered: (true|false)\b/;
const STREAM = /streamGenerateContent/;
const TRIGGER_CODES = new Set(['allowed_tool', 'unquoted_shell_operators', 'unknown_command', 'absolute_path', 'unsupported_tool']);

const DEFAULT_RISK_CONFIG = Object.freeze({
  windowHours: 5,
  precheckWarnCount: 3500,
  precheckLimit: 4400,
  heavyBurstCount: 3,
  heavyBurstWindowMin: 5,
  stickyCharThreshold: 150000,
  heavyStreakCount: 3,
  heavyVolumeCalls: 4,
  heavyCriticalCount: 6,
  heavyCriticalChars: 1_000_000
});

const RISK_ACTIONS = Object.freeze({
  newChat: Object.freeze({ code: 'start_new_chat' }),
  pause: Object.freeze({ code: 'pause_parallel_tasks' }),
  split: Object.freeze({ code: 'split_tasks' }),
  reduce: Object.freeze({ code: 'reduce_concurrent_tasks' }),
  batch: Object.freeze({ code: 'batch_edits' })
});

function timestamp(parts, reference) {
  const [, month, day, hour, minute, second, millis] = parts;
  const year = new Date(reference).getFullYear();
  let best = NaN;
  for (const candidateYear of [year, year - 1, year + 1]) {
    const date = new Date(candidateYear, +month - 1, +day, +hour, +minute, +second, +millis);
    if (date.getMonth() !== +month - 1 || date.getDate() !== +day || +hour > 23 || +minute > 59 || +second > 59) continue;
    if (!Number.isFinite(best) || Math.abs(+date - reference) < Math.abs(best - reference)) best = +date;
  }
  return best;
}

function sanitizeEventText(value, max) {
  if (typeof value !== 'string') return '';
  return redactSensitiveText(value).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function toolReason(raw) {
  let value = sanitizeEventText(raw, 160);
  if (value.startsWith('"')) {
    try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
  }
  value = sanitizeEventText(value, 160);
  const match = /^unsupported_tool:\s*(.+)$/.exec(value);
  if (match) return { reason: 'unsupported_tool', tool: sanitizeEventText(match[1], 80) };
  if (TRIGGER_CODES.has(value)) return { reason: value };
  return { reason: 'other' };
}

function parseDurationMs(action) {
  const match = DURATION.exec(action || '');
  if (!match) return 0;
  const value = Number(match[1].replace(/(?:ns|µs|us|ms|s)$/i, ''));
  if (!Number.isFinite(value) || value < 0) return 0;
  const unit = /(ns|µs|us|ms|s)$/i.exec(match[1])?.[1].toLowerCase();
  if (unit === 'ns') return value / 1e6;
  if (unit === 'µs' || unit === 'us') return value / 1e3;
  if (unit === 'ms') return value;
  return value * 1000;
}

function splitInterleavedGlogLine(line) {
  if (!line) return [line];
  const starts = [];
  const pattern = new RegExp(GLOG_HEADER.source, 'g');
  let match;
  while ((match = pattern.exec(line))) {
    starts.push(match.index);
    if (!match[0].length) pattern.lastIndex++;
  }
  if (starts.length <= 1) return [line];
  const parts = [];
  if (starts[0] > 0) {
    const lead = line.slice(0, starts[0]).trim();
    if (lead) parts.push(lead);
  }
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : line.length;
    const part = line.slice(starts[i], end).trim();
    if (part) parts.push(part);
  }
  return parts;
}

function createIndex(stat, reference) {
  return {
    ino: stat.ino, birthtimeMs: stat.birthtimeMs, mtimeMs: NaN, ctimeMs: NaN, size: 0, offset: 0,
    boundary: Buffer.alloc(0), partial: Buffer.alloc(0), discardLine: false,
    reference, sequence: 0, states: new Map(), events: [], first: 0,
    recognizedLines: 0, unmatchedLines: 0, oversizedLines: 0,
    droppedStart: Infinity, droppedEnd: -Infinity, longLines: false,
    path: null, truncated: false, truncationCounted: false, coldTruncated: false
  };
}

function addEvent(index, event) {
  index.events.push(event);
  if (index.events.length - index.first > MAX_EVENTS) {
    const dropped = index.events[index.first++];
    index.droppedStart = Math.min(index.droppedStart, dropped.at);
    index.droppedEnd = Math.max(index.droppedEnd, dropped.at);
    if (index.first === 256) {
      index.events = index.events.slice(index.first);
      index.first = 0;
    }
  }
  return event;
}

function attributeRateLimit(index, call, at, sequence, thread) {
  if (!call || call.rateLimited) return false;
  call.rateLimited = true;
  call.recentDirty = true;
  addEvent(index, { at: call.at, sequence, thread, kind: 'rateLimit', stage: call.kind === 'stage3' ? 'stage3' : 'stage2' });
  return true;
}

function recent(entry, at, sequence, maxMs, maxLines) {
  return entry && entry.at <= at && at - entry.at <= maxMs && sequence - entry.sequence >= 0 && sequence - entry.sequence <= maxLines;
}

function uniquelyNearby(index, kind, at, sequence, thread, predicate = () => true) {
  const candidates = [];
  for (let i = index.events.length - 1; i >= index.first; i--) {
    const event = index.events[i];
    if (sequence - event.sequence > 32) break;
    if (event.kind === kind && recent(event, at, sequence, NEARBY_MS, 32) && predicate(event)) candidates.push(event);
  }
  const sameThread = thread ? candidates.filter(event => event.thread === thread) : [];
  if (sameThread.length === 1) return sameThread[0];
  if (sameThread.length > 1) return null;
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    const [first, second] = candidates.sort((a, b) => (at - a.at) - (at - b.at) || (sequence - a.sequence) - (sequence - b.sequence));
    if (first.at > second.at) return first;
  }
  return null;
}

function parseLine(index, line) {
  const sequence = ++index.sequence;
  const header = HEADER.exec(line);
  if (!header) {
    index.unmatchedLines++;
    return;
  }
  const at = timestamp(header, index.reference);
  if (!Number.isFinite(at)) {
    index.unmatchedLines++;
    return;
  }
  index.reference = at;
  const [, , , , , , , thread, message] = header;
  for (const [key, state] of index.states) {
    if (!recent(state, at, sequence, INVOCATION_MS, 512)) index.states.delete(key);
  }
  const finish = TOOL_FINISH.exec(message);
  if (finish) {
    index.recognizedLines++;
    if (thread) index.states.delete(thread);
    if (finish[1] === 'true') {
      addEvent(index, { at, sequence, thread, kind: 'trigger', ...(finish[2] ? toolReason(finish[2]) : { reason: 'other' }) });
    }
    return;
  }
  const match = MONITOR_LINE.exec(message);
  if (!match) {
    if (PARENT_FAILED.test(message)) {
      index.recognizedLines++;
      const call = uniquelyNearby(index, 'stage3', at, sequence, thread, event => !event.parentFailed);
      if (call) { call.parentFailed = true; call.recentDirty = true; }
      addEvent(index, { at, sequence, thread, kind: 'parentFailed', paired: Boolean(call) });
      return;
    }
    if (STREAM.test(message)) {
      index.recognizedLines++;
      const state = thread ? index.states.get(thread) : null;
      const call = state?.call;
      addEvent(index, { at, sequence, thread, kind: 'stream', stage: call?.kind || 'main' });
      if (call && RATE_LIMIT.test(message)) attributeRateLimit(index, call, at, sequence, thread);
      return;
    }
    if (thread && GENERIC_RATE_LIMIT.test(message)) {
      index.recognizedLines++;
      const state = index.states.get(thread);
      if (state?.call) attributeRateLimit(index, state.call, at, sequence, thread);
      return;
    }
    index.unmatchedLines++;
    if (thread) {
      const state = index.states.get(thread);
      if (state) delete state.call;
    }
    return;
  }
  index.recognizedLines++;
  const monitor = match[1] || match[3];
  const action = match[2] ?? match[4];
  const stage = monitor === 'sir_flash_lite' ? 'stage2' : 'stage3';
  const key = thread || monitor;
  const existing = index.states.get(key);
  const state = existing?.monitor === monitor ? existing : { monitor };
  if (action.startsWith('FINISHED:')) {
    const durationMs = parseDurationMs(action);
    if (durationMs > 0) {
      addEvent(index, { at, sequence, thread, kind: 'duration', stage, durationMs });
      const call = uniquelyNearby(index, stage, at, sequence, thread, event => !Number.isFinite(event.durationMs));
      if (call) { call.durationMs = Math.round(durationMs); call.recentDirty = true; }
    }
    index.states.delete(key);
    return;
  }
  if (action === 'SKIPPED' && stage === 'stage3') {
    addEvent(index, { at, sequence, thread, kind: 'skipped' });
    return;
  }
  if (stage === 'stage3' && PARENT_FAILED.test(action)) {
    const call = uniquelyNearby(index, 'stage3', at, sequence, thread, event => !event.parentFailed);
    if (call) { call.parentFailed = true; call.recentDirty = true; }
    addEvent(index, { at, sequence, thread, kind: 'parentFailed', paired: Boolean(call) });
    return;
  }
  const length = /^Trajectory formatted, length: (\d+)$/.exec(action);
  if (length) {
    const pending = recent(state.pending, at, sequence, NEARBY_MS, 32);
    state.pending = { at, sequence, length: Number(length[1]), ambiguous: !thread && Boolean(pending) };
    if (!thread && state.call) state.overlapping = true;
    delete state.call;
  } else if (/^Calling LLM \(model: [^)]+\)$/.test(action)) {
    const pending = state.pending;
    const paired = recent(pending, at, sequence, NEARBY_MS, 32) && !pending.ambiguous && Number.isSafeInteger(pending.length);
    delete state.pending;
    if (!thread && state.call) state.overlapping = true;
    const parent = stage === 'stage3' ? uniquelyNearby(index, 'stage2', at, sequence, thread, event => !event.escalated) : null;
    const parentFailure = stage === 'stage3' ? uniquelyNearby(index, 'parentFailed', at, sequence, thread, event => !event.paired) : null;
    if (parent) parent.escalated = true;
    if (parentFailure) parentFailure.paired = true;
    const trigger = parent?.trigger || uniquelyNearby(index, 'trigger', at, sequence, thread, event => !event.claimed);
    if (trigger) trigger.claimed = true;
    state.call = addEvent(index, {
      at, sequence, thread, kind: stage, length: paired ? pending.length : null, rateLimited: false, durationMs: null,
      trigger, parentFailed: Boolean(parentFailure || parent?.rateLimited)
    });
  } else if (EVALUATION.test(action)) {
    const triggered = /Triggered: true/.test(action);
    addEvent(index, { at, sequence, thread, kind: 'evaluation', stage, triggered });
    index.states.delete(key);
    return;
  } else if (RATE_LIMIT.test(action)) {
    let call = !state.overlapping ? state.call : null;
    if (!call && !state.overlapping && !existing) {
      const candidates = [...index.states.values()].filter(candidate => candidate.monitor === monitor && candidate.call && !candidate.overlapping);
      if (candidates.length === 1) call = candidates[0].call;
    }
    if (call) attributeRateLimit(index, call, at, sequence, thread);
    return;
  } else if (!existing || existing.monitor !== monitor) {
    return;
  }
  Object.assign(state, { at, sequence });
  index.states.set(key, state);
}

function consume(index, bytes) {
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    const segment = bytes.subarray(start, end);
    if (!index.discardLine && index.partial.length + segment.length <= MAX_LINE_BYTES) {
      if (newline === -1) {
        index.partial = Buffer.concat([index.partial, segment]);
      } else {
        const line = index.partial.length ? Buffer.concat([index.partial, segment]) : segment;
        const text = line.toString('utf8').replace(/\r$/, '');
        for (const part of splitInterleavedGlogLine(text)) parseLine(index, part);
      }
    } else if (!index.discardLine) {
      index.longLines = true;
      index.oversizedLines++;
      index.discardLine = true;
      index.sequence++;
      index.partial = Buffer.alloc(0);
    }
    if (newline === -1) break;
    index.partial = Buffer.alloc(0);
    index.discardLine = false;
    start = end + 1;
  }
}

async function readBytes(file, length, position) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

async function fileExists(file) {
  if (!file) return false;
  try { return (await stat(file)).isFile(); } catch { return false; }
}

function recentEventId(event, fileId) {
  return `${fileId || ''}:${event.at}:${event.sequence}:${event.thread ?? ''}:${event.kind}:${event.stage ?? ''}`;
}

function legacyRecentKey(item) {
  return `legacy:${item?.at ?? ''}:${item?.monitor ?? ''}:${item?.stage ?? ''}:${item?.kind ?? ''}:${item?.reason ?? ''}:${item?.tool ?? ''}`;
}

function recentEventKey(item) {
  return item && typeof item.id === 'string' && item.id ? item.id : legacyRecentKey(item);
}

function sameRecentItem(first, second) {
  return JSON.stringify(first) === JSON.stringify(second);
}

function toRecentEvent(event, fileId) {
  const id = recentEventId(event, fileId);
  if (event.kind === 'trigger') {
    const reason = sanitizeEventText(event.reason, 120);
    const tool = sanitizeEventText(event.tool, 80);
    return {
      id, at: event.at, monitor: 'agy_tool_safety', stage: 'stage1', kind: 'trigger',
      ...(reason ? { reason } : {}),
      ...(tool ? { tool } : {})
    };
  }
  if (event.kind === 'stage2' || event.kind === 'stage3') {
    const reason = sanitizeEventText(event.trigger?.reason, 120);
    const tool = sanitizeEventText(event.trigger?.tool, 80);
    return {
      id,
      at: event.at,
      monitor: event.kind === 'stage2' ? 'sir_flash_lite' : 'severe_internal_risks_agy',
      stage: event.kind,
      kind: 'call',
      rateLimited: Boolean(event.rateLimited),
      ...(event.length !== null ? { estimatedInputTokens: Math.round(event.length / 4) } : {}),
      ...(Number.isFinite(event.durationMs) ? { durationMs: Math.round(event.durationMs) } : {}),
      ...(event.parentFailed ? { parentFailed: true } : {}),
      ...(reason ? { reason } : {}),
      ...(tool ? { tool } : {})
    };
  }
  if (event.kind === 'skipped' || event.kind === 'parentFailed') {
    return { id, at: event.at, monitor: 'severe_internal_risks_agy', stage: 'stage3', kind: event.kind };
  }
  return null;
}

function emptyStage() {
  return { calls: 0, callsWithLength: 0, estimatedInputTokens: 0, rateLimited: 0, durationMs: 0, triggeredTrue: 0, triggeredFalse: 0 };
}

function emptyStage3() {
  return { ...emptyStage(), skipped: 0, parentFailed: 0 };
}

function emptyStream() {
  return { main: 0, precheck: 0, heavy: 0 };
}

function emptyBucket() {
  return { stage1: { reasons: {} }, stage2: emptyStage(), stage3: emptyStage3(), stream: emptyStream() };
}

function emptyState() {
  return {
    version: STATE_VERSION, updatedAt: 0, lastEventAt: 0, clearedCount: 0,
    buckets: {}, recentHeavy: [], recentEvents: [], files: {}, seen: {}
  };
}

function sanitizeReasonKey(key) {
  let reason = key;
  let tool = '';
  try {
    const parsed = JSON.parse(key);
    if (Array.isArray(parsed)) {
      reason = parsed[0] ?? 'other';
      tool = parsed[1] ?? '';
    }
  } catch {}
  return JSON.stringify([sanitizeEventText(String(reason), 120) || 'other', sanitizeEventText(String(tool), 80)]);
}

function sanitizeCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') return cursor;
  let boundary = typeof cursor.boundary === 'string' ? cursor.boundary : '';
  let partial = typeof cursor.partial === 'string' ? cursor.partial : '';
  try {
    const text = boundary ? Buffer.from(boundary, 'base64').toString('utf8') : '';
    if (text && redactSensitiveText(text) !== text) boundary = '';
  } catch { boundary = ''; }
  try {
    const text = partial ? Buffer.from(partial, 'base64').toString('utf8') : '';
    if (text && redactSensitiveText(text) !== text) partial = '';
  } catch { partial = ''; }
  return { ...cursor, boundary, partial };
}

function sanitizeState(state) {
  const buckets = {};
  for (const [key, bucket] of Object.entries(state.buckets || {})) {
    const reasons = {};
    for (const [reasonKey, count] of Object.entries(bucket?.stage1?.reasons || {})) {
      const n = Number(count);
      if (!(n > 0)) continue;
      const nextKey = sanitizeReasonKey(reasonKey);
      reasons[nextKey] = (reasons[nextKey] || 0) + n;
    }
    buckets[key] = {
      stage1: { reasons },
      stage2: { ...emptyStage(), ...(bucket?.stage2 || {}) },
      stage3: { ...emptyStage3(), ...(bucket?.stage3 || {}) },
      stream: { ...emptyStream(), ...(bucket?.stream || {}) }
    };
  }
  const recentEvents = (state.recentEvents || []).map(event => ({
    ...event,
    ...(typeof event?.reason === 'string' ? { reason: sanitizeEventText(event.reason, 120) } : {}),
    ...(typeof event?.tool === 'string' ? { tool: sanitizeEventText(event.tool, 80) } : {})
  }));
  const files = Object.fromEntries(Object.entries(state.files || {}).map(([path, cursor]) => [path, sanitizeCursor(cursor)]));
  return { ...state, clearedCount: Number(state.clearedCount) || 0, buckets, recentEvents, files };
}

function normalizeState(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION) return state;
  state.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  state.lastEventAt = Number.isFinite(raw.lastEventAt) ? raw.lastEventAt : 0;
  state.clearedCount = Number.isFinite(raw.clearedCount) && raw.clearedCount > 0 ? raw.clearedCount : 0;
  if (raw.buckets && typeof raw.buckets === 'object' && !Array.isArray(raw.buckets)) {
    for (const [key, value] of Object.entries(raw.buckets)) {
      const minute = Number(key);
      if (!Number.isFinite(minute) || !value || typeof value !== 'object') continue;
      const bucket = emptyBucket();
      const reasons = value.stage1?.reasons;
      if (reasons && typeof reasons === 'object' && !Array.isArray(reasons)) {
        for (const [reasonKey, count] of Object.entries(reasons)) {
          const n = Number(count);
          if (Number.isFinite(n) && n > 0) bucket.stage1.reasons[reasonKey] = n;
        }
      }
      for (const stageKey of ['stage2', 'stage3']) {
        const source = value[stageKey];
        if (!source || typeof source !== 'object') continue;
        for (const field of ['calls', 'callsWithLength', 'estimatedInputTokens', 'rateLimited', 'durationMs', 'triggeredTrue', 'triggeredFalse']) {
          const n = Number(source[field]);
          if (Number.isFinite(n) && n > 0) bucket[stageKey][field] = n;
        }
      }
      for (const field of ['skipped', 'parentFailed']) {
        const n = Number(value.stage3?.[field]);
        if (Number.isFinite(n) && n > 0) bucket.stage3[field] = n;
      }
      for (const field of ['main', 'precheck', 'heavy']) {
        const n = Number(value.stream?.[field]);
        if (Number.isFinite(n) && n > 0) bucket.stream[field] = n;
      }
      state.buckets[key] = bucket;
    }
  }
  if (Array.isArray(raw.recentHeavy)) {
    state.recentHeavy = raw.recentHeavy
      .filter(item => item && Number.isFinite(item.at))
      .map(item => ({ at: item.at, length: Number.isFinite(item.length) ? item.length : null }))
      .sort((a, b) => a.at - b.at)
      .slice(-MAX_RECENT_HEAVY);
  }
  if (Array.isArray(raw.recentEvents)) {
    state.recentEvents = mergeRecentEvents([], raw.recentEvents
      .filter(item => item && typeof item === 'object' && Number.isFinite(item.at)));
  }
  if (raw.files && typeof raw.files === 'object' && !Array.isArray(raw.files)) {
    for (const [filePath, cursor] of Object.entries(raw.files)) {
      if (!cursor || typeof cursor !== 'object' || !Number.isFinite(cursor.offset) || cursor.offset < 0) continue;
      state.files[filePath] = {
        offset: cursor.offset,
        size: Number.isFinite(cursor.size) ? cursor.size : cursor.offset,
        mtimeMs: Number.isFinite(cursor.mtimeMs) ? cursor.mtimeMs : 0,
        ctimeMs: Number.isFinite(cursor.ctimeMs) ? cursor.ctimeMs : 0,
        ino: Number.isFinite(cursor.ino) ? cursor.ino : 0,
        birthtimeMs: Number.isFinite(cursor.birthtimeMs) ? cursor.birthtimeMs : 0,
        boundary: typeof cursor.boundary === 'string' ? cursor.boundary : '',
        partial: typeof cursor.partial === 'string' ? cursor.partial : '',
        discardLine: cursor.discardLine === true,
        fileId: typeof cursor.fileId === 'string' ? cursor.fileId : undefined,
        reference: Number.isFinite(cursor.reference) ? cursor.reference : 0,
        recognizedLines: Number.isFinite(cursor.recognizedLines) ? cursor.recognizedLines : 0,
        unmatchedLines: Number.isFinite(cursor.unmatchedLines) ? cursor.unmatchedLines : 0,
        oversizedLines: Number.isFinite(cursor.oversizedLines) ? cursor.oversizedLines : 0
      };
    }
  }
  if (raw.seen && typeof raw.seen === 'object' && !Array.isArray(raw.seen)) {
    for (const [key, at] of Object.entries(raw.seen)) {
      const ts = Number(at);
      if (Number.isFinite(ts)) state.seen[key] = ts;
    }
  }
  return sanitizeState(state);
}

function hasPersistedData(state) {
  return state.lastEventAt > 0 || Object.keys(state.buckets).length > 0 || state.recentEvents.length > 0;
}

function bucketFor(state, at) {
  const key = String(Math.floor(at / MINUTE));
  let bucket = state.buckets[key];
  if (!bucket) {
    bucket = emptyBucket();
    state.buckets[key] = bucket;
  }
  return bucket;
}

function pushRecentEvent(list, event, fileId) {
  const item = toRecentEvent(event, fileId);
  if (!item) return false;
  const previous = list.map(entry => ({ ...entry }));
  const key = recentEventKey(item);
  const legacy = item.id ? legacyRecentKey(item) : null;
  const matches = [];
  for (let i = 0; i < list.length; i++) {
    const entryKey = recentEventKey(list[i]);
    if (entryKey === key || (legacy && !list[i]?.id && legacyRecentKey(list[i]) === legacy)) matches.push(i);
  }
  if (matches.length === 1 && sameRecentItem(list[matches[0]], item)) return false;
  if (matches.length) {
    list[matches[0]] = item;
    for (let i = matches.length - 1; i >= 1; i--) list.splice(matches[i], 1);
  } else {
    list.push(item);
  }
  list.sort((a, b) => b.at - a.at);
  if (list.length > RECENT_EVENT_LIMIT) list.length = RECENT_EVENT_LIMIT;
  if (list.length !== previous.length) return true;
  return list.some((entry, i) => !sameRecentItem(entry, previous[i]));
}

function foldEvent(state, event, fileId) {
  state.lastEventAt = Math.max(state.lastEventAt || 0, event.at);
  if (event.kind === 'trigger') {
    const bucket = bucketFor(state, event.at);
    const key = JSON.stringify([event.reason || 'other', event.tool || '']);
    bucket.stage1.reasons[key] = (bucket.stage1.reasons[key] || 0) + 1;
  } else if (event.kind === 'skipped' || event.kind === 'parentFailed') {
    bucketFor(state, event.at).stage3[event.kind]++;
  } else if (event.kind === 'evaluation') {
    const bucket = bucketFor(state, event.at);
    const stage = event.stage === 'stage2' ? bucket.stage2 : bucket.stage3;
    if (event.triggered) stage.triggeredTrue++;
    else stage.triggeredFalse++;
  } else if (event.kind === 'duration') {
    const bucket = bucketFor(state, event.at);
    const stage = event.stage === 'stage2' ? bucket.stage2 : bucket.stage3;
    stage.durationMs += event.durationMs;
  } else if (event.kind === 'stream') {
    const stream = bucketFor(state, event.at).stream;
    if (event.stage === 'stage2') stream.precheck++;
    else if (event.stage === 'stage3') stream.heavy++;
    else stream.main++;
  } else if (event.kind === 'rateLimit') {
    const bucket = bucketFor(state, event.at);
    const stage = event.stage === 'stage3' ? bucket.stage3 : bucket.stage2;
    stage.rateLimited++;
  } else if (event.kind === 'stage2' || event.kind === 'stage3') {
    const bucket = bucketFor(state, event.at);
    const stage = event.kind === 'stage2' ? bucket.stage2 : bucket.stage3;
    stage.calls++;
    if (event.length !== null) {
      stage.callsWithLength++;
      stage.estimatedInputTokens += Math.round(event.length / 4);
    }
    if (event.kind === 'stage3') {
      state.recentHeavy.push({ at: event.at, length: event.length });
      if (state.recentHeavy.length > MAX_RECENT_HEAVY * 2) state.recentHeavy = state.recentHeavy.slice(-MAX_RECENT_HEAVY);
    }
  }
  pushRecentEvent(state.recentEvents, event, fileId);
}

function bucketHasData(bucket) {
  return Object.keys(bucket?.stage1?.reasons || {}).length > 0 ||
    ['stage2', 'stage3'].some(key => {
      const stage = bucket?.[key];
      return stage && ['calls', 'callsWithLength', 'estimatedInputTokens', 'rateLimited', 'durationMs', 'triggeredTrue', 'triggeredFalse', 'skipped', 'parentFailed']
        .some(field => Number(stage[field]) > 0);
    }) ||
    ['main', 'precheck', 'heavy'].some(field => Number(bucket?.stream?.[field]) > 0);
}

function pruneState(state, now) {
  let changed = false;
  const cutoff = now - RETENTION_MS;
  const minMinute = Math.floor(cutoff / MINUTE);
  for (const key of Object.keys(state.buckets)) {
    const minute = Number(key);
    if (!Number.isFinite(minute) || minute < minMinute || !bucketHasData(state.buckets[key])) {
      delete state.buckets[key];
      changed = true;
    }
  }
  const heavy = state.recentHeavy.filter(item => item.at >= cutoff);
  if (heavy.length !== state.recentHeavy.length) {
    state.recentHeavy = heavy;
    changed = true;
  }
  state.recentHeavy.sort((a, b) => a.at - b.at);
  if (state.recentHeavy.length > MAX_RECENT_HEAVY) {
    state.recentHeavy = state.recentHeavy.slice(-MAX_RECENT_HEAVY);
    changed = true;
  }
  for (const [key, at] of Object.entries(state.seen)) {
    if (!Number.isFinite(at) || at < cutoff) {
      delete state.seen[key];
      changed = true;
    }
  }
  const seenKeys = Object.keys(state.seen);
  if (seenKeys.length > MAX_SEEN_EVENTS) {
    seenKeys.sort((a, b) => state.seen[a] - state.seen[b]);
    for (const key of seenKeys.slice(0, seenKeys.length - MAX_SEEN_EVENTS)) delete state.seen[key];
    changed = true;
  }
  const fileEntries = Object.entries(state.files);
  if (fileEntries.length > MAX_STATE_FILES) {
    fileEntries.sort((a, b) => (b[1].mtimeMs || 0) - (a[1].mtimeMs || 0));
    state.files = Object.fromEntries(fileEntries.slice(0, MAX_STATE_FILES));
    changed = true;
  }
  return changed;
}

function mergeRecentEvents(first, second) {
  const merged = new Map();
  const put = item => {
    if (!item || typeof item !== 'object') return;
    const key = recentEventKey(item);
    if (item.id) {
      const legacy = legacyRecentKey(item);
      for (const existingKey of merged.keys()) {
        if (!existingKey.startsWith('legacy:')) continue;
        if (legacyRecentKey(merged.get(existingKey)) === legacy) merged.delete(existingKey);
      }
    }
    merged.set(key, item);
  };
  for (const item of first || []) put(item);
  for (const item of second || []) put(item);
  return [...merged.values()].sort((a, b) => b.at - a.at).slice(0, RECENT_EVENT_LIMIT);
}

function summarizeDiagnostics(snapshot, store) {
  const events = [];
  let recognizedLines = 0;
  let unmatchedLines = 0;
  let oversizedLines = 0;
  let truncated = false;
  for (const index of snapshot.indexes) {
    recognizedLines += index.recognizedLines;
    unmatchedLines += index.unmatchedLines;
    oversizedLines += index.oversizedLines;
    truncated ||= index.truncated || index.coldTruncated;
    for (let i = index.first; i < index.events.length; i++) events.push({ event: index.events[i], fileId: index.fileId });
  }
  events.sort((a, b) => b.event.at - a.event.at || b.event.sequence - a.event.sequence);
  const indexedRecent = events.slice(0, RECENT_EVENT_LIMIT)
    .map(({ event, fileId }) => toRecentEvent(event, fileId))
    .filter(Boolean);
  const recentEvents = store ? mergeRecentEvents(store.state.recentEvents, indexedRecent) : indexedRecent;
  const filesScanned = snapshot.indexes.length;
  const persisted = Boolean(store && store.state.lastEventAt > 0);
  const incomplete = snapshot.incomplete || snapshot.indexes.some(index => index.longLines || index.coldTruncated || index.droppedStart !== Infinity);
  const clearedCount = Number(store?.state.clearedCount) || 0;
  return {
    parseStatus: filesScanned === 0
      ? (snapshot.readError ? 'error' : 'not_detected')
      : recognizedLines > 0 || persisted ? 'ok' : 'no_safety_events',
    clearedCount,
    truncated,
    oversizedLines,
    sources: {
      filesScanned,
      logFound: snapshot.logFound,
      mainLogFound: snapshot.mainLogFound,
      recognizedLines,
      unmatchedLines,
      oversizedLines,
      truncated,
      clearedCount,
      incomplete,
      ...(store ? { restoredFromPersistence: store.restored || (store.truncated && hasPersistedData(store.state)) } : {})
    },
    recentEvents,
    lastEventAt: Math.max(events.length ? events[0].event.at : 0, store?.state.lastEventAt || 0)
  };
}

async function startupAnchor(mainLog, mtimeMs) {
  if (!mainLog) return mtimeMs;
  try {
    const file = await open(mainLog, 'r');
    try {
      const { size } = await file.stat();
      const length = Math.min(size, CHUNK_BYTES);
      const tail = (await readBytes(file, length, size - length)).toString('utf8');
      const timestamps = [...tail.matchAll(/^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?).*\b(?:starting|started|startup|launching)\b/gim)];
      const anchor = Date.parse(timestamps.at(-1)?.[1]);
      if (Number.isFinite(anchor) && Math.abs(anchor - mtimeMs) < 180 * DAY) return anchor;
    } finally { await file.close(); }
  } catch { /* File mtime supplies the year when the startup log is unavailable. */ }
  return mtimeMs;
}

async function restoreCursor(file, stat, saved) {
  if (!saved || typeof saved !== 'object') return null;
  if (!Number.isFinite(saved.offset) || saved.offset < 0) return null;
  if (saved.ino !== stat.ino || saved.birthtimeMs !== stat.birthtimeMs) return null;
  if (stat.size < saved.offset) return null;
  const boundary = typeof saved.boundary === 'string' ? Buffer.from(saved.boundary, 'base64') : Buffer.alloc(0);
  if (boundary.length) {
    const current = await readBytes(file, boundary.length, saved.offset - boundary.length);
    if (!current.equals(boundary)) return null;
  }
  const index = createIndex(stat, Number.isFinite(saved.reference) ? saved.reference : stat.mtimeMs);
  index.offset = saved.offset;
  index.size = saved.offset;
  index.mtimeMs = stat.mtimeMs;
  index.ctimeMs = stat.ctimeMs;
  index.boundary = boundary;
  index.partial = typeof saved.partial === 'string' ? Buffer.from(saved.partial, 'base64') : Buffer.alloc(0);
  index.discardLine = saved.discardLine === true;
  index.fileId = typeof saved.fileId === 'string' ? saved.fileId : undefined;
  index.recognizedLines = Number.isFinite(saved.recognizedLines) ? saved.recognizedLines : 0;
  index.unmatchedLines = Number.isFinite(saved.unmatchedLines) ? saved.unmatchedLines : 0;
  index.oversizedLines = Number.isFinite(saved.oversizedLines) ? saved.oversizedLines : 0;
  index.restored = true;
  return index;
}

async function readIndex(file, cached, mainLog, savedCursor, maxColdScanBytes = MAX_COLD_SCAN_BYTES) {
  const stat = await file.stat();
  if (!stat.isFile()) return null;
  let truncated = false;
  if (!cached && savedCursor) {
    cached = await restoreCursor(file, stat, savedCursor);
    if (!cached) truncated = true;
  }
  const sameFile = cached && cached.ino === stat.ino && cached.birthtimeMs === stat.birthtimeMs;
  if (sameFile && stat.size === cached.size && stat.mtimeMs === cached.mtimeMs && stat.ctimeMs === cached.ctimeMs) return cached;
  let index;
  if (sameFile && stat.size > cached.size) {
    const boundary = await readBytes(file, cached.boundary.length, cached.offset - cached.boundary.length);
    if (boundary.equals(cached.boundary)) index = cached;
    else truncated = true;
  } else if (cached) {
    if (!sameFile || stat.size < cached.size) truncated = true;
    else if (cached.boundary.length) {
      const boundary = await readBytes(file, cached.boundary.length, cached.offset - cached.boundary.length);
      if (!boundary.equals(cached.boundary)) truncated = true;
    }
  }
  index ??= createIndex(stat, await startupAnchor(mainLog, stat.mtimeMs));
  if (truncated) index.truncated = true;
  const coldCap = Number.isFinite(maxColdScanBytes) && maxColdScanBytes > 0 ? maxColdScanBytes : MAX_COLD_SCAN_BYTES;
  if (!index.restored && index.offset === 0 && stat.size > coldCap) {
    index.offset = stat.size - coldCap;
    index.discardLine = true;
    index.coldTruncated = true;
  }
  const buffer = Buffer.alloc(CHUNK_BYTES);
  while (index.offset < stat.size) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - index.offset), index.offset);
    if (!bytesRead) break;
    const bytes = buffer.subarray(0, bytesRead);
    consume(index, bytes);
    index.boundary = bytesRead >= BOUNDARY_BYTES
      ? Buffer.from(bytes.subarray(bytesRead - BOUNDARY_BYTES))
      : Buffer.concat([index.boundary, bytes]).subarray(-BOUNDARY_BYTES);
    index.offset += bytesRead;
  }
  index.size = index.offset;
  index.mtimeMs = stat.mtimeMs;
  index.ctimeMs = stat.ctimeMs;
  index.version = Symbol();
  return index;
}

function streamSummary(stream) {
  const mainOrOther = Number(stream?.main) || 0;
  const hiddenPrecheck = Number(stream?.precheck) || 0;
  const hiddenHeavy = Number(stream?.heavy) || 0;
  const hiddenTotal = hiddenPrecheck + hiddenHeavy;
  const total = mainOrOther + hiddenTotal;
  return {
    total,
    mainOrOther,
    hiddenPrecheck,
    hiddenHeavy,
    hiddenTotal,
    hiddenSharePct: total > 0 ? Number(((hiddenTotal / total) * 100).toFixed(1)) : null
  };
}

function reasonItem(reason, tool, count) {
  const code = TRIGGER_CODES.has(reason) ? reason : 'other';
  return { code, reason: code, ...(tool ? { tool: sanitizeEventText(tool, 80) } : {}), count };
}

function summarize(indexes, startMs, endMs, incomplete) {
  const stage2 = emptyStage();
  const stage3 = emptyStage3();
  const stream = emptyStream();
  const reasons = new Map();
  let matched = false;
  for (const index of indexes) {
    incomplete ||= index.longLines || index.coldTruncated || (index.droppedStart < endMs && index.droppedEnd >= startMs);
    for (let i = index.first; i < index.events.length; i++) {
      const event = index.events[i];
      if (event.at < startMs || event.at >= endMs) continue;
      matched = true;
      if (event.kind === 'trigger') {
        const { reason, tool } = event;
        const key = JSON.stringify([reason, tool || '']);
        if (!reasons.has(key)) reasons.set(key, reasonItem(reason, tool, 0));
        reasons.get(key).count++;
      } else if (event.kind === 'skipped' || event.kind === 'parentFailed') {
        stage3[event.kind]++;
      } else if (event.kind === 'evaluation') {
        const stage = event.stage === 'stage2' ? stage2 : stage3;
        if (event.triggered) stage.triggeredTrue++;
        else stage.triggeredFalse++;
      } else if (event.kind === 'duration') {
        const stage = event.stage === 'stage2' ? stage2 : stage3;
        stage.durationMs += event.durationMs;
      } else if (event.kind === 'stream') {
        if (event.stage === 'stage2') stream.precheck++;
        else if (event.stage === 'stage3') stream.heavy++;
        else stream.main++;
      } else if (event.kind === 'rateLimit') {
        const stage = event.stage === 'stage3' ? stage3 : stage2;
        stage.rateLimited++;
        matched = true;
      } else {
        const stage = event.kind === 'stage2' ? stage2 : stage3;
        stage.calls++;
        if (event.length !== null) {
          stage.callsWithLength++;
          stage.estimatedInputTokens += Math.round(event.length / 4);
        }
      }
    }
  }
  const calls = stage2.calls + stage3.calls;
  return {
    startMs, endMs, incomplete,
    status: matched ? 'ok' : indexes.some(index => index.size) ? 'no_events' : indexes.length ? 'empty' : 'no_logs',
    stage1: { reasons: [...reasons.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason) || (a.tool || '').localeCompare(b.tool || '')) },
    stage2, stage3, streamRequests: streamSummary(stream), attributable429: stage2.rateLimited + stage3.rateLimited,
    stage3CallShare: calls ? stage3.calls / calls : null
  };
}

function addStage(first, second) {
  return {
    calls: first.calls + second.calls,
    callsWithLength: first.callsWithLength + second.callsWithLength,
    estimatedInputTokens: first.estimatedInputTokens + second.estimatedInputTokens,
    rateLimited: first.rateLimited + second.rateLimited,
    durationMs: first.durationMs + second.durationMs,
    triggeredTrue: first.triggeredTrue + second.triggeredTrue,
    triggeredFalse: first.triggeredFalse + second.triggeredFalse
  };
}

function addStage3(first, second) {
  return {
    ...addStage(first, second),
    skipped: first.skipped + second.skipped,
    parentFailed: first.parentFailed + second.parentFailed
  };
}

function addStream(first, second) {
  return {
    main: first.main + second.main,
    precheck: first.precheck + second.precheck,
    heavy: first.heavy + second.heavy
  };
}

function mergeSummaries(first, second, startMs, endMs) {
  const stage2 = addStage(first.stage2, second.stage2);
  const stage3 = addStage3(first.stage3, second.stage3);
  const stream = addStream(first.streamRequests ? { main: first.streamRequests.mainOrOther, precheck: first.streamRequests.hiddenPrecheck, heavy: first.streamRequests.hiddenHeavy } : emptyStream(),
    second.streamRequests ? { main: second.streamRequests.mainOrOther, precheck: second.streamRequests.hiddenPrecheck, heavy: second.streamRequests.hiddenHeavy } : emptyStream());
  const reasons = new Map();
  for (const item of [...first.stage1.reasons, ...second.stage1.reasons]) {
    const key = JSON.stringify([item.reason, item.tool || '']);
    const existing = reasons.get(key);
    if (existing) existing.count += item.count;
    else reasons.set(key, { ...item });
  }
  const calls = stage2.calls + stage3.calls;
  return {
    startMs, endMs,
    incomplete: Boolean(first.incomplete || second.incomplete),
    status: first.status === 'ok' || second.status === 'ok' ? 'ok' : second.status,
    stage1: { reasons: [...reasons.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason) || (a.tool || '').localeCompare(b.tool || '')) },
    stage2, stage3, streamRequests: streamSummary(stream), attributable429: stage2.rateLimited + stage3.rateLimited,
    stage3CallShare: calls ? stage3.calls / calls : null
  };
}

function bucketStatus(snapshot, matched) {
  if (matched) return 'ok';
  if (snapshot.indexes.some(index => index.size)) return 'no_events';
  return snapshot.indexes.length ? 'empty' : 'no_logs';
}

function summarizeBuckets(buckets, startMs, endMs, snapshot) {
  const stage2 = emptyStage();
  const stage3 = emptyStage3();
  const stream = emptyStream();
  const reasonCounts = new Map();
  let matched = false;
  const minMinute = Math.floor(startMs / MINUTE);
  const maxMinute = Math.floor((endMs - 1) / MINUTE);
  for (const [key, bucket] of Object.entries(buckets)) {
    const minute = Number(key);
    if (!Number.isFinite(minute) || minute < minMinute || minute > maxMinute) continue;
    const reasons = bucket.stage1?.reasons || {};
    for (const [reasonKey, count] of Object.entries(reasons)) {
      const n = Number(count);
      if (!(n > 0)) continue;
      reasonCounts.set(reasonKey, (reasonCounts.get(reasonKey) || 0) + n);
      matched = true;
    }
    for (const [stageKey, target] of [['stage2', stage2], ['stage3', stage3]]) {
      const source = bucket[stageKey];
      if (!source) continue;
      for (const field of ['calls', 'callsWithLength', 'estimatedInputTokens', 'rateLimited', 'durationMs', 'triggeredTrue', 'triggeredFalse']) {
        const n = Number(source[field]);
        if (n > 0) {
          target[field] += n;
          if (field === 'calls') matched = true;
        }
      }
      if (stageKey === 'stage3') {
        for (const field of ['skipped', 'parentFailed']) {
          const n = Number(source[field]);
          if (n > 0) {
            target[field] += n;
            matched = true;
          }
        }
      }
    }
    for (const field of ['main', 'precheck', 'heavy']) {
      const n = Number(bucket.stream?.[field]);
      if (n > 0) {
        stream[field] += n;
        matched = true;
      }
    }
  }
  const reasons = [...reasonCounts].map(([rawKey, count]) => {
    let reason = rawKey;
    let tool;
    try {
      const parsed = JSON.parse(rawKey);
      if (Array.isArray(parsed)) {
        reason = parsed[0] || 'other';
        tool = parsed[1] || undefined;
      }
    } catch { /* Keep the raw key when it is not JSON. */ }
    return reasonItem(reason, tool, count);
  }).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason) || (a.tool || '').localeCompare(b.tool || ''));
  const calls = stage2.calls + stage3.calls;
  return {
    startMs, endMs,
    incomplete: Boolean(snapshot.incomplete || snapshot.indexes.some(index => index.longLines || index.coldTruncated)),
    status: bucketStatus(snapshot, matched),
    stage1: { reasons },
    stage2, stage3, streamRequests: streamSummary(stream), attributable429: stage2.rateLimited + stage3.rateLimited,
    stage3CallShare: calls ? stage3.calls / calls : null
  };
}

function requestEvents(indexes) {
  const events = indexes.flatMap(index => index.events.slice(index.first)
    .filter(event => event.kind === 'stage2' || event.kind === 'stage3')
    .map(event => Object.freeze({
      id: `safety:${index.fileId}:${event.at}:${event.sequence}`,
      timestampMs: event.at,
      model: event.kind === 'stage2' ? 'sir_flash_lite' : 'severe_internal_risks_agy',
      source: 'safety',
      status: event.rateLimited ? 'error' : 'recorded',
      ...(event.rateLimited ? { httpStatus: 429, error: 'RESOURCE_EXHAUSTED (429)' } : {}),
      inputTokens: event.length === null ? 0 : Math.round(event.length / 4),
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: 0,
      estimated: true,
      trajectoryLength: event.length,
      ...(Number.isFinite(event.durationMs) ? { durationMs: Math.round(event.durationMs) } : {}),
      safetyStage: event.kind,
      safetyReason: sanitizeEventText(event.trigger?.reason, 120) || undefined,
      safetyTool: sanitizeEventText(event.trigger?.tool, 80) || undefined,
      parentFailed: event.parentFailed
    })));
  return Object.freeze(events.sort((a, b) => b.timestampMs - a.timestampMs));
}

function normalizeRiskConfig(config) {
  const merged = { ...DEFAULT_RISK_CONFIG, ...(config || {}) };
  const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  merged.windowHours = Math.max(1, number(merged.windowHours, DEFAULT_RISK_CONFIG.windowHours));
  merged.precheckWarnCount = Math.max(0, number(merged.precheckWarnCount, DEFAULT_RISK_CONFIG.precheckWarnCount));
  merged.precheckLimit = Math.max(1, number(merged.precheckLimit, DEFAULT_RISK_CONFIG.precheckLimit));
  merged.heavyBurstCount = Math.max(1, number(merged.heavyBurstCount, DEFAULT_RISK_CONFIG.heavyBurstCount));
  merged.heavyBurstWindowMin = Math.max(1, number(merged.heavyBurstWindowMin, DEFAULT_RISK_CONFIG.heavyBurstWindowMin));
  merged.stickyCharThreshold = Math.max(0, number(merged.stickyCharThreshold, DEFAULT_RISK_CONFIG.stickyCharThreshold));
  merged.heavyStreakCount = Math.max(1, number(merged.heavyStreakCount, DEFAULT_RISK_CONFIG.heavyStreakCount));
  merged.heavyVolumeCalls = Math.max(1, number(merged.heavyVolumeCalls, DEFAULT_RISK_CONFIG.heavyVolumeCalls));
  merged.heavyCriticalCount = Math.max(1, number(merged.heavyCriticalCount, DEFAULT_RISK_CONFIG.heavyCriticalCount));
  merged.heavyCriticalChars = Math.max(1, number(merged.heavyCriticalChars, DEFAULT_RISK_CONFIG.heavyCriticalChars));
  return merged;
}

function safetyEventCount(summary) {
  const stage1 = (summary.stage1?.reasons || []).reduce((sum, item) => sum + (Number(item.count) || 0), 0);
  return stage1 + (summary.stage2?.calls || 0) + (summary.stage3?.calls || 0) +
    (summary.stage3?.skipped || 0) + (summary.stage3?.parentFailed || 0);
}

function riskStats({ snapshot, store, observedAt, config }) {
  const sinceBurst = observedAt - config.heavyBurstWindowMin * MINUTE;
  const since15m = observedAt - 15 * MINUTE;
  const events = [];
  let stage3Recent = 0;
  let chars15m = 0;
  if (store) {
    for (const item of store.state.recentHeavy) {
      if (!item || !Number.isFinite(item.at) || item.at < since15m || item.at > observedAt) continue;
      events.push(item);
      if (item.at >= sinceBurst) stage3Recent++;
      if (Number.isFinite(item.length)) chars15m += item.length;
    }
  } else {
    for (const index of snapshot.indexes) {
      for (let i = index.first; i < index.events.length; i++) {
        const event = index.events[i];
        if (event.kind !== 'stage3' || event.at < since15m || event.at > observedAt) continue;
        events.push({ at: event.at, length: event.length, sequence: event.sequence });
        if (event.at >= sinceBurst) stage3Recent++;
        if (event.length !== null) chars15m += event.length;
      }
    }
  }
  events.sort((a, b) => a.at - b.at || (a.sequence || 0) - (b.sequence || 0));
  let streak = 0;
  let largeStreak = 0;
  for (const event of events) {
    if (Number.isFinite(event.length) && event.length >= config.stickyCharThreshold) {
      streak++;
      if (streak > largeStreak) largeStreak = streak;
    } else {
      streak = 0;
    }
  }
  return { stage3Recent, chars15m, largeStreak };
}

function classifyRisk({ rolling5h, snapshot, store, observedAt, config }) {
  const stats = riskStats({ snapshot, store, observedAt, config });
  const stage2Calls = rolling5h.stage2.calls;
  const stage3Calls = rolling5h.stage3.calls;
  const parentFailed = rolling5h.stage3.parentFailed;
  const attributable429 = rolling5h.attributable429;
  const heavyAvgChars = rolling5h.stage3.callsWithLength > 0
    ? Math.round(rolling5h.stage3.estimatedInputTokens * 4 / rolling5h.stage3.callsWithLength)
    : 0;
  const unparentedJump = stage3Calls >= 2 && stage3Calls > stage2Calls + 1;
  const baseParams = { windowHours: config.windowHours, stage2Calls, stage3Calls };

  if (parentFailed > 0 || (attributable429 >= 1 && stage3Calls >= 1) || unparentedJump) {
    return {
      level: 'critical',
      code: '429_avalanche',
      params: { ...baseParams, rateLimited: attributable429, parentFailed, unparentedJump },
      actions: [RISK_ACTIONS.newChat, RISK_ACTIONS.pause, RISK_ACTIONS.split]
    };
  }

  const burst = stats.stage3Recent >= config.heavyBurstCount;
  const sticky = stats.largeStreak >= config.heavyStreakCount;
  const volume = stage3Calls >= config.heavyVolumeCalls && heavyAvgChars >= config.stickyCharThreshold;
  if (burst || sticky || volume) {
    const critical = stats.stage3Recent >= config.heavyCriticalCount || stats.chars15m >= config.heavyCriticalChars;
    return {
      level: critical ? 'critical' : 'warn',
      code: 'heavy_burst_or_sticky',
      params: {
        ...baseParams,
        stage3Recent: stats.stage3Recent,
        chars15m: stats.chars15m,
        heavyAvgChars,
        burstWindowMin: config.heavyBurstWindowMin,
        critical
      },
      actions: [RISK_ACTIONS.newChat, RISK_ACTIONS.split, RISK_ACTIONS.pause]
    };
  }

  if (stage2Calls >= config.precheckWarnCount) {
    return {
      level: 'warn',
      code: 'approaching_limit',
      params: { ...baseParams, warnCount: config.precheckWarnCount, limit: config.precheckLimit },
      actions: [RISK_ACTIONS.reduce, RISK_ACTIONS.batch]
    };
  }

  if (attributable429 > 0) {
    return {
      level: 'warn',
      code: 'rate_limited',
      params: { ...baseParams, rateLimited: attributable429 },
      actions: [RISK_ACTIONS.reduce, RISK_ACTIONS.pause]
    };
  }

  if (safetyEventCount(rolling5h) > 0) {
    return {
      level: 'normal',
      code: 'normal',
      params: { ...baseParams, hiddenSharePct: rolling5h.streamRequests?.hiddenSharePct ?? null },
      actions: []
    };
  }

  return {
    level: 'none',
    code: 'none',
    params: { windowHours: config.windowHours },
    actions: []
  };
}

function buildMetrics(summary, config) {
  const stage2 = summary.stage2;
  const stage3 = summary.stage3;
  const limit = Math.max(1, config.precheckLimit);
  const used = stage2.calls;
  const evaluationCount = stage3.triggeredTrue + stage3.triggeredFalse;
  const heavyChars = stage3.estimatedInputTokens * 4;
  const estimatedInputTokens = stage2.estimatedInputTokens + stage3.estimatedInputTokens;
  const estimatedChars = estimatedInputTokens * 4;
  const hidden = summary.streamRequests || streamSummary(emptyStream());
  return {
    windowHours: config.windowHours,
    regularChecks: {
      used,
      limit,
      warnCount: config.precheckWarnCount,
      percent: Number(((used / limit) * 100).toFixed(1)),
      status: used >= config.precheckWarnCount ? 'near_limit' : 'safe'
    },
    heavyReview: {
      calls: stage3.calls,
      triggeredTrue: stage3.triggeredTrue,
      triggeredFalse: stage3.triggeredFalse,
      falseAlarmRatePct: evaluationCount > 0 ? Number(((stage3.triggeredFalse / evaluationCount) * 100).toFixed(1)) : null,
      avgChars: stage3.callsWithLength > 0 ? Math.round(heavyChars / stage3.callsWithLength) : null
    },
    hiddenRequests: {
      total: hidden.total,
      mainOrOther: hidden.mainOrOther,
      hiddenPrecheck: hidden.hiddenPrecheck,
      hiddenHeavy: hidden.hiddenHeavy,
      hiddenTotal: hidden.hiddenTotal,
      sharePct: hidden.hiddenSharePct
    },
    wait: {
      seconds: Number(((stage2.durationMs + stage3.durationMs) / 1000).toFixed(1)),
      estimatedTokensLow: estimatedInputTokens,
      estimatedTokensHigh: Math.max(estimatedInputTokens, Math.round(estimatedChars / 3))
    }
  };
}

const ACTION_TEXT = Object.freeze({
  start_new_chat: ['开一个新对话，避免旧对话内容越滚越大', 'Start a fresh chat so the old conversation stops growing'],
  pause_parallel_tasks: ['先暂停同时进行的多个任务，等额度恢复后再继续', 'Pause parallel tasks until the quota recovers'],
  split_tasks: ['把大任务拆成小步骤，一次少处理一些文件或命令', 'Split large tasks into smaller steps'],
  reduce_concurrent_tasks: ['减少同时进行的对话和命令行任务数量', 'Reduce concurrent chats and command-line tasks'],
  batch_edits: ['把多次修改和搜索合并起来，减少重复操作', 'Batch edits and searches to avoid repeated work']
});

const REASON_TEXT = Object.freeze({
  allowed_tool: ['允许的工具', 'Allowed tool'],
  unquoted_shell_operators: ['命令中含有未加引号的管道或连接符', 'Unquoted shell operators'],
  unknown_command: ['无法识别的命令', 'Unrecognized command'],
  absolute_path: ['使用了绝对路径', 'Absolute path used'],
  unsupported_tool: ['工具不在支持范围内', 'Unsupported tool'],
  other: ['其他原因', 'Other reason']
});

const NOTIFY_TITLES = Object.freeze({
  critical: ['风险告警', 'Risk alert'],
  warn: ['需要留意', 'Worth watching']
});

function normalizeLanguage(language) {
  if (typeof language !== 'string' || !language.trim()) return 'zh-CN';
  return matchLocale(language);
}

function trText(zh, en, language) {
  if (language === 'zh-CN') return zh;
  if (language === 'zh-TW') return toZhTw(zh);
  if (language === 'en') return en;
  return localizeLocaleText(en, language);
}

function riskText(risk, language) {
  const lang = normalizeLanguage(language);
  const p = risk?.params || {};
  const hours = Number(p.windowHours) || 5;
  const burstMin = Number(p.burstWindowMin) || 5;
  const rateLimited = Number(p.rateLimited) || 0;
  const parentFailed = Number(p.parentFailed) || 0;
  const stage2Calls = Number(p.stage2Calls) || 0;
  const stage3Calls = Number(p.stage3Calls) || 0;
  const stage3Recent = Number(p.stage3Recent) || 0;
  const limit = Number(p.limit) || 4400;
  const chars15m = Number(p.chars15m) || 0;

  if (lang === 'zh-CN' || lang === 'zh-TW') {
    let zh;
    switch (risk?.code) {
      case '429_avalanche': {
        const details = [];
        if (rateLimited > 0) details.push(`${rateLimited} 次请求被限流`);
        if (parentFailed > 0) details.push(`${parentFailed} 次深度审核直接兜底启动`);
        if (!details.length) details.push(`${stage3Calls} 次深度审核异常集中`);
        zh = `后台审查出现连锁反应：近 ${hours} 小时${details.join('，')}，继续操作可能被频繁卡住。`;
        break;
      }
      case 'heavy_burst_or_sticky':
        zh = p.critical
          ? `最近后台深度审核非常频繁：近 ${burstMin} 分钟 ${stage3Recent} 次，近 15 分钟累计约 ${Math.round(chars15m / 1000)}K 字符，额度消耗很快。`
          : `最近后台深度审核明显增多：近 ${burstMin} 分钟 ${stage3Recent} 次，近 ${hours} 小时共 ${stage3Calls} 次，额度消耗会加快。`;
        break;
      case 'approaching_limit':
        zh = `近 ${hours} 小时常规安检已用 ${stage2Calls} 次，接近额度上限（约 ${limit} 次），再继续可能被限流。`;
        break;
      case 'rate_limited':
        zh = `近 ${hours} 小时有 ${rateLimited} 次后台检查被限流，继续操作可能更频繁地被卡住。`;
        break;
      case 'normal':
        zh = `后台审查运行正常：近 ${hours} 小时快速检查 ${stage2Calls} 次、深度审核 ${stage3Calls} 次，没有出现限流。`;
        break;
      case 'none':
        zh = `近 ${hours} 小时没有记录到后台审查事件。`;
        break;
      default:
        zh = '后台审查状态未知。';
    }
    return lang === 'zh-TW' ? toZhTw(zh) : zh;
  }

  const localizeDetail = detail => lang === 'en' ? detail : localizeLocaleText(detail, lang);
  let en;
  switch (risk?.code) {
    case '429_avalanche': {
      const details = [];
      if (rateLimited > 0) details.push(localizeDetail(`${rateLimited} rate-limited requests`));
      if (parentFailed > 0) details.push(localizeDetail(`${parentFailed} heavy reviews started as a fallback`));
      if (!details.length) details.push(localizeDetail(`${stage3Calls} heavy reviews clustered abnormally`));
      const join = lang === 'en' ? ' and ' : localizeLocaleText(' and ', lang);
      en = `Background checks are cascading: in the last ${hours} hours, ${details.join(join)}. Continuing may cause frequent stalls.`;
      break;
    }
    case 'heavy_burst_or_sticky':
      en = p.critical
        ? `Heavy background reviews are very frequent: ${stage3Recent} in the last ${burstMin} minutes and about ${Math.round(chars15m / 1000)}K characters in 15 minutes. Quota is draining quickly.`
        : `Heavy background reviews increased: ${stage3Recent} in the last ${burstMin} minutes and ${stage3Calls} in ${hours} hours. Quota will drain faster.`;
      break;
    case 'approaching_limit':
      en = `Routine checks used ${stage2Calls} of about ${limit} in the last ${hours} hours, close to the limit. More activity may trigger rate limits.`;
      break;
    case 'rate_limited':
      en = `${rateLimited} background checks were rate-limited in the last ${hours} hours. More activity may be stalled more often.`;
      break;
    case 'normal':
      en = `Background checks are running normally: ${stage2Calls} routine checks and ${stage3Calls} heavy reviews in the last ${hours} hours, with no rate limiting.`;
      break;
    case 'none':
      en = `No background check events were recorded in the last ${hours} hours.`;
      break;
    default:
      en = 'Background check status is unknown.';
  }
  return lang === 'en' ? en : localizeLocaleText(en, lang);
}

function actionText(action, language) {
  const lang = normalizeLanguage(language);
  const text = ACTION_TEXT[action?.code];
  if (!text) return '';
  return trText(text[0], text[1], lang);
}

function reasonText(reason, language) {
  const lang = normalizeLanguage(language);
  const text = REASON_TEXT[reason?.code || reason?.reason] || REASON_TEXT.other;
  return trText(text[0], text[1], lang);
}

function formatSafetyReport(summary, languageInput) {
  const language = normalizeLanguage(languageInput);
  const t = (zh, en) => trText(zh, en, language);
  const metrics = summary.metrics || {};
  const regular = metrics.regularChecks || {};
  const heavy = metrics.heavyReview || {};
  const hidden = metrics.hiddenRequests || {};
  const wait = metrics.wait || {};
  const risk = summary.risk || { level: 'none', code: 'none', params: {}, actions: [] };
  const sources = summary.sources || {};
  const hours = Number(metrics.windowHours) || 5;
  const number = value => Number(value || 0).toLocaleString('en-US');
  const statusEn = {
    ok: 'normal',
    no_safety_events: 'no records',
    no_events: 'no events',
    empty: 'log is empty',
    no_logs: 'logs not found',
    not_detected: 'logs not found',
    unavailable: 'unavailable',
    disabled: 'turned off',
    error: 'read error'
  }[summary.parseStatus] || 'unknown';
  const statusZh = {
    ok: '正常',
    no_safety_events: '未发现记录',
    no_events: '未发现事件',
    empty: '日志为空',
    no_logs: '未找到日志',
    not_detected: '未找到日志',
    unavailable: '暂不可用',
    disabled: '已关闭',
    error: '读取异常'
  }[summary.parseStatus] || '未知';
  const lines = [];
  lines.push(t('# 后台安检排查报告', '# Background Safety Check Report'));
  lines.push('');
  const generatedAt = new Date().toISOString();
  lines.push(t(`- 生成时间：${generatedAt}`, `- Generated: ${generatedAt}`));
  lines.push(t(`- 状态：${statusZh}`, `- Status: ${statusEn}`));
  lines.push(t(
    `- 近 ${hours} 小时常规安检：${regular.used || 0} / ${number(regular.limit)}（${regular.percent || 0}%）`,
    `- Routine checks (last ${hours} hours): ${regular.used || 0} / ${number(regular.limit)} (${regular.percent || 0}%)`
  ));
  const heavyCalls = heavy.calls || 0;
  const hasRate = heavy.falseAlarmRatePct != null;
  const hasAvg = heavy.avgChars != null;
  const rateText = hasRate ? `${heavy.falseAlarmRatePct}%` : null;
  const avgNumber = hasAvg ? number(heavy.avgChars) : null;
  let heavyLine;
  if (language === 'zh-CN' || language === 'zh-TW') {
    const zhLine = `- 大模型白审：${heavyCalls} 次，误判率 ${hasRate ? rateText : '暂无数据'}，平均 ${hasAvg ? avgNumber : '暂无数据'} 字符`;
    heavyLine = language === 'zh-TW' ? toZhTw(zhLine) : zhLine;
  } else if (language === 'en') {
    heavyLine = `- Heavy reviews: ${heavyCalls}, false alarm rate ${hasRate ? rateText : 'unknown'}, average ${hasAvg ? `${avgNumber} characters` : 'unknown'}`;
  } else {
    const rateFragment = hasRate
      ? localizeLocaleText(`${heavy.falseAlarmRatePct}% false alarm rate`, language)
      : localizeLocaleText('False alarm rate unavailable', language);
    const avgFragment = hasAvg
      ? localizeLocaleText(`average ${avgNumber} characters`, language)
      : localizeLocaleText('Average characters unavailable', language);
    heavyLine = localizeLocaleText(`- Heavy reviews: ${heavyCalls}, ${rateFragment}, ${avgFragment}`, language);
  }
  lines.push(heavyLine);
  const shareKnown = hidden.sharePct != null;
  const shareText = shareKnown ? `${hidden.sharePct}%` : null;
  let hiddenLine;
  if (language === 'zh-CN' || language === 'zh-TW') {
    const zhLine = `- 后台隐藏请求占比：${shareKnown ? shareText : '暂无数据'}（${hidden.hiddenTotal || 0} / ${hidden.total || 0}）`;
    hiddenLine = language === 'zh-TW' ? toZhTw(zhLine) : zhLine;
  } else if (language === 'en') {
    hiddenLine = `- Hidden background requests: ${shareKnown ? shareText : 'unknown'} (${hidden.hiddenTotal || 0} / ${hidden.total || 0})`;
  } else {
    const shareFragment = shareKnown ? shareText : localizeLocaleText('Currently unavailable', language);
    hiddenLine = localizeLocaleText(`- Hidden background requests: ${shareFragment} (${hidden.hiddenTotal || 0} / ${hidden.total || 0})`, language);
  }
  lines.push(hiddenLine);
  lines.push(t(
    `- 白等时间与估算消耗：${wait.seconds || 0} 秒，约消耗 ${number(wait.estimatedTokensLow)}–${number(wait.estimatedTokensHigh)} tok`,
    `- Waiting time: ${wait.seconds || 0} seconds, estimated ${number(wait.estimatedTokensLow)}-${number(wait.estimatedTokensHigh)} tok`
  ));
  lines.push('');
  lines.push(t('## 风险', '## Risk'));
  lines.push(riskText(risk, language));
  const actions = (risk.actions || []).map(action => actionText(action, language)).filter(Boolean);
  if (actions.length) {
    lines.push('');
    lines.push(t('建议处理：', 'Suggested actions:'));
    for (const action of actions) lines.push(`- ${action}`);
  }
  const reasons = summary.rolling5h?.stage1?.reasons || summary.stage1?.reasons || [];
  if (reasons.length) {
    lines.push('');
    lines.push(t('## 主要触发原因', '## Main triggers'));
    for (const reason of reasons.slice(0, 8)) {
      const label = reasonText(reason, language);
      const tool = reason.tool ? ` (${reason.tool})` : '';
      lines.push(`- ${label}${tool} × ${reason.count}`);
    }
  }
  lines.push('');
  lines.push(t('## 日志来源', '## Log sources'));
  lines.push(t(
    `- 已扫描文件：${sources.filesScanned || 0}；识别记录：${sources.recognizedLines || 0}；未识别行：${sources.unmatchedLines || 0}`,
    `- Files scanned: ${sources.filesScanned || 0}; recognized lines: ${sources.recognizedLines || 0}; unmatched lines: ${sources.unmatchedLines || 0}`
  ));
  lines.push(t(
    `- 超长行跳过：${sources.oversizedLines || 0}；日志清空留底：${sources.clearedCount || 0} 次；统计不完整：${sources.incomplete ? '是' : '否'}`,
    `- Oversized lines skipped: ${sources.oversizedLines || 0}; log truncations survived: ${sources.clearedCount || 0}; statistics incomplete: ${sources.incomplete ? 'yes' : 'no'}`
  ));
  return redactSensitiveText(lines.join('\n'));
}

function safetyRiskNotification(risk, language) {
  if (!risk || (risk.level !== 'warn' && risk.level !== 'critical')) return null;
  const lang = normalizeLanguage(language);
  const title = NOTIFY_TITLES[risk.level] || NOTIFY_TITLES.warn;
  return {
    title: trText(title[0], title[1], lang),
    body: redactSensitiveText(riskText(risk, lang)).slice(0, 180),
    risk
  };
}

export function createSafetyAlertNotifier({ statePath, notify, now = () => Date.now(), cooldownMs = NOTIFY_COOLDOWN_MS, platform = process.platform } = {}) {
  const cooldown = Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) >= 0 ? Number(cooldownMs) : NOTIFY_COOLDOWN_MS;
  let records = {};
  if (statePath) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
      const source = parsed?.alerts && typeof parsed.alerts === 'object' ? parsed.alerts : {};
      for (const [key, value] of Object.entries(source)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        const ts = Number(value);
        if (Number.isFinite(ts)) records[key] = ts;
      }
    } catch {}
  }
  return (risk, language) => {
    const payload = safetyRiskNotification(risk, language);
    if (!payload) return false;
    const current = Number(now());
    const at = Number.isFinite(current) ? current : Date.now();
    const key = `${risk.level}:${risk.code}`;
    const last = records[key];
    if (Number.isFinite(last) && at >= last && at - last < cooldown) return false;
    records[key] = at;
    for (const [entry, ts] of Object.entries(records)) {
      if (!Number.isFinite(ts) || ts < at - NOTIFY_RETENTION_MS) delete records[entry];
    }
    const entries = Object.entries(records).sort((a, b) => b[1] - a[1]).slice(0, MAX_NOTIFY_RECORDS);
    records = Object.fromEntries(entries);
    if (statePath) {
      try {
        atomicWriteJson(statePath, { version: 1, updatedAt: at, alerts: records }, { pretty: false });
      } catch {}
    }
    if (typeof notify === 'function') {
      try {
        const result = notify(payload);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {}
      return true;
    }
    try {
      let command = '';
      let args = [];
      const title = payload.title.replace(/['"]/g, '');
      const body = payload.body.replace(/['"]/g, '');
      if (platform === 'darwin') {
        command = 'osascript';
        args = ['-e', `display notification "${body}" with title "${title}"`];
      } else if (platform === 'win32') {
        const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(5000,'${title}','${body}','Info'); Start-Sleep -Milliseconds 5500; $n.Dispose()`;
        command = 'powershell.exe';
        args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script];
      } else {
        command = 'notify-send';
        args = [title, body];
      }
      const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
      if (child && typeof child.on === 'function') child.on('error', () => {});
      if (child && typeof child.unref === 'function') child.unref();
    } catch {}
    return true;
  };
}

function cursorFor(index) {
  return {
    offset: index.offset,
    size: index.size,
    mtimeMs: index.mtimeMs,
    ctimeMs: index.ctimeMs,
    ino: index.ino,
    birthtimeMs: index.birthtimeMs,
    boundary: index.boundary.toString('base64'),
    partial: index.partial.length ? index.partial.toString('base64') : '',
    discardLine: index.discardLine,
    fileId: index.fileId,
    reference: index.reference,
    recognizedLines: index.recognizedLines,
    unmatchedLines: index.unmatchedLines,
    oversizedLines: index.oversizedLines
  };
}

function sameCursor(first, second) {
  return Boolean(first) &&
    first.offset === second.offset &&
    first.size === second.size &&
    first.mtimeMs === second.mtimeMs &&
    first.ctimeMs === second.ctimeMs &&
    first.ino === second.ino &&
    first.birthtimeMs === second.birthtimeMs &&
    first.boundary === second.boundary &&
    first.partial === second.partial &&
    first.discardLine === second.discardLine &&
    first.fileId === second.fileId &&
    first.reference === second.reference &&
    first.recognizedLines === second.recognizedLines &&
    first.unmatchedLines === second.unmatchedLines &&
    first.oversizedLines === second.oversizedLines;
}

export function createSafetyMonitor({ platform = process.platform, env = process.env, home = (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || homedir(), wsl, statePath, config, riskConfig, maxColdScanBytes = MAX_COLD_SCAN_BYTES, now = () => Date.now() } = {}) {
  const clock = () => {
    const raw = typeof now === 'function' ? now() : now;
    const value = Number(raw);
    return Number.isFinite(value) ? value : Date.now();
  };
  const riskOptions = normalizeRiskConfig({ ...(config || {}), ...(riskConfig || {}) });
  const primaryLogs = join(antigravityUserDataDir({ platform, env, home, wsl }), 'logs');
  const desktopDirs = [primaryLogs];
  if (platform === 'win32') {
    if (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) {
      desktopDirs.push(join(env.LOCALAPPDATA.trim(), 'Antigravity', 'logs'));
    }
    if (typeof env.ANTIGRAVITY_GEMINI_DIR === 'string' && env.ANTIGRAVITY_GEMINI_DIR.trim()) {
      desktopDirs.push(join(env.ANTIGRAVITY_GEMINI_DIR.trim(), 'antigravity', 'logs'));
    }
  } else if (platform === 'darwin') {
    desktopDirs.push(join(home, 'Library', 'Logs', 'Antigravity'));
    desktopDirs.push(join(home, 'Library', 'Logs', 'Antigravity', 'logs'));
  } else {
    const stateHome = typeof env.XDG_STATE_HOME === 'string' && env.XDG_STATE_HOME.trim()
      ? env.XDG_STATE_HOME.trim()
      : join(home, '.local', 'state');
    desktopDirs.push(join(stateHome, 'Antigravity', 'logs'));
  }
  const seenDirs = new Set();
  const logDirs = desktopDirs.filter(dir => {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seenDirs.has(key)) return false;
    seenDirs.add(key);
    return true;
  });
  const cliRoots = [];
  for (const root of [typeof env.ANTIGRAVITY_GEMINI_DIR === 'string' ? env.ANTIGRAVITY_GEMINI_DIR.trim() : '', join(home, '.gemini')]) {
    if (root && !cliRoots.includes(root)) cliRoots.push(root);
  }
  const cache = new Map();
  let readTail = Promise.resolve();
  let revision = 0;
  const snapshots = new Map();
  const loading = new Map();
  const summaries = new Map();
  const store = statePath ? {
    path: statePath,
    state: emptyState(),
    restored: false,
    truncated: false,
    loading: null,
    load() {
      this.loading ??= (async () => {
        try {
          const raw = await readFile(statePath, 'utf8');
          const parsed = JSON.parse(raw.replace(/^﻿/, ''));
          if (parsed && parsed.version === STATE_VERSION) {
            this.state = normalizeState(parsed);
            this.restored = hasPersistedData(this.state);
          }
        } catch { /* Missing or damaged state files fall back to an empty state. */ }
      })();
      return this.loading;
    }
  } : null;

  function saveState(nowMs = clock()) {
    if (!store) return;
    try {
      pruneState(store.state, nowMs);
      store.state.updatedAt = Math.max(store.state.updatedAt || 0, nowMs);
      atomicWriteJson(store.path, sanitizeState(store.state), { pretty: false });
    } catch { /* Persistence is best effort and must never break monitoring. */ }
  }

  function foldSnapshot(indexes, nowMs = clock()) {
    if (!store) return false;
    const state = store.state;
    let dirty = false;
    for (const index of indexes) {
      for (let i = index.first; i < index.events.length; i++) {
        const event = index.events[i];
        if (!event.folded) {
          event.folded = true;
          const key = `${index.fileId || index.path || ''}:${event.kind}:${event.at}:${event.sequence}`;
          if (!Object.hasOwn(state.seen, key)) {
            state.seen[key] = event.at;
            foldEvent(state, event, index.fileId);
            dirty = true;
          }
        }
        if (event.recentDirty && (event.kind === 'stage2' || event.kind === 'stage3')) {
          if (pushRecentEvent(state.recentEvents, event, index.fileId)) dirty = true;
          event.recentDirty = false;
        }
      }
      if (index.path) {
        const cursor = cursorFor(index);
        if (!sameCursor(state.files[index.path], cursor)) {
          state.files[index.path] = cursor;
          dirty = true;
        }
      }
    }
    if (pruneState(state, nowMs)) dirty = true;
    return dirty;
  }

  async function readSnapshot(includeCliUsage, nowMs = clock()) {
    if (store) await store.load();
    const paths = logDirs.map(dir => ({ file: join(dir, 'language_server.log'), mainLog: join(dir, 'main.log') }));
    let incomplete = false;
    let readError = false;
    let logFound = false;
    let mainLogFound = false;
    if (includeCliUsage) {
      for (const root of cliRoots) {
        const dir = join(root, 'antigravity-cli', 'log');
        let names = [];
        try {
          const entries = await readdir(dir, { withFileTypes: true });
          names = entries.filter(entry => entry.isFile() && /^cli-.+\.log$/.test(entry.name)).map(entry => entry.name).sort().reverse();
          if (names.length > MAX_CLI_FILES) incomplete = true;
        } catch (error) {
          if (error.code !== 'ENOENT') {
            incomplete = true;
            readError = true;
          }
        }
        if (names.length) {
          paths.push(...names.slice(0, MAX_CLI_FILES).map(name => ({ file: join(dir, name) })));
        } else {
          const fallback = join(root, 'antigravity-cli', 'cli.log');
          if (await fileExists(fallback)) paths.push({ file: fallback });
        }
      }
    }
    const indexes = [];
    const seen = new Set();
    let detectedTruncation = false;
    for (const { file, mainLog } of paths) {
      if (!mainLogFound && mainLog && await fileExists(mainLog)) mainLogFound = true;
      let canonical;
      try {
        canonical = await realpath(file);
        logFound = true;
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        const handle = await open(canonical, 'r');
        try {
          const index = await readIndex(handle, cache.get(canonical), mainLog, store?.state.files[canonical], maxColdScanBytes);
          if (index) {
            if (index.coldTruncated) incomplete = true;
            if (index.truncated && !index.truncationCounted) {
              index.truncationCounted = true;
              if (store) {
                store.truncated = true;
                if (mainLog) detectedTruncation = true;
              }
            }
            index.fileId ??= createHash('sha256').update(JSON.stringify([canonical, index.ino, index.birthtimeMs])).digest('hex').slice(0, 20);
            index.path = canonical;
            cache.set(canonical, index);
            indexes.push(index);
          }
        } finally { await handle.close(); }
      } catch (error) {
        if (canonical) cache.delete(canonical);
        incomplete ||= error.code !== 'ENOENT';
        readError ||= error.code !== 'ENOENT';
      }
    }
    if (store && detectedTruncation) {
      store.state.clearedCount = (Number(store.state.clearedCount) || 0) + 1;
      saveState(nowMs);
    }
    if (includeCliUsage) for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path);
    if (store && foldSnapshot(indexes, nowMs)) saveState(nowMs);
    const previous = snapshots.get(includeCliUsage);
    const versions = indexes.map(index => index.version);
    if (previous && previous.incomplete === incomplete && previous.readError === readError &&
        previous.logFound === logFound && previous.mainLogFound === mainLogFound &&
        versions.length === previous.versions.length &&
        versions.every((version, i) => version === previous.versions[i])) return previous;
    const times = indexes.flatMap(index => index.events.slice(index.first).map(event => event.at)).sort((a, b) => a - b);
    const snapshot = { indexes, incomplete, readError, logFound, mainLogFound, times, versions, revision: ++revision, windows: new Map() };
    snapshots.set(includeCliUsage, snapshot);
    return snapshot;
  }

  function snapshotFor(includeCliUsage, nowMs = clock()) {
    if (loading.has(includeCliUsage)) return loading.get(includeCliUsage);
    const result = readTail.then(() => readSnapshot(includeCliUsage, nowMs)).finally(() => loading.delete(includeCliUsage));
    readTail = result.catch(() => {});
    loading.set(includeCliUsage, result);
    return result;
  }

  function boundary(times, value) {
    let low = 0;
    let high = times.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (times[mid] < value) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  function windowSummary(snapshot, startMs, endMs, observedAt) {
    if (!store) {
      const incomplete = snapshot.incomplete || snapshot.indexes.some(index => index.longLines || index.coldTruncated || (index.droppedStart < endMs && index.droppedEnd >= startMs));
      const key = JSON.stringify([boundary(snapshot.times, startMs), boundary(snapshot.times, endMs), incomplete]);
      if (!snapshot.windows.has(key)) {
        if (snapshot.windows.size >= 32) snapshot.windows.delete(snapshot.windows.keys().next().value);
        snapshot.windows.set(key, summarize(snapshot.indexes, startMs, endMs, incomplete));
      }
      return { ...snapshot.windows.get(key), startMs, endMs };
    }
    const retentionStart = observedAt - RETENTION_MS;
    if (startMs >= retentionStart) return summarizeBuckets(store.state.buckets, startMs, endMs, snapshot);
    const oldEnd = Math.min(retentionStart, endMs);
    const oldPart = summarize(snapshot.indexes, startMs, oldEnd, snapshot.incomplete);
    if (oldEnd >= endMs) return { ...oldPart, startMs, endMs };
    const bucketPart = summarizeBuckets(store.state.buckets, retentionStart, endMs, snapshot);
    return mergeSummaries(oldPart, bucketPart, startMs, endMs);
  }

  function persistSummary(snapshot, observedAt) {
    if (!store) return;
    const folded = foldSnapshot(snapshot.indexes, observedAt);
    const pruned = pruneState(store.state, observedAt);
    if (folded || pruned) saveState(observedAt);
  }

  const api = {
    async requests({ includeCliUsage = false, now: requestNow } = {}) {
      const observedAt = Number.isFinite(Number(requestNow)) ? Number(requestNow) : clock();
      const snapshot = await snapshotFor(includeCliUsage, observedAt);
      if (store && pruneState(store.state, observedAt)) saveState(observedAt);
      snapshot.requests ??= Object.freeze({ revision: snapshot.revision, events: requestEvents(snapshot.indexes) });
      return snapshot.requests;
    },
    summary({ startMs = 0, endMs, now, includeCliUsage = false, config: overrideConfig } = {}) {
      const key = JSON.stringify([startMs, endMs, now, includeCliUsage, overrideConfig || null]);
      if (summaries.has(key)) return summaries.get(key);
      const observedAt = now ?? clock();
      const until = observedAt + 1;
      const effectiveRiskConfig = overrideConfig ? normalizeRiskConfig({ ...riskOptions, ...overrideConfig }) : riskOptions;
      const result = snapshotFor(includeCliUsage, observedAt).then(snapshot => {
        persistSummary(snapshot, observedAt);
        const rolling5h = windowSummary(snapshot, observedAt - 5 * HOUR, until, observedAt);
        const weekly = windowSummary(snapshot, observedAt - 7 * DAY, until, observedAt);
        const diagnostics = summarizeDiagnostics(snapshot, store);
        return {
          ...windowSummary(snapshot, startMs, endMs ?? until, observedAt),
          ...diagnostics,
          rolling5h,
          weekly,
          windowHours: effectiveRiskConfig.windowHours,
          metrics: buildMetrics(rolling5h, effectiveRiskConfig),
          streamRequests: rolling5h.streamRequests,
          clearedCount: diagnostics.clearedCount,
          risk: classifyRisk({ rolling5h, snapshot, store, observedAt, config: effectiveRiskConfig })
        };
      }).finally(() => summaries.delete(key));
      summaries.set(key, result);
      return result;
    },
    async report({ now, language = 'zh-CN', includeCliUsage = true } = {}) {
      const generatedAt = now ?? clock();
      const summary = await api.summary({ now: generatedAt, includeCliUsage });
      return { ok: true, markdown: formatSafetyReport(summary, language), generatedAt };
    }
  };
  return api;
}
