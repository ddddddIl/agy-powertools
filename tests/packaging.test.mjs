import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { collectPackage, isOptionalComponentEnabled, optionalComponentSetting, sha256, validatePackage, writePackage } from '../lib/package.mjs';
import { atomicJson, installationPaths, installPlugin, repairInstalledWakeupHook, resolveWindowsSidecarNodeCommand, updateInstalledComponentSettings } from '../lib/lifecycle.mjs';

import { createSettingsStore, isExternalSubagentsEffectivelyEnabled } from '../lib/settings.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;
const repoRoot = resolve('.');
const bundle = collectPackage(repoRoot);
const noopStop = async () => {};
const externalProfile = { id: 'p1', name: 'P', target: 'codex::default', effort: '', permission: 'default', serviceTier: '' };
const externalEnabledSettings = {
  externalSubagents: true,
  externalProfiles: [externalProfile],
  externalDefaultProfileId: 'p1'
};

function createSandbox(homeName = 'home') {
  const root = mkdtempSync(join(tmpdir(), 'agy-pack-'));
  const home = join(root, homeName);
  const paths = installationPaths(home);
  mkdirSync(join(paths.root, 'config'), { recursive: true });
  atomicJson(paths.config, { plugins: {}, userSettings: { language: 'zh-CN' } });
  return {
    root,
    home,
    paths,
    clean: () => rmSync(root, { recursive: true, force: true })
  };
}

test('Issue #138: repository sidecars/inspector/sidecar.json stays untouched with command "node"', () => {
  const repoSidecar = JSON.parse(readFileSync(join(repoRoot, 'sidecars', 'inspector', 'sidecar.json'), 'utf8'));
  assert.equal(repoSidecar.command, 'node');
});

test('collectPackage includes non-VBS Windows relaunch/launcher runtime files, custom-css-themes module, and zero .vbs scripts', () => {
  const paths = new Set(bundle.files.map(f => f.path));
  assert.equal(paths.has('lib/custom-css-themes.mjs'), true);
  assert.equal(paths.has('lib/native-external-effective.js'), true);
  assert.equal(paths.has('lib/relaunch-worker.mjs'), true);
  assert.equal(paths.has('scripts/relaunch-worker.mjs'), true);
  assert.equal(paths.has('scripts/relaunch-antigravity.cmd'), true);
  assert.equal(paths.has('scripts/launch-windows.mjs'), true);
  assert.equal(paths.has('scripts/relaunch-antigravity.vbs'), false);
  assert.equal([...paths].some(p => p.toLowerCase().endsWith('.vbs')), false);
  assert.equal(existsSync(join(repoRoot, 'scripts', 'relaunch-antigravity.vbs')), false);
});

