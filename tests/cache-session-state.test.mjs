import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DEFAULT_SETTINGS,
  IDLE_WAKEUP_GUARDS,
  NON_PORTABLE_SETTING_KEYS,
  createSettingsStore,
  exportSettingsPayload,
  normalizeSettings,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import { pluginDataDir } from '../lib/paths.mjs';
import {
  applyKeepaliveColdUsage,
  defaultSessionStatePath,
  getSessionState,
  loadCacheSessionStore,
  recordIdleWakeupBlocked,
  recordIdleWakeupDetected,
  recordKeepaliveSent,
  recordRequestTimestamp,
  recordRoundAnchor,
  resetSessionOverride,
  resolveEffectiveCacheConfig,
  saveCacheSessionStore,
  updateSessionOverride
} from '../lib/cache-session-state.mjs';

const SESSION_STATE_URL = new URL('../lib/cache-session-state.mjs', import.meta.url).href;

const NEW_SETTING_KEYS = [
  'cacheTtlMinutes',
  'cacheAutoKeepalive',
  'cacheAutoKeepaliveMaxCount',
  'cacheAutoKeepaliveLeadSec',
  'cacheAutoKeepaliveMinPercent',
  'cacheAutoKeepaliveAllowCold',
  'idleWakeupGuard',
  'idleWakeupNotify',
  'daemonAutoPromote',
  'daemonAutoPromoteMinTimeoutSec',
  'safetyMonitorEnabled',
  'safetyMonitorAlertNotify'
];

const DEFAULT_SESSION_STATE = {
  override: false,
  enabled: false,
  maxCount: 1,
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

function makeTempDir(t, prefix = 'agy-cache-state-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('cache and background protection settings default safely and remain portable', () => {
  assert.equal(DEFAULT_SETTINGS.cacheTtlMinutes, 5);
  assert.equal(DEFAULT_SETTINGS.cacheAutoKeepalive, false);
  assert.equal(DEFAULT_SETTINGS.cacheAutoKeepaliveMaxCount, 1);
  assert.equal(DEFAULT_SETTINGS.cacheAutoKeepaliveLeadSec, 60);
  assert.equal(DEFAULT_SETTINGS.cacheAutoKeepaliveMinPercent, 10);
  assert.equal(DEFAULT_SETTINGS.cacheAutoKeepaliveAllowCold, false);
  assert.equal(DEFAULT_SETTINGS.idleWakeupGuard, 'block');
  assert.equal(DEFAULT_SETTINGS.idleWakeupNotify, false);
  assert.equal(DEFAULT_SETTINGS.daemonAutoPromote, true);
  assert.equal(DEFAULT_SETTINGS.daemonAutoPromoteMinTimeoutSec, 1800);
  assert.equal(DEFAULT_SETTINGS.safetyMonitorEnabled, true);
  assert.equal(DEFAULT_SETTINGS.safetyMonitorAlertNotify, false);
  assert.deepEqual([...IDLE_WAKEUP_GUARDS], ['off', 'record', 'block']);
  for (const key of NEW_SETTING_KEYS) {
    assert.equal(NON_PORTABLE_SETTING_KEYS.has(key), false, `${key} should stay portable`);
  }
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS);
});

