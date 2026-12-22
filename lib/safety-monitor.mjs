import { createHash } from 'node:crypto';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { antigravityUserDataDir } from './paths.mjs';
import { redactSensitiveText } from './sensitive-text.mjs';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const RETENTION_MS = 24 * HOUR;
const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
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
const MONITORS = 'sir_flash_lite|severe_internal_risks_agy';
const HEADER = /^(?:ERROR: logging before google\.Init: )?[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\d*\s+(?:(\d+)\s+)?\S+\.go:\d+\] (.*)$/;
const GLOG_HEADER = /(?:ERROR: logging before google\.Init: )?[IWEF]\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+(?:\d+\s+)?[A-Za-z0-9_.-]+\.go:\d+\]/g;
const MONITOR_LINE = new RegExp(`^(?:LLM Monitor (${MONITORS}): (.*)|Monitor (${MONITORS})(?: |: )(.*))$`);
const TOOL_FINISH = /^Monitor agy_tool_safety FINISHED: triggered=(true|false)(?:, reason=("(?:[^"\\]|\\.)*"|[^,]+))?(?:,.*)?$/;
const RATE_LIMIT = /\bRESOURCE_EXHAUSTED\b|\b(?:code|status(?: code)?|http)[\s:=]+429\b|^429(?:\s|$)/i;
const GENERIC_RATE_LIMIT = /^(?:(?:LLM (?:call|request) failed: |error: )?(?:rpc error: )?(?:code\s*[:=]?\s*|(?:http|status(?: code)?)[\s:=]+))?(?:RESOURCE_EXHAUSTED\b|429\b)/i;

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
  newChat: Object.freeze({ id: 'start_new_chat', label: '开一个新对话，避免旧对话内容越滚越大' }),
  pause: Object.freeze({ id: 'pause_parallel_tasks', label: '先暂停同时进行的多个任务，等额度恢复后再继续' }),
  split: Object.freeze({ id: 'split_tasks', label: '把大任务拆成小步骤，一次少处理一些文件或命令' }),
  reduce: Object.freeze({ id: 'reduce_concurrent_tasks', label: '减少同时进行的对话和命令行任务数量' }),
  batch: Object.freeze({ id: 'batch_edits', label: '把多次修改和搜索合并起来，减少重复操作' })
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

function toolReason(raw) {
  let value = raw.trim();
  if (value.startsWith('"')) {
    try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
  }
  value = value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 160);
  const match = /^unsupported_tool:\s*(.+)$/.exec(value);
  return match ? { reason: 'unsupported_tool', tool: match[1] } : { reason: value };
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
    recognizedLines: 0, unmatchedLines: 0,
    droppedStart: Infinity, droppedEnd: -Infinity, longLines: false,
    path: null, truncated: false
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

function recent(entry, at, sequence, maxMs, maxLines) {
  return entry && Math.abs(at - entry.at) <= maxMs && sequence - entry.sequence <= maxLines;
}