test('Issue #138: resolveWindowsSidecarNodeCommand is a no-op on non-win32 and on healthy ASCII Windows users', () => {
  let probed = 0;
  let searched = 0;
  const probeNode = () => { probed += 1; return { exit: 0, version: 'v22.14.0' }; };
  const findNodeInPath = () => { searched += 1; return ['C:\\Program Files\\nodejs\\node.exe']; };

  for (const platform of ['darwin', 'linux']) {
    const res = resolveWindowsSidecarNodeCommand({
      platform,
      home: '/Users/张三',
      env: { USERPROFILE: '/Users/张三', APPDATA: '/Users/张三/AppData' },
      execPath: '/usr/local/bin/node',
      probeNode,
      findNodeInPath
    });
    assert.deepEqual(res, { patched: false, command: 'node', reason: 'non-windows' });
  }
  assert.equal(probed, 0);
  assert.equal(searched, 0);

  // Pure-ASCII Windows user with working agy-node.cmd -> no-op
  const dir = mkdtempSync(join(tmpdir(), 'agy-win-ascii-'));
  try {
    const appData = join(dir, 'AppData', 'Roaming');
    const agyNodeCmd = join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    mkdirSync(join(appData, 'Antigravity', 'bin'), { recursive: true });
    writeFileSync(agyNodeCmd, '@echo off\r\necho v22.14.0\r\n');

    const res = resolveWindowsSidecarNodeCommand({
      platform: 'win32',
      home: join(dir, 'home'),
      env: { USERPROFILE: join(dir, 'home'), APPDATA: appData },
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      probeNode: cmd => {
        probed += 1;
        assert.equal(cmd, agyNodeCmd);
        return { exit: 0, version: 'v22.14.0\r\n' };
      },
      findNodeInPath
    });
    assert.deepEqual(res, { patched: false, command: 'node', reason: 'not-needed' });
    assert.equal(probed, 1);
    assert.equal(searched, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #138: resolveWindowsSidecarNodeCommand checks ASCII execPath first, then filters where.exe candidates >= 22.13', () => {
  const probed = [];
  // 1. Pure-ASCII execPath >= 22.13 wins immediately
  const direct = resolveWindowsSidecarNodeCommand({
    platform: 'win32',
    home: 'C:\\Users\\张三',
    env: { USERPROFILE: 'C:\\Users\\张三', APPDATA: 'C:\\Users\\张三\\AppData\\Roaming' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    probeNode: cmd => {
      probed.push(cmd);
      return { exit: 0, version: 'v22.13.0\r\n' };
    },
    findNodeInPath: () => ['C:\\Other\\node.exe']
  });
  assert.equal(direct.patched, true);
  assert.equal(direct.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(probed, ['C:\\Program Files\\nodejs\\node.exe']);

  // 2. Non-ASCII execPath / Electron execPath / old node.exe skipped in favor of working ASCII node.exe >= 22.13
  const probed2 = [];
  const fallback = resolveWindowsSidecarNodeCommand({
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    env: { USERPROFILE: 'C:\\Users\\Alice', APPDATA: 'C:\\Users\\测试\\AppData\\Roaming' },
    execPath: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
    probeNode: cmd => {
      probed2.push(cmd);
      if (cmd === 'C:\\OldNode\\node.exe') return { exit: 0, version: 'v22.12.9\r\n' };
      if (cmd === 'C:\\BrokenNode\\node.exe') return { exit: 1, version: '' };
      if (cmd === 'D:\\Tools\\nodejs\\node.exe') return { exit: 0, version: 'v22.14.1\r\n' };
      return { exit: 1, version: '' };
    },
    findNodeInPath: () => [
      'C:\\Users\\测试\\AppData\\Roaming\\nvm\\v22.14.0\\node.exe',
      'C:\\Program Files\\Antigravity\\bin\\agy-node.cmd',
      'C:\\OldNode\\node.exe',
      'c:\\oldnode\\node.exe',
      'C:\\BrokenNode\\node.exe',
      'D:\\Tools\\nodejs\\node.exe'
    ]
  });
  assert.equal(fallback.patched, true);
  assert.equal(fallback.command, 'D:\\Tools\\nodejs\\node.exe');
  assert.deepEqual(probed2, [
    'C:\\OldNode\\node.exe',
    'C:\\BrokenNode\\node.exe',
    'D:\\Tools\\nodejs\\node.exe'
  ]);
});

test('Issue #138: real Windows agy-node.cmd probing detects working vs broken .cmd scripts', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy cmd probe '));
  try {
    const appData = join(dir, 'AppData', 'Roaming');
    const binDir = join(appData, 'Antigravity', 'bin');
    const agyNodeCmd = join(binDir, 'agy-node.cmd');
    mkdirSync(binDir, { recursive: true });

    // Working agy-node.cmd -> no-op
    writeFileSync(agyNodeCmd, '@echo off\r\necho v22.14.0\r\n');
    const healthy = resolveWindowsSidecarNodeCommand({
      platform: 'win32',
      home: join(dir, 'home'),
      env: { USERPROFILE: join(dir, 'home'), APPDATA: appData },
      execPath: process.execPath
    });
    assert.equal(healthy.patched, false);
    assert.equal(healthy.reason, 'not-needed');

    // Broken agy-node.cmd -> triggers self-healing
    writeFileSync(agyNodeCmd, '@echo off\r\necho cannot find path >&2\r\nexit /b 1\r\n');
    const healed = resolveWindowsSidecarNodeCommand({
      platform: 'win32',
      home: join(dir, 'home'),
      env: { USERPROFILE: join(dir, 'home'), APPDATA: appData },
      execPath: process.execPath
    });
    if (/[^\x20-\x7e]/.test(process.execPath) || !/(?:^|[\\/])node\.exe$/i.test(process.execPath)) {
      assert.ok(healed.patched || Boolean(healed.warning));
    } else {
      assert.equal(healed.patched, true);
      assert.equal(healed.command, process.execPath);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #138: installPlugin leaves ASCII Windows users untouched with command "node" and valid receipt sha256', async () => {
  const s = createSandbox('ascii-user');
  try {
    const appData = join(s.root, 'AppData', 'Roaming');
    const result = await installPlugin({
      bundle,
      home: s.home,
      stop: noopStop,
      platform: 'win32',
      env: { USERPROFILE: s.home, APPDATA: appData },
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      probeNode: () => { throw new Error('Should not probe when ASCII user has no broken agy-node.cmd'); },
      findNodeInPath: () => { throw new Error('Should not search PATH on no-op'); }
    });

    assert.equal(result.sidecarNodeWarning, undefined);
    const sidecarPath = join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json');
    const sidecarBytes = readFileSync(sidecarPath);
    const sidecar = JSON.parse(sidecarBytes.toString('utf8'));
    assert.equal(sidecar.command, 'node');

    const receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
    const entry = receipt.files.find(f => f.path === 'sidecars/inspector/sidecar.json');
    assert.equal(entry?.sha256, sha256(sidecarBytes));
  } finally {
    s.clean();
  }
});

test('Issue #138: installPlugin patches sidecar.json to pure-ASCII node.exe for non-ASCII Windows users and updates receipt sha256', async () => {
  const s = createSandbox('用户目录');
  try {
    createSettingsStore(s.paths.data).set({ ...externalEnabledSettings });
    const asciiNode = 'C:\\Program Files\\nodejs\\node.exe';
    const result = await installPlugin({
      bundle,
      home: s.home,
      stop: noopStop,
      platform: 'win32',
      env: { USERPROFILE: s.home, APPDATA: join(s.home, 'AppData', 'Roaming') },
      execPath: 'C:\\Users\\用户目录\\AppData\\Local\\nvm\\v22.14.0\\node.exe',
      probeNode: cmd => cmd === asciiNode ? { exit: 0, version: 'v22.15.0\r\n' } : { exit: 1, version: '' },
      findNodeInPath: () => [asciiNode]
    });

    assert.equal(result.version, bundle.version);
    assert.equal(result.sidecarNodeWarning, undefined);

    const sidecarPath = join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json');
    const sidecarBytes = readFileSync(sidecarPath);
    const sidecar = JSON.parse(sidecarBytes.toString('utf8'));
    assert.equal(sidecar.command, asciiNode);
    assert.deepEqual(sidecar.args, ['main.mjs']);

    const receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
    const entry = receipt.files.find(f => f.path === 'sidecars/inspector/sidecar.json');
    assert.equal(entry?.sha256, sha256(sidecarBytes), 'Receipt sha256 must match patched sidecar.json');
    const hooks = JSON.parse(readFileSync(join(s.paths.installed, 'hooks.json'), 'utf8'));
    const hookScript = join(s.paths.installed, 'scripts', 'external-worker-hook.mjs');
    assert.equal(hooks['agy-powertools/external-wakeup'].PreToolUse[0].hooks[0].command, `"${asciiNode}" "${hookScript}"`);

    // Repo sidecar.json must remain untouched
    const repoSidecar = JSON.parse(readFileSync(join(repoRoot, 'sidecars', 'inspector', 'sidecar.json'), 'utf8'));
    assert.equal(repoSidecar.command, 'node');
  } finally {
    s.clean();
  }
});

test('Issue #138: installPlugin patches sidecar.json when %APPDATA%\\Antigravity\\bin\\agy-node.cmd fails --version', async () => {
  const s = createSandbox('ascii-broken-cmd');
  try {
    const appData = join(s.root, 'AppData', 'Roaming');
    const agyNodeCmd = join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    mkdirSync(join(appData, 'Antigravity', 'bin'), { recursive: true });
    writeFileSync(agyNodeCmd, '@echo off\r\nexit /b 1\r\n');

    const asciiNode = 'D:\\NodeJS\\node.exe';
    const probed = [];
    const result = await installPlugin({
      bundle,
      home: s.home,
      stop: noopStop,
      platform: 'win32',
      env: { USERPROFILE: s.home, APPDATA: appData },
      execPath: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
      probeNode: cmd => {
        probed.push(cmd);
        if (cmd === agyNodeCmd) return { exit: 1, version: 'The system cannot find the path specified.' };
        if (cmd === asciiNode) return { exit: 0, version: 'v23.2.0\r\n' };
        return { exit: 1, version: '' };
      },
      findNodeInPath: () => [asciiNode]
    });

    assert.equal(result.sidecarNodeWarning, undefined);
    assert.deepEqual(probed, [agyNodeCmd, asciiNode]);

    const sidecarPath = join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json');
    const sidecarBytes = readFileSync(sidecarPath);
    assert.equal(JSON.parse(sidecarBytes.toString('utf8')).command, asciiNode);

    const receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
    const entry = receipt.files.find(f => f.path === 'sidecars/inspector/sidecar.json');
    assert.equal(entry?.sha256, sha256(sidecarBytes));
  } finally {
    s.clean();
  }
});

test('Issue #138: installPlugin keeps command "node" and returns a clean Chinese sidecarNodeWarning when no ASCII node >= 22.13 exists', async () => {
  const s = createSandbox('非ASCII用户');
  try {
    const result = await installPlugin({
      bundle,
      home: s.home,
      stop: noopStop,
      platform: 'win32',
      env: { USERPROFILE: s.home, APPDATA: join(s.home, 'AppData', 'Roaming') },
      execPath: 'C:\\Users\\非ASCII用户\\node\\node.exe',
      probeNode: () => ({ exit: 0, version: 'v20.18.0\r\n' }),
      findNodeInPath: () => ['C:\\OldNode\\node.exe', 'C:\\Users\\非ASCII用户\\node\\node.exe']
    });

    assert.equal(typeof result.sidecarNodeWarning, 'string');
    assert.match(result.sidecarNodeWarning, /ASCII/);
    assert.match(result.sidecarNodeWarning, /22\.13/);
    assert.equal(FORBIDDEN_DOT_RE.test(result.sidecarNodeWarning), false);

    const sidecarPath = join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json');
    const sidecarBytes = readFileSync(sidecarPath);
    assert.equal(JSON.parse(sidecarBytes.toString('utf8')).command, 'node');

    const receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
    const entry = receipt.files.find(f => f.path === 'sidecars/inspector/sidecar.json');
    assert.equal(entry?.sha256, sha256(sidecarBytes));

    // Verify scripts/install.mjs surfaces sidecarNodeWarning to users
    const installScript = readFileSync(join(repoRoot, 'scripts', 'install.mjs'), 'utf8');
    assert.match(installScript, /result\.sidecarNodeWarning/);
    assert.equal(FORBIDDEN_DOT_RE.test(installScript), false);
  } finally {
    s.clean();
  }
});

test('Issue #138: scripts/install.mjs end-to-end CLI installs cleanly into a sandboxed home', () => {
  const s = createSandbox(process.platform === 'win32' ? '中文测试用户' : 'cli-home');
  try {
    const run = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'install.mjs'), '--home', s.home, '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const parsed = JSON.parse(run.stdout.trim());
    assert.equal(parsed.version, bundle.version);
    assert.equal(existsSync(join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json')), true);

    const installedSidecar = JSON.parse(readFileSync(join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json'), 'utf8'));
    if (process.platform === 'win32' && !/[^\x20-\x7e]/.test(process.execPath) && /(?:^|[\\/])node\.exe$/i.test(process.execPath)) {
      assert.equal(installedSidecar.command, process.execPath);
      assert.equal(parsed.sidecarNodeWarning, undefined);
    } else {
      assert.ok(installedSidecar.command === 'node' || !/[^\x20-\x7e]/.test(installedSidecar.command));
    }
  } finally {
    s.clean();
  }
});

test('PR #196 package manifest includes lib/prompt-enhancer.mjs and validatePackage enforces it as required', () => {
  const paths = new Set(bundle.files.map(f => f.path));
  assert.equal(paths.has('lib/prompt-enhancer.mjs'), true);
  assert.equal(paths.has('lib/native-beta-ai.js'), true);

  const withoutEnhancer = {
    ...bundle,
    files: bundle.files.filter(f => f.path !== 'lib/prompt-enhancer.mjs')
  };
  assert.throws(() => validatePackage(withoutEnhancer), /lib\/prompt-enhancer\.mjs/);
});

test('PR #164 package manifest includes all 4 Office Preview modules and validatePackage enforces each as required', () => {
  const paths = new Set(bundle.files.map(f => f.path));
  const officeRequired = [
    'lib/office-preview.mjs',
    'lib/office-preview-vendor.js',
    'lib/native-office-preview.js',
    'lib/sidecar-office-ui.mjs'
  ];
  for (const requiredPath of officeRequired) {
    assert.equal(paths.has(requiredPath), true, `missing ${requiredPath} in bundle`);
    const missingOne = {
      ...bundle,
      files: bundle.files.filter(f => f.path !== requiredPath)
    };
    assert.throws(() => validatePackage(missingOne), new RegExp(requiredPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});


test('WebDAV runtime and locale modules are required in release archives', () => {
  const required = [
    'lib/locales/webdav.mjs',
    ...['client', 'keyring', 'local', 'snapshot', 'sync'].map(name => `lib/webdav-${name}.mjs`)
  ];
  for (const path of required) {
    assert(bundle.files.some(file => file.path === path));
    const files = bundle.files.filter(file => file.path !== path);
    assert.throws(() => validatePackage({ ...bundle, files }), error => error.message.includes(path));
  }
});

const optionalPaths = [
  ['mcp_config.json', 'externalSubagents'],
  ['skills/external-subagent/SKILL.md', 'externalSubagents'],
  ['skills/branch-session/SKILL.md', 'responseBranch']
];

test('optional component matching is limited to managed files and skill trees', () => {
  for (const [path, key] of optionalPaths) assert.equal(optionalComponentSetting(path), key);
  assert.equal(optionalComponentSetting('hooks.json'), undefined);
  assert.equal(optionalComponentSetting('rules/AGENTS.md'), undefined);
  assert.equal(optionalComponentSetting('skills/external-subagent-extra/SKILL.md'), undefined);
  assert.equal(optionalComponentSetting('rules/other.md'), undefined);
  assert.equal(optionalComponentSetting('scripts/external-agent-mcp.mjs'), undefined);
});

test('install and settings changes keep pristine optional files and a receipt for the installed tree', async t => {
  const s = createSandbox();
  t.after(s.clean);
  const settings = createSettingsStore(s.paths.data);
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  const sync = update => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update);
  function check() {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    for (const file of receipt.files) assert.equal(sha256(readFileSync(join(s.paths.installed, file.path))), file.sha256);
    for (const [path, key] of optionalPaths) {
      const enabled = isOptionalComponentEnabled(key, settings.get());
      const optEntry = receipt.optionalFiles.find(file => file.path === path);
      assert.ok(optEntry, path);
      const bundled = bundle.files.find(file => file.path === path);
      assert.deepEqual(optEntry, { path, sha256: bundled.sha256 });
      assert.equal(existsSync(join(s.paths.installed, path)), enabled, path);
      assert.equal(receipt.files.some(file => file.path === path), enabled, path);
      assert.equal(sha256(readFileSync(join(s.paths.data, 'optional-components', optEntry.sha256))), optEntry.sha256);
    }
    assert.equal(receipt.optionalFiles.some(file => file.path === 'hooks.json'), false);
    assert.equal(receipt.files.some(file => file.path === 'hooks.json'), true);
    const hooks = JSON.parse(readFileSync(join(s.paths.installed, 'hooks.json'), 'utf8'));
    assert.equal(hooks['agy-powertools/cache-guard']?.enabled, true);
    assert.equal(hooks['agy-powertools-telemetry']?.enabled, false);
    assert.equal(hooks['agy-powertools/external-wakeup']?.enabled, isExternalSubagentsEffectivelyEnabled(settings.get()));
  }
  await installPlugin({ bundle, home: s.home, stop: noopStop });
  check();
  assert.equal(existsSync(join(s.paths.installed, 'hooks.json')), true);
  assert.equal(existsSync(join(s.paths.installed, 'skills', 'external-subagent')), false);
  await sync(() => settings.set({ ...externalEnabledSettings, responseBranch: false }));
  check();
  assert.equal(existsSync(join(s.paths.installed, 'skills', 'branch-session')), false);
  await sync(() => settings.reset());
  check();
});

test('legacy receipts migrate hooks.json out of optionalFiles without deleting cache-guard hooks', async t => {
  const s = createSandbox();
  t.after(s.clean);
  const settings = createSettingsStore(s.paths.data);
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  const sync = (update, opts) => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update, opts);
  settings.set({ ...externalEnabledSettings });
  await installPlugin({ bundle, home: s.home, stop: noopStop });
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const hooksFile = receipt.files.find(file => file.path === 'hooks.json');
  assert.ok(hooksFile);
  const hooksBytes = readFileSync(join(s.paths.installed, 'hooks.json'));

  const cachePath = join(s.paths.data, 'optional-components', hooksFile.sha256);
  mkdirSync(join(s.paths.data, 'optional-components'), { recursive: true });
  writeFileSync(cachePath, hooksBytes);
  receipt.files = receipt.files.filter(file => file.path !== 'hooks.json');
  receipt.optionalFiles.push(hooksFile);
  atomicJson(receiptPath, receipt);
  rmSync(join(s.paths.installed, 'hooks.json'));
  settings.set({ externalSubagents: false });

  await sync(() => settings.get(), { legacyOnly: true });
  assert.equal(existsSync(join(s.paths.installed, 'hooks.json')), true);
  const restored = JSON.parse(readFileSync(join(s.paths.installed, 'hooks.json'), 'utf8'));
  assert.equal(restored['agy-powertools/cache-guard']?.enabled, true);
  assert.equal(restored['agy-powertools/external-wakeup']?.enabled, false);
  const migrated = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(migrated.optionalFiles.some(file => file.path === 'hooks.json'), false);
  const migratedHooks = migrated.files.find(file => file.path === 'hooks.json');
  assert.ok(migratedHooks);
  assert.equal(migratedHooks.sha256, sha256(readFileSync(join(s.paths.installed, 'hooks.json'))));

  await sync(() => settings.set({ ...externalEnabledSettings }));
  const enabled = JSON.parse(readFileSync(join(s.paths.installed, 'hooks.json'), 'utf8'));
  assert.equal(enabled['agy-powertools/cache-guard']?.enabled, true);
  assert.equal(enabled['agy-powertools/external-wakeup']?.enabled, true);
});

test('legacy receipts with hooks.json only in files still disable the wakeup hook when externalSubagents is off', async t => {
  const s = createSandbox();
  t.after(s.clean);
  const settings = createSettingsStore(s.paths.data);
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  const sync = (update, opts) => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update, opts);
  settings.set({ ...externalEnabledSettings });
  await installPlugin({ bundle, home: s.home, stop: noopStop });
  const legacyReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(legacyReceipt.files.some(file => file.path === 'hooks.json'), true);
  assert.equal(legacyReceipt.optionalFiles.some(file => file.path === 'hooks.json'), false);
  const previousHash = legacyReceipt.files.find(file => file.path === 'hooks.json').sha256;
  const hooksPath = join(s.paths.installed, 'hooks.json');
  assert.equal(JSON.parse(readFileSync(hooksPath, 'utf8'))['agy-powertools/external-wakeup'].enabled, true);
  settings.set({ externalSubagents: false });

  await sync(() => settings.get(), { legacyOnly: true });

  const hooksBytes = readFileSync(hooksPath);
  const hooks = JSON.parse(hooksBytes.toString('utf8'));
  assert.equal(hooks['agy-powertools/external-wakeup'].enabled, false);
  assert.equal(hooks['agy-powertools/cache-guard']?.enabled, true);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const entry = receipt.files.find(file => file.path === 'hooks.json');
  assert.equal(entry.sha256, sha256(hooksBytes));
  assert.notEqual(entry.sha256, previousHash);
  assert.equal(receipt.optionalFiles.some(file => file.path === 'hooks.json'), false);
});

test('legacy hooks.json optional entry is retained when disk file and cache are both missing', async t => {
  const s = createSandbox();
  t.after(s.clean);
  const settings = createSettingsStore(s.paths.data);
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  const sync = (update, opts) => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update, opts);
  await installPlugin({ bundle, home: s.home, stop: noopStop });
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const hooksFile = receipt.files.find(file => file.path === 'hooks.json');
  assert.ok(hooksFile);
  receipt.files = receipt.files.filter(file => file.path !== 'hooks.json');
  receipt.optionalFiles.push(hooksFile);
  atomicJson(receiptPath, receipt);
  rmSync(join(s.paths.installed, 'hooks.json'));
  rmSync(join(s.paths.data, 'optional-components', hooksFile.sha256), { force: true });

  await sync(() => settings.get(), { legacyOnly: true });

  const kept = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(kept.optionalFiles.some(file => file.path === 'hooks.json' && file.sha256 === hooksFile.sha256), true);
  assert.equal(kept.files.some(file => file.path === 'hooks.json'), false);
  assert.equal(existsSync(join(s.paths.installed, 'hooks.json')), false);
});

test('malformed installed hooks.json is left untouched during legacy synchronization', async t => {
  const s = createSandbox();
  t.after(s.clean);
  const settings = createSettingsStore(s.paths.data);
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  const sync = (update, opts) => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update, opts);
  settings.set({ ...externalEnabledSettings });
  await installPlugin({ bundle, home: s.home, stop: noopStop });
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const hooksFile = receipt.files.find(file => file.path === 'hooks.json');
  assert.ok(hooksFile);
  receipt.files = receipt.files.filter(file => file.path !== 'hooks.json');
  receipt.optionalFiles.push(hooksFile);
  atomicJson(receiptPath, receipt);
  const hooksPath = join(s.paths.installed, 'hooks.json');
  const malformed = '{not-json';
  writeFileSync(hooksPath, malformed);
  settings.set({ externalSubagents: false });

  await sync(() => settings.get(), { legacyOnly: true });

  assert.equal(readFileSync(hooksPath, 'utf8'), malformed);
  const migrated = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(migrated.files.find(file => file.path === 'hooks.json')?.sha256, sha256(Buffer.from(malformed)));
  assert.equal(migrated.optionalFiles.some(file => file.path === 'hooks.json'), false);
});

test('checkout and worktree destinations keep source files during install and live synchronization', async t => {
  const s = createSandbox();
  t.after(s.clean);
  writePackage(bundle, s.paths.installed);
  writeFileSync(join(s.paths.installed, '.git'), 'gitdir: example');
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  atomicJson(receiptPath, { files: bundle.files.map(({ path, sha256 }) => ({ path, sha256 })) });
  const settings = createSettingsStore(s.paths.data);
  await updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings,
    () => settings.set({ externalSubagents: false, responseBranch: false }));
  await assert.rejects(installPlugin({ bundle, home: s.home, stop: noopStop }), /源码仓库/);
  for (const [path] of optionalPaths) {
    assert.equal(sha256(readFileSync(join(s.paths.installed, path))), bundle.files.find(file => file.path === path).sha256);
  }
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(receiptPath, 'utf8')), 'optionalFiles'), false);
  assert.equal(existsSync(join(s.paths.data, 'optional-components')), false);
});

test('safety monitor runtime and locale modules are required in release archives', () => {
  for (const path of ['lib/safety-monitor.mjs', 'lib/locales/safety-monitor.mjs']) {
    assert(bundle.files.some(file => file.path === path));
    const files = bundle.files.filter(file => file.path !== path);
    assert.throws(() => validatePackage({ ...bundle, files }), error => error.message.includes(path));
  }
});

test('Wave 4 Claude bridge, companion mods registry/docs, and locale modules are required in release archives and update bootstrap', () => {
  const wave4Required = [
    'lib/claude-bridge.mjs',
    'lib/companion-mods.mjs',
    'lib/locales/wave4.mjs',
    'plugins/registry.json',
    'docs/COMPANION_PLUGINS.md'
  ];
  for (const path of wave4Required) {
    assert(bundle.files.some(file => file.path === path), `bundle must include ${path}`);
    const files = bundle.files.filter(file => file.path !== path);
    assert.throws(() => validatePackage({ ...bundle, files }), error => error.message.includes(path));
  }
  const updateMgrSrc = readFileSync(join(repoRoot, 'lib', 'update-manager.mjs'), 'utf8');
  assert.ok(updateMgrSrc.includes("'locales/wave4'"), 'update-manager.mjs must bootstrap locales/wave4');
});

test('cache guard modules and hook script are required in release archives and update bootstrap', () => {
  const cacheRequired = [
    'lib/cache-session-state.mjs',
    'lib/idle-wakeup-guard.mjs',
    'lib/cache-attribution.mjs',
    'lib/cache-keepalive.mjs',
    'lib/cache-breakeven.mjs',
    'scripts/cache-guard-hook.mjs'
  ];
  for (const path of cacheRequired) {
    assert(bundle.files.some(file => file.path === path), `bundle must include ${path}`);
    const files = bundle.files.filter(file => file.path !== path);
    assert.throws(() => validatePackage({ ...bundle, files }), error => error.message.includes(path));
  }
  const updateMgrSrc = readFileSync(join(repoRoot, 'lib', 'update-manager.mjs'), 'utf8');
  for (const name of ['cache-session-state', 'idle-wakeup-guard', 'cache-attribution', 'cache-keepalive', 'cache-breakeven']) {
    assert.ok(updateMgrSrc.includes(`'${name}'`), `update-manager.mjs must bootstrap ${name}`);
  }
  const hooks = JSON.parse(readFileSync(join(repoRoot, 'hooks.json'), 'utf8'));
  assert.equal(hooks['agy-powertools/cache-guard']?.enabled, true);
});


test('externalSubagents without externalProfiles keeps wakeup hooks and optional components disabled', async t => {
  const s = createSandbox();
  t.after(s.clean);
  const settings = createSettingsStore(s.paths.data);
  const sync = update => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update);
  await installPlugin({ bundle, home: s.home, stop: noopStop });
  await sync(() => settings.set({ externalSubagents: true, responseBranch: false }));
  assert.equal(isExternalSubagentsEffectivelyEnabled(settings.get()), false);
  assert.equal(isOptionalComponentEnabled('externalSubagents', settings.get()), false);
  assert.equal(isOptionalComponentEnabled('responseBranch', settings.get()), false);
  for (const path of ['mcp_config.json', 'skills/external-subagent/SKILL.md', 'skills/branch-session/SKILL.md']) {
    assert.equal(existsSync(join(s.paths.installed, path)), false, path);
  }
  let hooks = JSON.parse(readFileSync(join(s.paths.installed, 'hooks.json'), 'utf8'));
  assert.equal(hooks['agy-powertools/external-wakeup']?.enabled, false);
  assert.equal(hooks['agy-powertools/cache-guard']?.enabled, true);
  let receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
  assert.equal(receipt.files.some(file => file.path === 'mcp_config.json'), false);

  await sync(() => settings.set({ ...externalEnabledSettings, responseBranch: true }));
  assert.equal(isExternalSubagentsEffectivelyEnabled(settings.get()), true);
  for (const path of ['mcp_config.json', 'skills/external-subagent/SKILL.md', 'skills/branch-session/SKILL.md']) {
    assert.equal(existsSync(join(s.paths.installed, path)), true, path);
  }
  hooks = JSON.parse(readFileSync(join(s.paths.installed, 'hooks.json'), 'utf8'));
  assert.equal(hooks['agy-powertools/external-wakeup']?.enabled, true);
  receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
  for (const path of ['mcp_config.json', 'skills/external-subagent/SKILL.md', 'skills/branch-session/SKILL.md']) {
    const entry = receipt.files.find(file => file.path === path);
    assert.ok(entry, path);
    assert.equal(sha256(readFileSync(join(s.paths.installed, path))), entry.sha256, path);
  }
});

test('legacy optional hooks.json restore adds a managed cache-guard group when missing or non-managed', async t => {
  for (const variant of ['missing', 'non-managed']) {
    await t.test(variant, async t => {
      const s = createSandbox();
      t.after(s.clean);
      const settings = createSettingsStore(s.paths.data);
      const receiptPath = join(s.paths.installed, '.agy-install.json');
      const sync = (update, opts) => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update, opts);
      settings.set({ ...externalEnabledSettings });
      await installPlugin({ bundle, home: s.home, stop: noopStop });
      const hooksPath = join(s.paths.installed, 'hooks.json');
      const installedBytes = readFileSync(hooksPath);
      const legacyConfig = JSON.parse(installedBytes.toString('utf8'));
      if (variant === 'missing') {
        delete legacyConfig['agy-powertools/cache-guard'];
      } else {
        legacyConfig['agy-powertools/cache-guard'] = {
          enabled: false,
          PreInvocation: [{ type: 'command', command: 'node scripts/legacy-hook.mjs', timeout: 5 }],
          PreToolUse: [{ matcher: '^other$', hooks: [{ type: 'command', command: 'custom-wrapper', timeout: 5 }] }]
        };
      }
      const legacyBytes = Buffer.from(JSON.stringify(legacyConfig, null, 2) + '\n', 'utf8');
      const legacyHash = sha256(legacyBytes);
      writeFileSync(hooksPath, legacyBytes);
      const cachePath = join(s.paths.data, 'optional-components', legacyHash);
      mkdirSync(join(s.paths.data, 'optional-components'), { recursive: true });
      writeFileSync(cachePath, legacyBytes);
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
      receipt.files = receipt.files.filter(file => file.path !== 'hooks.json');
      receipt.optionalFiles.push({ path: 'hooks.json', sha256: legacyHash });
      atomicJson(receiptPath, receipt);
      rmSync(hooksPath);

      await sync(() => settings.get(), { legacyOnly: true });

      const restoredBytes = readFileSync(hooksPath);
      const restored = JSON.parse(restoredBytes.toString('utf8'));
      const guard = restored['agy-powertools/cache-guard'];
      assert.equal(guard?.enabled, true);
      const scriptPath = join(s.paths.installed, 'scripts', 'cache-guard-hook.mjs');
      const nodePath = process.execPath;
      const quote = value => process.platform === 'win32' ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
      assert.equal(guard.PreInvocation?.[0]?.command, `${quote(nodePath)} ${quote(scriptPath)} PreInvocation`);
      assert.equal(guard.PreToolUse?.[0]?.matcher, '^(run_command|(.*[_:/. -])?run_command|(.*[_:/. -])?call_mcp_tool|(.*[_:/. -])?mcp_tool)$');
      assert.equal(guard.PreToolUse?.[0]?.hooks?.[0]?.command, `${quote(nodePath)} ${quote(scriptPath)} PreToolUse`);
      assert.equal(restored['agy-powertools/external-wakeup']?.enabled, true);
      const migrated = JSON.parse(readFileSync(receiptPath, 'utf8'));
      assert.equal(migrated.optionalFiles.some(file => file.path === 'hooks.json'), false);
      assert.equal(migrated.files.find(file => file.path === 'hooks.json')?.sha256, sha256(restoredBytes));
    });
  }
});

