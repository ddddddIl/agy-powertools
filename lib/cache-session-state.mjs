import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteJson, syncWaitMs } from './atomic-fs.mjs';
import { pluginDataDir } from './paths.mjs';
import { normalizeSettings } from './settings.mjs';

const SESSION_STATE_VERSION = 1;
const MAX_COUNT_MIN = 0;
const MAX_COUNT_MAX = 99;
const DEFAULT_MAX_COUNT = 1;
const TRANSIENT_READ_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE']);
const SESSION_LOCK_TIMEOUT_MS = 3000;
const SESSION_LOCK_STALE_MS = 5000;
const DEFAULT_PENDING_ACK_MS = 60_000;
const COLD_MISS_TRIP_THRESHOLD = 2;

export function defaultSessionStatePath() {
  return join(pluginDataDir(), 'cache-session-state.json');
}

function defaultSessionState() {
  return {
    override: false,
    enabled: false,
    maxCount: DEFAULT_MAX_COUNT,
    roundUsed: 0,
    totalUsed: 0,
    lastUserAnchor: null,
    lastKeepaliveTs: 0,
    lastRequestTs: 0,
    idleBlockedCount: 0,
    idleSavedTokens: 0,
    consecutiveShortColdMisses: 0,
    coldMissTripped: false,
    pendingColdCheck: null,
    pendingAckUntilTs: 0,
    idleDetectedCount: 0
  };
}

function normalizeMaxCount(value, fallback = DEFAULT_MAX_COUNT) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_COUNT_MAX, Math.max(MAX_COUNT_MIN, Math.round(num)));
}

function toNonNegativeInt(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function toNonNegativeNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function normalizeTimestamp(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function normalizeAnchor(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value !== 0) return value;
  return null;
}

function normalizePendingColdCheck(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sentAt = normalizeTimestamp(raw.sentAt, 0);
  const anchor = normalizeAnchor(raw.anchor);
  if (sentAt <= 0 && anchor === null) return null;
  return { sentAt, ...(anchor !== null ? { anchor } : {}) };
}

function normalizeSessionState(raw) {
  const base = defaultSessionState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  return {
    override: raw.override === true,
    enabled: raw.enabled === true,
    maxCount: normalizeMaxCount(raw.maxCount),
    roundUsed: toNonNegativeInt(raw.roundUsed),
    totalUsed: toNonNegativeInt(raw.totalUsed),
    lastUserAnchor: normalizeAnchor(raw.lastUserAnchor),
    lastKeepaliveTs: normalizeTimestamp(raw.lastKeepaliveTs),
    lastRequestTs: normalizeTimestamp(raw.lastRequestTs),
    idleBlockedCount: toNonNegativeInt(raw.idleBlockedCount),
    idleSavedTokens: toNonNegativeNumber(raw.idleSavedTokens),
    consecutiveShortColdMisses: toNonNegativeInt(raw.consecutiveShortColdMisses),
    coldMissTripped: raw.coldMissTripped === true,
    pendingColdCheck: normalizePendingColdCheck(raw.pendingColdCheck),
    pendingAckUntilTs: normalizeTimestamp(raw.pendingAckUntilTs),
    idleDetectedCount: toNonNegativeInt(raw.idleDetectedCount)
  };
}

function normalizeConversationId(conversationId) {
  if (typeof conversationId === 'string') return conversationId.trim();
  if (typeof conversationId === 'number' && Number.isFinite(conversationId)) return String(conversationId);
  return '';
}

function isSafeSessionKey(key) {
  return Boolean(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function readStoreFile(filePath, attempts = 4) {
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (TRANSIENT_READ_CODES.has(err?.code) && attempt + 1 < attempts) {
        syncWaitMs(15 * (attempt + 1));
        continue;
      }
      return null;
    }
  }
}

function normalizeSessions(rawSessions) {
  if (!rawSessions || typeof rawSessions !== 'object' || Array.isArray(rawSessions)) return {};
  const entries = [];
  for (const [id, raw] of Object.entries(rawSessions)) {
    const key = normalizeConversationId(id);
    if (!isSafeSessionKey(key)) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    entries.push([key, normalizeSessionState(raw)]);
  }
  return Object.fromEntries(entries);
}

export function loadCacheSessionStore(filePath = defaultSessionStatePath()) {
  const empty = { version: SESSION_STATE_VERSION, sessions: {} };
  const text = readStoreFile(filePath);
  if (text === null) return empty;
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return empty;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return empty;
  return {
    version: SESSION_STATE_VERSION,
    sessions: normalizeSessions(data.sessions)
  };
}

export function saveCacheSessionStore(store, filePath = defaultSessionStatePath()) {
  const rawSessions = store && typeof store === 'object' && !Array.isArray(store) ? store.sessions : null;
  const normalized = {
    version: SESSION_STATE_VERSION,
    sessions: normalizeSessions(rawSessions)
  };
  atomicWriteJson(filePath, normalized);
  return normalized;
}

export function getSessionState(filePath = defaultSessionStatePath(), conversationId) {
  const id = normalizeConversationId(conversationId);
  if (!isSafeSessionKey(id)) return defaultSessionState();
  const store = loadCacheSessionStore(filePath);
  return Object.hasOwn(store.sessions, id) ? { ...store.sessions[id] } : defaultSessionState();
}

function withSessionFileLock(filePath, fn) {
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + SESSION_LOCK_TIMEOUT_MS;
  let locked = false;
  let attempt = 0;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
  } catch {}
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      closeSync(fd);
      locked = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST' || Date.now() >= deadline) break;
      try {
        const info = statSync(lockPath);
        if (Date.now() - info.mtimeMs > SESSION_LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        continue;
      }
      attempt += 1;
      syncWaitMs(Math.min(25, 5 + attempt * 3));
    }
  }
  try {
    return fn();
  } finally {
    if (locked) {
      try { unlinkSync(lockPath); } catch {}
    }
  }
}