test('new settings validate boundaries, reject invalid values, and fall back on normalize', t => {
  const directory = makeTempDir(t);
  const store = createSettingsStore(directory);
  assert.deepEqual(store.get(), DEFAULT_SETTINGS);

  const validCases = [
    ['cacheTtlMinutes', 1],
    ['cacheTtlMinutes', 60],
    ['cacheAutoKeepalive', true],
    ['cacheAutoKeepalive', false],
    ['cacheAutoKeepaliveMaxCount', 0],
    ['cacheAutoKeepaliveMaxCount', 99],
    ['cacheAutoKeepaliveLeadSec', 10],
    ['cacheAutoKeepaliveLeadSec', 180],
    ['cacheAutoKeepaliveLeadSec', 600],
    ['cacheAutoKeepaliveMinPercent', 0],
    ['cacheAutoKeepaliveMinPercent', 100],
    ['cacheAutoKeepaliveAllowCold', true],
    ['cacheAutoKeepaliveAllowCold', false],
    ['idleWakeupGuard', 'off'],
    ['idleWakeupGuard', 'record'],
    ['idleWakeupGuard', 'block'],
    ['idleWakeupNotify', true],
    ['daemonAutoPromote', false],
    ['daemonAutoPromoteMinTimeoutSec', 1],
    ['daemonAutoPromoteMinTimeoutSec', 86400],
    ['safetyMonitorEnabled', false],
    ['safetyMonitorAlertNotify', true],
    ['safetyMonitorAlertNotify', false]
  ];
  for (const [key, value] of validCases) {
    store.set({ [key]: value });
    assert.equal(store.get()[key], value);
    assert.equal(createSettingsStore(directory).get()[key], value);
  }

  const before = readFileSync(join(directory, 'settings.json'), 'utf8');
  const invalidCases = {
    cacheTtlMinutes: [0, 61, 1.5, '5', null, NaN],
    cacheAutoKeepalive: ['true', 1, null],
    cacheAutoKeepaliveMaxCount: [-1, 100, 1.5, '1', null],
    cacheAutoKeepaliveLeadSec: [9, 30.5, '30', null],
    cacheAutoKeepaliveMinPercent: [-1, 101, 10.5, '10', null],
    cacheAutoKeepaliveAllowCold: ['false', 1, null],
    idleWakeupGuard: ['', 'invalid', 1, null],
    idleWakeupNotify: ['false', 1, null],
    daemonAutoPromote: [1, 'true', null],
    daemonAutoPromoteMinTimeoutSec: [0, -1, 86401, 1.5, '1800', null],
    safetyMonitorEnabled: [1, 'true', null],
    safetyMonitorAlertNotify: ['false', 1, null]
  };
  for (const [key, values] of Object.entries(invalidCases)) {
    for (const value of values) {
      assert.throws(() => store.set({ [key]: value }), /设置选项无效/);
      assert.equal(readFileSync(join(directory, 'settings.json'), 'utf8'), before);
    }
  }

  const normalized = normalizeSettings({
    cacheTtlMinutes: 0,
    cacheAutoKeepalive: 'yes',
    cacheAutoKeepaliveMaxCount: 100,
    cacheAutoKeepaliveLeadSec: 9,
    cacheAutoKeepaliveMinPercent: -1,
    cacheAutoKeepaliveAllowCold: 'yes',
    idleWakeupGuard: 'nope',
    idleWakeupNotify: 1,
    daemonAutoPromote: 0,
    daemonAutoPromoteMinTimeoutSec: 0,
    safetyMonitorEnabled: null,
    safetyMonitorAlertNotify: 1
  });
  for (const key of NEW_SETTING_KEYS) {
    assert.equal(normalized[key], DEFAULT_SETTINGS[key], `${key} should fall back`);
  }

  store.reset();
  store.set({
    cacheTtlMinutes: 15,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 3,
    cacheAutoKeepaliveLeadSec: 45,
    cacheAutoKeepaliveMinPercent: 0,
    cacheAutoKeepaliveAllowCold: true,
    idleWakeupGuard: 'record',
    idleWakeupNotify: true,
    daemonAutoPromote: false,
    daemonAutoPromoteMinTimeoutSec: 1,
    safetyMonitorEnabled: false,
    safetyMonitorAlertNotify: true
  });
  const roundtrip = sanitizeImportedSettings(exportSettingsPayload(store.get()));
  for (const key of NEW_SETTING_KEYS) {
    assert.equal(roundtrip.patch[key], store.get()[key], `${key} should round-trip`);
  }
});

test('session state path and missing state fall back to defaults', t => {
  assert.equal(defaultSessionStatePath(), join(pluginDataDir(), 'cache-session-state.json'));
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');
  assert.deepEqual(loadCacheSessionStore(filePath), { version: 1, sessions: {} });
  assert.deepEqual(getSessionState(filePath, 'conv-a'), DEFAULT_SESSION_STATE);
  assert.deepEqual(getSessionState(filePath), DEFAULT_SESSION_STATE);
  assert.deepEqual(getSessionState(filePath, ''), DEFAULT_SESSION_STATE);
  assert.deepEqual(getSessionState(filePath, '   '), DEFAULT_SESSION_STATE);
  assert.deepEqual(getSessionState(filePath, null), DEFAULT_SESSION_STATE);
});

