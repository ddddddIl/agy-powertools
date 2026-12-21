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
  return { currentOpts, changes, renderSettings, find, findAll, collectText };
}

test('features cache guard group renders all five global settings after telemetry and chat sections', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();
  const text = ui.collectText(tree);
  const sectionTitles = [];
  const walkSections = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walkSections(item); return; }
    if (node.type === 'section' && typeof node.props?.title === 'string') sectionTitles.push(node.props.title);
    walkSections(node.children);
  };
  walkSections(tree);
  const telemetry = sectionTitles.indexOf('统计与进度');
  const chat = sectionTitles.indexOf('会话增强');
  const guard = sectionTitles.indexOf('缓存与后台保护');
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

test('cache guard sub-items only expand under their parent conditions', () => {
  const openGuard = overrides => {
    const ui = createSettingsUi(overrides);
    let tree = ui.renderSettings();
    ui.find(tree, 'agy-settings-cat-features').props.onClick();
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
  disabledUi.find(disabledTree, 'agy-settings-cat-features').props.onClick();
  disabledTree = disabledUi.renderSettings();
  assert.ok(disabledUi.collectText(disabledUi.find(disabledTree, 'agy-safety-monitor-disabled')).includes('已关闭，后台安检监测已停止'));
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
        sources: { filesScanned: 4, logFound: true, mainLogFound: true, recognizedLines: 12, unmatchedLines: 0, incomplete: false },
        recentEvents: recent,
        lastEventAt: now,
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
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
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
  const stats = ui.collectText(ui.find(tree, 'agy-safety-monitor-stats'));
  for (const part of ['已扫描文件 4', '识别记录 12', '近 5 小时快速检查 8', '深度审核 3', '限流次数 2']) {
    assert.ok(stats.includes(part), `missing stat ${part}`);
  }
  assert.equal(ui.find(tree, 'agy-safety-monitor-stat-rate').props['data-warning'], 'true');
  assert.equal(ui.find(tree, 'agy-safety-monitor-stat-rate').props.style.color, 'var(--warning)');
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
    ui.find(tree, 'agy-settings-cat-features').props.onClick();
    tree = ui.renderSettings();
    ui.find(tree, 'agy-safety-monitor-expand').props.onClick();
    await new Promise(resolve => setTimeout(resolve, 0));
    tree = ui.renderSettings();
    assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-status')).includes(label), `${status} label`);
    assert.ok(ui.collectText(ui.find(tree, 'agy-safety-monitor-empty')).includes('暂无检测记录，运行中的对话触发安全检查后会在这里显示。'));
  }
});

test('includeSafetyMonitor copy names the background safety checks master switch', () => {
  const ui = createSettingsUi();
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();
  const row = ui.find(tree, 'agy-setting-row-includeSafetyMonitor');
  assert.ok(row);
  assert.ok(ui.collectText(row).includes('后台安检监测'));
  const visible = ui.collectText(tree);
  assert.equal(visible.includes('language_server'), false);
  assert.equal(visible.includes('sir_flash_lite'), false);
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
    'Reset to global',
    'Off by default. Includes background safety-check usage in Usage and Request Events. Reading safety-check records is also controlled by the Background safety checks master switch in Cache & background protection.',
    'Turned off. Background safety checks have stopped.',
    'View check status',
    'Hide check status',
    'Check again',
    'Checking status…',
    'Running normally',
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
    'Normal'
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