function uniquelyNearby(index, kind, at, sequence, thread, predicate = () => true) {
  const candidates = [];
  for (let i = index.events.length - 1; i >= index.first; i--) {
    const event = index.events[i];
    if (sequence - event.sequence > 32) break;
    if (event.kind === kind && recent(event, at, sequence, NEARBY_MS, 32) && predicate(event)) candidates.push(event);
  }
  const sameThread = thread ? candidates.filter(event => event.thread === thread) : [];
  const matches = sameThread.length ? sameThread : candidates.filter(event => !thread || !event.thread);
  return matches.length === 1 ? matches[0] : null;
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
    if (thread && GENERIC_RATE_LIMIT.test(message)) {
      index.recognizedLines++;
      const state = index.states.get(thread);
      if (state?.call && RATE_LIMIT.test(message)) state.call.rateLimited = true;
    } else {
      index.unmatchedLines++;
      if (thread) {
        const state = index.states.get(thread);
        if (state) delete state.call;
      }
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
  if (action === 'SKIPPED' && stage === 'stage3') {
    addEvent(index, { at, sequence, thread, kind: 'skipped' });
    return;
  }
  if (stage === 'stage3' && action === 'parent sir_flash_lite failed, running it anyway') {
    const call = uniquelyNearby(index, 'stage3', at, sequence, thread, event => !event.parentFailed);
    if (call && call.at === at) call.parentFailed = true;
    addEvent(index, { at, sequence, thread, kind: 'parentFailed', paired: Boolean(call && call.at === at) });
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
      at, sequence, thread, kind: stage, length: paired ? pending.length : null, rateLimited: false,
      trigger, parentFailed: Boolean(parentFailure || parent?.rateLimited)
    });
  } else if (RATE_LIMIT.test(action)) {
    let call = !state.overlapping ? state.call : null;
    if (!call && !state.overlapping && !existing) {
      const candidates = [...index.states.values()].filter(candidate => candidate.monitor === monitor && candidate.call && !candidate.overlapping);
      if (candidates.length === 1) call = candidates[0].call;
    }
    if (call) call.rateLimited = true;
    if (action.startsWith('FINISHED:')) index.states.delete(key);
    return;
  } else if (/^(?:Evaluation complete\.|FINISHED:)/.test(action)) {
    index.states.delete(key);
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

function sanitizeEventText(value, max) {
  if (typeof value !== 'string') return '';
  return redactSensitiveText(value).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function toRecentEvent(event) {
  if (event.kind === 'trigger') {
    const reason = sanitizeEventText(event.reason, 120);
    const tool = sanitizeEventText(event.tool, 80);
    return {
      at: event.at, monitor: 'agy_tool_safety', stage: 'stage1', kind: 'trigger',
      ...(reason ? { reason } : {}),
      ...(tool ? { tool } : {})
    };
  }
  if (event.kind === 'stage2' || event.kind === 'stage3') {
    const reason = sanitizeEventText(event.trigger?.reason, 120);
    const tool = sanitizeEventText(event.trigger?.tool, 80);
    return {
      at: event.at,
      monitor: event.kind === 'stage2' ? 'sir_flash_lite' : 'severe_internal_risks_agy',
      stage: event.kind,
      kind: 'call',
      rateLimited: Boolean(event.rateLimited),
      ...(event.length !== null ? { estimatedInputTokens: Math.round(event.length / 4) } : {}),
      ...(event.parentFailed ? { parentFailed: true } : {}),
      ...(reason ? { reason } : {}),
      ...(tool ? { tool } : {})
    };
  }
  if (event.kind === 'skipped' || event.kind === 'parentFailed') {
    return { at: event.at, monitor: 'severe_internal_risks_agy', stage: 'stage3', kind: event.kind };
  }
  return null;
}

function emptyStage() {
  return { calls: 0, callsWithLength: 0, estimatedInputTokens: 0, rateLimited: 0 };
}

function emptyStage3() {
  return { ...emptyStage(), skipped: 0, parentFailed: 0 };
}

function emptyBucket() {
  return { stage1: { reasons: {} }, stage2: emptyStage(), stage3: emptyStage3() };
}

function emptyState() {
  return {
    version: STATE_VERSION, updatedAt: 0, lastEventAt: 0,
    buckets: {}, recentHeavy: [], recentEvents: [], files: {}, seen: {}
  };
}

function normalizeState(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION) return state;
  state.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  state.lastEventAt = Number.isFinite(raw.lastEventAt) ? raw.lastEventAt : 0;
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
        for (const field of ['calls', 'callsWithLength', 'estimatedInputTokens', 'rateLimited']) {
          const n = Number(source[field]);
          if (Number.isFinite(n) && n > 0) bucket[stageKey][field] = n;
        }
      }
      for (const field of ['skipped', 'parentFailed']) {
        const n = Number(value.stage3?.[field]);
        if (Number.isFinite(n) && n > 0) bucket.stage3[field] = n;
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
    state.recentEvents = raw.recentEvents
      .filter(item => item && typeof item === 'object' && Number.isFinite(item.at))
      .slice(0, RECENT_EVENT_LIMIT);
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
        reference: Number.isFinite(cursor.reference) ? cursor.reference : 0
      };
    }
  }
  if (raw.seen && typeof raw.seen === 'object' && !Array.isArray(raw.seen)) {
    for (const [key, at] of Object.entries(raw.seen)) {
      const ts = Number(at);
      if (Number.isFinite(ts)) state.seen[key] = ts;
    }
  }
  return state;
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

function pushRecentEvent(list, event) {
  const item = toRecentEvent(event);
  if (!item) return;
  const json = JSON.stringify(item);
  for (const existing of list) {
    if (JSON.stringify(existing) === json) return;
  }
  list.push(item);
  list.sort((a, b) => b.at - a.at);
  if (list.length > RECENT_EVENT_LIMIT) list.length = RECENT_EVENT_LIMIT;
}