test('resolveEffectiveCacheConfig applies global settings and session overrides', () => {
  assert.deepEqual(resolveEffectiveCacheConfig(), {
    ttlMinutes: 5,
    ttlSec: 300,
    override: false,
    enabled: false,
    maxCount: 1,
    leadSec: 60,
    minPercent: 10,
    allowCold: false
  });

  const settings = {
    cacheTtlMinutes: 12,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 4,
    cacheAutoKeepaliveLeadSec: 45,
    cacheAutoKeepaliveMinPercent: 25
  };
  assert.deepEqual(resolveEffectiveCacheConfig(settings), {
    ttlMinutes: 12,
    ttlSec: 720,
    override: false,
    enabled: true,
    maxCount: 4,
    leadSec: 45,
    minPercent: 25,
    allowCold: false
  });
  assert.deepEqual(resolveEffectiveCacheConfig(settings, { override: true, enabled: false, maxCount: 7 }), {
    ttlMinutes: 12,
    ttlSec: 720,
    override: true,
    enabled: false,
    maxCount: 7,
    leadSec: 45,
    minPercent: 25,
    allowCold: false
  });
  const nonOverride = resolveEffectiveCacheConfig(settings, { override: false, enabled: false, maxCount: 9 });
  assert.equal(nonOverride.override, false);
  assert.equal(nonOverride.enabled, true);
  assert.equal(nonOverride.maxCount, 4);

  const invalid = resolveEffectiveCacheConfig(
    { cacheTtlMinutes: 99, cacheAutoKeepaliveLeadSec: 1, cacheAutoKeepaliveMinPercent: -1 },
    { override: false, enabled: true, maxCount: 50 }
  );
  assert.equal(invalid.ttlMinutes, 5);
  assert.equal(invalid.ttlSec, 300);
  assert.equal(invalid.leadSec, 60);
  assert.equal(invalid.minPercent, 10);
  assert.equal(invalid.enabled, false);
  assert.equal(invalid.maxCount, 1);
  assert.equal(invalid.allowCold, false);

  const allowCold = resolveEffectiveCacheConfig({ cacheAutoKeepaliveAllowCold: true }, { override: true });
  assert.equal(allowCold.allowCold, true);
  const allowColdOverride = resolveEffectiveCacheConfig({ cacheAutoKeepaliveAllowCold: true }, { override: true, enabled: false, maxCount: 7 });
  assert.equal(allowColdOverride.allowCold, true);

  assert.equal(normalizeSettings({ cacheAutoKeepaliveMinTokens: 0 }).cacheAutoKeepaliveMinPercent, 0);
  assert.equal(normalizeSettings({ cacheAutoKeepaliveMinTokens: 100 }).cacheAutoKeepaliveMinPercent, 1);
  assert.equal(normalizeSettings({ cacheAutoKeepaliveMinTokens: 51200 }).cacheAutoKeepaliveMinPercent, 10);
  assert.equal(normalizeSettings({ cacheAutoKeepaliveMinTokens: 10000 }).cacheAutoKeepaliveMinPercent, 2);
  assert.equal(normalizeSettings({ cacheAutoKeepaliveMinTokens: null }).cacheAutoKeepaliveMinPercent, 10);
  assert.equal(normalizeSettings({ cacheAutoKeepaliveMinTokens: '' }).cacheAutoKeepaliveMinPercent, 10);
  assert.equal(normalizeSettings({ cacheAutoKeepaliveMinTokens: false }).cacheAutoKeepaliveMinPercent, 10);
  assert.equal(normalizeSettings({ cacheAutoKeepaliveMinTokens: 0, cacheAutoKeepaliveMinPercent: 25 }).cacheAutoKeepaliveMinPercent, 25);
  assert.equal(sanitizeImportedSettings({ format: 'agy-powertools-settings', schemaVersion: 1, settings: { cacheAutoKeepaliveMinTokens: 51200 } }).patch.cacheAutoKeepaliveMinPercent, 10);
  assert.equal(sanitizeImportedSettings({ format: 'agy-powertools-settings', schemaVersion: 1, settings: { cacheAutoKeepaliveMinTokens: 0 } }).patch.cacheAutoKeepaliveMinPercent, 0);
});

