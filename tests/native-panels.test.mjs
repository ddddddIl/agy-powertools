import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';

function createSettingsUi(optionOverrides = {}, envOverrides = {}) {
  const componentStates = new Map();
  let activeComponent = 'settings';
  let hookIdx = 0;
  const effectQueue = [];
  const createCanvas = () => {
    const width = envOverrides.breakevenCanvasWidth || 640;
    const canvas = { width: 0, height: 0, dataset: {}, remove() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width, height: 310 }) };
    let context = null;
    canvas.getContext = type => {
      if (type !== '2d') return null;
      if (!context) context = envOverrides.breakevenCanvasContext ? envOverrides.breakevenCanvasContext(canvas) : null;
      return context;
    };
    return canvas;
  };
  const rootAttrs = new Map();
  const rootNode = { setAttribute: (k, v) => rootAttrs.set(k, String(v)), getAttribute: k => rootAttrs.get(k) };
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
    useEffect: effect => {
      if (envOverrides.runBreakevenEffects && activeComponent.includes('CacheKeepaliveBreakevenChart')) effectQueue.push(effect);
    },
    useSyncExternalStore: (_, snapshot) => snapshot()
  };
  const document = {
    hidden: false,
    createElement: tag => tag === 'canvas' && envOverrides.runBreakevenEffects ? createCanvas() : ({ dataset: {}, remove() {} }),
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
  vm.runInContext(readFileSync(new URL('../lib/native-external-effective.js', import.meta.url), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('../lib/cache-breakeven.mjs', import.meta.url), 'utf8')
    .replaceAll('export const', 'const')
    .replaceAll('export function', 'function'), context);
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
    request: envOverrides.request || (() => Promise.resolve({ status: 'idle' })),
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
    if (envOverrides.runBreakevenEffects && props['data-testid'] === 'agy-cache-breakeven-chart' && props.ref && typeof props.ref === 'object') {
      props.ref.current = rootNode;
    }
    if (envOverrides.runBreakevenEffects && props['data-testid'] === 'agy-breakeven-canvas' && props.ref && typeof props.ref === 'object') {
      props.ref.current = createCanvas();
    }
    return { ...node, props, children: Array.isArray(node.children) ? node.children.map(resolve) : resolve(node.children) };
  }
  function renderSettings() {
    activeComponent = 'settings';
    hookIdx = 0;
    const tree = resolve(panels.Settings());
    if (envOverrides.runBreakevenEffects) {
      const pending = effectQueue.splice(0);
      for (const effect of pending) effect?.();
    }
    return tree;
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
  function findAll(node, id, acc = []) {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) {
      for (const item of node) findAll(item, id, acc);
      return acc;
    }
    if (node.props?.['data-testid'] === id) acc.push(node);
    for (const value of [...(Array.isArray(node.children) ? node.children : [node.children]), node.props?.label, node.props?.rightElement, node.props?.headerRight]) {
      findAll(value, id, acc);
    }
    return acc;
  }
  return { currentOpts, changes, renderSettings, find, findAll, collectText, rootNode };
}

test('advanced settings category renders cache guard group with all five global settings', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  const sectionTitles = [];
  const walkSections = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walkSections(item); return; }
    if (node.type === 'section' && typeof node.props?.title === 'string') sectionTitles.push(node.props.title);
    walkSections(node.children);
  };
  walkSections(tree);
  assert.ok(sectionTitles.indexOf('缓存与后台保护') >= 0, 'cache guard group lives in advanced category');
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  assert.equal(ui.find(ui.renderSettings(), 'agy-setting-row-cacheTtlMinutes'), null, 'cache guard group is removed from stats category');
  for (const key of ['cacheTtlMinutes', 'cacheAutoKeepalive', 'idleWakeupGuard', 'daemonAutoPromote', 'safetyMonitorEnabled']) {
    assert.ok(ui.find(tree, `agy-setting-row-${key}`), `missing row ${key}`);
  }
  const ttlPanel = ui.find(tree, 'agy-setting-row-cacheTtlMinutesPanel');
  assert.ok(ttlPanel);
  assert.equal(ttlPanel.props.className, 'pt-bubble-panel');
  assert.ok(ui.find(ttlPanel, 'agy-setting-row-cacheTtlMinutes'));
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
  assert.equal(threshold.props.min, 1);
  assert.equal(threshold.props.max, 86400);
  assert.equal(ui.find(tree, 'agy-setting-daemonAutoPromote').props.checked, true);
  assert.equal(ui.find(tree, 'agy-setting-safetyMonitorEnabled').props.checked, true);
  assert.equal(ui.find(tree, 'agy-setting-safetyMonitorAlertNotify').props.checked, false);
  assert.equal(ui.find(tree, 'agy-setting-cacheAutoKeepalive').props.checked, false);
  assert.equal(ui.find(tree, 'agy-setting-idleWakeupNotify').props.checked, false);
});

test('cache guard sub-items stay visible when global warm-up toggle is off, accept valid values, and reset to defaults', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  assert.equal(ui.find(tree, 'agy-setting-cacheAutoKeepalive').props.checked, false);
  assert.ok(ui.find(tree, 'agy-setting-row-cacheAutoKeepaliveOptions'));
  for (const key of ['cacheAutoKeepaliveMaxCount', 'cacheAutoKeepaliveLeadSec', 'cacheAutoKeepaliveMinPercent', 'cacheAutoKeepaliveAllowCold']) {
    assert.ok(ui.find(tree, `agy-setting-row-${key}`), `missing visible sub-item ${key}`);
  }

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
  const minPercent = ui.find(tree, 'agy-setting-cacheAutoKeepaliveMinPercent');
  assert.equal(maxCount.props.value, 1);
  assert.equal(maxCount.props.min, 0);
  assert.equal(maxCount.props.max, 99);
  assert.equal(lead.props.value, 60);
  assert.equal(lead.props.min, 10);
  assert.equal(lead.props.max, undefined);
  const leadRowText = ui.collectText(ui.find(tree, 'agy-setting-row-cacheAutoKeepaliveLeadSec'));
  assert.ok(leadRowText.includes('默认 60'));
  assert.ok(leadRowText.includes('约 1 分钟'));
  assert.equal(minPercent.props.value, 10);
  assert.equal(minPercent.props.min, 0);
  assert.equal(minPercent.props.max, 100);
  assert.equal(ui.collectText(ui.find(tree, 'agy-setting-cacheAutoKeepaliveMinPercent-unit')), '%');
  for (const key of ['cacheAutoKeepaliveMaxCount', 'cacheAutoKeepaliveLeadSec', 'cacheAutoKeepaliveMinPercent', 'cacheAutoKeepaliveAllowCold']) {
    assert.match(ui.find(tree, `agy-setting-row-${key}`).props.className, /pt-beam-subrow/, `${key} subrow divider`);
  }
  const allowCold = ui.find(tree, 'agy-setting-cacheAutoKeepaliveAllowCold');
  assert.ok(allowCold);
  assert.equal(allowCold.props.checked, false);
  const allowColdText = ui.collectText(ui.find(tree, 'agy-setting-row-cacheAutoKeepaliveAllowCold'));
  assert.ok(allowColdText.includes('冷缓存下仍继续自动续温'));
  assert.ok(allowColdText.includes('默认关闭'));
  const beforeInvalidLead = ui.changes.length;
  lead.props.onChange({ target: { value: '9' } });
  assert.equal(ui.changes.length, beforeInvalidLead);
  maxCount.props.onChange({ target: { value: '3' } });
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveMaxCount: 3 });
  lead.props.onChange({ target: { value: '45' } });
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveLeadSec: 45 });
  minPercent.props.onChange({ target: { value: '20' } });
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveMinPercent: 20 });
  allowCold.props.onCheckedChange(true);
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveAllowCold: true });

  ui.find(tree, 'agy-setting-idleWakeupNotify').props.onCheckedChange(true);
  assert.deepEqual(ui.changes.at(-1), { idleWakeupNotify: true });
  ui.find(tree, 'agy-setting-idleWakeupGuard-record').props.onClick();
  assert.deepEqual(ui.changes.at(-1), { idleWakeupGuard: 'record' });
  ui.find(tree, 'agy-setting-daemonAutoPromote').props.onCheckedChange(false);
  assert.deepEqual(ui.changes.at(-1), { daemonAutoPromote: false });
  const thresholdInput = ui.find(tree, 'agy-setting-daemonAutoPromoteMinTimeoutSec');
  const beforeInvalidThreshold = ui.changes.length;
  thresholdInput.props.onChange({ target: { value: '0' } });
  assert.equal(ui.changes.length, beforeInvalidThreshold);
  thresholdInput.props.onChange({ target: { value: '1200' } });
  assert.deepEqual(ui.changes.at(-1), { daemonAutoPromoteMinTimeoutSec: 1200 });
  ui.find(tree, 'agy-setting-safetyMonitorAlertNotify').props.onCheckedChange(true);
  assert.deepEqual(ui.changes.at(-1), { safetyMonitorAlertNotify: true });
  ui.find(tree, 'agy-setting-safetyMonitorEnabled').props.onCheckedChange(false);
  assert.deepEqual(ui.changes.at(-1), { safetyMonitorEnabled: false });
  tree = ui.renderSettings();
  assert.equal(ui.find(tree, 'agy-setting-row-safetyMonitorAlertNotify'), null);

  tree = ui.renderSettings();
  const reset = ui.find(tree, 'agy-section-reset-features-cache-guard');
  assert.ok(reset);
  reset.props.onClick();
  assert.deepEqual(ui.changes.at(-1), {
    cacheTtlMinutes: 5,
    cacheAutoKeepalive: false,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveLeadSec: 60,
    cacheAutoKeepaliveMinPercent: 10,
    cacheAutoKeepaliveAllowCold: false,
    idleWakeupGuard: 'block',
    idleWakeupNotify: false,
    daemonAutoPromote: true,
    daemonAutoPromoteMinTimeoutSec: 1800,
    safetyMonitorEnabled: true,
    safetyMonitorAlertNotify: false
  });
});

