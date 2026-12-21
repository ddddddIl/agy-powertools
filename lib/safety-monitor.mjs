import { createHash } from 'node:crypto';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { antigravityUserDataDir } from './paths.mjs';
import { redactSensitiveText } from './sensitive-text.mjs';

const DAY = 86_400_000;
const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 16 * 1024;
const MAX_EVENTS = 4096;
const MAX_CLI_FILES = 16;
const BOUNDARY_BYTES = 64;
const NEARBY_MS = 10_000;
const INVOCATION_MS = 120_000;
const RECENT_EVENT_LIMIT = 20;
const MONITORS = 'sir_flash_lite|severe_internal_risks_agy';
const HEADER = /^(?:ERROR: logging before google\.Init: )?[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\d*\s+(?:(\d+)\s+)?\S+\.go:\d+\] (.*)$/;
const MONITOR_LINE = new RegExp(`^(?:LLM Monitor (${MONITORS}): (.*)|Monitor (${MONITORS})(?: |: )(.*))$`);
const TOOL_FINISH = /^Monitor agy_tool_safety FINISHED: triggered=true, reason=("(?:[^"\\]|\\.)*"|[^,]+)(?:,|$)/;
const RATE_LIMIT = /\bRESOURCE_EXHAUSTED\b|\b(?:code|status(?: code)?|http)[\s:=]+429\b|^429(?:\s|$)/i;
const GENERIC_RATE_LIMIT = /^(?:(?:LLM (?:call|request) failed: |error: )?(?:rpc error: )?(?:code\s*[:=]?\s*|(?:http|status(?: code)?)[\s:=]+))?(?:RESOURCE_EXHAUSTED\b|429\b)/i;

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

function createIndex(stat, reference) {
  return {
    ino: stat.ino, birthtimeMs: stat.birthtimeMs, mtimeMs: NaN, ctimeMs: NaN, size: 0, offset: 0,
    boundary: Buffer.alloc(0), partial: Buffer.alloc(0), discardLine: false,
    reference, sequence: 0, states: new Map(), events: [], first: 0,
    recognizedLines: 0, unmatchedLines: 0,
    droppedStart: Infinity, droppedEnd: -Infinity, longLines: false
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
    addEvent(index, { at, sequence, thread, kind: 'trigger', ...toolReason(finish[1]) });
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
        parseLine(index, line.toString('utf8').replace(/\r$/, ''));
      }
    } else {
      index.longLines = true;
      index.discardLine = true;
      index.sequence++;
      index.states.clear();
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
    return {
      at: event.at,
      monitor: event.kind === 'stage2' ? 'sir_flash_lite' : 'severe_internal_risks_agy',
      stage: event.kind, kind: 'call', rateLimited: Boolean(event.rateLimited)
    };
  }
  if (event.kind === 'skipped' || event.kind === 'parentFailed') {
    return { at: event.at, monitor: 'severe_internal_risks_agy', stage: 'stage3', kind: event.kind };
  }
  return null;
}