test('session override normalizes values, persists atomically, and isolates conversations', t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'nested', 'cache-session-state.json');

  recordKeepaliveSent(filePath, 'conv-a', { ts: 1000, anchor: 'u1' });
  recordKeepaliveSent(filePath, 'conv-a', { ts: 2000, anchor: 'u1' });
  recordRequestTimestamp(filePath, 'conv-a', 2500);
  recordRoundAnchor(filePath, 'conv-a', 'u2');

  const updated = updateSessionOverride(filePath, 'conv-a', { enabled: 1, maxCount: 250.4 });
  assert.equal(updated.override, true);
  assert.equal(updated.enabled, true);
  assert.equal(updated.maxCount, 99);
  assert.equal(updated.roundUsed, 0);
  assert.equal(updated.totalUsed, 2);
  assert.equal(updated.lastUserAnchor, 'u2');
  assert.equal(updated.lastKeepaliveTs, 2000);
  assert.equal(updated.lastRequestTs, 2500);

  const other = updateSessionOverride(filePath, 'conv-b', { enabled: 0, maxCount: -5.2 });
  assert.equal(other.override, true);
  assert.equal(other.enabled, false);
  assert.equal(other.maxCount, 0);

  assert.deepEqual(readdirSync(dirname(filePath)), ['cache-session-state.json']);

  const reset = resetSessionOverride(filePath, 'conv-a');
  assert.equal(reset.override, false);
  assert.equal(reset.enabled, false);
  assert.equal(reset.maxCount, 1);
  assert.equal(reset.roundUsed, 0);
  assert.equal(reset.totalUsed, 2);
  assert.equal(reset.lastUserAnchor, 'u2');
  assert.equal(reset.lastKeepaliveTs, 2000);
  assert.equal(reset.lastRequestTs, 2500);

  assert.deepEqual(getSessionState(filePath, 'conv-b'), other);
  const reloaded = loadCacheSessionStore(filePath);
  assert.equal(reloaded.version, 1);
  assert.deepEqual(reloaded.sessions['conv-a'], reset);
  assert.deepEqual(reloaded.sessions['conv-b'], other);
});

test('round anchors reset round counters and keepalive sends accumulate', t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');

  let state = recordKeepaliveSent(filePath, 'conv', { ts: 100, anchor: 'turn-1' });
  assert.equal(state.roundUsed, 1);
  assert.equal(state.totalUsed, 1);
  assert.equal(state.lastUserAnchor, 'turn-1');
  assert.equal(state.lastKeepaliveTs, 100);
  assert.equal(state.lastRequestTs, 100);

  state = recordKeepaliveSent(filePath, 'conv', { ts: 200, anchor: 'turn-1' });
  assert.equal(state.roundUsed, 2);
  assert.equal(state.totalUsed, 2);
  assert.equal(state.lastKeepaliveTs, 200);
  assert.equal(state.lastRequestTs, 200);

  state = recordRequestTimestamp(filePath, 'conv', 250);
  assert.equal(state.lastRequestTs, 250);
  assert.equal(state.lastKeepaliveTs, 200);

  state = recordKeepaliveSent(filePath, 'conv', { ts: 300 });
  assert.equal(state.roundUsed, 3);
  assert.equal(state.totalUsed, 3);
  assert.equal(state.lastUserAnchor, 'turn-1');
  assert.equal(state.lastKeepaliveTs, 300);
  assert.equal(state.lastRequestTs, 300);

  state = recordRoundAnchor(filePath, 'conv', 'turn-1');
  assert.equal(state.roundUsed, 3);
  state = recordRoundAnchor(filePath, 'conv', '');
  assert.equal(state.roundUsed, 3);
  state = recordRoundAnchor(filePath, 'conv', null);
  assert.equal(state.roundUsed, 3);

  state = recordKeepaliveSent(filePath, 'conv', { ts: 400, anchor: 'turn-2' });
  assert.equal(state.roundUsed, 1);
  assert.equal(state.totalUsed, 4);
  assert.equal(state.lastUserAnchor, 'turn-2');
  assert.equal(state.lastKeepaliveTs, 400);
  assert.equal(state.lastRequestTs, 400);

  state = recordRoundAnchor(filePath, 'conv', 'turn-3');
  assert.equal(state.roundUsed, 0);
  assert.equal(state.totalUsed, 4);
  assert.equal(state.lastUserAnchor, 'turn-3');
  assert.equal(state.lastKeepaliveTs, 400);
  assert.equal(state.lastRequestTs, 400);

  state = recordKeepaliveSent(filePath, 'conv', { ts: 500, anchor: 500 });
  assert.equal(state.roundUsed, 1);
  assert.equal(state.totalUsed, 5);
  assert.equal(state.lastUserAnchor, 500);

  const reloaded = getSessionState(filePath, 'conv');
  assert.deepEqual(reloaded, state);
  assert.deepEqual(getSessionState(filePath, 'conv-other'), DEFAULT_SESSION_STATE);
});

