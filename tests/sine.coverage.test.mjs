import test from 'node:test';
import assert from 'node:assert/strict';
import { setupSine, makeTab, settle } from './helpers/sineHarness.mjs';
import { withZenLock } from '../zen/zenTabManager.mjs';
import { resetChromeLocalEngine } from '../zen/localChrome.mjs';

const env = setupSine();
const { win, $ } = env;
await env.boot();
const commands = () => window.zenAiTabsCommands;
const status = () => $('status').textContent;

let plan = [];
let fetched = [];
globalThis.fetch = async (url, init) => {
  fetched.push({ url, body: JSON.parse(init.body), headers: init.headers });
  if (plan instanceof Error) throw plan;
  const groups = JSON.stringify({ groups: plan });
  const body = url.includes('anthropic')
    ? { content: [{ type: 'tool_use', name: 'apply_tab_groups', input: { groups: plan } }] }
    : url.includes('google')
      ? { candidates: [{ content: { parts: [{ text: groups }] } }] }
      : { choices: [{ message: { content: groups } }] };
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const tab = (id, extra = {}) => makeTab(id, { url: `https://s${id}.com/x`, label: `Page ${id}`, ...extra });
const group = (tabIds, name = 'G', extra = {}) => ({ name, color: 'red', tabIds, ...extra });
function setup(prefs = {}, ...tabs) {
  env.resetPrefs({ 'key.gemini': 'k', ...prefs });
  env.setTabs(...(tabs.length ? tabs : [tab(1), tab(2)]));
  plan = [group([1, 2])];
  fetched = [];
  $('panel').state = 'closed';
  // As in Zen, a pref change refreshes the panel.
  env.observers[0].observe();
}
const emit = (id, type, value) => {
  const el = $(id);
  if (typeof value === 'boolean') el.checked = value;
  else if (value !== undefined) el.value = value;
  return el.emit(type);
};
const typeKey = async (value) => {
  await emit('key', 'input', value);
  await emit('key', 'change');
};

test('startup adds the toolbar button, panel and shortcuts', async () => {
  assert.ok($('button') && $('panel') && $('key-tidy') && $('cmd-undo'));
  assert.equal(env.unload.length, 1);
  setup();
  await $('button').emit('command');
  assert.equal($('panel').state, 'open');
  await $('button').emit('command');
  assert.equal($('panel').state, 'closed');
  await $('panel').emit('popupshowing');
  env.observers[0].observe();
});

test('panel reflects stored prefs', async () => {
  const sync = () => env.observers[0].observe();
  env.resetPrefs({ mode: 'groups', provider: 'custom', 'auto-tidy-threshold': '15' });
  sync();
  assert.equal($('mode').value, 'groups');
  assert.equal($('auto-tidy').value, '15');
  assert.match($('key').placeholder, /Ollama/);
  env.resetPrefs({ provider: 'local', 'auto-tidy-threshold': '99' });
  sync();
  assert.equal($('key-field').hidden, true);
  assert.equal($('auto-tidy').value, '0');
  env.resetPrefs({ provider: 'bogus' });
  sync();
  assert.equal($('provider').value, 'gemini');
  env.resetPrefs({ provider: 'claude', 'claude-oauth': true, 'claude-oauth-expires': '4000000000000' });
  sync();
  assert.match($('oauth-info').textContent, /expires/);
  assert.match($('key').placeholder, /OAuth/);
  env.setPref('claude-oauth-expires', '');
  sync();
  assert.match($('oauth-info').textContent, /no expiry/);
});

test('controls write prefs', async () => {
  setup();
  env.observers[0].observe();
  win.gZenWindowSync.__zenAiTabsPatched = false;
  await emit('mode', 'change', 'groups');
  assert.equal(env.pref('mode'), 'groups');
  await emit('mode', 'change', 'folders');
  for (const [id, pref] of [
    ['preview', 'preview-before-apply'],
    ['collapse', 'collapse-new'],
    ['hibernate', 'hibernate-collapsed'],
    ['workspaces', 'route-workspaces'],
    ['auto-sort', 'auto-sort-new'],
  ]) {
    await emit(id, 'change', true);
    assert.equal(env.pref(pref), true);
  }
  await emit('auto-tidy', 'change', '10');
  assert.equal(env.pref('auto-tidy-threshold'), '10');
  await emit('oauth', 'change', true);
  assert.equal(env.pref('claude-oauth'), true);
  $('model').value = 'm';
  $('rules').value = 'r';
  $('prompt').value = 'p';
  $('endpoint').value = 'http://h';
  await emit('model', 'change');
  assert.deepEqual(['model', 'rules', 'custom-prompt', 'custom-endpoint'].map(env.pref), ['m', 'r', 'p', 'http://h']);
  for (const id of ['model', 'endpoint', 'rules', 'prompt']) await emit(id, 'change');
  await emit('endpoint', 'change', '');
  assert.equal(env.pref('custom-endpoint'), 'http://localhost:11434/v1/chat/completions');
  await emit('provider', 'change', 'openai');
  assert.equal(env.pref('provider'), 'openai');
});

test('keys and oauth tokens are saved and cleared', async () => {
  const start = async (provider, oauthChecked = false) => {
    env.resetPrefs({ provider });
    env.observers[0].observe();
    $('oauth').checked = oauthChecked;
  };
  await start('gemini');
  await typeKey('gk');
  assert.equal(env.pref('key.gemini'), 'gk');
  await typeKey('');
  assert.equal(env.pref('key.gemini'), '');
  await start('claude');
  await typeKey('');
  assert.equal(env.pref('claude-oauth-expires'), '');
  await typeKey('plain');
  assert.equal(env.pref('claude-oauth'), false);
  await typeKey('sk-ant-oat01-x');
  assert.equal(env.pref('claude-oauth'), true);
  await typeKey(JSON.stringify({ claudeAiOauth: { accessToken: ' a ', expiresAt: 5 } }));
  assert.deepEqual([env.pref('key.claude'), env.pref('claude-oauth-expires')], ['a', '5']);
  await typeKey(JSON.stringify({ oauth: { accessToken: 'b' } }));
  assert.equal(env.pref('claude-oauth-expires'), '');
  await start('claude', true);
  await typeKey('{}');
  assert.equal(env.pref('key.claude'), '{}');
  await start('local');
  await typeKey('ignored');
  assert.equal(env.pref('key.local'), undefined);
  // An empty provider selection falls back to gemini.
  $('provider').value = '';
  await typeKey('fallback');
  assert.equal(env.pref('key.gemini'), 'fallback');
});

test('tidy creates folders and undo records feedback', async () => {
  setup({ 'collapse-new': true });
  plan = [group([1, 2]), group([1, 99], 'Bad')];
  const res = await commands().tidy();
  assert.equal(res.tabs, 2);
  assert.match(status(), /Created\/updated 1 group · 2 tabs · 2 invalid IDs dropped/);
  await commands().undo();
  assert.equal(status(), 'Restored previous layout');
  assert.match(env.pref('feedback'), /cannotLink/);
  await commands().undo();
  assert.equal(status(), 'no snapshots');
});

test('tidy reports empty results and errors', async () => {
  setup({}, tab(1));
  await commands().tidy();
  assert.equal(status(), 'Nothing to group');
  setup({}, tab(1, { url: 'about:blank' }));
  await commands().tidy();
  setup();
  plan = [];
  await commands().tidy();
  assert.equal(status(), 'No matching groups found');
  setup();
  win.gBrowser.tabs.push(tab(3));
  plan = [group([1, 2], 'A'), group([3], 'x', {})];
  await commands().tidy();
  assert.match(status(), /Created\/updated 1 group /);
  setup();
  plan = new Error('boom');
  assert.equal((await commands().tidy()).ok, false);
  assert.equal(status(), 'boom');
  const { gBrowser } = win;
  delete win.gBrowser;
  assert.match((await commands().tidy()).error, /unavailable/);
  win.gBrowser = gBrowser;
  setup();
  win.gBrowser.tabs.push(tab(3));
  plan = [group([1, 2]), group([3, 4], 'H')];
  await commands().tidy();
});

test('a lone tab is only sent when it has somewhere to go', async () => {
  setup({ rules: 's1.com -> Solo' }, tab(1), tab(2));
  plan = [];
  await commands().tidy();
  assert.equal(fetched.length, 1);
  assert.match(status(), /1 group · 1 tabs/);
  setup({ rules: 's1.com -> A\ns2.com -> B' });
  await commands().tidy();
  assert.equal(fetched.length, 0);
});

test('provider selection, credentials and fallbacks', async () => {
  const run = async (prefs) => {
    setup(prefs);
    await commands().tidy();
    return status();
  };
  await run({ provider: 'claude', 'claude-oauth': true, 'key.claude': 't' });
  assert.match(fetched[0].body.model, /haiku-4-5/);
  await run({ provider: 'claude', 'claude-oauth': true, 'key.claude': 't', 'claude-oauth-expires': '4000000000000', model: 'claude-haiku-z' });
  assert.equal(fetched[0].body.model, 'claude-haiku-z');
  await run({ provider: 'claude', 'key.claude': 'k' });
  await run({ provider: 'custom', 'route-workspaces': true });
  assert.match(fetched[0].url, /localhost/);
  assert.match(await run({ provider: 'claude', 'claude-oauth': true, 'key.claude': 't', 'claude-oauth-expires': '1' }), /expired/);
  assert.match(await run({ provider: 'claude', 'claude-oauth': true, 'fallback-local': false }), /No Claude OAuth token/);
  assert.match(await run({ provider: 'openai', 'fallback-local': false }), /No API key set for openai/);
  // Falling back to the local engine needs ChromeUtils, which is absent here.
  assert.match(await run({ provider: 'claude', 'claude-oauth': true }), /ChromeUtils/);
  assert.match(await run({ provider: 'openai' }), /ChromeUtils/);
});

test('local on-device grouping', async () => {
  win.ChromeUtils = {
    importESModule: () => ({
      createEngine: async (opts) => ({
        run: async () => (opts.taskName === 'feature-extraction' ? { embedding: [1, 0] } : [{ generated_text: 'Local' }]),
      }),
    }),
  };
  for (const prefs of [
    { provider: 'local' },
    { provider: 'local', 'local-profile': 'bogus', 'learn-feedback': false, 'local-llm-critic': true },
    { provider: 'local', 'local-extra-models': false },
    { provider: 'openai', 'key.openai': '' },
  ]) {
    setup(prefs, tab(1), tab(2));
    await commands().tidy();
    assert.match(status(), /1 group · 2 tabs/);
  }
  assert.match(status(), /no openai key — used Local/);
  setup({ provider: 'openai', 'preview-before-apply': true });
  await commands().tidy();
  assert.match($('preview-box').textContent, /used Local/);
  await emit('undo', 'click');
  delete win.ChromeUtils;
});

async function openPreview(prefs = {}) {
  setup({ 'preview-before-apply': true, 'route-workspaces': true, ...prefs });
  win.gBrowser.tabs.push(tab(3), tab(4), tab(9, { workspace: 'ws-2' }));
  plan = [group([1, 2], 'A', { workspace: 'Work' }), group([3, 4], 'B')];
  await commands().tidy();
}
const rows = () => $('preview-box').querySelectorAll('.zat-preview-row');

test('preview can be renamed, partially applied or cancelled', async () => {
  await openPreview();
  assert.equal($('panel').state, 'open');
  assert.match($('preview-box').textContent, /2 → Work/);
  rows()[0].children[2].value = '  ';
  rows()[1].children[2].value = 'Renamed';
  await emit('tidy', 'click');
  assert.match(status(), /1 group · 2 tabs/);
  assert.equal(win._folders[0].label, 'Renamed');

  await openPreview();
  await emit('tidy', 'click');
  assert.match(status(), /2 groups · 4 tabs/);

  await openPreview();
  rows().forEach((r) => (r.children[0].checked = false));
  await commands().tidy();
  assert.equal(status(), 'No groups selected');

  await openPreview();
  $('panel').state = 'open';
  await commands().undo();
  assert.equal(status(), 'Cancelled preview');

  await openPreview();
  const { createFolder } = win.gZenFolders;
  win.gZenFolders.createFolder = () => { throw new Error('denied'); };
  await emit('tidy', 'click');
  assert.equal(status(), 'denied');
  win.gZenFolders.createFolder = () => { throw 'text'; };
  await emit('tidy', 'click');
  assert.equal(status(), 'text');
  win.gZenFolders.createFolder = createFolder;
  await emit('undo', 'click');
});

test('non-Error failures are stringified', async () => {
  setup();
  const { createFolder } = win.gZenFolders;
  win.gZenFolders.createFolder = () => { throw 'plain tidy'; };
  assert.equal((await commands().tidy()).error, 'plain tidy');
  win.gZenFolders.createFolder = createFolder;
});

test('tabs closed while the AI is thinking leave nothing to create', async () => {
  setup();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    win.gBrowser.tabs.forEach((t) => (t.isConnected = false));
    return realFetch(...args);
  };
  await commands().tidy();
  globalThis.fetch = realFetch;
  assert.equal(status(), 'No groups created');
});

