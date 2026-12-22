import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser } from './helpers/browserMock.mjs';

const browser = createBrowser();
globalThis.browser = browser;
await import('../src/background.js');
const send = (type, extra = {}) => browser.listeners.message({ type, windowId: 1, ...extra });

const t = (id, extra = {}) => ({ id, windowId: 1, index: id, groupId: -1, url: `https://s${id}.com`, title: `T${id}`, ...extra });
function reset({ tabs = [t(1), t(2)], groups = [], settings = { keys: { gemini: 'k' } } } = {}) {
  browser.tabList = tabs;
  browser.groupList = groups;
  browser.discarded.length = 0;
  for (const key of Object.keys(browser.storageData)) delete browser.storageData[key];
  if (settings) browser.storageData.settings = settings;
}

let reply = [];
let requests = [];
globalThis.fetch = async (url, init) => {
  requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ groups: reply }) }] } }] }),
  };
};
const group = (tabIds, name = 'G') => ({ name, color: 'red', tabIds });

test('tidy groups tabs and reports timings', async () => {
  reset({ tabs: [t(1), t(2), t(3, { title: '', url: 'https://x.com' })] });
  reply = [group([1, 2, 99])];
  const r = await send('tidy');
  assert.equal(r.groups, 1);
  assert.equal(r.tabs, 2);
  assert.equal(r.dropped, 1);
});

test('untitled and ungrouped-by-omission tabs are handled', async (ctx) => {
  reset({ tabs: [t(1, { title: '' }), t(2)] });
  reply = [group([1, 2])];
  assert.equal((await send('plan')).tabs[0].title, '');
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  reset({ tabs: [t(1, { groupId: undefined }), t(2)], settings: { keys: { gemini: 'k' }, autoTidyThreshold: 2 } });
  requests = [];
  browser.listeners.created({ windowId: 1, url: 'https://a.com' });
  ctx.mock.timers.tick(1500);
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.equal(requests.length, 1);
});

test('tidy with nothing to do', async () => {
  reset({ tabs: [t(1)] });
  assert.equal((await send('tidy')).msg, 'Nothing to group');
  reset({ tabs: [] });
  assert.equal((await send('tidy')).msg, 'Nothing to group');
  reset();
  reply = [];
  assert.equal((await send('tidy')).msg, 'No matching groups found');
});

test('credential and settings errors surface as messages', async () => {
  const claude = (oauth) => ({ provider: 'claude', claudeAuth: 'oauth', oauth });
  for (const [settings, pattern] of [
    [null, /No API key set for gemini/],
    [claude(undefined), /No Claude OAuth token/],
    [claude({ accessToken: 'a', expiresAt: 1 }), /expired/],
    [{ rules: 'nomatch.com -> X' }, /No API key/],
  ]) {
    reset({ settings });
    for (const type of ['tidy', 'plan']) assert.match((await send(type)).error, pattern);
  }
});

test('providers receive the right model and endpoint', async () => {
  reply = [];
  reset({ settings: { provider: 'claude', claudeAuth: 'oauth', oauth: { accessToken: 'a' } } });
  requests = [];
  await send('tidy');
  assert.match(requests[0].body.model, /haiku-4-5/);
  reset({ settings: { provider: 'claude', claudeAuth: 'oauth', oauth: { accessToken: 'a' }, models: { claude: 'claude-haiku-x' } } });
  requests = [];
  await send('tidy');
  assert.equal(requests[0].body.model, 'claude-haiku-x');
  reset({ settings: { provider: 'claude', keys: { claude: 'k' } } });
  requests = [];
  await send('tidy');
  assert.equal(requests[0].headers['x-api-key'], 'k');
  reset({ settings: { provider: 'custom' } });
  requests = [];
  await send('tidy');
  assert.match(requests[0].url, /localhost:11434/);
  reset({ settings: { provider: 'custom', customEndpoint: 'http://h/v1', models: { custom: 'm' } } });
  requests = [];
  await send('tidy');
  assert.equal(requests[0].url, 'http://h/v1/chat/completions');
});