function readSessionContext(filePath, conversationId) {
  const id = normalizeConversationId(conversationId);
  const store = loadCacheSessionStore(filePath);
  const state = isSafeSessionKey(id) && Object.hasOwn(store.sessions, id)
    ? { ...store.sessions[id] }
    : defaultSessionState();
  return { id, store, state };
}

function persistSessionState(context, filePath) {
  if (!isSafeSessionKey(context.id)) return { ...context.state };
  const state = normalizeSessionState(context.state);
  context.store.sessions[context.id] = state;
  saveCacheSessionStore(context.store, filePath);
  return { ...state };
}

function mutateSessionState(filePath, conversationId, mutate) {
  return withSessionFileLock(filePath, () => {
    const context = readSessionContext(filePath, conversationId);
    mutate(context.state);
    return persistSessionState(context, filePath);
  });
}

export function resolveEffectiveCacheConfig(settings = {}, sessionState = null) {
  const globalSettings = normalizeSettings(settings);
  const session = normalizeSessionState(sessionState);
  const ttlMinutes = globalSettings.cacheTtlMinutes;
  const override = session.override === true;
  return {
    ttlMinutes,
    ttlSec: ttlMinutes * 60,
    override,
    enabled: override ? session.enabled : globalSettings.cacheAutoKeepalive,
    maxCount: override ? session.maxCount : globalSettings.cacheAutoKeepaliveMaxCount,
    leadSec: globalSettings.cacheAutoKeepaliveLeadSec,
    minPercent: globalSettings.cacheAutoKeepaliveMinPercent,
    allowCold: globalSettings.cacheAutoKeepaliveAllowCold === true
  };
}

export function updateSessionOverride(filePath, conversationId, { enabled, maxCount } = {}) {
  return mutateSessionState(filePath, conversationId, state => {
    state.override = true;
    state.enabled = enabled === undefined ? state.enabled : Boolean(enabled);
    state.maxCount = maxCount === undefined ? state.maxCount : normalizeMaxCount(maxCount, state.maxCount);
  });
}

export function resetSessionOverride(filePath, conversationId) {
  return mutateSessionState(filePath, conversationId, state => {
    state.override = false;
    state.enabled = false;
    state.maxCount = DEFAULT_MAX_COUNT;
    state.consecutiveShortColdMisses = 0;
    state.coldMissTripped = false;
    state.pendingColdCheck = null;
    state.pendingAckUntilTs = 0;
  });
}

