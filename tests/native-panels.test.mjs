import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';

function createSettingsUi(optionOverrides = {}) {
  const componentStates = new Map();
  let activeComponent = 'settings';
  let hookIdx = 0;
  const React = {
    Component: class Component {
      constructor(props) { this.props = props; this.state = {}; }
    },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    useId: () => 'agy-settings-test',
    useRef: initial => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      const states = componentStates.get(activeComponent);
      const i = hookIdx++;
      return states[i] ??= { current: initial };
    },
    useState: init => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      const states = componentStates.get(activeComponent);
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }];
    },
    useEffect: () => {},
    useSyncExternalStore: (_, snapshot) => snapshot()
  };
  const document = {
    hidden: false,
    createElement: () => ({ dataset: {}, remove() {} }),
    head: { append() {} },
    body: { style: {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null
  };
  const context = vm.createContext({
    React,
    Intl,
    URL,
    __agyToZhTw: value => value,
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname: '/' },
    document,
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    UP: 'row',
    TP: 'card',
    VP: 'section',
    Uy: 'button',
    XP: 'switch',
    k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip',
    navigator: { clipboard: { writeText: async () => {} } },
    HC: 'popover',
    IC: 'popover-trigger',
    JC: 'popover-content',
    kT: 'select',
    lT: 'select-trigger',
    mT: 'select-menu',
    nT: 'select-item'
  });
  vm.runInContext(readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8'), context);
  const defaults = { ...DEFAULT_SETTINGS };
  const currentOpts = { ...DEFAULT_SETTINGS, enabled: true, language: 'zh-CN', ...optionOverrides };
  const changes = [];
  const env = {
    version: '2.40.0',
    platform: 'win32',
    t: value => value,
    defaults,
    options: () => currentOpts,
    settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 200000 } }),
    accounts: () => ({ accounts: [], activeId: '' }),
    account: () => null,
    accountFetchedAt: () => null,
    dashboard: () => null,
    capabilities: () => ({ plan: 'Pro', planId: 'pro', email: 'test@example.com', name: 'Test' }),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: () => Promise.resolve({ status: 'idle' }),
    change: patch => { changes.push({ ...patch }); Object.assign(currentOpts, patch); return Promise.resolve(); },
    loadDashboard: () => Promise.resolve(null),
    loadAccounts: () => Promise.resolve({ accounts: [], activeId: '' }),
    loadProxyStatus: () => Promise.resolve(null),
    testProxy: () => Promise.resolve({ ok: true, latencyMs: 10 }),
    detectProxies: () => Promise.resolve({ ok: true, candidates: [], recommended: null }),
    isRemoteSsh: () => false,
    beamPreview: () => false,
    setBeamPreview: () => {},
    openManagementTab: () => {},
    openNativeSettings: () => {},
    updateNotice: () => null,
    updateInstallState: () => ({ status: 'idle' }),
    consumeExpandUpdateNotes: () => false,
    consumeScrollToAbout: () => false,
    openUpdateSettings: () => {},
    syncUpdateResult: () => {},
    betaProviders: () => [],
    betaProvidersList: () => Promise.resolve({ ok: true, providers: [] }),
    externalWorkers: () => ({ codex: { available: false }, providers: [], activeWorkers: [], recentWorkers: [] }),
    listExternalWorkers: () => Promise.resolve({ ok: true, enabled: false, codex: { available: false }, providers: [], activeWorkers: [], recentWorkers: [] }),
    getExternalWorkerStatus: () => Promise.resolve({ ok: true, active: [], recent: [] }),
    consumeRequestedTab: () => '',
    consumeRequestedExternalSubagent: () => '',
    externalReturnPath: () => '',
    returnFromPowertools: () => {}
  };
  const panels = context.__agyPanels(env);

  function resolve(node) {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(resolve);
    if (typeof node.type === 'function') {
      const prevComponent = activeComponent;
      const prevIdx = hookIdx;
      activeComponent = `${prevComponent}>${node.type.name || 'fn'}`;
      hookIdx = 0;
      try {
        const props = { ...node.props, children: node.children };
        if (node.type.prototype && typeof node.type.prototype.render === 'function') {
          const inst = new node.type(props);
          inst.props = props;
          return resolve(inst.render());
        }
        return resolve(node.type(props));
      } finally {
        activeComponent = prevComponent;
        hookIdx = prevIdx;
      }
    }
    const props = { ...node.props };
    for (const key of ['label', 'description', 'rightElement', 'headerRight']) {
      if (props[key] && typeof props[key] === 'object') props[key] = resolve(props[key]);
    }
    return { ...node, props, children: Array.isArray(node.children) ? node.children.map(resolve) : resolve(node.children) };
  }
  function renderSettings() {
    activeComponent = 'settings';
    hookIdx = 0;
    return resolve(panels.Settings());
  }
  function find(node, id) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const item of node) { const hit = find(item, id); if (hit) return hit; }
      return null;
    }
    if (node.props?.['data-testid'] === id) return node;
    for (const value of [...(Array.isArray(node.children) ? node.children : [node.children]), node.props?.label, node.props?.rightElement, node.props?.headerRight]) {
      const hit = find(value, id);
      if (hit) return hit;
    }
    return null;
  }
  function collectText(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    if (typeof node === 'object') {
      return [collectText(node.children), collectText(node.props?.title), collectText(node.props?.label), collectText(node.props?.rightElement), collectText(node.props?.headerRight), collectText(node.props?.description)].filter(Boolean).join(' ');
    }
    return '';
  }
  return { currentOpts, changes, renderSettings, find, collectText };
}