test('undo reports restore variants and failures', async () => {
  setup({ 'learn-feedback': false });
  await commands().tidy();
  delete win.__zenAiTabsSnapshots;
  await commands().undo();
  assert.equal(status(), 'Restored layout from previous session');
  const { gBrowser } = win;
  delete win.gBrowser;
  assert.match((await commands().undo()).error, /unavailable/);
  win.gBrowser = gBrowser;
  for (const [thrown, expected] of [['oops', 'oops']]) {
    win.__zenAiTabsSnapshots = [{ get createdGroups() { throw thrown; } }];
    assert.equal((await commands().undo()).error, expected);
    assert.equal(status(), expected);
  }
  delete win.__zenAiTabsSnapshots;
});

test('duplicates are armed, then closed', async () => {
  setup();
  await commands().findDuplicates();
  assert.equal(status(), 'No duplicate ungrouped tabs found');
  for (const [mode, n, message] of [['folders', 2, 'Closed 1 duplicate tab'], ['groups', 3, 'Closed 2 duplicate tabs']]) {
    setup({ mode }, ...Array.from({ length: n }, (_, i) => tab(i + 1, { url: 'https://same.com' })));
    await emit('dups', 'click');
    assert.equal($('dups').textContent, `Close Dupes (${n - 1})`);
    await emit('dups', 'click');
    assert.equal(status(), message);
  }
  setup({}, tab(1, { url: 'https://same.com' }), tab(2, { url: 'https://same.com' }));
  await emit('dups', 'click');
  win.gBrowser.tabs.forEach((t) => (t.pinned = true));
  await emit('dups', 'click');
  assert.equal(status(), 'Closed 0 duplicate tabs');
});

