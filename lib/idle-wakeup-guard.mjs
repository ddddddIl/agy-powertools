import fs from 'node:fs';
import path from 'node:path';

const preamble = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
const header = /^\[Message\]\s+timestamp=\S+\s+sender=system\s+(?:priority=\S+\s+)?content=/;
const notice = /^\[Notice\]\s+The conversation has been idle for (\d+)m with background tasks or subagents still running\.(?: You can check their status or stop anything that is stuck or no longer needed\.)?$/;

export const DEFAULT_FLUSH_GAP_DELAYS = Object.freeze([40, 80]);

export function parseExplicitStepIndex(step) {
  if (!step || typeof step !== 'object') return null;
  const raw = step.step_index ?? step.stepIndex ?? step.step_idx ?? step.stepIdx;
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  return null;
}

function idleNoticeMatch(text) {
  if (typeof text !== 'string') return null;
  let body = text.trim();
  if (body.startsWith(preamble)) body = body.slice(preamble.length).trim();
  if (body.startsWith('<SYSTEM_MESSAGE>') && body.endsWith('</SYSTEM_MESSAGE>')) {
    body = body.slice('<SYSTEM_MESSAGE>'.length, -'</SYSTEM_MESSAGE>'.length).trim();
  }
  return notice.exec(body.replace(header, ''));
}

export function isHostIdleWakeupNoticeText(text) {
  return Boolean(idleNoticeMatch(text));
}

export function idleWakeupMinutes(step) {
  if (step?.type !== 'SYSTEM_MESSAGE' || (step.source && step.source !== 'SYSTEM')) return null;
  const match = idleNoticeMatch(step.content ?? step.text);
  return match ? Number(match[1]) : null;
}

export function inspectTrailingStepsForIdleWakeup(inputSteps) {
  const steps = Array.isArray(inputSteps) ? inputSteps : [];
  const boundary = steps.findLastIndex(step => step?.type === 'PLANNER_RESPONSE');
  let hasOtherTraffic = false;
  let hasUserInput = false;
  let idleMinutes = null;
  let noticeStepIndex = null;
  let noticeCreatedAt = null;
  let prevIndex = boundary >= 0 ? parseExplicitStepIndex(steps[boundary]) : null;
  if (boundary >= 0 && prevIndex === null) hasOtherTraffic = true;
  for (let i = boundary + 1; i < steps.length; i++) {
    const step = steps[i];
    const index = parseExplicitStepIndex(step);
    const minutes = idleWakeupMinutes(step);
    if (index === null) hasOtherTraffic = true;
    else if (prevIndex !== null && index !== prevIndex + 1) hasOtherTraffic = true;
    prevIndex = index;
    if (minutes === null) {
      hasOtherTraffic = true;
      if (step?.type === 'USER_INPUT') hasUserInput = true;
    } else {
      idleMinutes = minutes;
      noticeStepIndex = index;
      noticeCreatedAt = step.created_at ?? null;
    }
  }
  const knownStart = boundary >= 0 || parseExplicitStepIndex(steps[0]) === 0;
  return {
    matched: knownStart && idleMinutes !== null && !hasOtherTraffic,
    idleMinutes,
    noticeStepIndex,
    noticeCreatedAt,
    hasOtherTraffic,
    hasUserInput,
    lastStepIndex: parseExplicitStepIndex(steps.at(-1))
  };
}