test('idle wakeup blocks accumulate counts and sanitized saved tokens', t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');

  let state = recordIdleWakeupBlocked(filePath, 'conv', { savedTokens: 1200, ts: 111 });
  assert.equal(state.idleBlockedCount, 1);
  assert.equal(state.idleDetectedCount, 1);
  assert.equal(state.idleSavedTokens, 1200);

  state = recordIdleWakeupBlocked(filePath, 'conv', { savedTokens: '800' });
  assert.equal(state.idleBlockedCount, 2);
  assert.equal(state.idleDetectedCount, 2);
  assert.equal(state.idleSavedTokens, 2000);

  state = recordIdleWakeupBlocked(filePath, 'conv', { savedTokens: -50 });
  assert.equal(state.idleBlockedCount, 3);
  assert.equal(state.idleDetectedCount, 3);
  assert.equal(state.idleSavedTokens, 2000);

  state = recordIdleWakeupBlocked(filePath, 'conv', { savedTokens: 'bad' });
  assert.equal(state.idleBlockedCount, 4);
  assert.equal(state.idleDetectedCount, 4);
  assert.equal(state.idleSavedTokens, 2000);

  state = recordIdleWakeupDetected(filePath, 'conv', { ts: 222 });
  assert.equal(state.idleBlockedCount, 4);
  assert.equal(state.idleDetectedCount, 5);
  assert.equal(state.idleSavedTokens, 2000);

  assert.equal(getSessionState(filePath, 'other').idleBlockedCount, 0);
  assert.equal(getSessionState(filePath, 'other').idleDetectedCount, 0);
  assert.equal(loadCacheSessionStore(filePath).sessions.conv.idleBlockedCount, 4);
  assert.equal(loadCacheSessionStore(filePath).sessions.conv.idleDetectedCount, 5);
  assert.equal(loadCacheSessionStore(filePath).sessions.conv.idleSavedTokens, 2000);
});

test('corrupt session state files fall back safely to an empty store', t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');

  for (const content of ['{not-json', '', '[]', 'null', '"text"', '{"version":1,"sessions":[]}']) {
    writeFileSync(filePath, content);
    assert.deepEqual(loadCacheSessionStore(filePath), { version: 1, sessions: {} });
    assert.deepEqual(getSessionState(filePath, 'conv'), DEFAULT_SESSION_STATE);
  }

  writeFileSync(filePath, '{broken');
  const updated = updateSessionOverride(filePath, 'conv', { enabled: true, maxCount: 2 });
  assert.equal(updated.override, true);
  assert.equal(loadCacheSessionStore(filePath).sessions.conv.maxCount, 2);
});

test('saveCacheSessionStore persists atomically and reloads cleanly', t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'nested', 'cache-session-state.json');
  const saved = saveCacheSessionStore({
    version: 99,
    sessions: {
      conv: {
        override: true,
        enabled: true,
        maxCount: 7,
        roundUsed: 2,
        totalUsed: 5,
        lastUserAnchor: 'a1',
        lastKeepaliveTs: 123,
        lastRequestTs: 456,
        idleBlockedCount: 1,
        idleSavedTokens: 99
      },
      ignored: null
    }
  }, filePath);

  assert.equal(saved.version, 1);
  const raw = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(raw.sessions.conv.maxCount, 7);
  assert.equal(Object.hasOwn(raw.sessions, 'ignored'), false);
  assert.deepEqual(loadCacheSessionStore(filePath), saved);
  assert.deepEqual(readdirSync(dirname(filePath)), ['cache-session-state.json']);
});