function foldEvent(state, event) {
  state.lastEventAt = Math.max(state.lastEventAt || 0, event.at);
  if (event.kind === 'trigger') {
    const bucket = bucketFor(state, event.at);
    const key = JSON.stringify([event.reason || 'other', event.tool || '']);
    bucket.stage1.reasons[key] = (bucket.stage1.reasons[key] || 0) + 1;
  } else if (event.kind === 'skipped' || event.kind === 'parentFailed') {
    bucketFor(state, event.at).stage3[event.kind]++;
  } else if (event.kind === 'stage2' || event.kind === 'stage3') {
    const bucket = bucketFor(state, event.at);
    const stage = event.kind === 'stage2' ? bucket.stage2 : bucket.stage3;
    stage.calls++;
    if (event.length !== null) {
      stage.callsWithLength++;
      stage.estimatedInputTokens += Math.round(event.length / 4);
    }
    if (event.rateLimited) stage.rateLimited++;
    if (event.kind === 'stage3') {
      state.recentHeavy.push({ at: event.at, length: event.length });
      if (state.recentHeavy.length > MAX_RECENT_HEAVY * 2) state.recentHeavy = state.recentHeavy.slice(-MAX_RECENT_HEAVY);
    }
  }
  pushRecentEvent(state.recentEvents, event);
}