test('features cache guard group renders all five global settings after telemetry and chat sections', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();
  const text = ui.collectText(tree);
  const telemetry = text.indexOf('统计与进度');
  const chat = text.indexOf('会话增强');
  const guard = text.indexOf('缓存与后台保护');
  assert.ok(telemetry >= 0 && chat > telemetry && guard > chat, 'cache guard group follows telemetry and chat groups');
  for (const key of ['cacheTtlMinutes', 'cacheAutoKeepalive', 'idleWakeupGuard', 'daemonAutoPromote', 'safetyMonitorEnabled']) {
    assert.ok(ui.find(tree, `agy-setting-row-${key}`), `missing row ${key}`);
  }
  const ttl = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(ttl.props.value, 5);
  assert.equal(ttl.props.min, 1);
  assert.equal(ttl.props.max, 60);
  const guardSelect = ui.find(tree, 'agy-setting-idleWakeupGuard');
  assert.ok(guardSelect);
  assert.ok(ui.find(tree, 'agy-setting-idleWakeupGuard-off'));
  assert.ok(ui.find(tree, 'agy-setting-idleWakeupGuard-record'));
  assert.equal(ui.find(tree, 'agy-setting-idleWakeupGuard-block').props.selected, true);
  const threshold = ui.find(tree, 'agy-setting-daemonAutoPromoteMinTimeoutSec');
  assert.equal(threshold.props.value, 1800);
  assert.equal(threshold.props.min, 0);
  assert.equal(threshold.props.max, 86400);
  assert.equal(ui.find(tree, 'agy-setting-daemonAutoPromote').props.checked, true);
  assert.equal(ui.find(tree, 'agy-setting-safetyMonitorEnabled').props.checked, true);
  assert.equal(ui.find(tree, 'agy-setting-cacheAutoKeepalive').props.checked, false);
  assert.equal(ui.find(tree, 'agy-setting-idleWakeupNotify').props.checked, false);
});