test('cache keepalive lead time renders dynamic minute conversion and new copy', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  const rowText = () => ui.collectText(ui.find(tree, 'agy-setting-row-cacheAutoKeepaliveLeadSec'));
  const leadUnit = () => ui.find(tree, 'agy-setting-cacheAutoKeepaliveLeadSec-unit');
  assert.equal(leadUnit().props.className, 'pt-guard-unit');
  assert.ok(rowText().includes('默认 60'));
  assert.ok(rowText().includes('约 1 分钟'));
  assert.ok(rowText().includes('在缓存过期前多少秒开始续温（默认 60 秒，至少 10 秒）。'));
  assert.ok(ui.collectText(ui.find(tree, 'agy-setting-row-cacheAutoKeepalive')).includes('默认关闭。开启后新对话会默认启用续温：对话空闲、缓存即将到期前自动向模型发送一次小请求以续温（可能消耗额度）。下方参数和盈亏参考图始终可调，在浮层中为单个会话手动开启时同样沿用。'));

  ui.find(tree, 'agy-setting-cacheAutoKeepaliveLeadSec').props.onChange({ target: { value: '90' } });
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveLeadSec: 90 });
  tree = ui.renderSettings();
  assert.ok(rowText().includes('约 1.5 分钟'));

  ui.find(tree, 'agy-setting-cacheAutoKeepaliveLeadSec').props.onChange({ target: { value: '45' } });
  assert.deepEqual(ui.changes.at(-1), { cacheAutoKeepaliveLeadSec: 45 });
  tree = ui.renderSettings();
  assert.ok(rowText().includes('约 0.8 分钟'));

  const enUi = createSettingsUi({ language: 'en' });
  let enTree = enUi.renderSettings();
  enUi.find(enTree, 'agy-settings-cat-beta').props.onClick();
  enTree = enUi.renderSettings();
  const enRowText = enUi.collectText(enUi.find(enTree, 'agy-setting-row-cacheAutoKeepaliveLeadSec'));
  assert.ok(enRowText.includes('Start keeping the cache warm this many seconds before expiry (at least 10 seconds, default 60).'));
  assert.ok(enRowText.includes('about 1 min'));
  assert.ok(enUi.collectText(enUi.find(enTree, 'agy-setting-row-cacheAutoKeepalive')).includes('The options and chart below are always adjustable'));
});

test('number inputs keep a local draft, commit valid integers, and restore saved values', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  let input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, 5);
  assert.equal(typeof input.props.value, 'number');
  const beforeClear = ui.changes.length;
  input.props.onChange({ target: { value: '' } });
  assert.equal(ui.changes.length, beforeClear);
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, '');
  input.props.onChange({ target: { value: '1' } });
  assert.deepEqual(ui.changes.at(-1), { cacheTtlMinutes: 1 });
  input.props.onChange({ target: { value: '12' } });
  assert.deepEqual(ui.changes.at(-1), { cacheTtlMinutes: 12 });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, '12');

  const beforeInvalid = ui.changes.length;
  input.props.onChange({ target: { value: 'abc' } });
  assert.equal(ui.changes.length, beforeInvalid);
  input.props.onChange({ target: { value: '61' } });
  assert.equal(ui.changes.length, beforeInvalid);
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, '61');
  input.props.onBlur();
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, 12);
  assert.equal(typeof input.props.value, 'number');

  input.props.onChange({ target: { value: '' } });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, '');
  input.props.onBlur();
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, 12);

  input.props.onChange({ target: { value: '0' } });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, '0');
  input.props.onKeyDown({ key: 'Enter' });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, 12);

  input.props.onChange({ target: { value: 'abc' } });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, 'abc');
  input.props.onKeyDown({ key: 'Escape' });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-cacheTtlMinutes');
  assert.equal(input.props.value, 12);
});

test('subagent timeout number inputs share the same draft behavior', () => {
  const ui = createSettingsUi({ externalSubagents: true });
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  let input = ui.find(tree, 'agy-setting-externalWorkerTimeoutMinutes');
  assert.ok(input);
  assert.equal(input.props.value, 0);
  assert.equal(input.props.min, 0);
  assert.equal(input.props.max, 1440);
  const beforeClear = ui.changes.length;
  input.props.onChange({ target: { value: '' } });
  assert.equal(ui.changes.length, beforeClear);
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-externalWorkerTimeoutMinutes');
  assert.equal(input.props.value, '');
  input.props.onChange({ target: { value: '15' } });
  assert.deepEqual(ui.changes.at(-1), { externalWorkerTimeoutMinutes: 15 });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-externalWorkerTimeoutMinutes');
  assert.equal(input.props.value, '15');

  const beforeInvalid = ui.changes.length;
  input.props.onChange({ target: { value: '2000' } });
  assert.equal(ui.changes.length, beforeInvalid);
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-externalWorkerTimeoutMinutes');
  assert.equal(input.props.value, '2000');
  input.props.onBlur();
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-externalWorkerTimeoutMinutes');
  assert.equal(input.props.value, 15);
  assert.equal(typeof input.props.value, 'number');

  input.props.onChange({ target: { value: '' } });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-externalWorkerTimeoutMinutes');
  assert.equal(input.props.value, '');
  input.props.onKeyDown({ key: 'Enter' });
  tree = ui.renderSettings();
  input = ui.find(tree, 'agy-setting-externalWorkerTimeoutMinutes');
  assert.equal(input.props.value, 15);
});

