import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDocument, settle } from './helpers/dom.mjs';

// Build the element set from the real popup.html so ids cannot drift.
const html = readFileSync(new URL('../src/ui/popup.html', import.meta.url), 'utf8');
globalThis.document = createDocument([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const $ = (id) => document.getElementById(id);
for (const id of ['oauthToggle', 'previewToggle', 'collapseToggle', 'hibernateToggle']) $(id).type = 'checkbox';

let store = {};
let replies = {};
const sent = [];
const permissionRequests = [];
globalThis.browser = {
  storage: {
    local: {
      get: async () => (store.settings ? { settings: structuredClone(store.settings) } : {}),
      set: async (v) => Object.assign(store, structuredClone(v)),
    },
  },
  permissions: { request: async (p) => (permissionRequests.push(p), true) },
  windows: { getCurrent: async () => ({ id: 1 }) },
  runtime: {
    sendMessage: async (msg) => {
      sent.push(msg);
      const r = replies[msg.type];
      if (r instanceof Error || typeof r === 'string') throw r;
      return r;
    },
  },
};

await import('../src/ui/popup.js');
await settle();

const change = async (id, value) => {
  if (typeof value === 'boolean') $(id).checked = value;
  else if (value !== undefined) $(id).value = value;
  await $(id).emit('change');
  await settle();
};
const click = async (id) => {
  await $(id).emit('click');
  await settle();
};
const typeKey = async (value) => {
  $('key').value = value;
  await $('key').emit('input');
  await change('key');
};
const status = () => $('status').textContent;
async function load(settings, provider = settings.provider || 'gemini') {
  store = { settings };
  await change('oauthToggle', settings.claudeAuth === 'oauth');
  store = { settings: structuredClone(settings) };
  $('provider').value = provider;
}

test('initial load shows gemini defaults', () => {
  assert.equal($('provider').value, 'gemini');
  assert.equal($('endpointField').hidden, true);
});

test('fields reflect stored settings', async () => {
  const refresh = async (settings) => {
    store = { settings };
    await $('oauthToggle').emit('change', { target: { checked: settings.claudeAuth === 'oauth' } });
    await settle();
  };
  await refresh({ provider: 'custom', claudeAuth: 'apikey', autoTidyThreshold: 5, rules: 'r', customPrompt: 'p', keys: { custom: 'ck' }, models: { custom: 'm' } });
  assert.equal($('endpointField').hidden, false);
  assert.match($('key').placeholder, /Optional/);
  assert.equal($('autoTidyThreshold').value, '5');
  await refresh({ provider: 'claude', claudeAuth: 'oauth', oauth: { expiresAt: 4e12 } });
  assert.match($('oauthInfo').textContent, /expires/);
  await refresh({ provider: 'claude', claudeAuth: 'oauth' });
  assert.match($('oauthInfo').textContent, /no expiry/);
  await refresh({ provider: 'mystery', claudeAuth: 'apikey' });
  assert.equal($('model').placeholder, '');
  await refresh({ claudeAuth: 'oauth' });
  assert.equal(store.settings.claudeAuth, 'oauth');
  await change('oauthToggle', false);
  assert.equal(store.settings.claudeAuth, 'apikey');
  store = {};
  await change('oauthToggle', false);
});

test('inputs are persisted only when they change', async () => {
  await load({});
  $('model').value = 'm1';
  $('rules').value = 'a -> b';
  $('customPrompt').value = 'cp';
  $('autoTidyThreshold').value = '7';
  $('previewToggle').checked = true;
  $('collapseToggle').checked = true;
  $('hibernateToggle').checked = true;
  await change('model');
  assert.deepEqual(store.settings.models, { gemini: 'm1' });
  assert.equal(store.settings.autoTidyThreshold, 7);
  const before = JSON.stringify(store.settings);
  for (const id of ['model', 'previewToggle', 'collapseToggle', 'hibernateToggle', 'rules', 'customPrompt', 'autoTidyThreshold']) {
    await change(id);
  }
  assert.equal(JSON.stringify(store.settings), before);
  await change('model', '');
  assert.deepEqual(store.settings.models, {});
  $('autoTidyThreshold').value = 'abc';
  await change('autoTidyThreshold');
  assert.equal(store.settings.autoTidyThreshold, 0);
  await change('rules', '');
  await change('customPrompt', '');
  await change('previewToggle', false);
  await change('collapseToggle', false);
  await change('hibernateToggle', false);
});

test('keys and oauth tokens are saved and cleared', async () => {
  await load({});
  await typeKey('gk');
  assert.equal(store.settings.keys.gemini, 'gk');
  await load({ keys: { gemini: 'gk' } });
  await typeKey('');
  assert.deepEqual(store.settings.keys, {});

  await load({ provider: 'claude' });
  await typeKey('plain-key');
  assert.equal(store.settings.claudeAuth, 'apikey');
  await load({ provider: 'claude', keys: { claude: 'x' } });
  await typeKey('sk-ant-oat01-abc');
  assert.equal(store.settings.oauth.accessToken, 'sk-ant-oat01-abc');
  assert.match(status(), /OAuth token saved/);
  await load({ provider: 'claude' });
  await typeKey(JSON.stringify({ claudeAiOauth: { accessToken: ' tok ', expiresAt: 5 } }));
  assert.deepEqual(store.settings.oauth, { accessToken: 'tok', expiresAt: 5 });
  await load({ provider: 'claude' });
  await typeKey(JSON.stringify({ oauth: { accessToken: 't2' } }));
  assert.equal(store.settings.oauth.expiresAt, null);
  await load({ provider: 'claude', claudeAuth: 'oauth' });
  $('oauthToggle').checked = true;
  await typeKey('{}');
  assert.equal(store.settings.oauth.accessToken, '{}');
  await load({ provider: 'claude', claudeAuth: 'oauth' });
  await typeKey('');
  assert.deepEqual(store.settings.oauth, {});
});

test('clearing a key works with no stored keys, and a failed save does not block later ones', async () => {
  await load({});
  await typeKey('');
  assert.deepEqual(store.settings.keys, {});
  const { set } = browser.storage.local;
  browser.storage.local.set = async () => { throw new Error('quota'); };
  $('rules').value = 'x -> y';
  await assert.rejects($('rules').emit('change'), /quota/);
  browser.storage.local.set = set;
  await change('rules');
  assert.equal(store.settings.rules, 'x -> y');
  await change('rules', '');
});

test('provider switch and custom endpoint permissions', async () => {
  await load({ provider: 'custom' });
  await change('provider', 'openai');
  assert.equal(store.settings.provider, 'openai');
  await load({ provider: 'custom', customEndpoint: 'https://old' });
  await change('endpoint', 'https://llm.example/v1');
  assert.deepEqual(permissionRequests.at(-1), { origins: ['https://llm.example/*'] });
  const n = permissionRequests.length;
  for (const url of ['', 'http://x', 'https://localhost', 'https://127.0.0.1', 'not a url']) await change('endpoint', url);
  assert.equal(permissionRequests.length, n);
});

test('tidy reports every outcome', async () => {
  const run = async (reply) => {
    await load({});
    $('previewToggle').checked = false;
    replies.tidy = reply;
    await click('tidy');
    return status();
  };
  const timings = { sanitizeMs: 1, apiMs: 2, applyMs: 3 };
  assert.match(await run({ ok: true, groups: 1, tabs: 2, timings }), /^Created 1 group · 2 tabs\n/);
  assert.match(await run({ ok: true, groups: 2, tabs: 4, hibernated: 1, dropped: 2, timings }), /groups.*hibernated.*dropped/);
  assert.equal(await run({ ok: true, groups: 0, msg: 'M' }), 'M');
  assert.equal(await run({ ok: true, groups: 0 }), 'No groups created');
  assert.equal(await run({ ok: false, error: 'E' }), 'E');
  assert.equal(await run(undefined), 'Failed');
  assert.equal(await run(new Error('thrown')), 'thrown');
  assert.equal(await run('text'), 'text');
});

test('tidy stops when the endpoint permission is denied', async () => {
  const { request } = browser.permissions;
  await load({ provider: 'custom', customEndpoint: 'https://llm.example' });
  $('endpoint').value = 'https://llm.example';
  browser.permissions.request = async () => false;
  await click('tidy');
  assert.match(status(), /Permission denied/);
  browser.permissions.request = async () => { throw new Error('gesture'); };
  replies.tidy = { ok: true, groups: 0 };
  await click('tidy');
  assert.equal(status(), 'No groups created');
  browser.permissions.request = request;
  $('endpoint').value = '';
  await load({ provider: 'custom' });
  await click('tidy');
});

const groups = [
  { name: 'A', color: 'red', tabIds: [1, 2, 3], fromRule: true },
  { name: 'B', color: 'nope', tabIds: [4] },
];
async function preview(plan) {
  await load({});
  $('previewToggle').checked = true;
  replies.plan = plan;
  await click('tidy');
}
const fullPlan = { ok: true, windowId: 1, groups, tabs: [{ id: 1, title: 'one' }, { id: 2, url: 'u2' }, { id: 3 }] };

test('preview renders, renames and applies the selection', async () => {
  await click('applyPreview');
  await preview({ ok: false });
  assert.equal(status(), 'Failed');
  await preview({ ok: false, error: 'E' });
  await preview({ ok: true, groups: [] });
  assert.equal(status(), 'No matching groups found');
  await preview({ ok: true, groups: [], msg: 'M' });
  await preview({ ...fullPlan, groups: [groups[1]], tabs: undefined });
  assert.match(status(), /1 group —/);
  await preview(fullPlan);
  assert.match(status(), /2 groups/);
  const names = $('previewList').querySelectorAll('.preview-name');
  assert.equal(names[0].title, 'one\nu2\n3');
  names[0].value = '  ';
  names[1].value = 'Renamed';
  replies.apply = { ok: true, groups: 2, tabs: 4, hibernated: 3 };
  await click('applyPreview');
  assert.deepEqual(sent.at(-1).groups.map((g) => g.name), ['A', 'Renamed']);
  assert.match(status(), /2 groups · 4 tabs · 3 hibernated/);
});

test('apply handles deselection and failures', async () => {
  await preview(fullPlan);
  $('previewList').querySelectorAll('.preview-row').forEach((row) => (row.querySelector('input').checked = false));
  await click('applyPreview');
  assert.equal(status(), 'No groups selected');
  for (const [reply, expected] of [
    [{ ok: true, groups: 1, tabs: 1 }, 'Applied 1 group · 1 tabs'],
    [{ ok: false, error: 'E' }, 'E'],
    [{ ok: false }, 'Apply failed'],
    [new Error('thrown'), 'thrown'],
    ['text', 'text'],
  ]) {
    await preview(fullPlan);
    replies.apply = reply;
    await click('applyPreview');
    assert.equal(status(), expected);
  }
  await preview(fullPlan);
  await click('cancelPreview');
  assert.equal($('previewCard').hidden, true);
});

test('duplicates are found, closed and dismissed', async () => {
  await click('closeDups');
  const find = async (reply) => {
    replies.dups = reply;
    await click('findDups');
  };
  for (const [reply, expected] of [
    [{ ok: false }, 'Duplicate check failed'],
    [{ ok: false, error: 'E' }, 'E'],
    [{ ok: true, closeIds: [] }, 'No duplicate tabs found'],
    [new Error('thrown'), 'thrown'],
    ['text', 'text'],
  ]) {
    await find(reply);
    assert.equal(status(), expected);
  }
  await find({ ok: true, closeIds: [1], duplicates: [{}] });
  assert.equal($('dupsSummary').textContent, 'Found 1 duplicate tab across 1 URL.');
  await click('dismissDups');
  assert.equal($('dupsCard').hidden, true);
  for (const [reply, expected] of [
    [{ ok: true, closed: 1 }, 'Closed 1 duplicate tab'],
    [{ ok: true, closed: 2 }, 'Closed 2 duplicate tabs'],
    [{ ok: false }, 'Close duplicates failed'],
    [{ ok: false, error: 'E' }, 'E'],
    [new Error('thrown'), 'thrown'],
    ['text', 'text'],
  ]) {
    await find({ ok: true, closeIds: [1, 2], duplicates: [{}, {}] });
    replies.closeDups = reply;
    await click('closeDups');
    assert.equal(status(), expected);
  }
});

test('undo reports every outcome', async () => {
  for (const [reply, expected] of [
    [{ ok: true, restored: true }, 'Restored previous layout'],
    [{ ok: true, restored: false, reason: 'no snapshots' }, 'no snapshots'],
    [{ ok: true, restored: false }, 'Nothing to undo'],
    [{ ok: false }, 'Undo failed'],
    [{ ok: false, error: 'E' }, 'E'],
    [new Error('thrown'), 'thrown'],
    ['text', 'text'],
  ]) {
    replies.undo = reply;
    await click('undo');
    assert.equal(status(), expected);
  }
});