export function recordRoundAnchor(filePath, conversationId, anchor) {
  const normalized = normalizeAnchor(anchor);
  return withSessionFileLock(filePath, () => {
    const context = readSessionContext(filePath, conversationId);
    if (!normalized || normalized === context.state.lastUserAnchor) return { ...context.state };
    context.state.roundUsed = 0;
    context.state.lastUserAnchor = normalized;
    context.state.consecutiveShortColdMisses = 0;
    context.state.coldMissTripped = false;
    context.state.pendingColdCheck = null;
    context.state.pendingAckUntilTs = 0;
    return persistSessionState(context, filePath);
  });
}

export function recordKeepaliveSent(filePath, conversationId, { ts = Date.now(), anchor, pendingAckMs = DEFAULT_PENDING_ACK_MS } = {}) {
  return mutateSessionState(filePath, conversationId, state => {
    const normalized = normalizeAnchor(anchor);
    if (normalized && normalized !== state.lastUserAnchor) {
      state.lastUserAnchor = normalized;
      state.roundUsed = 0;
      state.consecutiveShortColdMisses = 0;
      state.coldMissTripped = false;
    }
    const timestamp = normalizeTimestamp(ts, Date.now());
    state.roundUsed = toNonNegativeInt(state.roundUsed) + 1;
    state.totalUsed = toNonNegativeInt(state.totalUsed) + 1;
    state.lastKeepaliveTs = timestamp;
    state.lastRequestTs = timestamp;
    state.pendingColdCheck = { sentAt: timestamp, ...(normalized ? { anchor: normalized } : {}) };
    const rawAckMs = Number(pendingAckMs);
    const ackMs = Number.isFinite(rawAckMs) && rawAckMs > 0 ? rawAckMs : 0;
    state.pendingAckUntilTs = ackMs > 0 ? timestamp + ackMs : 0;
  });
}

export function recordRequestTimestamp(filePath, conversationId, ts = Date.now()) {
  return mutateSessionState(filePath, conversationId, state => {
    const timestamp = normalizeTimestamp(ts, Date.now());
    const pendingSentAt = normalizeTimestamp(state.pendingColdCheck?.sentAt, 0);
    const newerThanSend = pendingSentAt > 0 ? timestamp > pendingSentAt : timestamp > state.lastRequestTs;
    if (state.pendingAckUntilTs > 0 && newerThanSend) {
      state.pendingAckUntilTs = 0;
    }
    state.lastRequestTs = timestamp;
  });
}

export function recordIdleWakeupDetected(filePath, conversationId, { ts } = {}) {
  return mutateSessionState(filePath, conversationId, state => {
    state.idleDetectedCount = toNonNegativeInt(state.idleDetectedCount) + 1;
  });
}

export function recordIdleWakeupBlocked(filePath, conversationId, { savedTokens = 0, ts = Date.now() } = {}) {
  return mutateSessionState(filePath, conversationId, state => {
    state.idleDetectedCount = toNonNegativeInt(state.idleDetectedCount) + 1;
    state.idleBlockedCount = toNonNegativeInt(state.idleBlockedCount) + 1;
    state.idleSavedTokens = toNonNegativeNumber(state.idleSavedTokens) + Math.max(0, Number(savedTokens) || 0);
  });
}

export function applyKeepaliveColdUsage(filePath, conversationId, { cacheReadTokens, cacheReadReported } = {}) {
  return mutateSessionState(filePath, conversationId, state => {
    if (cacheReadReported === true) {
      const tokens = Number(cacheReadTokens);
      if (Number.isFinite(tokens) && tokens > 0) {
        state.consecutiveShortColdMisses = 0;
        state.coldMissTripped = false;
      } else {
        state.consecutiveShortColdMisses = toNonNegativeInt(state.consecutiveShortColdMisses) + 1;
        if (state.consecutiveShortColdMisses >= COLD_MISS_TRIP_THRESHOLD) state.coldMissTripped = true;
      }
    }
    state.pendingColdCheck = null;
    state.pendingAckUntilTs = 0;
  });
}