function pruneState(state, now) {
  let changed = false;
  const cutoff = now - RETENTION_MS;
  const minMinute = Math.floor(cutoff / MINUTE);
  for (const key of Object.keys(state.buckets)) {
    const minute = Number(key);
    if (!Number.isFinite(minute) || minute < minMinute) {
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
  for (const item of [...first, ...second]) {
    const key = JSON.stringify(item);
    if (!merged.has(key)) merged.set(key, item);
  }
  return [...merged.values()].sort((a, b) => b.at - a.at).slice(0, RECENT_EVENT_LIMIT);
}

function summarizeDiagnostics(snapshot, store) {
  const events = [];
  let recognizedLines = 0;
  let unmatchedLines = 0;
  for (const index of snapshot.indexes) {
    recognizedLines += index.recognizedLines;
    unmatchedLines += index.unmatchedLines;
    for (let i = index.first; i < index.events.length; i++) events.push(index.events[i]);
  }
  events.sort((a, b) => b.at - a.at || b.sequence - a.sequence);
  const indexedRecent = events.slice(0, RECENT_EVENT_LIMIT).map(toRecentEvent).filter(Boolean);
  const recentEvents = store ? mergeRecentEvents(store.state.recentEvents, indexedRecent) : indexedRecent;
  const filesScanned = snapshot.indexes.length;
  const persisted = Boolean(store && store.state.lastEventAt > 0);
  const incomplete = snapshot.incomplete || snapshot.indexes.some(index => index.longLines || index.droppedStart !== Infinity);
  return {
    parseStatus: filesScanned === 0
      ? (snapshot.readError ? 'error' : 'not_detected')
      : recognizedLines > 0 || persisted ? 'ok' : 'no_safety_events',
    sources: {
      filesScanned,
      logFound: snapshot.logFound,
      mainLogFound: snapshot.mainLogFound,
      recognizedLines,
      unmatchedLines,
      incomplete,
      ...(store ? { restoredFromPersistence: store.restored || (store.truncated && hasPersistedData(store.state)) } : {})
    },
    recentEvents,
    lastEventAt: Math.max(events.length ? events[0].at : 0, store?.state.lastEventAt || 0)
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
  index.restored = true;
  return index;
}

async function readIndex(file, cached, mainLog, savedCursor) {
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
    truncated = true;
  }
  index ??= createIndex(stat, await startupAnchor(mainLog, stat.mtimeMs));
  if (truncated) index.truncated = true;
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

function summarize(indexes, startMs, endMs, incomplete) {
  const stage2 = emptyStage();
  const stage3 = emptyStage3();
  const reasons = new Map();
  let matched = false;
  for (const index of indexes) {
    incomplete ||= index.longLines || (index.droppedStart < endMs && index.droppedEnd >= startMs);
    for (let i = index.first; i < index.events.length; i++) {
      const event = index.events[i];
      if (event.at < startMs || event.at >= endMs) continue;
      matched = true;
      if (event.kind === 'trigger') {
        const { reason, tool } = event;
        const key = JSON.stringify([reason, tool]);
        if (!reasons.has(key)) reasons.set(key, { reason, ...(tool ? { tool } : {}), count: 0 });
        reasons.get(key).count++;
      } else if (event.kind === 'skipped' || event.kind === 'parentFailed') {
        stage3[event.kind]++;
      } else {
        const stage = event.kind === 'stage2' ? stage2 : stage3;
        stage.calls++;
        if (event.length !== null) {
          stage.callsWithLength++;
          stage.estimatedInputTokens += Math.round(event.length / 4);
        }
        if (event.rateLimited) stage.rateLimited++;
      }
    }
  }
  const calls = stage2.calls + stage3.calls;
  return {
    startMs, endMs, incomplete,
    status: matched ? 'ok' : indexes.some(index => index.size) ? 'no_events' : indexes.length ? 'empty' : 'no_logs',
    stage1: { reasons: [...reasons.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason) || (a.tool || '').localeCompare(b.tool || '')) },
    stage2, stage3, attributable429: stage2.rateLimited + stage3.rateLimited,
    stage3CallShare: calls ? stage3.calls / calls : null, actualQuotaShare: null
  };
}

function addStage(first, second) {
  return {
    calls: first.calls + second.calls,
    callsWithLength: first.callsWithLength + second.callsWithLength,
    estimatedInputTokens: first.estimatedInputTokens + second.estimatedInputTokens,
    rateLimited: first.rateLimited + second.rateLimited
  };
}

function addStage3(first, second) {
  return {
    ...addStage(first, second),
    skipped: first.skipped + second.skipped,
    parentFailed: first.parentFailed + second.parentFailed
  };
}

function mergeSummaries(first, second, startMs, endMs) {
  const stage2 = addStage(first.stage2, second.stage2);
  const stage3 = addStage3(first.stage3, second.stage3);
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
    stage2, stage3, attributable429: stage2.rateLimited + stage3.rateLimited,
    stage3CallShare: calls ? stage3.calls / calls : null, actualQuotaShare: null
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
      for (const field of ['calls', 'callsWithLength', 'estimatedInputTokens', 'rateLimited']) {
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
    return { reason, ...(tool ? { tool } : {}), count };
  }).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason) || (a.tool || '').localeCompare(b.tool || ''));
  const calls = stage2.calls + stage3.calls;
  return {
    startMs, endMs,
    incomplete: Boolean(snapshot.incomplete || snapshot.indexes.some(index => index.longLines)),
    status: bucketStatus(snapshot, matched),
    stage1: { reasons },
    stage2, stage3, attributable429: stage2.rateLimited + stage3.rateLimited,
    stage3CallShare: calls ? stage3.calls / calls : null, actualQuotaShare: null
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
      safetyStage: event.kind,
      safetyReason: event.trigger?.reason,
      safetyTool: event.trigger?.tool,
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

  if (parentFailed > 0 || (attributable429 >= 1 && stage3Calls >= 1) || unparentedJump) {
    const details = [];
    if (attributable429 > 0) details.push(`${attributable429} 次请求被限流`);
    if (parentFailed > 0) details.push(`${parentFailed} 次深度审核直接兜底启动`);
    if (!details.length) details.push(`${stage3Calls} 次深度审核异常集中`);
    return {
      level: 'critical',
      code: '429_avalanche',
      summary: `后台审查出现连锁反应：近 ${config.windowHours} 小时${details.join('，')}，继续操作可能被频繁卡住。`,
      actions: [RISK_ACTIONS.newChat, RISK_ACTIONS.pause, RISK_ACTIONS.split]
    };
  }

  const burst = stats.stage3Recent >= config.heavyBurstCount;
  const sticky = stats.largeStreak >= config.heavyStreakCount;
  const volume = stage3Calls >= config.heavyVolumeCalls && heavyAvgChars >= config.stickyCharThreshold;
  if (burst || sticky || volume) {
    const critical = stats.stage3Recent >= config.heavyCriticalCount || stats.chars15m >= config.heavyCriticalChars;
    const summary = critical
      ? `最近后台深度审核非常频繁：近 ${config.heavyBurstWindowMin} 分钟 ${stats.stage3Recent} 次，近 15 分钟累计约 ${Math.round(stats.chars15m / 1000)}K 字符，额度消耗很快。`
      : `最近后台深度审核明显增多：近 ${config.heavyBurstWindowMin} 分钟 ${stats.stage3Recent} 次，近 ${config.windowHours} 小时共 ${stage3Calls} 次，额度消耗会加快。`;
    return {
      level: critical ? 'critical' : 'warn',
      code: 'heavy_burst_or_sticky',
      summary,
      actions: [RISK_ACTIONS.newChat, RISK_ACTIONS.split, RISK_ACTIONS.pause]
    };
  }

  if (stage2Calls >= config.precheckWarnCount) {
    return {
      level: 'warn',
      code: 'approaching_limit',
      summary: `近 ${config.windowHours} 小时快速检查已用 ${stage2Calls} 次，接近额度上限（约 ${config.precheckLimit} 次），再继续可能被限流。`,
      actions: [RISK_ACTIONS.reduce, RISK_ACTIONS.batch]
    };
  }

  if (safetyEventCount(rolling5h) > 0) {
    return {
      level: 'normal',
      code: 'normal',
      summary: `后台审查运行正常：近 ${config.windowHours} 小时快速检查 ${stage2Calls} 次、深度审核 ${stage3Calls} 次，没有出现限流。`,
      actions: []
    };
  }

  return {
    level: 'none',
    code: 'none',
    summary: `近 ${config.windowHours} 小时没有记录到后台审查事件。`,
    actions: []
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
    reference: index.reference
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
    first.reference === second.reference;
}

export function createSafetyMonitor({ platform = process.platform, env = process.env, home = (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || homedir(), wsl, statePath, config, riskConfig } = {}) {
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

  function saveState() {
    if (!store) return;
    try {
      store.state.updatedAt = Math.max(store.state.updatedAt || 0, Date.now());
      atomicWriteJson(store.path, store.state, { pretty: false });
    } catch { /* Persistence is best effort and must never break monitoring. */ }
  }

  function foldSnapshot(indexes) {
    if (!store) return false;
    const state = store.state;
    let dirty = false;
    for (const index of indexes) {
      for (let i = index.first; i < index.events.length; i++) {
        const event = index.events[i];
        if (event.folded) continue;
        event.folded = true;
        const key = `${index.fileId || index.path || ''}:${event.kind}:${event.at}:${event.sequence}`;
        if (Object.hasOwn(state.seen, key)) continue;
        state.seen[key] = event.at;
        foldEvent(state, event);
        dirty = true;
      }
      if (index.path) {
        const cursor = cursorFor(index);
        if (!sameCursor(state.files[index.path], cursor)) {
          state.files[index.path] = cursor;
          dirty = true;
        }
      }
    }
    return dirty;
  }

  async function readSnapshot(includeCliUsage) {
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
          const index = await readIndex(handle, cache.get(canonical), mainLog, store?.state.files[canonical]);
          if (index) {
            if (index.truncated) store.truncated = true;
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
    if (includeCliUsage) for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path);
    if (store && foldSnapshot(indexes)) saveState();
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

  function snapshotFor(includeCliUsage) {
    if (loading.has(includeCliUsage)) return loading.get(includeCliUsage);
    const result = readTail.then(() => readSnapshot(includeCliUsage)).finally(() => loading.delete(includeCliUsage));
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
      const incomplete = snapshot.incomplete || snapshot.indexes.some(index => index.longLines || (index.droppedStart < endMs && index.droppedEnd >= startMs));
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
    const folded = foldSnapshot(snapshot.indexes);
    const pruned = pruneState(store.state, observedAt);
    if (folded || pruned) saveState();
  }

  return {
    async requests({ includeCliUsage = false } = {}) {
      const snapshot = await snapshotFor(includeCliUsage);
      snapshot.requests ??= Object.freeze({ revision: snapshot.revision, events: requestEvents(snapshot.indexes) });
      return snapshot.requests;
    },
    summary({ startMs = 0, endMs, now, includeCliUsage = false, config: overrideConfig } = {}) {
      const key = JSON.stringify([startMs, endMs, now, includeCliUsage, overrideConfig || null]);
      if (summaries.has(key)) return summaries.get(key);
      const observedAt = now ?? Date.now();
      const until = observedAt + 1;
      const effectiveRiskConfig = overrideConfig ? normalizeRiskConfig({ ...riskOptions, ...overrideConfig }) : riskOptions;
      const result = snapshotFor(includeCliUsage).then(snapshot => {
        persistSummary(snapshot, observedAt);
        const rolling5h = windowSummary(snapshot, observedAt - 5 * HOUR, until, observedAt);
        const weekly = windowSummary(snapshot, observedAt - 7 * DAY, until, observedAt);
        return {
          ...windowSummary(snapshot, startMs, endMs ?? until, observedAt),
          ...summarizeDiagnostics(snapshot, store),
          rolling5h,
          weekly,
          risk: classifyRisk({ rolling5h, snapshot, store, observedAt, config: effectiveRiskConfig })
        };
      }).finally(() => summaries.delete(key));
      summaries.set(key, result);
      return result;
    }
  };
}