test('cache-guard PreToolUse matcher matches every tool form handled by the hook script', () => {
  const hooks = JSON.parse(readFileSync(join(repoRoot, 'hooks.json'), 'utf8'));
  const matcher = new RegExp(`^(?:${hooks['agy-powertools/cache-guard'].PreToolUse[0].matcher})$`);
  for (const name of [
    'run_command', 'default__run_command', 'mcp__agy-powertools__run_command', 'tool.run_command',
    'agy/run_command', 'host:run_command', 'tool run_command', 'tool-run_command',
    'call_mcp_tool', 'mcp_tool', 'tool/call_mcp_tool', 'host:mcp_tool', 'ns/call_mcp_tool',
    'default__mcp_tool', 'mcp__x__mcp_tool', 'tool mcp_tool', 'tool-mcp_tool', 'mcp.call_mcp_tool'
  ]) {
    assert.match(name, matcher, name);
  }
  for (const name of [
    'agent_run', 'run_command_backup', 'other_tool', 'xcallmcp_tool', 'call_mcp_tool_backup',
    'xmcp_tool', 'mcp_tool2'
  ]) {
    assert.doesNotMatch(name, matcher, name);
  }
});

test('cache-guard hooks are rewritten and self-healed with empty PATH, Electron Helper, and non-ASCII Windows homes', async t => {
  const winQuote = value => `"${value}"`;
  const winNodeCommand = (exe, script, event) => `${/(?:^|[\\/])node\.exe$/i.test(exe) ? '' : 'set "ELECTRON_RUN_AS_NODE=1" && '}${winQuote(exe)} ${winQuote(script)}${event ? ` ${event}` : ''}`;
  const shQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const scenarios = [
    {
      name: 'empty PATH with absolute node',
      platform: 'linux',
      installExe: '/usr/local/bin/node',
      legacyExe: '/usr/local/bin/node',
      homeName: 'home',
      async install(s) {
        await installPlugin({ bundle, home: s.home, stop: noopStop, platform: 'linux', env: { PATH: '' }, execPath: '/usr/local/bin/node' });
      },
      command: (exe, script, event) => `${shQuote(exe)} ${shQuote(script)}${event ? ` ${event}` : ''}`,
      repair: s => repairInstalledWakeupHook({ home: s.home, installDir: s.paths.installed, platform: 'linux', env: { PATH: '' } })
    },
    {
      name: 'macOS Electron Helper',
      platform: 'darwin',
      installExe: '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper',
      legacyExe: '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper',
      homeName: 'hook-home',
      async install(s) {
        const exe = '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper';
        await installPlugin({ bundle, home: s.home, stop: noopStop, platform: 'darwin', env: {}, execPath: exe });
      },
      command: (exe, script, event) => `ELECTRON_RUN_AS_NODE=1 ${shQuote(exe)} ${shQuote(script)}${event ? ` ${event}` : ''}`,
      repair: s => repairInstalledWakeupHook({ home: s.home, installDir: s.paths.installed, platform: 'darwin', env: {} })
    },
    {
      name: 'Windows non-ASCII user directory',
      platform: 'win32',
      installExe: 'C:\\Program Files\\nodejs\\node.exe',
      legacyExe: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
      homeName: '用户目录',
      async install(s) {
        const asciiNode = 'C:\\Program Files\\nodejs\\node.exe';
        const appData = join(s.root, 'AppData', 'Roaming');
        await installPlugin({
          bundle, home: s.home, stop: noopStop, platform: 'win32',
          env: { USERPROFILE: s.home, APPDATA: appData },
          execPath: 'C:\\Users\\用户目录\\AppData\\Local\\nvm\\v22.15.0\\node.exe',
          probeNode: cmd => cmd === asciiNode ? { exit: 0, version: 'v22.15.0\r\n' } : { exit: 1, version: '' },
          findNodeInPath: () => [asciiNode]
        });
      },
      command: winNodeCommand,
      repair: s => {
        const appData = join(s.root, 'AppData', 'Roaming');
        return repairInstalledWakeupHook({
          home: s.home, installDir: s.paths.installed, platform: 'win32',
          env: { USERPROFILE: s.home, APPDATA: appData }
        });
      }
    }
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async t => {
      const s = createSandbox(scenario.homeName);
      t.after(s.clean);
      createSettingsStore(s.paths.data).set({ ...externalEnabledSettings });
      await scenario.install(s);
      const hooksPath = join(s.paths.installed, 'hooks.json');
      const receiptPath = join(s.paths.installed, '.agy-install.json');
      const scriptPath = join(s.paths.installed, 'scripts', 'cache-guard-hook.mjs');
      const workerScript = join(s.paths.installed, 'scripts', 'external-worker-hook.mjs');
      const expectedGuard = (exe, event) => scenario.command(exe, scriptPath, event);
      const readGuards = () => {
        const cfg = JSON.parse(readFileSync(hooksPath, 'utf8'));
        return {
          preInvocation: cfg['agy-powertools/cache-guard'].PreInvocation[0].command,
          preToolUse: cfg['agy-powertools/cache-guard'].PreToolUse[0].hooks[0].command,
          external: cfg['agy-powertools/external-wakeup'].PreToolUse[0].hooks[0].command,
          matcher: cfg['agy-powertools/cache-guard'].PreToolUse[0].matcher
        };
      };
      const setGuards = (preInvocation, preToolUse, { updateReceipt = true } = {}) => {
        const cfg = JSON.parse(readFileSync(hooksPath, 'utf8'));
        cfg['agy-powertools/cache-guard'].PreInvocation[0].command = preInvocation;
        cfg['agy-powertools/cache-guard'].PreToolUse[0].hooks[0].command = preToolUse;
        const bytes = Buffer.from(JSON.stringify(cfg, null, 2) + '\n', 'utf8');
        writeFileSync(hooksPath, bytes);
        if (updateReceipt) {
          const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
          receipt.files.find(file => file.path === 'hooks.json').sha256 = sha256(bytes);
          atomicJson(receiptPath, receipt);
        }
        return bytes;
      };
      const assertReceiptHash = () => {
        const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
        assert.equal(receipt.files.find(file => file.path === 'hooks.json').sha256, sha256(readFileSync(hooksPath)));
      };

      let guards = readGuards();
      assert.equal(guards.preInvocation, expectedGuard(scenario.installExe, 'PreInvocation'));
      assert.equal(guards.preToolUse, expectedGuard(scenario.installExe, 'PreToolUse'));
      assert.equal(guards.matcher, '^(run_command|(.*[_:/. -])?run_command|(.*[_:/. -])?call_mcp_tool|(.*[_:/. -])?mcp_tool)$');
      assert.equal(guards.external, scenario.command(scenario.installExe, workerScript, ''));
      assertReceiptHash();
      assert.deepEqual(scenario.repair(s), { repaired: false, reason: 'already-valid' });

      let legacyPre = scenario.command(scenario.legacyExe, scriptPath, 'PreInvocation').replace('ELECTRON_RUN_AS_NODE=1 ', '');
      let legacyTool = scenario.command(scenario.legacyExe, scriptPath, 'PreToolUse').replace('ELECTRON_RUN_AS_NODE=1 ', '');
      if (legacyPre === expectedGuard(scenario.legacyExe, 'PreInvocation')) legacyPre = legacyPre.replace(/ PreInvocation$/, '');
      if (legacyTool === expectedGuard(scenario.legacyExe, 'PreToolUse')) legacyTool = legacyTool.replace(/ PreToolUse$/, '');
      setGuards(legacyPre, legacyTool);
      const beforeRepair = readFileSync(hooksPath);
      const first = scenario.repair(s);
      assert.equal(first.repaired, true);
      assert.equal(first.command, expectedGuard(scenario.legacyExe, 'PreInvocation'));
      guards = readGuards();
      assert.equal(guards.preInvocation, expectedGuard(scenario.legacyExe, 'PreInvocation'));
      assert.equal(guards.preToolUse, expectedGuard(scenario.legacyExe, 'PreToolUse'));
      assert.notDeepEqual(readFileSync(hooksPath), beforeRepair);
      assertReceiptHash();
      assert.deepEqual(scenario.repair(s), { repaired: false, reason: 'already-valid' });

      const tamperedBytes = setGuards(legacyPre, legacyTool, { updateReceipt: false });
      assert.notEqual(sha256(tamperedBytes), JSON.parse(readFileSync(receiptPath, 'utf8')).files.find(file => file.path === 'hooks.json').sha256);
      assert.deepEqual(scenario.repair(s), { repaired: false, reason: 'modified' });
      assert.deepEqual(readFileSync(hooksPath), tamperedBytes);

      rmSync(scriptPath);
      setGuards(legacyPre, legacyTool);
      const missingBefore = readFileSync(hooksPath);
      assert.deepEqual(scenario.repair(s), { repaired: false, reason: 'unmanaged' });
      assert.deepEqual(readFileSync(hooksPath), missingBefore);
    });
  }
});