test('cache guard sub-items only expand under their parent conditions', () => {
  const openGuard = overrides => {
    const ui = createSettingsUi(overrides);
    let tree = ui.renderSettings();
    ui.find(tree, 'agy-settings-cat-beta').props.onClick();
    return { ui, tree: ui.renderSettings() };
  };
  const block = openGuard({ idleWakeupGuard: 'block' });
  assert.ok(block.ui.find(block.tree, 'agy-setting-row-idleWakeupNotify'));
  for (const value of ['off', 'record']) {
    const { ui, tree } = openGuard({ idleWakeupGuard: value });
    assert.equal(ui.find(tree, 'agy-setting-row-idleWakeupNotify'), null, `notify must hide for ${value}`);
  }
  const promoted = openGuard({ daemonAutoPromote: true });
  assert.ok(promoted.ui.find(promoted.tree, 'agy-setting-row-daemonAutoPromoteMinTimeoutSec'));
  const disabled = openGuard({ daemonAutoPromote: false });
  assert.equal(disabled.ui.find(disabled.tree, 'agy-setting-row-daemonAutoPromoteMinTimeoutSec'), null);
});

test('safety monitor panel shows disabled copy, status labels, stats, and sorted recent checks', async () => {
  const disabledUi = createSettingsUi({ safetyMonitorEnabled: false });
  let disabledTree = disabledUi.renderSettings();
  disabledUi.find(disabledTree, 'agy-settings-cat-beta').props.onClick();
  disabledTree = disabledUi.renderSettings();
  assert.ok(disabledUi.collectText(disabledUi.find(disabledTree, 'agy-safety-monitor-disabled')).includes('已关闭日志监测（软件自带的安全检查不受影响）。'));
  assert.equal(disabledUi.find(disabledTree, 'agy-safety-monitor-expand'), null);
  assert.equal(disabledUi.find(disabledTree, 'agy-safety-monitor-refresh'), null);

  const now = 1_800_000_000_000;
  const requests = [];
  const recent = Array.from({ length: 12 }, (_, index) => ({
    at: now - (12 - index) * 60_000,
    monitor: index >= 10 ? 'severe_internal_risks_agy' : (index === 9 ? 'agy_tool_safety' : 'sir_flash_lite'),
    stage: index >= 10 ? 'stage3' : (index === 9 ? 'stage1' : 'stage2'),
    kind: index === 11 ? 'skipped' : index === 9 ? 'trigger' : 'call',
    rateLimited: index === 10
  }));
  const ui = createSettingsUi({}, {
    request: method => {
      requests.push(method);
      return Promise.resolve({
        ok: true,
        enabled: true,
        parseStatus: 'ok',
        sources: { filesScanned: 4, logFound: true, mainLogFound: true, recognizedLines: 12, unmatchedLines: 0, oversizedLines: 0, truncated: false, clearedCount: 0, incomplete: false },
        recentEvents: recent,
        lastEventAt: now,
        clearedCount: 0,
        metrics: {
          windowHours: 5,
          regularChecks: { used: 8, limit: 4400, warnCount: 3500, percent: 0.2, status: 'safe' },
          heavyReview: { calls: 3, falseAlarmRatePct: 33.3, avgChars: 180000 },
          hiddenRequests: { sharePct: 62.5, hiddenTotal: 5, total: 8 },
          wait: { seconds: 14.5, estimatedTokensLow: 1200, estimatedTokensHigh: 1600 }
        },
        streamRequests: { total: 8, mainOrOther: 3, hiddenPrecheck: 3, hiddenHeavy: 2, hiddenTotal: 5, hiddenSharePct: 62.5 },
        rolling5h: {
          status: 'ok',
          stage2: { calls: 8, rateLimited: 1, skipped: 0 },
          stage3: { calls: 3, rateLimited: 1, skipped: 0 },
          attributable429: 2
        },
        weekly: null
      });
    }
  });
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  assert.equal(ui.find(tree, 'agy-safety-monitor-expand').props['aria-expanded'], 'false');
  assert.equal(ui.find(tree, 'agy-safety-monitor-details'), null);
  assert.equal(requests.length, 0);
  ui.find(tree, 'agy-safety-monitor-expand').props.onClick();
  tree = ui.renderSettings();
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-status')).includes('正在读取检测状态…'));
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = ui.renderSettings();
  assert.deepEqual(requests, ['safetyMonitor.status']);
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-status')).includes('运行正常'));
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-expand')).includes('收起检测状态'));
  const details = ui.find(tree, 'agy-safety-monitor-details');
  assert.equal(details.props.style.padding, '8px 0 10px');
  assert.equal(details.props.style.minWidth, 0);
  const stats = ui.collectText(ui.find(tree, 'agy-safety-monitor-stats'));
  for (const part of [
    '近 5 小时常规安检', '8 / 4,400', '0.2%，安全',
    '大模型白审', '3 次', '误判率 33.3%', '平均 180,000 字符',
    '后台隐藏请求占比', '62.5%', '5 / 8 次流式请求',
    '白等时间与估算消耗', '14.5 秒', '约消耗 1,200–1,600 tok'
  ]) {
    assert.ok(stats.includes(part), `missing metric ${part}`);
  }
  assert.ok(ui.find(tree, 'agy-safety-monitor-metric-regular'));
  assert.ok(ui.find(tree, 'agy-safety-monitor-metric-heavy'));
  assert.ok(ui.find(tree, 'agy-safety-monitor-metric-hidden'));
  assert.ok(ui.find(tree, 'agy-safety-monitor-metric-wait'));
  assert.ok(ui.find(tree, 'agy-safety-monitor-copy'));
  const sourceText = ui.collectText(ui.find(tree, 'agy-safety-monitor-sources'));
  assert.ok(sourceText.includes('已扫描文件 4'));
  assert.ok(sourceText.includes('未识别行 0'));
  assert.ok(sourceText.includes('超长行 0'));
  const items = ui.findAll(tree, 'agy-safety-monitor-recent-item');
  assert.equal(items.length, 10, 'recent checks are capped at 10');
  assert.equal(items[0].props['data-phase'], 'deep');
  assert.equal(items[0].props['data-status'], 'skipped');
  assert.ok(ui.collectText(items[0]).includes('深度审核'));
  assert.ok(ui.collectText(items[0]).includes('已跳过'));
  assert.equal(items[1].props['data-status'], 'rate_limited');
  assert.ok(ui.collectText(items[1]).includes('已限流'));
  assert.equal(items[2].props['data-status'], 'triggered');
  assert.ok(ui.collectText(items[2]).includes('已触发'));
  assert.equal(items[3].props['data-status'], 'ok');
  assert.ok(ui.collectText(items[3]).includes('正常'));

  ui.find(tree, 'agy-safety-monitor-refresh').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.length, 2);
  tree = ui.renderSettings();
  ui.find(tree, 'agy-safety-monitor-expand').props.onClick();
  tree = ui.renderSettings();
  assert.equal(ui.find(tree, 'agy-safety-monitor-details'), null);
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-expand')).includes('查看检测状态'));
});

test('safety monitor panel renders no-record, missing-log, and host-disabled statuses', async () => {
  for (const [status, label] of [['no_safety_events', '未发现安检记录'], ['not_detected', '未找到日志'], ['disabled', '已关闭']]) {
    const ui = createSettingsUi({}, {
      request: () => Promise.resolve({
        ok: true,
        enabled: status !== 'disabled',
        parseStatus: status,
        sources: { filesScanned: 0, logFound: status !== 'not_detected', mainLogFound: false, recognizedLines: 0, unmatchedLines: 0, incomplete: false },
        recentEvents: [],
        lastEventAt: 0,
        rolling5h: null,
        weekly: null
      })
    });
    let tree = ui.renderSettings();
    ui.find(tree, 'agy-settings-cat-beta').props.onClick();
    tree = ui.renderSettings();
    ui.find(tree, 'agy-safety-monitor-expand').props.onClick();
    await new Promise(resolve => setTimeout(resolve, 0));
    tree = ui.renderSettings();
    assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-status')).includes(label), `${status} label`);
    assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-empty')).includes('暂无检测记录，运行中的对话触发安全检查后会在这里显示。'));
  }
});