test('keepalive sends persist pending cold check and ack deadline and cold usage accumulates and resets', t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');

  let state = recordKeepaliveSent(filePath, 'conv', { ts: 1000, anchor: 'turn-1', pendingAckMs: 60_000 });
  assert.deepEqual(state.pendingColdCheck, { sentAt: 1000, anchor: 'turn-1' });
  assert.equal(state.pendingAckUntilTs, 61_000);
  assert.equal(state.consecutiveShortColdMisses, 0);
  assert.equal(state.coldMissTripped, false);

  state = applyKeepaliveColdUsage(filePath, 'conv', { cacheReadTokens: 0, cacheReadReported: true });
  assert.equal(state.consecutiveShortColdMisses, 1);
  assert.equal(state.coldMissTripped, false);
  assert.equal(state.pendingColdCheck, null);
  assert.equal(state.pendingAckUntilTs, 0);

  state = recordKeepaliveSent(filePath, 'conv', { ts: 2000, anchor: 'turn-1' });
  assert.equal(state.pendingAckUntilTs, 62_000);
  state = applyKeepaliveColdUsage(filePath, 'conv', { cacheReadTokens: 0, cacheReadReported: true });
  assert.equal(state.consecutiveShortColdMisses, 2);
  assert.equal(state.coldMissTripped, true);

  state = applyKeepaliveColdUsage(filePath, 'conv', { cacheReadTokens: 0, cacheReadReported: false });
  assert.equal(state.consecutiveShortColdMisses, 2);
  assert.equal(state.coldMissTripped, true);

  state = recordKeepaliveSent(filePath, 'conv', { ts: 3000, anchor: 'turn-1' });
  state = applyKeepaliveColdUsage(filePath, 'conv', { cacheReadTokens: 1500, cacheReadReported: true });
  assert.equal(state.consecutiveShortColdMisses, 0);
  assert.equal(state.coldMissTripped, false);
  assert.equal(state.pendingColdCheck, null);
  assert.equal(state.pendingAckUntilTs, 0);

  state = recordKeepaliveSent(filePath, 'conv', { ts: 4000, anchor: 'turn-1' });
  state = applyKeepaliveColdUsage(filePath, 'conv', { cacheReadTokens: 0, cacheReadReported: true });
  state = applyKeepaliveColdUsage(filePath, 'conv', { cacheReadTokens: 0, cacheReadReported: false });
  assert.equal(state.consecutiveShortColdMisses, 1);
  assert.equal(state.coldMissTripped, false);

  state = recordRoundAnchor(filePath, 'conv', 'turn-2');
  assert.equal(state.consecutiveShortColdMisses, 0);
  assert.equal(state.coldMissTripped, false);
  assert.equal(state.pendingColdCheck, null);
  assert.equal(state.pendingAckUntilTs, 0);
  assert.equal(state.roundUsed, 0);

  state = applyKeepaliveColdUsage(filePath, 'conv', { cacheReadTokens: 0, cacheReadReported: true });
  state = applyKeepaliveColdUsage(filePath, 'conv', { cacheReadTokens: 0, cacheReadReported: true });
  assert.equal(state.coldMissTripped, true);
  state = recordKeepaliveSent(filePath, 'conv', { ts: 5000, anchor: 'turn-2' });
  assert.equal(state.coldMissTripped, true);
  const reset = resetSessionOverride(filePath, 'conv');
  assert.equal(reset.consecutiveShortColdMisses, 0);
  assert.equal(reset.coldMissTripped, false);
  assert.equal(reset.pendingColdCheck, null);
  assert.equal(reset.pendingAckUntilTs, 0);
  assert.equal(reset.totalUsed, 5);
});

test('newer observed request timestamp clears persisted pending ack deadline', t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');
  const sent = recordKeepaliveSent(filePath, 'conv', { ts: 1000, pendingAckMs: 60_000 });
  assert.equal(sent.pendingAckUntilTs, 61_000);
  assert.deepEqual(sent.pendingColdCheck, { sentAt: 1000 });

  const observed = recordRequestTimestamp(filePath, 'conv', 1500);
  assert.equal(observed.pendingAckUntilTs, 0);
  assert.deepEqual(observed.pendingColdCheck, { sentAt: 1000 });
  assert.equal(observed.lastRequestTs, 1500);

  const older = recordRequestTimestamp(filePath, 'conv', 1200);
  assert.equal(older.lastRequestTs, 1200);
});