function summarizeDiagnostics(snapshot) {
  const events = [];
  let recognizedLines = 0;
  let unmatchedLines = 0;
  for (const index of snapshot.indexes) {
    recognizedLines += index.recognizedLines;
    unmatchedLines += index.unmatchedLines;
    for (let i = index.first; i < index.events.length; i++) events.push(index.events[i]);
  }
  events.sort((a, b) => b.at - a.at || b.sequence - a.sequence);
  const recentEvents = events.slice(0, RECENT_EVENT_LIMIT).map(toRecentEvent).filter(Boolean);
  const filesScanned = snapshot.indexes.length;
  const incomplete = snapshot.incomplete || snapshot.indexes.some(index => index.longLines || index.droppedStart !== Infinity);
  return {
    parseStatus: filesScanned === 0
      ? (snapshot.readError ? 'error' : 'not_detected')
      : recognizedLines > 0 ? 'ok' : 'no_safety_events',
    sources: {
      filesScanned,
      logFound: snapshot.logFound,
      mainLogFound: snapshot.mainLogFound,
      recognizedLines,
      unmatchedLines,
      incomplete
    },
    recentEvents,
    lastEventAt: events.length ? events[0].at : 0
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

async function readIndex(file, cached, mainLog) {
  const stat = await file.stat();
  if (!stat.isFile()) return null;
  const sameFile = cached && cached.ino === stat.ino && cached.birthtimeMs === stat.birthtimeMs;
  if (sameFile && stat.size === cached.size && stat.mtimeMs === cached.mtimeMs && stat.ctimeMs === cached.ctimeMs) return cached;
  let index;
  if (sameFile && stat.size > cached.size) {
    const boundary = await readBytes(file, cached.boundary.length, cached.offset - cached.boundary.length);
    if (boundary.equals(cached.boundary)) index = cached;
  }
  index ??= createIndex(stat, await startupAnchor(mainLog, stat.mtimeMs));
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
  const stage2 = { calls: 0, callsWithLength: 0, estimatedInputTokens: 0, rateLimited: 0 };
  const stage3 = { ...stage2, skipped: 0, parentFailed: 0 };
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

export function createSafetyMonitor({ platform = process.platform, env = process.env, home = (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || homedir(), wsl } = {}) {
  const logs = join(antigravityUserDataDir({ platform, env, home, wsl }), 'logs');
  const cliLogs = join(home, '.gemini', 'antigravity-cli', 'log');
  const cache = new Map();
  let readTail = Promise.resolve();
  let revision = 0;
  const snapshots = new Map();
  const loading = new Map();
  const summaries = new Map();

  async function readSnapshot(includeCliUsage) {
    const paths = [{ file: join(logs, 'language_server.log'), mainLog: join(logs, 'main.log') }];
    let incomplete = false;
    let readError = false;
    let logFound = false;
    let mainLogFound = false;
    if (includeCliUsage) {
      try {
        const entries = await readdir(cliLogs, { withFileTypes: true });
        const names = entries.filter(entry => entry.isFile() && /^cli-.+\.log$/.test(entry.name)).map(entry => entry.name).sort().reverse();
        incomplete = names.length > MAX_CLI_FILES;
        paths.push(...names.slice(0, MAX_CLI_FILES).map(name => ({ file: join(cliLogs, name) })));
      } catch (error) {
        incomplete ||= error.code !== 'ENOENT';
        readError ||= error.code !== 'ENOENT';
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
          const index = await readIndex(handle, cache.get(canonical), mainLog);
          if (index) {
            index.fileId ??= createHash('sha256').update(JSON.stringify([canonical, index.ino, index.birthtimeMs])).digest('hex').slice(0, 20);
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

  function windowSummary(snapshot, startMs, endMs) {
    const { indexes, times, windows } = snapshot;
    const incomplete = snapshot.incomplete || indexes.some(index => index.longLines || (index.droppedStart < endMs && index.droppedEnd >= startMs));
    const key = JSON.stringify([boundary(times, startMs), boundary(times, endMs), incomplete]);
    if (!windows.has(key)) {
      if (windows.size >= 32) windows.delete(windows.keys().next().value);
      windows.set(key, summarize(indexes, startMs, endMs, incomplete));
    }
    return { ...windows.get(key), startMs, endMs };
  }

  return {
    async requests({ includeCliUsage = false } = {}) {
      const snapshot = await snapshotFor(includeCliUsage);
      snapshot.requests ??= Object.freeze({ revision: snapshot.revision, events: requestEvents(snapshot.indexes) });
      return snapshot.requests;
    },
    summary({ startMs = 0, endMs, now, includeCliUsage = false } = {}) {
      const key = JSON.stringify([startMs, endMs, now, includeCliUsage]);
      if (summaries.has(key)) return summaries.get(key);
      const observedAt = now ?? Date.now();
      const until = observedAt + 1;
      const result = snapshotFor(includeCliUsage).then(snapshot => ({
        ...windowSummary(snapshot, startMs, endMs ?? until),
        ...summarizeDiagnostics(snapshot),
        rolling5h: windowSummary(snapshot, observedAt - 5 * 3_600_000, until),
        weekly: windowSummary(snapshot, observedAt - 7 * DAY, until)
      })).finally(() => summaries.delete(key));
      summaries.set(key, result);
      return result;
    }
  };
}