test('cache guard sub-items expand, accept valid values, and reset to defaults', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();
  assert.equal(ui.find(tree, 'agy-setting-row-cacheAutoKeepaliveMaxCount'), null);
  assert.equal(ui.find(tree, 'agy-setting-row-cacheAutoKeepaliveLeadSec'), null);
  assert.equal(ui.find(tree, 'agy-setting-row-cacheAutoKeepaliveMinTokens'), null);

  ui.find(tree, 'agy-setting-cacheTtlMinutes').props.onChange({ target: { value: '12' } });
  assert.deepEqual(ui.changes.at(-1), { cacheTtlMinutes: 12 });
  ui.find(tree, 'agy-setting-cacheTtlMinutes').props.onChange({ target: { value: '0' } });
  assert.deepEqual(ui.changes.at(-1), { cacheTtlMinutes: 12 });
  ui.find(tree, 'agy-setting-cacheTtlMinutes').props.onChange({ target: { value: '61' } });
  assert.deepEqual(ui.changes.at(-1), { cacheTtlMinutes: 12 });

  ui.find(tree, 'agy-setting-cacheAutoKeepalive').props.onCheckedChange(true);
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepalive: true });
  tree = ui.renderSettings();
  const maxCount = ui.find(tree, 'agy-setting-cacheAutoKeepaliveMaxCount');
  const lead = ui.find(tree, 'agy-setting-cacheAutoKeepaliveLeadSec');
  const minTokens = ui.find(tree, 'agy-setting-cacheAutoKeepaliveMinTokens');
  assert.equal(maxCount.props.value, 1);
  assert.equal(maxCount.props.min, 0);
  assert.equal(maxCount.props.max, 99);
  assert.equal(lead.props.value, 30);
  assert.equal(lead.props.min, 5);
  assert.equal(lead.props.max, 180);
  assert.equal(minTokens.props.value, 10000);
  assert.equal(minTokens.props.min, 0);
  assert.equal(minTokens.props.max, 500000);
  maxCount.props.onChange({ target: { value: '3' } });
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveMaxCount: 3 });
  lead.props.onChange({ target: { value: '45' } });
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveLeadSec: 45 });
  minTokens.props.onChange({ target: { value: '20000' } });
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveMinTokens: 20000 });

  ui.find(tree, 'agy-setting-idleWakeupNotify').props.onCheckedChange(true);
  assert.deepEqual(ui.changes.at(-1), { idleWakeupNotify: true });
  ui.find(tree, 'agy-setting-idleWakeupGuard-record').props.onClick();
  assert.deepEqual(ui.changes.at(-1), { idleWakeupGuard: 'record' });
  ui.find(tree, 'agy-setting-daemonAutoPromote').props.onCheckedChange(false);
  assert.deepEqual(ui.changes.at(-1), { daemonAutoPromote: false });
  ui.find(tree, 'agy-setting-daemonAutoPromoteMinTimeoutSec').props.onChange({ target: { value: '0' } });
  assert.deepEqual(ui.changes.at(-1), { daemonAutoPromoteMinTimeoutSec: 0 });
  ui.find(tree, 'agy-setting-safetyMonitorEnabled').props.onCheckedChange(false);
  assert.deepEqual(ui.changes.at(-1), { safetyMonitorEnabled: false });

  tree = ui.renderSettings();
  const reset = ui.find(tree, 'agy-section-reset-features-cache-guard');
  assert.ok(reset);
  reset.props.onClick();
  assert.deepEqual(ui.changes.at(-1), {
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: false,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 30,
    cacheAutoKeepaliveMinTokens: 10000,
    idleWakeupGuard: 'block',
    idleWakeupNotify: false,
    daemonAutoPromote: true,
    daemonAutoPromoteMinTimeoutSec: 1800,
    safetyMonitorEnabled: true
  });
});

test('cache guard UI copy and overlay labels are translated in every locale pack without technical jargon', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();
  const visible = ui.collectText(tree);
  for (const label of ['缓存与后台保护', '缓存有效期', '自动续温', '拦截后台空闲唤醒', '超长等待命令自动转后台', '后台安检监测']) {
    assert.ok(visible.includes(label), `missing zh-CN label ${label}`);
  }
  assert.doesNotMatch(visible, /TTL|Keepalive|PreInvocation|prefix_drift|IsDaemon/i);
  const keys = [
    'Cache & background protection',
    'Cache lifetime',
    'Auto keep cache warm',
    'Block background idle wake-ups',
    'Move long-waiting commands to background',
    'Background safety checks',
    'Expired',
    'Expired after timeout',
    'Model switched',
    'System message',
    'Images and media',
    'Unknown cause',
    'Follow global',
    'Custom for this session',
    'Kept warm this turn',
    'Total warm-ups',
    'Auto warm-up in this conversation',
    'Warm-up limit',
    'Reset to global'
  ];
  const packLanguages = SUPPORTED_LANGUAGES.filter(language => getLocalePack(language));
  assert.equal(packLanguages.length, 10);
  for (const language of packLanguages) {
    const pack = getLocalePack(language);
    for (const key of keys) {
      const translated = pack.uiEntries[key] || pack.entries[key];
      assert.ok(translated && translated.trim(), `${language}: missing ${key}`);
      assert.notEqual(translated, key, `${language}: untranslated ${key}`);
      assert.doesNotMatch(translated, /[·•‧・]/u, `${language}: forbidden dot in ${key}`);
      if (language !== 'ja') assert.doesNotMatch(translated, /[一-鿿]/u, `${language}: CJK in ${key}`);
    }
  }
});