test('invalid persisted fields normalize to safe defaults', t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');
  writeFileSync(filePath, JSON.stringify({
    version: 1,
    sessions: {
      conv: {
        consecutiveShortColdMisses: -3,
        coldMissTripped: 'yes',
        pendingColdCheck: { sentAt: -1 },
        pendingAckUntilTs: -50,
        idleDetectedCount: 'bad'
      }
    }
  }));
  const state = getSessionState(filePath, 'conv');
  assert.equal(state.consecutiveShortColdMisses, 0);
  assert.equal(state.coldMissTripped, false);
  assert.equal(state.pendingColdCheck, null);
  assert.equal(state.pendingAckUntilTs, 0);
  assert.equal(state.idleDetectedCount, 0);

  writeFileSync(filePath, JSON.stringify({
    version: 1,
    sessions: {
      conv: {
        consecutiveShortColdMisses: 2,
        coldMissTripped: true,
        pendingColdCheck: { sentAt: 1234, anchor: 'a1' },
        pendingAckUntilTs: 9999,
        idleDetectedCount: 7
      }
    }
  }));
  assert.deepEqual(getSessionState(filePath, 'conv'), {
    ...DEFAULT_SESSION_STATE,
    consecutiveShortColdMisses: 2,
    coldMissTripped: true,
    pendingColdCheck: { sentAt: 1234, anchor: 'a1' },
    pendingAckUntilTs: 9999,
    idleDetectedCount: 7
  });
});

function spawnSessionChild(code) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', exitCode => {
      if (exitCode === 0) resolve();
      else reject(new Error(`child exited ${exitCode}: ${stderr}`));
    });
  });
}

test('session state mutations wait for a held cross-process lock and merge without losing fields', async t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');
  const lockPath = `${filePath}.lock`;
  recordKeepaliveSent(filePath, 'conv', { ts: 1000, anchor: 'a1' });
  writeFileSync(lockPath, '');

  const marker = join(directory, 'child-started.txt');
  const childCode = `
    import { writeFileSync } from 'node:fs';
    import { recordIdleWakeupBlocked } from ${JSON.stringify(SESSION_STATE_URL)};
    writeFileSync(${JSON.stringify(marker)}, '1');
    recordIdleWakeupBlocked(${JSON.stringify(filePath)}, 'conv', { savedTokens: 50 });
  `;
  let childDone = false;
  const childPromise = spawnSessionChild(childCode).then(() => { childDone = true; });
  const deadline = Date.now() + 5000;
  while (!existsSync(marker) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(existsSync(marker), true);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(childDone, false);
  rmSync(lockPath, { force: true });
  await childPromise;
  const merged = getSessionState(filePath, 'conv');
  assert.equal(merged.idleBlockedCount, 1);
  assert.equal(merged.idleSavedTokens, 50);
  assert.equal(merged.roundUsed, 1);
  assert.equal(merged.lastUserAnchor, 'a1');
});

test('session state recovers stale lock files and serializes concurrent processes', async t => {
  const directory = makeTempDir(t);
  const filePath = join(directory, 'cache-session-state.json');
  const lockPath = `${filePath}.lock`;
  writeFileSync(lockPath, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockPath, old, old);
  const recovered = recordKeepaliveSent(filePath, 'conv', { ts: 1000, anchor: 'a1' });
  assert.equal(recovered.roundUsed, 1);

  const childA = `
    import { recordIdleWakeupDetected } from ${JSON.stringify(SESSION_STATE_URL)};
    for (let i = 0; i < 6; i++) recordIdleWakeupDetected(${JSON.stringify(filePath)}, 'conv', { ts: 1000 + i });
  `;
  const childB = `
    import { recordRequestTimestamp } from ${JSON.stringify(SESSION_STATE_URL)};
    for (let i = 0; i < 6; i++) recordRequestTimestamp(${JSON.stringify(filePath)}, 'conv', 2000 + i);
  `;
  await Promise.all([spawnSessionChild(childA), spawnSessionChild(childB)]);
  const merged = getSessionState(filePath, 'conv');
  assert.equal(merged.idleDetectedCount, 6);
  assert.equal(merged.roundUsed, 1);
  assert.equal(merged.lastUserAnchor, 'a1');
  assert.ok(merged.lastRequestTs >= 2000);
});
