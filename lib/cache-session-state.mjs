import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, syncWaitMs } from './atomic-fs.mjs';
import { pluginDataDir } from './paths.mjs';
import { normalizeSettings } from './settings.mjs';

const SESSION_STATE_VERSION = 1;
const MAX_COUNT_MIN = 0;
const MAX_COUNT_MAX = 99;
const DEFAULT_MAX_COUNT = 1;
const TRANSIENT_READ_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE']);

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
    idleSavedTokens: 0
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
    idleSavedTokens: toNonNegativeNumber(raw.idleSavedTokens)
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
    minTokens: globalSettings.cacheAutoKeepaliveMinTokens
  };
}

export function updateSessionOverride(filePath, conversationId, { enabled, maxCount } = {}) {
  const context = readSessionContext(filePath, conversationId);
  const { state } = context;
  state.override = true;
  state.enabled = enabled === undefined ? state.enabled : Boolean(enabled);
  state.maxCount = maxCount === undefined ? state.maxCount : normalizeMaxCount(maxCount, state.maxCount);
  return persistSessionState(context, filePath);
}

export function resetSessionOverride(filePath, conversationId) {
  const context = readSessionContext(filePath, conversationId);
  const { state } = context;
  state.override = false;
  state.enabled = false;
  state.maxCount = DEFAULT_MAX_COUNT;
  return persistSessionState(context, filePath);
}

export function recordRoundAnchor(filePath, conversationId, anchor) {
  const context = readSessionContext(filePath, conversationId);
  const normalized = normalizeAnchor(anchor);
  if (!normalized || normalized === context.state.lastUserAnchor) return { ...context.state };
  context.state.roundUsed = 0;
  context.state.lastUserAnchor = normalized;
  return persistSessionState(context, filePath);
}

export function recordKeepaliveSent(filePath, conversationId, { ts = Date.now(), anchor } = {}) {
  const context = readSessionContext(filePath, conversationId);
  const { state } = context;
  const normalized = normalizeAnchor(anchor);
  if (normalized && normalized !== state.lastUserAnchor) {
    state.lastUserAnchor = normalized;
    state.roundUsed = 0;
  }
  const timestamp = normalizeTimestamp(ts, Date.now());
  state.roundUsed = toNonNegativeInt(state.roundUsed) + 1;
  state.totalUsed = toNonNegativeInt(state.totalUsed) + 1;
  state.lastKeepaliveTs = timestamp;
  state.lastRequestTs = timestamp;
  return persistSessionState(context, filePath);
}

export function recordRequestTimestamp(filePath, conversationId, ts = Date.now()) {
  const context = readSessionContext(filePath, conversationId);
  context.state.lastRequestTs = normalizeTimestamp(ts, Date.now());
  return persistSessionState(context, filePath);
}

export function recordIdleWakeupBlocked(filePath, conversationId, { savedTokens = 0, ts = Date.now() } = {}) {
  const context = readSessionContext(filePath, conversationId);
  const { state } = context;
  state.idleBlockedCount = toNonNegativeInt(state.idleBlockedCount) + 1;
  state.idleSavedTokens = toNonNegativeNumber(state.idleSavedTokens) + Math.max(0, Number(savedTokens) || 0);
  return persistSessionState(context, filePath);
}