test('safety monitor panel prioritizes critical risk and shows guidance, incomplete notice, triggers, and richer recent rows', async () => {
  const now = 1_800_000_000_000;
  const ui = createSettingsUi({}, {
    request: () => Promise.resolve({
      ok: true,
      enabled: true,
      parseStatus: 'ok',
      risk: {
        level: 'critical',
        code: 'quota_pressure',
        summary: '后台安检在短时间内被大量触发，额度可能很快耗尽。',
        actions: ['暂停高频率工具调用', '等待几分钟后再继续']
      },
      incomplete: true,
      sources: {
        filesScanned: 2,
        logFound: true,
        mainLogFound: true,
        recognizedLines: 9,
        unmatchedLines: 3,
        incomplete: true,
        restoredFromPersistence: true
      },
      recentEvents: [
        { at: now - 30_000, stage: 'stage3', kind: 'parentFailed', parentFailed: true, reason: 'unsupported_tool', tool: 'terminal', estimatedInputTokens: 1250 },
        { at: now - 60_000, stage: 'stage1', kind: 'trigger', reason: 'unknown_command' }
      ],
      lastEventAt: now,
      rolling5h: {
        status: 'ok',
        stage1: {
          reasons: [
            { reason: 'unknown_command', count: 4 },
            { reason: 'unsupported_tool', tool: 'terminal', count: 2 }
          ]
        },
        stage2: { calls: 6, rateLimited: 2 },
        stage3: { calls: 2, rateLimited: 1, parentFailed: 1 },
        attributable429: 3
      }
    })
  });
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  ui.find(tree, 'agy-safety-monitor-expand').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = ui.renderSettings();
  const status = ui.find(tree, 'agy-safety-monitor-status');
  assert.equal(status.props['data-status'], 'risk_critical');
  assert.ok(ui.collectText(status).includes('风险告警'));
  assert.equal(ui.find(tree, 'agy-safety-monitor-status-dot').props.style.background, 'var(--error)');
  const risk = ui.find(tree, 'agy-safety-monitor-risk');
  assert.ok(risk);
  assert.equal(risk.props['data-level'], 'critical');
  const riskText = ui.collectText(risk);
  assert.ok(riskText.includes('后台安检在短时间内被大量触发'));
  assert.ok(riskText.includes('建议处理'));
  assert.equal(ui.findAll(tree, 'agy-safety-monitor-risk-action').length, 2);
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-incomplete')).includes('部分日志行过长或已被清理'));
  const triggers = ui.find(tree, 'agy-safety-monitor-triggers');
  const triggerText = ui.collectText(triggers);
  assert.ok(triggerText.includes('主要触发原因'));
  assert.ok(triggerText.includes('无法识别的命令'));
  assert.ok(triggerText.includes('工具不受支持'));
  assert.ok(triggerText.includes('× 4'));
  const items = ui.findAll(tree, 'agy-safety-monitor-recent-item');
  assert.equal(items[0].props['data-phase'], 'deep');
  assert.equal(items[0].props['data-parent-failed'], 'true');
  const recentText = ui.collectText(items[0]);
  assert.ok(recentText.includes('快速检查失败后升级'));
  assert.ok(recentText.includes('工具不受支持'));
  assert.ok(recentText.includes('约 5 千字符'));
  const visible = ui.collectText(ui.find(tree, 'agy-safety-monitor-panel'));
  for (const term of ['sir_flash_lite', 'severe_internal_risks_agy', 'gemini-4-hydrogen-sonar', 'RESOURCE_EXHAUSTED']) {
    assert.equal(visible.includes(term), false, term);
  }
});

test('safety monitor panel shows warning risk instead of running normally and keeps normal status when risk is absent', async () => {
  const warnUi = createSettingsUi({}, {
    request: () => Promise.resolve({
      ok: true,
      enabled: true,
      parseStatus: 'ok',
      risk: { level: 'warn', code: 'rate_limit', summary: '近 5 小时限流次数偏多。', actions: [] },
      incomplete: true,
      sources: { filesScanned: 1, logFound: true, mainLogFound: true, recognizedLines: 4, unmatchedLines: 0, incomplete: false },
      recentEvents: [],
      rolling5h: { status: 'ok', stage2: { calls: 2, rateLimited: 1 }, stage3: { calls: 0, rateLimited: 0 } }
    })
  });
  let tree = warnUi.renderSettings();
  warnUi.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = warnUi.renderSettings();
  warnUi.find(tree, 'agy-safety-monitor-expand').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = warnUi.renderSettings();
  const status = warnUi.find(tree, 'agy-safety-monitor-status');
  assert.equal(status.props['data-status'], 'risk_warn');
  assert.ok(warnUi.collectText(status).includes('需要留意'));
  assert.equal(warnUi.find(tree, 'agy-safety-monitor-status-dot').props.style.background, 'var(--warning)');
  assert.ok(warnUi.find(tree, 'agy-safety-monitor-risk'));
  assert.ok(warnUi.collectText(warnUi.find(tree, 'agy-safety-monitor-incomplete')).includes('部分日志行过长或已被清理'));

  const normalUi = createSettingsUi({}, {
    request: () => Promise.resolve({
      ok: true,
      enabled: true,
      parseStatus: 'ok',
      sources: { filesScanned: 1, logFound: true, mainLogFound: true, recognizedLines: 4, unmatchedLines: 0, incomplete: false },
      recentEvents: [],
      rolling5h: { status: 'ok', stage2: { calls: 2, rateLimited: 0 }, stage3: { calls: 0, rateLimited: 0 } }
    })
  });
  let normalTree = normalUi.renderSettings();
  normalUi.find(normalTree, 'agy-settings-cat-beta').props.onClick();
  normalTree = normalUi.renderSettings();
  normalUi.find(normalTree, 'agy-safety-monitor-expand').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  normalTree = normalUi.renderSettings();
  assert.ok(normalUi.collectText(normalUi.find(normalTree, 'agy-safety-monitor-status')).includes('运行正常'));
  assert.equal(normalUi.find(normalTree, 'agy-safety-monitor-risk'), null);
  assert.equal(normalUi.find(normalTree, 'agy-safety-monitor-incomplete'), null);
});

test('safety monitor panel shows restart-clear notice, normal summary, and preserves ordinary 429 counts', async () => {
  const ui = createSettingsUi({}, {
    request: () => Promise.resolve({
      ok: true,
      enabled: true,
      parseStatus: 'ok',
      risk: { level: 'normal', code: 'normal', params: { windowHours: 5, stage2Calls: 4, stage3Calls: 1 }, actions: [] },
      clearedCount: 2,
      sources: { filesScanned: 1, logFound: true, mainLogFound: true, recognizedLines: 5, unmatchedLines: 0, oversizedLines: 0, truncated: false, clearedCount: 2, incomplete: false },
      recentEvents: [],
      metrics: {
        windowHours: 5,
        regularChecks: { used: 4, limit: 4400, warnCount: 3500, percent: 0.1, status: 'safe' },
        heavyReview: { calls: 1, falseAlarmRatePct: 0, avgChars: 2000 },
        hiddenRequests: { sharePct: 50, hiddenTotal: 1, total: 2 },
        wait: { seconds: 1.2, estimatedTokensLow: 10, estimatedTokensHigh: 14 }
      },
      rolling5h: { status: 'ok', stage2: { calls: 4 }, stage3: { calls: 1 } }
    })
  });
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  ui.find(tree, 'agy-safety-monitor-expand').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = ui.renderSettings();
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-summary')).includes('运行正常'));
  assert.equal(ui.find(tree, 'agy-safety-monitor-risk'), null);
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-cleared')).includes('桌面端重启曾清空过 2 次日志'));
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-cleared')).includes('已自动留底未丢失'));

  const sanitizeUi = createSettingsUi({}, {
    request: () => Promise.resolve({
      ok: true,
      enabled: true,
      parseStatus: 'ok',
      risk: { level: 'warn', code: 'legacy', summary: '检查了 429 次，HTTP 429，status 429，error code 429，429 RESOURCE_EXHAUSTED', params: {}, actions: [] },
      sources: { filesScanned: 1, logFound: true, mainLogFound: true, recognizedLines: 1, unmatchedLines: 0, incomplete: false },
      recentEvents: []
    })
  });
  let sanitizeTree = sanitizeUi.renderSettings();
  sanitizeUi.find(sanitizeTree, 'agy-settings-cat-beta').props.onClick();
  sanitizeTree = sanitizeUi.renderSettings();
  sanitizeUi.find(sanitizeTree, 'agy-safety-monitor-expand').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  sanitizeTree = sanitizeUi.renderSettings();
  const riskText = sanitizeUi.collectText(sanitizeUi.find(sanitizeTree, 'agy-safety-monitor-risk'));
  assert.ok(riskText.includes('429 次'));
  assert.ok(riskText.includes('HTTP 限流'));
  assert.ok(riskText.includes('status 限流'));
  assert.ok(riskText.includes('error code 限流'));
  assert.ok(riskText.includes('限流 额度受限'));
  assert.ok(riskText.includes('额度受限'));
  assert.equal(riskText.includes('限流 次'), false);
  assert.equal(riskText.includes('429 RESOURCE_EXHAUSTED'), false);
});