test('cleanup reports what it did', async () => {
  for (const mode of ['folders', 'groups']) {
    setup({ mode });
    await emit('clean', 'click');
    assert.equal(status(), 'No empty or duplicate groups found');
  }
  setup();
  win.gZenFolders.createFolder([], { label: 'Empty' });
  await commands().cleanup();
  assert.equal(status(), 'Removed 1 empty · merged 0 duplicate');
  setup();
  win.gZenFolders.createFolder([tab(5)], { label: 'D' });
  win.gZenFolders.createFolder([tab(6)], { label: 'D' });
  await commands().cleanup();
  assert.equal(status(), 'Removed 0 empty · merged 1 duplicate');
  const { gBrowser } = win;
  delete win.gBrowser;
  await commands().cleanup();
  assert.match(status(), /unavailable/);
  win.gBrowser = { get tabContainer() { return null; } };
  const { activeWorkspaceElement } = win.gZenWorkspaces;
  win.gZenWorkspaces.workspaceElement = () => { throw 'raw cleanup'; };
  await commands().cleanup();
  assert.equal(status(), 'raw cleanup');
  win.gBrowser = gBrowser;
  win.gZenWorkspaces.workspaceElement = () => activeWorkspaceElement;
});

// Mock timers drive the delayed automation; settle() flushes the async work they start.
const tick = async (ctx, ms) => {
  ctx.mock.timers.tick(ms);
  await settle();
};