test('rules alone can group without a key', async () => {
  reset({ tabs: [t(1)], settings: { rules: 's1.com -> Solo' } });
  assert.equal((await send('tidy')).groups, 1);
  reset({ tabs: [t(1), t(2), t(3)], settings: { rules: 's1.com -> Solo' } });
  const r = await send('plan');
  assert.equal(r.groups.length, 1);
  assert.equal(r.cfg, undefined);
});

test('a single leftover tab is sent when there is a group to join', async () => {
  reset({ tabs: [t(1), t(2, { groupId: 5 })], groups: [{ id: 5, windowId: 1, title: 'Old', color: 'blue' }] });
  reply = [group([1], 'Old')];
  assert.equal((await send('tidy')).tabs, 1);
  reset({ tabs: [t(1), t(2)], settings: { keys: { gemini: 'k' }, rules: 's1.com -> Solo' } });
  reply = [];
  assert.equal((await send('tidy')).groups, 1);
});

test('plan then apply, duplicates, undo and snapshots', async () => {
  reset({ settings: { hibernateCollapsed: true, collapseNew: true } });
  assert.equal((await send('apply', { groups: [] })).msg, 'No matching groups found');
  assert.equal((await send('apply')).groups, 0);
  assert.equal((await send('apply', { groups: [group([1, 2])] })).hibernated, 2);
  assert.equal((await send('snapshots')).length, 1);
  assert.equal((await send('undo')).restored, true);

  reset({ tabs: [t(1, { active: true, url: 'https://d.com' }), t(2, { url: 'https://d.com' })] });
  assert.deepEqual((await send('dups')).closeIds, [2]);
  assert.equal((await send('closeDups')).closed, 1);
  assert.equal((await send('closeDups', { tabIds: [2] })).closed, 1);
  browser.tabList[0].active = false;
  assert.equal((await send('dups')).ok, true);
  assert.equal(await send('unknown'), undefined);
  assert.equal(browser.listeners.message(undefined), undefined);
});

test('handler failures are returned, with or without a message', async () => {
  reset();
  const { query } = browser.tabs;
  const { get } = browser.storage.local;
  for (const err of [new Error('boom'), 'boom']) {
    browser.tabs.query = async () => { throw err; };
    browser.storage.local.get = async () => { throw err; };
    for (const type of ['tidy', 'plan', 'apply', 'dups', 'closeDups', 'undo']) {
      assert.match((await send(type, type === 'apply' ? { groups: [group([1])] } : {})).error, /boom/, type);
    }
  }
  browser.tabs.query = query;
  browser.storage.local.get = get;
});

test('auto-tidy is debounced and honours the threshold', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const fire = async () => {
    ctx.mock.timers.tick(1500);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  };
  const { created, updated } = browser.listeners;
  const tab = { windowId: 1, url: 'https://a.com' };
  for (const ignored of [undefined, { ...tab, pinned: true }, { ...tab, incognito: true }, { ...tab, url: '' }, { ...tab, url: 'about:blank' }]) {
    created(ignored);
  }
  updated(1, { status: 'loading' }, tab);
  updated(1, { status: 'complete' }, undefined);
  updated(1, { status: 'complete' }, { ...tab, pinned: true });
  updated(1, { status: 'complete' }, { ...tab, incognito: true });
  created({ url: 'https://a.com' });
  created({ ...tab, windowId: -1 });

  reply = [group([1, 2])];
  const run = async (settings) => {
    reset({ settings });
    requests = [];
    created(tab);
    updated(1, { status: 'complete' }, tab);
    await fire();
    return requests.length;
  };
  assert.equal(await run({ keys: { gemini: 'k' } }), 0);
  assert.equal(await run({ keys: { gemini: 'k' }, autoTidyThreshold: 5 }), 0);
  assert.equal(await run({ keys: { gemini: 'k' }, autoTidyThreshold: 2 }), 1);
  assert.equal(await run({ provider: 'claude', claudeAuth: 'oauth', autoTidyThreshold: 2 }), 0);
});