test('safety monitor copy button copies the redacted report and reports success or failure', async () => {
  const calls = [];
  const ui = createSettingsUi({}, {
    request: method => {
      calls.push(method);
      if (method === 'safetyMonitor.report') return Promise.resolve({ ok: true, markdown: '# 后台安检排查报告 - 常规安检：1 / 4,400' });
      return Promise.resolve({ ok: true, enabled: true, parseStatus: 'ok', sources: { filesScanned: 1 }, recentEvents: [], risk: { level: 'none', code: 'none', params: {}, actions: [] } });
    }
  });
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  ui.find(tree, 'agy-safety-monitor-copy').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = ui.renderSettings();
  assert.ok(calls.includes('safetyMonitor.report'));
  assert.equal(ui.find(tree, 'agy-safety-monitor-copy-feedback').props['data-status'], 'done');
  assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-copy-feedback')).includes('已复制'));

  const failUi = createSettingsUi({}, {
    request: method => method === 'safetyMonitor.report'
      ? Promise.reject(new Error('no'))
      : Promise.resolve({ ok: true, enabled: true, parseStatus: 'ok', sources: {}, recentEvents: [] })
  });
  let failTree = failUi.renderSettings();
  failUi.find(failTree, 'agy-settings-cat-beta').props.onClick();
  failTree = failUi.renderSettings();
  failUi.find(failTree, 'agy-safety-monitor-copy').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  failTree = failUi.renderSettings();
  assert.equal(failUi.find(failTree, 'agy-safety-monitor-copy-feedback').props['data-status'], 'error');
  assert.ok(failUi.collectText(failUi.find(failTree, 'agy-safety-monitor-copy-feedback')).includes('复制失败'));
});

test('safety monitor disabled state and cache guard copy render in English without internal terms', () => {
  const disabledUi = createSettingsUi({ language: 'en', safetyMonitorEnabled: false });
  let tree = disabledUi.renderSettings();
  disabledUi.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = disabledUi.renderSettings();
  assert.ok(disabledUi.collectText(disabledUi.find(tree, 'agy-safety-monitor-disabled')).includes('Log monitoring is off (built-in safety checks are unaffected).'));
  const visible = disabledUi.collectText(tree);
  for (const sentence of [
    'Assumed duration used for the local countdown and expiry estimate',
    'may use quota',
    'Read-only monitoring of local logs for background safety checks'
  ]) {
    assert.ok(visible.includes(sentence), sentence);
  }
  assert.equal(visible.includes('set the threshold to 0'), false);
  for (const term of ['language_server', 'sir_flash_lite', 'severe_internal_risks_agy', 'RESOURCE_EXHAUSTED']) {
    assert.equal(visible.includes(term), false, term);
  }
  disabledUi.find(tree, 'agy-settings-cat-features').props.onClick();
  const featuresVisible = disabledUi.collectText(disabledUi.renderSettings());
  assert.ok(featuresVisible.includes('Independently controls whether estimated background safety-check usage is included'));
});

test('safety monitor risk copy stays localized in English and never leaks backend Chinese', async () => {
  const ui = createSettingsUi({ language: 'en' }, {
    request: () => Promise.resolve({
      ok: true,
      enabled: true,
      parseStatus: 'ok',
      risk: { level: 'warn', code: 'rate_limited', params: { windowHours: 5, rateLimited: 2, stage2Calls: 2, stage3Calls: 0 }, actions: [{ code: 'reduce_concurrent_tasks' }] },
      sources: { filesScanned: 1, logFound: true, mainLogFound: true, recognizedLines: 2, unmatchedLines: 0, incomplete: false },
      recentEvents: []
    })
  });
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  ui.find(tree, 'agy-safety-monitor-expand').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = ui.renderSettings();
  const riskText = ui.collectText(ui.find(tree, 'agy-safety-monitor-risk'));
  assert.ok(riskText.includes('rate-limited'));
  assert.ok(riskText.includes('Reduce concurrent chats'));
  assert.equal(/[一-鿿]/.test(riskText), false);

  const legacyUi = createSettingsUi({ language: 'en' }, {
    request: () => Promise.resolve({
      ok: true,
      enabled: true,
      parseStatus: 'ok',
      risk: { level: 'warn', code: 'legacy', summary: '后台审查出现中文风险说明', params: {}, actions: [] },
      sources: { filesScanned: 1, logFound: true, mainLogFound: true, recognizedLines: 1, unmatchedLines: 0, incomplete: false },
      recentEvents: []
    })
  });
  let legacyTree = legacyUi.renderSettings();
  legacyUi.find(legacyTree, 'agy-settings-cat-beta').props.onClick();
  legacyTree = legacyUi.renderSettings();
  legacyUi.find(legacyTree, 'agy-safety-monitor-expand').props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  legacyTree = legacyUi.renderSettings();
  const legacyText = legacyUi.collectText(legacyUi.find(legacyTree, 'agy-safety-monitor-risk'));
  assert.equal(legacyText.includes('后台审查出现中文风险说明'), false);
  assert.ok(legacyText.includes('Background check status is unknown.'));
});

test('includeSafetyMonitor copy explains independent control and avoids internal terms', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();
  const row = ui.find(tree, 'agy-setting-row-includeSafetyMonitor');
  assert.ok(row);
  const rowText = ui.collectText(row);
  assert.ok(rowText.includes('独立控制'));
  assert.ok(rowText.includes('估算的后台安检消耗'));
  assert.equal(rowText.includes('总开关'), false);
  const visible = ui.collectText(tree);
  assert.equal(visible.includes('language_server'), false);
  assert.equal(visible.includes('sir_flash_lite'), false);
  assert.equal(visible.includes('severe_internal_risks_agy'), false);
  assert.equal(visible.includes('RESOURCE_EXHAUSTED'), false);
});

