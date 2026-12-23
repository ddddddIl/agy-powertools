import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createAccountsStore } from '../lib/accounts.mjs';
import { createCustomCssTheme, listCustomCssThemes, saveThemeCss } from '../lib/custom-css-themes.mjs';
import { getWebdavMessages, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { createSettingsStore, DEFAULT_SETTINGS, exportSettingsPayload, NON_PORTABLE_SETTING_KEYS, WEBDAV_DEFAULTS } from '../lib/settings.mjs';
import { SNAPSHOT_MAX_BYTES } from '../lib/webdav-client.mjs';
import { createWebdavKeyring } from '../lib/webdav-keyring.mjs';
import { decodeWebdavSnapshot, encodeWebdavSnapshot, portableSettings, scanWebdavText } from '../lib/webdav-snapshot.mjs';
import { createWebdavSync } from '../lib/webdav-sync.mjs';

const origin = 'http://localhost:8080';
const nextOrigin = 'https://next.example';
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const store = (path, value) => writeFileSync(path, JSON.stringify(value));

function fixture(t, { prefs = {}, accountWrite } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-webdav-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const settings = createSettingsStore(dataDir);
  settings.set({ updateChannel: 'beta', webdavEnabled: true, webdavUrl: origin, webdavUsername: 'webdav-user', ...prefs });
  const accounts = createAccountsStore(dataDir, { vault: {} });
  if (accountWrite) accounts.writeSyncMetadata = accountWrite;
  const calls = [];
  const passwords = new Map();
  const failures = new Set();
  const keyring = {};
  for (const op of ['read', 'write', 'delete']) keyring[op] = (address, value) => {
    calls.push([op, address]);
    if (failures.has(op)) throw new Error(`secret store ${op} failure`);
    if (op === 'read') return passwords.get(address) || '';
    if (op === 'write') passwords.set(address, value);
    if (op === 'delete' && !failures.has('silent-delete')) passwords.delete(address);
  };
  const puts = new Map();
  const network = [];
  const fetchImpl = async (url, init) => {
    network.push([url.href, init.method]);
    if (init.method === 'MKCOL') return new Response(null, { status: 405 });
    const basename = url.pathname.split('/').at(-1);
    if (init.method === 'PUT') {
      assert.equal(init.headers['If-None-Match'], '*');
      if (puts.has(basename)) return new Response(null, { status: 412 });
      puts.set(basename, init.body);
      return new Response(null, { status: 201 });
    }
    if (init.method === 'GET') return new Response(puts.get(basename) || '', { status: puts.has(basename) ? 200 : 404 });
    const rows = [...puts].map(([file, body]) => `<d:response><d:href>${url.pathname}${file}</d:href><d:propstat><d:prop><d:getcontentlength>${body.length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
    return new Response(`<d:multistatus xmlns:d="DAV:">${rows.join('')}</d:multistatus>`, { status: 207 });
  };
  let time = 100;
  const service = createWebdavSync({ dataDir, settings, accounts, keyring, device: 'Office PC', fetchImpl, now: () => time });
  const publish = content => {
    const { bytes, fingerprint } = encodeWebdavSnapshot(content);
    const file = `agy-v1-${fingerprint}-other.json.gz`;
    puts.set(file, bytes);
    return file;
  };
  const preview = async (file, owner) => {
    await service.dispatch('list');
    return service.dispatch('preview', { file }, owner);
  };
  return { dataDir, settings, accounts, service, calls, failures, passwords, puts, network, publish, preview, advance: ms => { time += ms; } };
}

const remoteSettings = { settings: { compact: false } };
const reject = (promise, code) => assert.rejects(promise, { code });

test('disabled and stable status and operations perform zero local, credential and network I/O', async () => {
  for (const [webdavEnabled, updateChannel] of [[false, 'beta'], [true, 'stable']]) {
    const unexpected = () => { throw new Error('I/O attempted'); };
    const service = createWebdavSync({
      dataDir: 'unused', device: 'test',
      settings: { peek: () => ({ enabled: true, webdavEnabled, updateChannel }), get: unexpected },
      keyring: { read: unexpected }, accounts: { readSyncMetadata: unexpected }, fetchImpl: unexpected
    });
    assert.deepEqual(await service.dispatch('status'), { enabled: false, passwordSaved: false });
    for (const action of ['list', 'test', 'upload', 'preview', 'apply', 'password']) await reject(service.dispatch(action), 'webdavDisabled');
  }
  assert.equal(DEFAULT_SETTINGS.webdavEnabled, false);
});

test('credential presence coalesces and survives same-origin configuration saves', async t => {
  const { service, calls, passwords } = fixture(t);
  passwords.set(origin, 'local-password');
  const first = service.dispatch('status');
  const second = service.dispatch('status');
  assert.equal(second, first);
  assert.deepEqual(await first, { enabled: true, passwordSaved: true });
  await service.configure({ webdavUrl: origin + '/dav', webdavUsername: 'updated', webdavRemoteDir: 'snapshots', webdavSyncThemes: false });
  assert.deepEqual(await service.dispatch('status'), { enabled: true, passwordSaved: true });
  assert.deepEqual(calls, [['read', origin]]);
  await service.configure({ webdavUrl: nextOrigin });
  assert.deepEqual(await service.dispatch('status'), { enabled: true, passwordSaved: false });
  assert.equal(passwords.has(origin), false);
});

test('keyring write, delete and verification failures surface with unchanged origin and no leaked credentials', async t => {
  const { service, settings, calls, failures, passwords, publish, preview } = fixture(t);
  failures.add('write');
  await reject(service.dispatch('password', { password: 'local-password' }), 'webdavKeyring');
  failures.delete('write');
  assert.deepEqual(await service.dispatch('password', { password: 'local-password' }), { passwordSaved: true });
  assert.deepEqual(await service.dispatch('status'), { enabled: true, passwordSaved: true });
  assert(!JSON.stringify(settings.get()).includes('local-password'));
  const file = publish(remoteSettings);
  const { previewToken } = await preview(file);
  failures.add('delete');
  await reject(service.dispatch('password', { clear: true }), 'webdavKeyring');
  await reject(service.configure({ webdavUrl: nextOrigin }), 'webdavKeyring');
  assert.equal(settings.get().webdavUrl, origin);
  failures.delete('delete');
  failures.add('silent-delete');
  await reject(service.configure({ webdavUrl: nextOrigin }), 'webdavKeyring');
  failures.delete('silent-delete');
  await service.configure({ webdavUrl: 'http://LOCALHOST:8080/dav' });
  assert.equal(calls.filter(([op]) => op === 'delete').length, 3);
  const fresh = await preview(file);
  await service.configure({ webdavUrl: nextOrigin });
  assert.equal(passwords.has(origin), false);
  assert.deepEqual(await service.dispatch('status'), { enabled: true, passwordSaved: false });
  for (const token of [previewToken, fresh.previewToken]) await reject(service.dispatch('apply', { file, mode: 'merge', previewToken: token }), 'webdavStale');
  assert(calls.every(([, address]) => [origin, nextOrigin].includes(address)));
});

test('keyring adapter propagates native secret-tool errors and uses a separate service namespace', async () => {
  const calls = [];
  const keyring = createWebdavKeyring('unused', {
    platform: 'linux', env: { DBUS_SESSION_BUS_ADDRESS: 'test' },
    runSpawn(command, args) {
      calls.push([command, ...args]);
      return { status: 1, stderr: 'native failure' };
    }
  });
  await assert.rejects(() => keyring.write(origin, 'password'), { code: 'webdavKeyring' });
  await assert.rejects(() => keyring.delete(origin), { code: 'webdavKeyring' });
  assert(calls.every(call => call[0] === 'secret-tool' && call.includes('agy-powertools-webdav')));
  assert(!JSON.stringify(calls).includes('password'));
});

test('portable allowlist rejects nested values and never exports WebDAV, proxy, paths or AI keys', () => {
  const raw = { ...DEFAULT_SETTINGS, webdavUrl: origin, customFont: '/local/fonts', proxyUrl: 'http://account:private@proxy:8000', syncDir: '/private/data', apiKey: 'sk-super-secret', nested: { password: 'secret' }, updateChannel: 'beta' };
  const portable = portableSettings(raw);
  for (const key of ['customFont', 'proxyUrl', 'syncDir', 'apiKey', 'nested', 'updateChannel', ...Object.keys(WEBDAV_DEFAULTS)]) assert(!Object.hasOwn(portable, key), key);
  for (const key of Object.keys(WEBDAV_DEFAULTS)) {
    assert(NON_PORTABLE_SETTING_KEYS.has(key));
    assert(!Object.hasOwn(exportSettingsPayload(raw).settings, key));
  }
  assert.throws(() => portableSettings({ compact: { value: true } }, { strict: true }), { code: 'webdavSnapshot' });
  assert.throws(() => portableSettings({ proxyEnabled: true }, { strict: true }), { code: 'webdavSnapshot' });
  assert.throws(() => portableSettings({ composerWorkingBeamThickness: 10 }, { strict: true }), { code: 'webdavSnapshot' });
  assert.equal(portableSettings({ composerWorkingBeamThickness: 60 }, { strict: true }).composerWorkingBeamThickness, 60);
  assert.equal(portable.compact, DEFAULT_SETTINGS.compact);
});

test('cache and background protection scalar settings stay portable and round-trip through snapshots', () => {
  const settings = {
    cacheTtlMinutes: 15,
    cacheAutoKeepalive: true,
    cacheAutoKeepaliveMaxCount: 3,
    cacheAutoKeepaliveLeadSec: 45,
    cacheAutoKeepaliveMinPercent: 15,
    cacheAutoKeepaliveAllowCold: true,
    idleWakeupGuard: 'record',
    idleWakeupNotify: true,
    daemonAutoPromote: false,
    daemonAutoPromoteMinTimeoutSec: 1200,
    safetyMonitorEnabled: false,
    safetyMonitorAlertNotify: true
  };
  assert.deepEqual(portableSettings(settings), settings);
  assert.deepEqual(portableSettings(settings, { strict: true }), settings);
  assert.equal(portableSettings({ cacheAutoKeepaliveMinPercent: 0 }, { strict: true }).cacheAutoKeepaliveMinPercent, 0);
  assert.equal(portableSettings({ cacheAutoKeepaliveMinPercent: 100 }, { strict: true }).cacheAutoKeepaliveMinPercent, 100);
  assert.throws(() => portableSettings({ cacheAutoKeepaliveLeadSec: 9 }, { strict: true }), { code: 'webdavSnapshot' });
  assert.throws(() => portableSettings({ daemonAutoPromoteMinTimeoutSec: 0 }, { strict: true }), { code: 'webdavSnapshot' });
  assert.equal(Object.hasOwn(portableSettings({ cacheAutoKeepaliveMinPercent: 15, authToken: 'secret' }), 'authToken'), false);

  const { bytes, fingerprint } = encodeWebdavSnapshot({ settings });
  const decoded = decodeWebdavSnapshot(bytes, fingerprint);
  assert.deepEqual(decoded, { settings });
});

test('legacy WebDAV snapshots with cacheAutoKeepaliveMinTokens verify and migrate to percent', async () => {
  const { gzipSync } = await import('node:zlib');
  const { hashWebdav } = await import('../lib/webdav-snapshot.mjs');
  const legacyContent = { settings: { cacheAutoKeepaliveMinTokens: 0, cacheTtlMinutes: 5 } };
  const legacyJson = JSON.stringify({ content: legacyContent, containsSecrets: false, phase: 1, schemaVersion: 1 });
  const decodedZero = decodeWebdavSnapshot(gzipSync(legacyJson), hashWebdav(JSON.stringify(legacyContent)));
  assert.deepEqual(decodedZero, { settings: { cacheAutoKeepaliveMinPercent: 0, cacheTtlMinutes: 5 } });

  const tenPctContent = { settings: { cacheAutoKeepaliveMinTokens: 51200 } };
  const tenPctJson = JSON.stringify({ content: tenPctContent, containsSecrets: false, phase: 1, schemaVersion: 1 });
  const decodedTen = decodeWebdavSnapshot(gzipSync(tenPctJson), hashWebdav(JSON.stringify(tenPctContent)));
  assert.deepEqual(decodedTen, { settings: { cacheAutoKeepaliveMinPercent: 10 } });
});

test('possible leaked credentials abort snapshot upload before contacting the server', async t => {
  const { service, dataDir, network } = fixture(t, { prefs: { webdavSyncAccountMeta: true } });
  for (const token of ['sk-proj-abcd1234', 'AIza123456789012', 'ya29.abcdefghi', 'ghp_abcdefgh1234', 'Bearer abcdefg', '-----BEGIN OPENSSH PRIVATE KEY-----']) {
    assert.throws(() => scanWebdavText(token), { code: 'webdavSecret' });
  }
  saveThemeCss(dataDir, 'default', '/* sk-proj-abcd1234 */');
  await reject(service.dispatch('upload'), 'webdavSecret');
  saveThemeCss(dataDir, 'default', '');
  store(join(dataDir, 'custom-i18n.json'), { en: { Hint: 'Bearer abcd12345' } });
  await reject(service.dispatch('upload'), 'webdavSecret');
  store(join(dataDir, 'custom-i18n.json'), {});
  store(join(dataDir, 'accounts.json'), { accounts: [{ id: 'a', email: 'a@example.com', note: 'ya29.0123456789' }] });
  await reject(service.dispatch('upload'), 'webdavSecret');
  assert.deepEqual(network, []);
});

test('WebDAV rejects partial local account lists before uploading any metadata', async context => {
  const { service, dataDir, network } = fixture(context, { prefs: { webdavSyncAccountMeta: true } });
  const path = join(dataDir, 'accounts.json');
  const content = JSON.stringify({ accounts: [{ id: 'alpha', email: 'alpha@example.com' }, { id: 'beta' }] });
  writeFileSync(path, content);
  await reject(service.dispatch('upload'), 'webdavLocal');
  assert.deepEqual(network, []);
  assert.equal(readFileSync(path, 'utf8'), content);
});

test('settings, CSS themes, translations and account metadata round-trip with exact mode diffs and a backup', async t => {
  const { service, dataDir, settings, accounts, puts, preview } = fixture(t, { prefs: { webdavSyncAccountMeta: true } });
  const accountPath = join(dataDir, 'accounts.json');
  const dictPath = join(dataDir, 'custom-i18n.json');
  const a = { id: 'a', email: 'A@example.com', alias: 'Label A', note: 'Note A', group: 'Team', tags: ['Group A'], avatarUrl: 'https://avatar.example/?token=private', oauth: { refreshToken: 'secret-a' } };
  const b = { id: 'b', email: 'b@example.com', alias: 'Label B', note: '', tags: [], authBlob: 'secret-b' };
  const c = { id: 'c', email: 'c@example.com', alias: 'Label C', oauth: { accessToken: 'local-secret-c' } };
  writeFileSync(accountPath, '\uFEFF' + JSON.stringify({ activeId: 'a', accounts: [b, a] }));
  store(dictPath, { en: { Hello: 'Custom text' } });
  saveThemeCss(dataDir, 'default', 'body { color: blue; }');
  createCustomCssTheme(dataDir, { id: 'custom-work', name: 'Work', css: 'body { color: red; }' });
  settings.set({ compact: false, customCssTheme: 'custom-work', proxyUrl: 'http://name:secret@proxy:7890' });
  assert.deepEqual(await service.dispatch('upload'), { duplicate: false });
  assert.deepEqual(await service.dispatch('upload'), { duplicate: true });
  assert.equal(puts.size, 1);
  const [[file, bytes]] = puts;
  const serialized = gunzipSync(bytes).toString();
  for (const text of ['secret-a', 'secret-b', 'name:secret', 'avatar.example', 'A@example.com', 'webdavUrl', 'oauth', 'authBlob']) assert(!serialized.includes(text), text);
  assert.equal(JSON.parse(serialized).containsSecrets, false);

  writeFileSync(accountPath, '\uFEFF' + JSON.stringify({ activeId: 'a', accounts: [{ ...a, alias: '', group: '', note: '', tags: [] }, c, b] }));
  store(dictPath, { en: { Hello: 'Old', Local: 'Keep when merging' } });
  saveThemeCss(dataDir, 'default', 'body { color: green; }');
  saveThemeCss(dataDir, 'warm-paper', 'body { margin: 0; }');
  createCustomCssTheme(dataDir, { id: 'only-local', name: 'Local only', css: '' });
  settings.set({ compact: true, customFont: '/machine/font', customCssTheme: 'only-local' });
  const result = await preview(file);
  assert.deepEqual(result.modes.merge.diff.settings, ['compact', 'customCssTheme']);
  assert.deepEqual(result.modes.merge.diff.i18n, { en: ['Hello'] });
  assert.deepEqual(result.modes.replace.diff.i18n, { en: ['Hello', 'Local'] });
  assert.deepEqual(result.modes.replace.diff.css, { custom: true, themes: ['only-local'] });
  assert.equal(result.modes.merge.diff.accounts.length, 2);
  assert(result.modes.merge.diff.accounts.some(row => row.fields.includes('order') && row.fields.includes('group')));
  const applied = await service.dispatch('apply', { file, previewToken: result.previewToken, mode: 'replace' });
  assert.equal(applied.restored, true);
  const backup = json(applied.backupPath);
  assert.equal(backup.before.settings.compact, true);
  assert.deepEqual(backup.before.accounts.map(row => row.alias), ['', 'Label C', 'Label B']);
  assert(!JSON.stringify(backup).includes('name:secret'));
  assert.equal(settings.get().compact, false);
  assert.equal(settings.get().webdavUrl, origin);
  assert.equal(settings.get().customFont, '/machine/font');
  assert.equal(settings.get().customCssTheme, 'custom-work');
  assert(!listCustomCssThemes(dataDir).some(theme => theme.id === 'only-local'));
  assert.equal(readFileSync(join(dataDir, 'custom.css'), 'utf8'), 'body { color: blue; }');
  assert.equal(readFileSync(listCustomCssThemes(dataDir).find(theme => theme.id === 'warm-paper').path, 'utf8'), 'body { margin: 0; }');
  assert.deepEqual(json(dictPath), { en: { Hello: 'Custom text' } });
  assert.deepEqual(json(accountPath), { activeId: 'a', accounts: [b, c, a] });
  assert.deepEqual(accounts.readSyncMetadata().map(row => row.alias), ['Label B', 'Label C', 'Label A']);
});

test('preview tokens are bound to caller, file, mode, uploaded bytes and current local revision', async t => {
  const { service, dataDir, puts, settings, publish, preview, advance } = fixture(t);
  const file = publish(remoteSettings);
  const otherFile = publish({ settings: { compact: true } });
  const apply = (token, extra = {}, owner = 'owner') => service.dispatch('apply', { file, previewToken: token, mode: 'merge', ...extra }, owner);
  await reject(apply(undefined), 'webdavStale');
  const { previewToken } = await preview(file, 'owner');
  await reject(apply(previewToken, { file: otherFile }), 'webdavStale');
  await reject(apply(previewToken, { mode: 'unreviewed' }), 'webdavStale');
  await reject(apply(previewToken, {}, 'other-window'), 'webdavStale');
  settings.set({ compact: false });
  await reject(apply(previewToken), 'webdavStale');
  settings.set({ compact: true });
  const expired = await preview(file, 'owner');
  advance(300001);
  await reject(apply(expired.previewToken), 'webdavStale');
  const mutated = await preview(file, 'owner');
  const bytes = puts.get(file);
  puts.set(file, gzipSync(gunzipSync(bytes), { level: 1 }));
  await reject(apply(mutated.previewToken), 'webdavStale');
  puts.set(file, bytes);
  assert.equal(existsSync(join(dataDir, 'webdav-backups')), false);
  const fresh = await preview(file, 'owner');
  const outcomes = await Promise.allSettled([apply(fresh.previewToken), apply(fresh.previewToken)]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].reason.code, 'webdavStale');
  assert.equal(readdirSync(join(dataDir, 'webdav-backups')).length, 1);
});

test('failed late restore rolls back prior settings and CSS writes and retains the local backup', async t => {
  const { service, dataDir, settings, accounts, publish, preview } = fixture(t, {
    prefs: { webdavSyncAccountMeta: true }, accountWrite: () => { throw new Error('disk failure'); }
  });
  store(join(dataDir, 'accounts.json'), { accounts: [{ id: 'a', email: 'a@example.com', alias: 'Original' }] });
  const [account] = accounts.readSyncMetadata();
  const file = publish({ settings: { compact: false }, css: { custom: 'body {}', themes: [] }, accounts: [{ ...account, alias: 'Changed' }] });
  const { previewToken } = await preview(file);
  await reject(service.dispatch('apply', { file, previewToken, mode: 'merge' }), 'webdavLocal');
  assert.equal(settings.get().compact, true);
  assert.equal(existsSync(join(dataDir, 'custom.css')), false);
  assert.equal(readdirSync(join(dataDir, 'webdav-backups')).length, 1);
});

test('restore validates phase, size and non-secret schema before preview', () => {
  const { fingerprint } = encodeWebdavSnapshot(remoteSettings);
  const decode = body => decodeWebdavSnapshot(gzipSync(JSON.stringify(body)), fingerprint);
  const base = { schemaVersion: 1, phase: 1, containsSecrets: false, content: remoteSettings };
  assert.deepEqual(decode(base), remoteSettings);
  assert.throws(() => decode({ ...base, phase: 2 }), { code: 'webdavSnapshot' });
  assert.throws(() => decode({ ...base, containsSecrets: true }), { code: 'webdavSnapshot' });
  assert.throws(() => decode({ ...base, content: { settings: { proxyUrl: 'http://u:p@proxy' } } }), { code: 'webdavSnapshot' });
  assert.throws(() => decode({ ...base, content: { css: { custom: '/* ghp_abcdefghijkl */', themes: [] } } }), { code: 'webdavSecret' });
  assert.throws(() => decodeWebdavSnapshot(gzipSync(Buffer.alloc(SNAPSHOT_MAX_BYTES + 1)), fingerprint), { code: 'webdavLimit' });
});

test('all supported locales cover every WebDAV label and error without forbidden dots', () => {
  const keys = Object.keys(getWebdavMessages('en')).sort();
  assert.equal(SUPPORTED_LANGUAGES.length, 13);
  for (const language of SUPPORTED_LANGUAGES) {
    const messages = getWebdavMessages(language);
    assert.deepEqual(Object.keys(messages).sort(), keys, language);
    for (const [key, value] of Object.entries(messages)) assert(typeof value === 'string' && value.length && !/[\u00B7\u2022\u2027\u30FB]/u.test(value), `${language}/${key}`);
    if (language !== 'en') assert.notEqual(messages.upload, getWebdavMessages('en').upload, language);
  }
});

test('Issue #470: localizeHostUi round-trips through WebDAV portable settings, strict snapshots, merge/replace, and legacy snapshots', async t => {
  const portable = portableSettings({ ...DEFAULT_SETTINGS, language: 'fr', localizeHostUi: false });
  assert.equal(portable.language, 'fr');
  assert.equal(portable.localizeHostUi, false);
  assert.deepEqual(portableSettings({ language: 'fr', localizeHostUi: false }, { strict: true }), { language: 'fr', localizeHostUi: false });
  assert.throws(() => portableSettings({ localizeHostUi: 'false' }, { strict: true }), { code: 'webdavSnapshot' });

  const { service, settings, puts, publish, preview } = fixture(t);
  settings.set({ language: 'fr', localizeHostUi: false });
  assert.deepEqual(await service.dispatch('upload'), { duplicate: false });
  const [[uploadedFile]] = puts;

  settings.set({ language: 'zh-CN', localizeHostUi: true });
  const review = await preview(uploadedFile);
  assert(review.modes.merge.diff.settings.includes('localizeHostUi'));
  assert(review.modes.replace.diff.settings.includes('localizeHostUi'));
  const applied = await service.dispatch('apply', { file: uploadedFile, previewToken: review.previewToken, mode: 'merge' });
  assert.equal(applied.restored, true);
  assert.equal(settings.get().language, 'fr');
  assert.equal(settings.get().localizeHostUi, false);

  // Legacy snapshot omitting localizeHostUi remains valid and merges without failing
  const legacyFile = publish({ settings: { compact: false } });
  const legacyPreview = await preview(legacyFile);
  const legacyApplied = await service.dispatch('apply', { file: legacyFile, previewToken: legacyPreview.previewToken, mode: 'merge' });
  assert.equal(legacyApplied.restored, true);
  assert.equal(settings.get().compact, false);
  assert.equal(settings.get().localizeHostUi, false);
});