test('auto-tidy waits for the threshold and an idle panel', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const fire = async (prefs, before) => {
    setup(prefs);
    before?.();
    env.listeners.TabOpen({});
    env.listeners.TabOpen({ target: win.gBrowser.tabs?.[0] });
    await tick(ctx, 8000);
    return fetched.length;
  };
  assert.equal(await fire({}), 0);
  assert.equal(await fire({ 'auto-tidy-threshold': 'x' }), 0);
  assert.equal(await fire({ 'auto-tidy-threshold': '5' }), 0);
  assert.equal(await fire({ 'auto-tidy-threshold': '2' }, () => ($('panel').state = 'open')), 0);
  assert.equal(await fire({ 'auto-tidy-threshold': '2', 'preview-before-apply': true }), 1);
  assert.equal(await fire({ 'auto-tidy-threshold': '2', mode: 'groups' }), 1);
  const { gBrowser } = win;
  setup({ 'auto-tidy-threshold': '2' });
  env.listeners.TabOpen({});
  delete win.gBrowser;
  await tick(ctx, 8000);
  win.gBrowser = gBrowser;
});

test('new tabs are auto-sorted into existing folders', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const modified = (target) => env.listeners.TabAttrModified({ target });
  const fresh = (extra = {}) => Object.assign(tab(1, extra), { tagName: 'TAB' });
  async function sort({ prefs = {}, extra, open = true, folder = 'Home', before, after } = {}) {
    const t = fresh(extra);
    setup({ 'auto-sort-new': true, rules: 's1.com -> Home', ...prefs }, t);
    if (folder) win.gZenFolders.createFolder([tab(7, { label: `${folder} 7` })], { label: folder });
    if (open) env.listeners.TabOpen({ target: t });
    before?.(t);
    modified(t);
    modified(t);
    after?.(t);
    await tick(ctx, 2500);
    return t;
  }
  modified(undefined);
  modified({ tagName: 'div' });
  modified({});
  assert.equal((await sort({ prefs: { 'auto-sort-new': false } })).group, null);
  assert.equal((await sort({ open: false })).group, null);
  await sort({ extra: { pinned: true } });
  await sort({ before: () => ctx.mock.timers.tick(50000) });
  modified(Object.assign(fresh(), { isConnected: false }));
  modified(Object.assign(fresh(), { group: {} }));
  assert.equal((await sort()).group.label, 'Home');
  assert.equal((await sort({ prefs: { mode: 'groups' }, folder: null })).group, null);
  for (const after of [
    (t) => (t.pinned = true),
    (t) => (t.isConnected = false),
    (t) => (t.linkedBrowser.currentURI.spec = 'about:newtab'),
    (t) => (t.label = 'Loading…'),
    (t) => win.gBrowser.tabs.splice(win.gBrowser.tabs.indexOf(t), 1),
  ]) {
    assert.equal((await sort({ after })).group, null);
  }
  assert.equal((await sort({ folder: null })).group, null);
  // No rule matches and the local engine is unavailable, so the error is swallowed.
  for (const prefs of [{ rules: '' }, { rules: '', 'local-profile': 'bogus' }, { rules: '', 'local-extra-models': false }]) {
    assert.equal((await sort({ prefs })).group, null);
  }
  resetChromeLocalEngine(); // drop the engine cached by the grouping test above
  win.ChromeUtils = {
    importESModule: () => ({ createEngine: async () => ({ run: async (req) => ({ embedding: /Other/.test(req.args[0][0]) ? [0, 1] : [1, 0] }) }) }),
  };
  assert.equal((await sort({ prefs: { rules: '', 'local-profile': 'fast' } })).group.label, 'Home');
  assert.equal((await sort({ prefs: { rules: '', 'local-profile': 'fast' }, folder: 'Other' })).group, null);
  // The tab is pinned while the sort is still waiting for the window lock.
  let release;
  const held = withZenLock(win, () => new Promise((resolve) => (release = resolve)));
  const waiting = await sort();
  waiting.pinned = true;
  release();
  await held;
  await settle();
  assert.equal(waiting.group, null);
  delete win.ChromeUtils;
});