function waitMs(ms) {
  const delay = Number.isFinite(Number(ms)) ? Math.max(0, Math.floor(Number(ms))) : 0;
  if (delay <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
}

export function recheckTranscriptAfterFlushGap(steps, initialNumSteps, read, sleep = waitMs, options = {}) {
  const opts = typeof sleep === 'function'
    ? (options && typeof options === 'object' ? options : {})
    : (sleep && typeof sleep === 'object' ? sleep : (options && typeof options === 'object' ? options : {}));
  const sleepFn = typeof sleep === 'function'
    ? sleep
    : (typeof opts.sleep === 'function' ? opts.sleep : waitMs);
  const rawDelays = opts.delays ?? opts.gapDelays ?? opts.flushDelays ?? opts.gapDelaysMs ??
    opts.flushGapDelaysMs ?? opts.recheckDelaysMs ?? DEFAULT_FLUSH_GAP_DELAYS;
  const delays = Array.isArray(rawDelays)
    ? rawDelays.map(Number).filter(value => Number.isFinite(value) && value >= 0).slice(0, 4)
    : [...DEFAULT_FLUSH_GAP_DELAYS];
  let currentSteps = Array.isArray(steps) ? steps : [];
  let tail = inspectTrailingStepsForIdleWakeup(currentSteps);
  for (const ms of delays) {
    if (tail.hasUserInput || tail.lastStepIndex === null || !(initialNumSteps > tail.lastStepIndex + 1)) break;
    try { sleepFn(ms); } catch {}
    try { currentSteps = read(); } catch { currentSteps = []; }
    if (!Array.isArray(currentSteps)) currentSteps = [];
    tail = inspectTrailingStepsForIdleWakeup(currentSteps);
  }
  const incomplete = initialNumSteps !== null &&
    (tail.lastStepIndex === null || initialNumSteps > tail.lastStepIndex + 1);
  return { steps: currentSteps, matched: tail.matched && !incomplete };
}

const messageIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function pendingMessageIds(directory) {
  const dir = fs.opendirSync(directory);
  try {
    const ids = [];
    let entry;
    while ((entry = dir.readSync())) {
      if (ids.length >= 32 || !entry.isFile() || !messageIdPattern.test(entry.name) ||
          fs.lstatSync(path.join(directory, entry.name)).size !== 0) return null;
      ids.push(entry.name);
    }
    return ids.sort();
  } finally {
    dir.closeSync();
  }
}

function inspectPendingIdleMessages(transcriptPath, conversationId, plannerTimestamp) {
  const logs = path.dirname(transcriptPath);
  const generated = path.dirname(logs);
  if (!path.isAbsolute(transcriptPath) || !/^transcript(?:_full)?\.jsonl$/.test(path.basename(transcriptPath)) ||
      path.basename(logs) !== 'logs' || path.basename(generated) !== '.system_generated') return 'unknown';
  if (path.basename(path.dirname(generated)) !== conversationId) return 'unknown';

  const messages = path.join(generated, 'messages');
  const pending = path.join(messages, 'undelivered');
  try {
    for (const directory of [messages, pending]) {
      const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!stat) return 'empty';
      if (!stat.isDirectory()) return 'unknown';
    }
    const ids = pendingMessageIds(pending);
    if (!ids) return 'unknown';
    if (!ids.length) return 'empty';

    const plannerTime = Date.parse(plannerTimestamp);
    if (!Number.isFinite(plannerTime)) return 'unknown';
    for (const id of ids) {
      const file = path.join(messages, id + '.json');
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 16384 || stat.size === 0) return 'unknown';
      const message = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (message?.id !== id || message.recipient !== conversationId || message.sender !== 'system' ||
          !(Date.parse(message.timestamp) > plannerTime) || typeof message.content !== 'string' ||
          !notice.test(message.content.trim())) return 'unknown';
    }
    return pendingMessageIds(pending)?.join(',') === ids.join(',') ? 'idle' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function matchesIdleWakeupAtEntry(checked, initialNumSteps, transcriptPath, conversationId) {
  const steps = Array.isArray(checked?.steps) ? checked.steps : [];
  const last = steps.at(-1);
  const index = parseExplicitStepIndex(last);
  const atPlanner = last?.type === 'PLANNER_RESPONSE' && index !== null && initialNumSteps === index + 1;
  const matched = Boolean(checked?.matched);
  if (!matched && !atPlanner) return false;
  const planner = atPlanner ? last : steps.findLast(step => step?.type === 'PLANNER_RESPONSE');
  const pending = inspectPendingIdleMessages(transcriptPath, conversationId, planner?.created_at);
  return pending !== 'unknown' && (matched || pending === 'idle');
}

export function emptyHostIdleWakeups() {
  return { count: 0, coldMissCount: 0, estimatedInputTokens: 0, estimatedCostUsd: 0, latestAt: null };
}

export function parseTranscriptLines(content, { preserveMalformed = false } = {}) {
  if (typeof content !== 'string' || !content) return [];
  const steps = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') steps.push(parsed);
      else if (preserveMalformed) steps.push({ type: 'INCOMPLETE_TRANSCRIPT_STEP' });
    } catch {
      if (preserveMalformed) steps.push({ type: 'INCOMPLETE_TRANSCRIPT_STEP' });
    }
  }
  return steps;
}

export function readTranscriptTail(filePath, maxBytes = 131072, options = {}) {
  if (!filePath) return [];
  const hardCapBytes = Number.isFinite(Number(options?.hardCapBytes)) && Number(options.hardCapBytes) > 0
    ? Math.floor(Number(options.hardCapBytes))
    : 2 * 1024 * 1024;
  const preserveMalformed = options?.preserveMalformed !== false;
  const initialWindow = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.max(4096, Math.floor(Number(maxBytes)))
    : 131072;
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return [];
    fd = fs.openSync(filePath, 'r');
    let windowBytes = Math.min(stat.size, Math.min(initialWindow, hardCapBytes));
    while (true) {
      const offset = stat.size - windowBytes;
      const start = Math.max(0, offset - 1);
      const length = stat.size - start;
      const buf = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(fd, buf, 0, length, start);
      let text = buf.subarray(0, bytesRead).toString('utf8');
      if (offset > 0) {
        const firstNl = text.indexOf('\n');
        text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
      }
      const steps = parseTranscriptLines(text, { preserveMalformed });
      const hasPlanner = steps.some(step => step?.type === 'PLANNER_RESPONSE');
      if (hasPlanner || offset === 0 || windowBytes >= hardCapBytes || stat.size <= windowBytes) return steps;
      windowBytes = Math.min(stat.size, Math.min(hardCapBytes, windowBytes * 4));
    }
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}