test('cache guard UI copy and overlay labels are translated in every locale pack without technical jargon', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  const visible = ui.collectText(tree);
  for (const label of ['缓存与后台保护', '缓存有效期', '自动续温', '拦截后台空闲唤醒', '超长等待命令自动转后台', '后台安检监测']) {
    assert.ok(visible.includes(label), `missing zh-CN label ${label}`);
  }
  assert.doesNotMatch(visible, /TTL|Keepalive|PreInvocation|prefix_drift|IsDaemon/i);
  for (const sentence of [
    '不会改变服务端真实的缓存过期时间',
    '可能消耗额度',
    '不会修改或停止软件自带的安全检查'
  ]) {
    assert.ok(visible.includes(sentence), `missing zh-CN copy ${sentence}`);
  }
  assert.equal(visible.includes('0 表示关闭'), false);
  assert.equal(visible.includes('阈值设为 0'), false);
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  assert.ok(ui.collectText(ui.renderSettings()).includes('独立控制是否将估算的后台安检消耗并入用量统计与请求事件'));
  const englishUi = createSettingsUi({ language: 'en' });
  let englishTree = englishUi.renderSettings();
  englishUi.find(englishTree, 'agy-settings-cat-beta').props.onClick();
  englishTree = englishUi.renderSettings();
  const englishVisible = englishUi.collectText(englishTree);
  for (const sentence of [
    'Assumed duration used for the local countdown and expiry estimate',
    'may use quota',
    'Read-only monitoring of local logs for background safety checks'
  ]) {
    assert.ok(englishVisible.includes(sentence), `missing en copy ${sentence}`);
  }
  englishUi.find(englishTree, 'agy-settings-cat-features').props.onClick();
  assert.ok(englishUi.collectText(englishUi.renderSettings()).includes('Independently controls whether estimated background safety-check usage is included'));
  assert.equal(englishVisible.includes('set the threshold to 0'), false);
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
    'Reset to global',
    'Assumed duration used for the local countdown and expiry estimate; it does not change server-side cache expiration. Default 5 minutes, adjustable from 1 to 60 minutes.',
    'Off by default. While a conversation is idle, automatically sends a small request to the model before the cache expires (may use quota); see the limits below.',
    'On by default. Commands waiting longer than the threshold move to the background automatically so the conversation stays responsive.',
    'Commands waiting longer than this many seconds move to the background automatically (1 to 86400 seconds, default 1800).',
    'On by default. Read-only monitoring of local logs for background safety checks and rate-limit risk. It does not change or stop built-in safety checks; turning it off only stops monitoring and display.',
    'Off by default. Independently controls whether estimated background safety-check usage is included in Usage and Request Events.',
    'Log monitoring is off (built-in safety checks are unaffected).',
    'View check status',
    'Hide check status',
    'Check again',
    'Checking status…',
    'Running normally',
    'Risk alert',
    'Worth watching',
    'Risk details',
    'Suggested actions',
    'Some log lines were too long or have been cleaned up, so current statistics may be incomplete.',
    'Main triggers',
    'Upgraded after quick-check failure',
    'Unsupported tool',
    'Unrecognized command',
    'background model',
    'quota limited',
    'rate limit',
    'about',
    'k characters',
    'characters',
    'No safety-check records yet',
    'Logs not found',
    'Currently unavailable',
    'Could not read status',
    'Turned off',
    'Files scanned',
    'Records found',
    'Quick checks (last 5 hours)',
    'Deep review',
    'Rate-limited checks',
    'Recent checks',
    'No checks recorded yet. Checks triggered by active conversations will appear here.',
    'Quick check',
    'Triggered',
    'Rate limited',
    'Skipped',
    'Normal',
    'Start keeping the cache warm this many seconds before expiry (10 to 180 seconds, default 60, about 1 minute).',
    'Keep warming even on a cold cache',
    'Off by default. If a warm-up finds the cache did not hit, later warm-ups stop automatically; turn this on to ignore that protection and keep warming (may use quota).',
    'Compacted',
    'Undetermined',
    'The gap since the last request was longer than the cache window.',
    'The conversation was compacted or truncated, so the cache had to be rebuilt.',
    'The model changed, so the previous cache could not be reused.',
    'A new system message was inserted, so the cache had to be rebuilt.',
    'Images or other media were added, so the cache had to be recalculated.',
    'The cache hit rate dropped without a clear cause.',
    'Task timeout',
    'Inactivity timeout (advanced)',
    'Maximum runtime for one subagent task in minutes, up to 1440 minutes; 0 means no time limit (default 0).',
    'Stop a task after this many minutes without new output, up to 1440 minutes; 0 means no limit (default 0).',
    'Alert on hidden quota burn',
    'Send a system notification when risk reaches the alert threshold; off by default. The same risk will not repeat during the cooldown.',
    'Copied. You can paste it directly.',
    'Copy failed. Please try again.',
    'Copy diagnostics (privacy-safe)',
    'Heavy reviews',
    'False alarm rate unavailable',
    'Average characters unavailable',
    'Hidden background request share',
    'Waiting time and estimated usage'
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

test('speedStats copy explains the cache countdown ring and 档位 typo stays gone', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();
  const row = ui.find(tree, 'agy-setting-row-speedStats');
  assert.ok(row);
  const rowText = ui.collectText(row);
  assert.ok(rowText.includes('速度与统计'));
  assert.ok(rowText.includes('缓存剩余时间圆环'));
  assert.ok(rowText.includes('关闭后圆环也会一并消失'));
  assert.equal(rowText.includes('telemetry'), false);

  const enUi = createSettingsUi({ language: 'en' });
  let enTree = enUi.renderSettings();
  enUi.find(enTree, 'agy-settings-cat-features').props.onClick();
  enTree = enUi.renderSettings();
  const enText = enUi.collectText(enUi.find(enTree, 'agy-setting-row-speedStats'));
  assert.ok(enText.includes('cache countdown ring'));
  assert.ok(enText.includes('Turning this off also hides the ring'));

  const forbidden = String.fromCharCode(0x6321, 0x4f4d);
  for (const file of ['lib/native-panels.js', 'tests/accounts.test.mjs', 'README.md']) {
    assert.equal(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').includes(forbidden), false, `${file} still contains ${forbidden}`);
  }
  assert.equal(ui.collectText(tree).includes(forbidden), false);
});

function openAdvancedSettings(optionOverrides = {}) {
  const ui = createSettingsUi(optionOverrides);
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  return { ui, tree };
}

test('cache keepalive breakeven chart renders 512k heatmap canvas, interval badge, legend, and summary', () => {
  const { ui, tree } = openAdvancedSettings();
  const optionsPanel = ui.find(tree, 'agy-setting-row-cacheAutoKeepaliveOptions');
  const chart = ui.find(tree, 'agy-cache-breakeven-chart');
  assert.ok(optionsPanel);
  assert.ok(chart);
  assert.equal(optionsPanel.children.at(-1), chart);
  assert.equal(chart.props['data-ttl-sec'], 300);
  assert.equal(chart.props['data-interval-sec'], 240);
  assert.equal(chart.props['data-cap-sec'], 300);
  assert.equal(chart.props['data-x-max-min'], 90);
  assert.equal(chart.props['data-max-count'], 0);
  assert.equal(chart.props['data-min-percent'], 10);
  assert.equal(chart.props['data-min-tokens'], 51200);
  assert.equal(chart.props['data-y-max-tokens'], 512000);
  assert.equal(chart.props['data-global-enabled'], 'false');

  const chartText = ui.collectText(chart);
  assert.ok(chartText.includes('续温盈亏参考'));
  assert.ok(chartText.includes('0 到 512k'));
  assert.ok(chartText.includes('盈亏平衡线'));
  assert.ok(chartText.includes('最低门槛 10% (51.2k)'));
  assert.equal(chartText.includes('默认上限'), false);
  assert.equal(chartText.includes('当前上限'), false);
  assert.equal(chartText.includes('全局自动续温未开启'), false);
  assert.ok(chartText.includes('按主流模型标准计费估算：热缓存读取约为原价的 5%，过期重建按原价，单次续温约合 1000 输入量。'));
  assert.equal(ui.find(chart, 'agy-breakeven-legend-cap'), null);
  assert.equal(ui.find(chart, 'agy-breakeven-global-off-hint'), null);

  const badgeText = ui.collectText(ui.find(chart, 'agy-breakeven-interval-badge'));
  assert.ok(badgeText.includes('240秒'));
  assert.ok(badgeText.includes('4分钟/次'));

  for (const [zone, label] of Object.entries({
    profit: '赚（省钱）',
    loss: '亏（比不续温更贵）',
    idle: '未触发'
  })) {
    const legend = ui.find(chart, `agy-breakeven-legend-${zone}`);
    assert.ok(legend, `missing legend ${zone}`);
    assert.ok(ui.collectText(legend).includes(label), `legend ${zone} copy`);
  }

  const summaryText = ui.collectText(ui.find(chart, 'agy-cache-breakeven-summary'));
  for (const piece of ['512k', '76 分钟', '18 次续温']) {
    assert.ok(summaryText.includes(piece), `summary missing ${piece}`);
  }

  const canvas = ui.find(chart, 'agy-breakeven-canvas');
  assert.ok(canvas);
  assert.equal(canvas.props.role, 'img');
  assert.equal(canvas.props['aria-label'], '续温盈亏参考');
});

test('cache keepalive breakeven chart follows linked settings including high minPercent and maxCount=0', () => {
  const { ui, tree } = openAdvancedSettings({
    cacheAutoKeepalive: true,
    cacheTtlMinutes: 10,
    cacheAutoKeepaliveLeadSec: 90,
    cacheAutoKeepaliveMaxCount: 4,
    cacheAutoKeepaliveMinPercent: 15
  });
  const chart = ui.find(tree, 'agy-cache-breakeven-chart');
  assert.equal(chart.props['data-ttl-sec'], 600);
  assert.equal(chart.props['data-interval-sec'], 510);
  assert.equal(chart.props['data-cap-sec'], 2640);
  assert.equal(chart.props['data-x-max-min'], 210);
  assert.equal(chart.props['data-max-count'], 4);
  assert.equal(chart.props['data-min-percent'], 15);
  assert.equal(chart.props['data-min-tokens'], 76800);
  assert.ok(ui.collectText(ui.find(chart, 'agy-breakeven-threshold-badge')).includes('最低门槛 15% (76.8k)'));
  assert.ok(ui.collectText(ui.find(chart, 'agy-breakeven-interval-badge')).includes('510秒'));
  assert.ok(ui.collectText(ui.find(chart, 'agy-cache-breakeven-summary')).includes('161 分钟'));

  const highThreshold = openAdvancedSettings({ cacheAutoKeepalive: true, cacheAutoKeepaliveMaxCount: 2, cacheAutoKeepaliveMinPercent: 60 });
  const highChart = highThreshold.ui.find(highThreshold.tree, 'agy-cache-breakeven-chart');
  assert.equal(highChart.props['data-min-percent'], 60);
  assert.equal(highChart.props['data-min-tokens'], 307200);
  assert.ok(highThreshold.ui.collectText(highThreshold.ui.find(highChart, 'agy-breakeven-threshold-badge')).includes('最低门槛 60% (307.2k)'));

  const zeroCap = openAdvancedSettings({ cacheAutoKeepalive: true, cacheAutoKeepaliveMaxCount: 0, cacheAutoKeepaliveMinPercent: 10 });
  const zeroChart = zeroCap.ui.find(zeroCap.tree, 'agy-cache-breakeven-chart');
  assert.equal(zeroChart.props['data-max-count'], 0);
  assert.equal(zeroCap.ui.collectText(zeroChart).includes('当前上限'), false);
  assert.ok(zeroCap.ui.collectText(zeroChart).includes('当前次数上限为 0，不会自动续温'));
});

test('cache keepalive breakeven chart hides limit line and axis inflation when global warm-up is off', () => {
  const { ui, tree } = openAdvancedSettings({
    cacheAutoKeepalive: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepaliveLeadSec: 120,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveMinPercent: 10
  });
  const chart = ui.find(tree, 'agy-cache-breakeven-chart');
  assert.equal(chart.props['data-global-enabled'], 'true');
  assert.equal(chart.props['data-cap-sec'], 480);
  assert.equal(chart.props['data-x-max-min'], 70);
  assert.ok(ui.collectText(chart).includes('当前上限 (1次)'));
  assert.ok(ui.find(chart, 'agy-breakeven-legend-cap'));

  const off = openAdvancedSettings({
    cacheAutoKeepalive: false,
    cacheTtlMinutes: 5,
    cacheAutoKeepaliveLeadSec: 120,
    cacheAutoKeepaliveMaxCount: 30,
    cacheAutoKeepaliveMinPercent: 10
  });
  const offChart = off.ui.find(off.tree, 'agy-cache-breakeven-chart');
  assert.equal(offChart.props['data-global-enabled'], 'false');
  assert.equal(offChart.props['data-max-count'], 0);
  assert.equal(offChart.props['data-x-max-min'], 70);
  assert.equal(off.ui.collectText(offChart).includes('上限'), false);
  assert.equal(off.ui.find(offChart, 'agy-breakeven-legend-cap'), null);
  assert.equal(off.ui.find(offChart, 'agy-breakeven-global-off-hint'), null);
  assert.ok(off.ui.collectText(off.ui.find(offChart, 'agy-cache-breakeven-summary')).includes('512k'));
});

test('cache keepalive breakeven chart hover shows tooltip profit/loss/idle and setting notes', () => {
  const { ui, tree } = openAdvancedSettings({ cacheAutoKeepalive: true });
  const canvas = ui.find(ui.find(tree, 'agy-cache-breakeven-chart'), 'agy-breakeven-canvas');
  const rect = { left: 0, top: 0, width: 640, height: 310 };
  const move = (clientX, clientY) => canvas.props.onMouseMove({ clientX, clientY, currentTarget: { getBoundingClientRect: () => rect } });

  move(200, 100);
  let next = ui.renderSettings();
  let chart = ui.find(next, 'agy-cache-breakeven-chart');
  let tip = ui.find(chart, 'agy-cache-breakeven-tooltip');
  assert.ok(tip);
  assert.equal(tip.props['data-zone'], 'profit');
  let tipText = ui.collectText(tip);
  for (const piece of ['上下文', '累计续温', '赚', '省', '超过当前上限']) {
    assert.ok(tipText.includes(piece), `profit tooltip missing ${piece}: ${tipText}`);
  }

  const early = openAdvancedSettings({ cacheAutoKeepalive: false, cacheTtlMinutes: 5, cacheAutoKeepaliveLeadSec: 120 });
  const earlyCanvas = early.ui.find(early.ui.find(early.tree, 'agy-cache-breakeven-chart'), 'agy-breakeven-canvas');
  const earlyX = 52 + (3.5 / 70) * (640 - 52 - 20);
  const earlyY = 20 + (1 - 449600 / 512000) * (310 - 20 - 38);
  earlyCanvas.props.onMouseMove({ clientX: earlyX, clientY: earlyY, currentTarget: { getBoundingClientRect: () => rect } });
  const earlyTip = early.ui.find(early.ui.find(early.ui.renderSettings(), 'agy-cache-breakeven-chart'), 'agy-cache-breakeven-tooltip');
  assert.ok(earlyTip);
  assert.equal(earlyTip.props['data-zone'], 'profit');
  const earlyText = early.ui.collectText(earlyTip);
  assert.ok(earlyText.includes('赚'), earlyText);
  assert.equal(earlyText.includes('提前触发消耗'), false);
  assert.ok(earlyText.includes('缓存原本未到期'), earlyText);
  assert.equal(earlyText.includes('超过'), false);

  move(580, 200);
  next = ui.renderSettings();
  chart = ui.find(next, 'agy-cache-breakeven-chart');
  tip = ui.find(chart, 'agy-cache-breakeven-tooltip');
  assert.equal(tip.props['data-zone'], 'loss');
  tipText = ui.collectText(tip);
  for (const piece of ['亏', '多花']) {
    assert.ok(tipText.includes(piece), `loss tooltip missing ${piece}: ${tipText}`);
  }

  move(60, 120);
  next = ui.renderSettings();
  chart = ui.find(next, 'agy-cache-breakeven-chart');
  tip = ui.find(chart, 'agy-cache-breakeven-tooltip');
  assert.equal(tip.props['data-zone'], 'idle');
  assert.ok(ui.collectText(tip).includes('未触发续温'));

  move(200, 254);
  next = ui.renderSettings();
  chart = ui.find(next, 'agy-cache-breakeven-chart');
  tip = ui.find(chart, 'agy-cache-breakeven-tooltip');
  assert.ok(ui.collectText(tip).includes('低于最低门槛'));

  canvas.props.onMouseLeave();
  next = ui.renderSettings();
  chart = ui.find(next, 'agy-cache-breakeven-chart');
  assert.equal(ui.find(chart, 'agy-cache-breakeven-tooltip'), null);
});

test('cache keepalive breakeven chart renders English copy from locale entries', () => {
  const { ui, tree } = openAdvancedSettings({ language: 'en' });
  const chart = ui.find(tree, 'agy-cache-breakeven-chart');
  const chartText = ui.collectText(chart);
  for (const label of [
    'Warm-up cost reference',
    'Horizontal is idle time and vertical is conversation context (0 to 512k). Hover anywhere to inspect profit or loss.',
    'Warm-up interval',
    'Profit (saves)',
    'Loss (costs more)',
    'No warm-up',
    'Minimum threshold 10% (51.2k)',
    'Break-even line',
    '512k max profitable: about 76 min (18 warm-ups)'
  ]) {
    assert.ok(chartText.includes(label), `English chart missing ${label}`);
  }
  assert.equal(chartText.includes('Default limit'), false);
  assert.equal(chartText.includes('Current limit'), false);
});

test('cache keepalive breakeven chart draws gradient canvas, edge threshold pills, and hover crosshair', () => {
  const makeContext = () => ({
    texts: [],
    arcs: 0,
    images: 0,
    putImages: 0,
    lastImage: null,
    setTransform() {},
    clearRect() {},
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arcTo() {},
    closePath() {},
    clip() {},
    fill() {},
    stroke() {},
    fillRect() {},
    strokeRect() {},
    setLineDash() {},
    arc() { this.arcs += 1; },
    fillText(text) { this.texts.push(String(text)); },
    measureText(text) { return { width: String(text).length * 7 }; },
    createImageData(width, height) { return { width, height, data: new Uint8ClampedArray(width * height * 4) }; },
    putImageData(image) { this.putImages += 1; this.lastImage = image; },
    drawImage() { this.images += 1; }
  });
  const renderCanvas = (options = {}) => {
    const contexts = [];
    const ui = createSettingsUi(options, {
      runBreakevenEffects: true,
      breakevenCanvasContext: () => {
        const context = makeContext();
        contexts.push(context);
        return context;
      }
    });
    let tree = ui.renderSettings();
    ui.find(tree, 'agy-settings-cat-beta').props.onClick();
    tree = ui.renderSettings();
    const chart = ui.find(tree, 'agy-cache-breakeven-chart');
    return {
      ui,
      tree,
      chart,
      main: contexts.find(context => context.texts.length > 0),
      offscreen: contexts.find(context => context.putImages > 0)
    };
  };

  const base = renderCanvas({
    cacheAutoKeepalive: false,
    cacheTtlMinutes: 5,
    cacheAutoKeepaliveLeadSec: 120,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveMinPercent: 10
  });
  assert.ok(base.main);
  assert.ok(base.offscreen);
  assert.equal(base.main.images, 1);
  assert.equal(base.offscreen.putImages, 1);
  assert.ok(base.offscreen.lastImage.width <= 320);
  assert.ok(base.offscreen.lastImage.height <= 200);
  let hasVisibleAlpha = false;
  for (let index = 3; index < base.offscreen.lastImage.data.length; index += 4) {
    if (base.offscreen.lastImage.data[index] > 20) {
      hasVisibleAlpha = true;
      break;
    }
  }
  assert.equal(hasVisibleAlpha, true);
  assert.equal(base.main.texts.some(label => label.includes('上限')), false);
  assert.ok(base.main.texts.includes('最低门槛 10% (51.2k)'));
  assert.ok(base.main.texts.includes('必亏区'));
  assert.ok(base.main.texts.some(label => label.startsWith('>')));
  assert.ok(base.main.texts.includes('空闲总时长'));

  const canvasNode = base.ui.find(base.chart, 'agy-breakeven-canvas');
  const rect = { left: 0, top: 0, width: 640, height: 310 };
  canvasNode.props.onMouseMove({ clientX: 200, clientY: 100, currentTarget: { getBoundingClientRect: () => rect } });
  assert.equal(base.main.arcs, 1);
  assert.equal(base.main.images, 2);

  for (const [minPercent, label] of [[0, '最低门槛 0% (0)'], [100, '最低门槛 100% (512k)']]) {
    const edge = renderCanvas({ cacheAutoKeepalive: false, cacheAutoKeepaliveMinPercent: minPercent });
    assert.ok(edge.main, `minPercent ${minPercent}`);
    assert.ok(edge.main.texts.includes(label), `minPercent ${minPercent}: ${edge.main.texts.join(' | ')}`);
  }

  const active = renderCanvas({
    cacheAutoKeepalive: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepaliveLeadSec: 120,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveMinPercent: 10
  });
  assert.ok(active.main);
  assert.ok(active.main.texts.includes('当前上限 1次，8.0分'));
  assert.equal(active.main.texts.includes('默认上限 1次，8.0分'), false);
  assert.ok(active.main.texts.some(label => /^>\d+分$/.test(label)));
  assert.equal(active.ui.rootNode.getAttribute('data-resolved-theme'), 'dark');

  const narrowContexts = [];
  const narrowUi = createSettingsUi({
    cacheAutoKeepalive: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepaliveLeadSec: 120,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveMinPercent: 10,
    language: 'en'
  }, {
    runBreakevenEffects: true,
    breakevenCanvasWidth: 300,
    breakevenCanvasContext: () => {
      const context = makeContext();
      narrowContexts.push(context);
      return context;
    }
  });
  let narrowTree = narrowUi.renderSettings();
  narrowUi.find(narrowTree, 'agy-settings-cat-beta').props.onClick();
  narrowTree = narrowUi.renderSettings();
  const narrowChart = narrowUi.find(narrowTree, 'agy-cache-breakeven-chart');
  assert.ok(narrowChart);
  const narrowMain = narrowContexts.find(context => context.texts.length > 0);
  assert.ok(narrowMain);
  const maxWidth = 300 - 52 - 20 - 16;
  const pillTexts = narrowMain.texts.filter(label => label.includes('limit') || label.includes('Minimum') || label.endsWith('…'));
  assert.ok(pillTexts.some(label => label.endsWith('…')), narrowMain.texts.join(' | '));
  for (const label of pillTexts) {
    assert.ok(label.length * 7 + 16 <= maxWidth, `${label} exceeded ${maxWidth}`);
  }

  const refreshContexts = [];
  const refreshUi = createSettingsUi({
    cacheAutoKeepalive: true,
    cacheTtlMinutes: 5,
    cacheAutoKeepaliveLeadSec: 120,
    cacheAutoKeepaliveMaxCount: 1,
    cacheAutoKeepaliveMinPercent: 10
  }, {
    runBreakevenEffects: true,
    breakevenCanvasContext: () => {
      const context = makeContext();
      refreshContexts.push(context);
      return context;
    }
  });
  let refreshTree = refreshUi.renderSettings();
  refreshUi.find(refreshTree, 'agy-settings-cat-beta').props.onClick();
  refreshTree = refreshUi.renderSettings();
  const refreshCanvas = refreshUi.find(refreshTree, 'agy-breakeven-canvas');
  refreshCanvas.props.onMouseMove({ clientX: 220, clientY: 100, currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 310 }) } });
  refreshTree = refreshUi.renderSettings();
  const beforeTip = refreshUi.collectText(refreshUi.find(refreshTree, 'agy-cache-breakeven-tooltip'));
  assert.ok(beforeTip.includes('累计续温'), beforeTip);
  refreshUi.currentOpts.cacheAutoKeepaliveLeadSec = 30;
  refreshTree = refreshUi.renderSettings();
  const midTip = refreshUi.collectText(refreshUi.find(refreshTree, 'agy-cache-breakeven-tooltip'));
  assert.notEqual(midTip, beforeTip);
  refreshUi.currentOpts.cacheAutoKeepaliveMaxCount = 0;
  refreshTree = refreshUi.renderSettings();
  const afterTip = refreshUi.collectText(refreshUi.find(refreshTree, 'agy-cache-breakeven-tooltip'));
  assert.ok(afterTip.includes('当前次数上限为 0'), afterTip);
});