test('manual regrouping is learned', () => {
  const t = Object.assign(tab(1), { tagName: 'tab' });
  const peer = tab(2);
  const other = tab(3);
  setup({}, t);
  const a = { tabs: [t, peer, { isConnected: false }, null] };
  const b = { tabs: [t, other] };
  for (const target of [undefined, { tagName: 'div' }, {}]) {
    env.listeners.TabGrouped({ target });
    env.listeners.TabUngrouped({ target });
  }
  env.listeners.TabGrouped({ target: t });
  env.listeners.TabUngrouped({ target: t });
  t.group = a;
  env.listeners.TabGrouped({ target: t });
  assert.match(env.pref('feedback'), /mustLink":\["/);
  env.listeners.TabGrouped({ target: t });
  t.group = b;
  env.listeners.TabUngrouped({ target: t });
  t.group = a;
  env.listeners.TabGrouped({ target: t });
  t.group = b;
  env.listeners.TabGrouped({ target: t });
  assert.match(env.pref('feedback'), /cannotLink":\["/);
  t.group = {};
  env.listeners.TabGrouped({ target: t });
  env.setPref('feedback', '');
  t.group = {};
  env.listeners.TabGrouped({ target: t });
  assert.equal(env.pref('feedback'), '');
  env.setPref('learn-feedback', false);
  t.group = a;
  env.listeners.TabGrouped({ target: t });
});

test('broken prefs never crash the panel', async () => {
  setup();
  const { prefs } = env.services;
  const saved = { ...prefs };
  const fail = () => { throw new Error('pref'); };
  Object.assign(prefs, { getStringPref: fail, setStringPref: fail, getBoolPref: fail, setBoolPref: fail });
  env.observers[0].observe();
  await emit('preview', 'change', true);
  await emit('auto-tidy', 'change', '10');
  Object.assign(prefs, saved);
  env.setPref('feedback', '{bad');
  await commands().tidy();
  await commands().undo();
});

test('teardown removes everything', () => {
  env.services.prefs.removeObserver = () => { throw new Error('gone'); };
  env.unload[0]();
  assert.equal($('button'), null);
  assert.equal($('panel'), null);
  assert.equal(window.zenAiTabsCommands, undefined);
  assert.deepEqual(Object.keys(env.listeners), []);
});
