import test from 'node:test';
import assert from 'node:assert/strict';
import * as z from '../zen/zenTabManager.mjs';
import { makeTab, createZenWindowMock } from './helpers/zenMock.mjs';

const el = (attrs = {}, props = {}) => ({
  tagName: 'tab-group',
  isConnected: true,
  tabs: [],
  hasAttribute: (k) => k in attrs,
  getAttribute: (k) => attrs[k] ?? null,
  ...props,
});
const tabsOf = (win, ...tabs) => {
  win.gBrowser.tabs.push(...tabs);
  return tabs;
};
const apply = (win, groups, tabs, opts) =>
  z.applyZenGroupDiff(win, { groups }, new Map(tabs.map((t, i) => [i + 1, t])), opts);

test('locks, url, title and workspace helpers tolerate missing objects', async () => {
  assert.equal(await z.withZenLock(null, () => 1), 1);
  await assert.rejects(z.withZenLock({}, () => Promise.reject(new Error('x'))));
  const browser = { currentURI: { spec: 'u' } };
  assert.equal(z.getTabUrl(null, { _linkedBrowser: browser }), 'u');
  assert.equal(z.getTabUrl({ gBrowser: { getBrowserForTab: () => browser } }, {}), 'u');
  assert.equal(z.getTabUrl(null, null), '');
  assert.equal(z.getTabTitle(null), '');
  assert.equal(z.getTabTitle({ getAttribute: () => ' A ' }), 'A');
  assert.equal(z.getTabTitle({ getAttribute: () => '  ', label: ' B ' }), 'B');
  assert.equal(z.getTabTitle({ label: ' ', querySelector: () => ({ textContent: ' C ' }) }), 'C');
  assert.equal(z.getTabTitle({ querySelector: () => null }), '');
  assert.equal(z.getTabTitle({}), '');
  assert.equal(z.getActiveWorkspaceId(null), null);
  assert.equal(z.getWorkspaceElement(null, 'a'), null);
  const ws = { gZenWorkspaces: { workspaceElement: () => null, activeWorkspaceElement: 'act' } };
  assert.equal(z.getWorkspaceElement(ws, 'a'), 'act');
  ws.gZenWorkspaces.activeWorkspaceElement = undefined;
  assert.equal(z.getWorkspaceElement(ws, 'a'), null);
  assert.equal(z.getWorkspaceElement(ws), null);
});

test('existing folders are filtered and sampled', () => {
  const many = Array.from({ length: 8 }, (_, i) => makeTab(i, { url: i ? 'https://a.com' : '' }));
  const good = el({ label: 'ByAttr' }, { tagName: 'zen-folder', tabs: [null, { isConnected: false }, makeTab(9, { attrs: [['zen-empty-tab', '']] }), ...many] });
  const nodes = [
    null,
    el({}, { isConnected: false }),
    el({}, { tagName: 'zen-workspace-collapsible-pins' }),
    el({ 'zen-workspace-id': 'other' }),
    good,
    good,
    el({}, { tagName: undefined, tabs: undefined }),
    { label: ' Bare ' },
  ];
  const win = { gBrowser: {}, gZenWorkspaces: { activeWorkspace: 'ws-1' }, document: { querySelectorAll: () => nodes } };
  const found = z.captureZenState(win).existingGroups;
  assert.deepEqual(found.map((g) => g.name), ['ByAttr', 'Bare']);
  assert.equal(found[0].sampleTitles.length, 6);
  assert.deepEqual(z.captureZenState({ gBrowser: {} }).existingGroups, []);
});

test('existing tab groups are filtered by workspace', () => {
  const wsTab = makeTab(1);
  const nodes = [
    null,
    el({}, { isConnected: false }),
    el({}, { isZenFolder: true }),
    el({}, { tagName: 'zen-folder' }),
    el({ 'split-view-group': '' }),
    el({ 'zen-workspace-id': 'other', label: 'No' }),
    el({ label: 'Loose' }),
    el({ label: 'WithTab' }, { tabs: [wsTab] }),
    el({ 'zen-workspace-id': 'ws-1' }),
    { label: 'Bare' },
  ];
  nodes.push(nodes[7]);
  const win = { gBrowser: { tabs: [] }, gZenWorkspaces: { activeWorkspace: 'ws-1' }, document: { querySelectorAll: () => nodes } };
  assert.deepEqual(z.captureZenState(win, { mode: 'groups' }).existingGroups.map((g) => g.name), ['WithTab']);
  delete win.gZenWorkspaces;
  assert.deepEqual(z.captureZenState(win, { mode: 'groups' }).existingGroups.map((g) => g.name), ['No', 'Loose', 'WithTab', 'Bare']);
  assert.deepEqual(z.captureZenState({ gBrowser: {} }, { mode: 'groups' }).existingGroups, []);
  win.gZenWorkspaces = { activeWorkspace: 'ws-1', activeWorkspaceElement: { tabsContainer: { querySelectorAll: () => [el({ label: 'InContainer' })] } } };
  assert.deepEqual(z.captureZenState(win, { mode: 'groups' }).existingGroups.map((g) => g.name), ['InContainer']);
});

test('captureZenState requires gBrowser and records the active tab', () => {
  assert.throws(() => z.captureZenState(null), /unavailable/);
  const win = createZenWindowMock();
  const [a] = tabsOf(win, makeTab(1), null, { isConnected: false }, makeTab(3, { hidden: true }), makeTab(4, { url: 'about:config' }));
  win.gBrowser.selectedTab = a;
  const state = z.captureZenState(win);
  assert.equal(state.activeId, 1);
  assert.equal(state.tabs.length, 1);
});

test('collectOtherWorkspaces filters workspaces and tabs', () => {
  assert.deepEqual(z.collectOtherWorkspaces(null), []);
  const list = [{ uuid: 'a', name: 'A' }, null, { uuid: 'x' }, { uuid: 'b', name: 'B' }];
  const tabs = [null, { isConnected: false }, makeTab(0, { workspace: 'b', attrs: [['zen-empty-tab', '']] }), makeTab(1, { workspace: 'a' }), makeTab(2, { workspace: 'b', url: '' })];
  for (let i = 3; i < 10; i++) tabs.push(makeTab(i, { workspace: 'b' }));
  const win = { gZenWorkspaces: { getWorkspaces: () => list }, gBrowser: { tabs } };
  assert.equal(z.collectOtherWorkspaces(win, 'a')[0].sampleTitles.length, 5);
  delete win.gBrowser;
  assert.deepEqual(z.collectOtherWorkspaces(win, 'a')[0].sampleTitles, []);
  win.gZenWorkspaces.getWorkspaces = () => [list[0]];
  assert.deepEqual(z.collectOtherWorkspaces(win, 'a'), []);
});

test('enrichZenState trims snippets and ignores unusable tabs', async () => {
  const page = (text, { url = 'https://a.com', actor } = {}) => ({
    isConnected: true,
    linkedBrowser: {
      currentURI: { spec: url },
      browsingContext: { currentWindowGlobal: { getActor: () => (actor !== undefined ? actor : { getText: async () => ({ text }) }) } },
    },
  });
  const tabs = [
    page(''),
    page('tiny'),
    page(`${'word '.repeat(100)}`),
    page('x'.repeat(400)),
    page('a long enough sentence here'),
    page('', { actor: null }),
    page('', { actor: { getText: () => Promise.reject(new Error('x')) } }),
    page('', { url: 'file:///a' }),
    { isConnected: false },
    { _linkedBrowser: page('underscore browser text').linkedBrowser },
    {},
    { linkedBrowser: {} },
  ];
  const state = {
    compressed: [...tabs.map((_, id) => ({ id, title: 'T' })), { id: 99 }],
    tabById: new Map(tabs.map((t, i) => [i, t])),
  };
  await z.enrichZenState({ gBrowser: { getBrowserForTab: () => undefined } }, state);
  const snippets = state.compressed.map((c) => c.snippet);
  assert.equal(snippets[0], undefined);
  assert.equal(snippets[1], undefined);
  assert.ok(snippets[2].length <= 220);
  assert.equal(snippets[3].length, 220);
  assert.equal(snippets[9], 'underscore browser text');

  assert.equal(await z.enrichZenState(null, null), null);
  const none = { compressed: [{ id: 1 }] };
  assert.equal(await z.enrichZenState(null, none), none);
  const unreachable = { compressed: [{ id: 1 }], tabById: new Map([[1, {}]]) };
  assert.equal(await z.enrichZenState(null, unreachable), unreachable);
  const slow = { compressed: [{ id: 1 }], tabById: new Map([[1, page('', { actor: { getText: () => new Promise(() => {}) } })]]) };
  await z.enrichZenState(null, slow, { timeoutMs: 1 });
});

test('window sync patch mirrors only eligible windows', () => {
  assert.equal(z.installWindowSyncPatch(null), false);
  assert.equal(z.installWindowSyncPatch({ gZenWindowSync: {} }), false);
  assert.equal(z.uninstallWindowSyncPatch(null), false);
  assert.equal(z.uninstallWindowSyncPatch({ gZenWindowSync: {} }), false);

  let originals = 0;
  const sync = { on_TabGroupCreate: () => originals++ };
  const win = { gZenWindowSync: sync };
  const other = { gZenWindowSync: sync };
  z.installWindowSyncPatch(win);
  z.installWindowSyncPatch(other);
  const source = { gBrowser: {} };
  const group = (extra = {}) => ({ tagName: 'tab-group', id: 'g', documentGlobal: source, tabs: [{ id: 't1' }], getAttribute: () => null, ...extra });
  const fire = (g) => sync.on_TabGroupCreate({ target: g });

  sync.on_TabGroupCreate();
  fire(group({ tabs: undefined }));
  fire(group({ tabs: [{ hasAttribute: () => true }] }));
  assert.equal(originals, 3);
  assert.equal(fire(group()), undefined);

  const added = [];
  const target = (extra = {}) => ({
    gZenWindowSync: sync,
    gBrowser: { addTabGroup: (tabs, opts) => (added.push({ tabs, opts }), { id: 'new', setAttribute() {} }) },
    ...extra,
  });
  const mirrored = { isConnected: true };
  sync.getItemFromWindow = (w, id) => (id === 't1' ? w.mirror : w.hasGroup);
  const windows = [
    null,
    source,
    target({ closed: true }),
    target({ _zenClosingWindow: true }),
    target({ gZenWindowSync: {} }),
    target({ gZenWorkspaces: { privateWindowOrDisabled: true } }),
    target({ document: { documentElement: { hasAttribute: () => true } } }),
    target({ hasGroup: {} }),
    target({ document: { getElementById: () => ({}) } }),
    target(),
    target({ mirror: { isConnected: false } }),
    target({ mirror: mirrored }),
    target({ mirror: mirrored, gBrowser: { addTabGroup: () => null } }),
  ];
  source.Services = { wm: { getEnumerator: () => windows } };
  fire(group({ label: undefined }));
  assert.equal(added.length, 1);
  assert.equal(added[0].opts.label, '');
  assert.equal(added[0].opts.insertBefore, mirrored);

  const flagged = target({ mirror: mirrored, gZenWorkspaces: { activeWorkspace: 'w', activeWorkspaceElement: { tabsContainer: { firstChild: 'first' } } } });
  delete source.Services;
  globalThis.Services = { wm: { getEnumerator: () => [flagged] } };
  fire(group({ id: 'new', label: 'L', collapsed: true, getAttribute: (k) => (k === 'label' ? 'x' : null) }));
  assert.equal(added[1].opts.insertBefore, 'first');
  delete globalThis.Services;
  win.Services = { wm: { getEnumerator: () => [flagged] } };
  z.installWindowSyncPatch(win);
  fire(group({ label: null, getAttribute: (k) => (k === 'label' ? 'attr' : 'ws') }));
  assert.equal(added.at(-1).opts.label, 'attr');

  assert.equal(z.uninstallWindowSyncPatch(win), true);
  assert.equal(sync.__zenAiTabsPatched, true);
  sync.__zenAiTabsOriginalOnTabGroupCreate = null;
  assert.equal(z.uninstallWindowSyncPatch(other), true);
  assert.equal(sync.__zenAiTabsPatched, undefined);
  sync.__zenAiTabsPatched = true;
  assert.equal(z.uninstallWindowSyncPatch(win), true);
});

test('applyZenGroupDiff validates its environment and plan', async () => {
  await assert.rejects(z.applyZenGroupDiff(null), /unavailable/);
  await assert.rejects(z.applyZenGroupDiff({ gBrowser: {} }, {}), /gZenFolders/);
  const empty = { snapshotTs: null, applied: [] };
  assert.deepEqual(await z.applyZenGroupDiff({ gBrowser: {} }, undefined, new Map(), { mode: 'groups' }), empty);
  const win = createZenWindowMock();
  const tabs = [
    makeTab(1),
    { isConnected: false },
    makeTab(3, { pinned: true }),
    makeTab(4, { group: {} }),
    makeTab(5, { attrs: [['zen-empty-tab', '']] }),
    makeTab(6, { attrs: [['zen-glance-tab', '']] }),
    makeTab(7, { attrs: [['zen-essential', '']] }),
  ];
  const groups = [{ name: '', tabIds: [1] }, { tabIds: [1] }, { name: 'x', tabIds: [1, 2, 3, 4, 5, 6, 7, 99] }, { name: 'y' }];
  assert.deepEqual(await apply(win, groups, tabs), empty);
  assert.deepEqual(await z.applyZenGroupDiff(win, { groups: [{ name: 'a', tabIds: [1], fromRule: true }] }), empty);
});

test('folders mode works without workspaces and with a minimal folder API', async () => {
  const tabs = [makeTab(1, { workspace: null }), makeTab(2, { workspace: null }), makeTab(3, { workspace: null })];
  const existing = { label: 'Old', tagName: 'zen-folder', collapsed: true, tabs: [] };
  const moved = [];
  const win = {
    gBrowser: { tabs: null, moveTabToExistingGroup: (t) => moved.push(t), discardBrowser: () => { throw new Error('no'); } },
    gZenFolders: { createFolder: () => ({ id: 'n' }) },
    document: { querySelectorAll: () => [existing] },
  };
  const res = await apply(win, [{ name: 'old', tabIds: [1] }, { name: 'New', tabIds: [2, 3] }], tabs, { hibernateCollapsed: true, collapseNew: true });
  assert.equal(res.applied.length, 2);
  assert.equal(moved.length, 1);
  assert.equal(z.listZenSnapshots(win)[0].tabs, 3);
  delete win.gBrowser.moveTabToExistingGroup;
  tabs.forEach((t) => (t.pinned = false));
  await apply(win, [{ name: 'Old', tabIds: [1] }], tabs);
});

test('unknown target workspaces fall back to the current one', async () => {
  for (const getWorkspaces of [() => null, () => [null, { name: 'nameless' }]]) {
    const win = createZenWindowMock();
    delete win.gZenWorkspaces.moveTabsToWorkspace;
    win.gZenWorkspaces.getWorkspaces = getWorkspaces;
    const tabs = tabsOf(win, makeTab(1), makeTab(2));
    const res = await apply(win, [{ name: 'N', workspace: 'Nowhere', tabIds: [1, 2] }], tabs);
    assert.equal(res.applied[0].workspaceId, 'ws-1');
  }
  const win = createZenWindowMock();
  delete win.gZenWorkspaces.moveTabsToWorkspace;
  const tabs = tabsOf(win, makeTab(1), makeTab(2, { workspace: null }));
  const res = await apply(win, [{ name: 'N', workspace: 'work', tabIds: [1, 2] }], tabs, { workspaceId: 'ws-1' });
  assert.equal(res.applied[0].workspaceId, 'ws-2');
});

test('groups mode reuses collapsed groups and survives restricted prefs', async () => {
  for (const variant of ['timer', 'timer-removed', 'sync']) {
    const win = createZenWindowMock();
    const tabs = tabsOf(win, makeTab(1), makeTab(2), makeTab(3));
    const old = win.gBrowser.addTabGroup([makeTab(9)], { label: 'Old', insertBefore: {} });
    old.collapsed = true;
    const timers = [];
    if (variant !== 'sync') win.setTimeout = (fn) => timers.push(fn);
    if (variant === 'sync') win.Services.prefs.getBoolPref = () => { throw new Error('locked'); };
    const res = await apply(win, [{ name: 'Old', tabIds: [1] }, { name: 'N', tabIds: [2, 3] }], tabs, { mode: 'groups', collapseNew: true, hibernateCollapsed: true });
    assert.equal(res.applied.length, 2);
    if (variant === 'timer-removed') old.isConnected = false;
    timers.forEach((fn) => fn());
    assert.equal(old.collapsed, variant !== 'timer-removed');
  }
});

test('groups mode copes with sparse Gecko objects', async () => {
  const tabs = [makeTab(1, { workspace: null }), makeTab(2, { workspace: null })];
  const existing = { label: 'Old', tabs: [] };
  let made = null;
  const win = {
    Services: { prefs: { getBoolPref: () => true } },
    gBrowser: { tabs, addTabGroup: () => made },
    document: { querySelectorAll: () => [existing] },
  };
  const groups = [{ name: 'N', tabIds: [1, 2] }];
  assert.equal((await apply(win, groups, tabs, { mode: 'groups' })).applied.length, 0);
  made = { id: 'x' };
  assert.equal((await apply(win, groups, tabs, { mode: 'groups' })).applied.length, 1);
  assert.equal((await apply(win, [{ name: 'Old', tabIds: [1] }], tabs, { mode: 'groups' })).applied.length, 1);
  delete win.Services;
  for (let i = 0; i < 12; i++) await apply(win, groups, tabs, { mode: 'groups' });
  assert.equal(z.listZenSnapshots(win).length, z.RING_SIZE);
});

test('a failed apply is rolled back and rethrown', async () => {
  const win = createZenWindowMock();
  const tabs = tabsOf(win, makeTab(1), makeTab(2));
  win.gZenFolders.createFolder = () => { throw new Error('nope'); };
  await assert.rejects(apply(win, [{ name: 'N', tabIds: [1, 2] }], tabs), /nope/);
  win.gBrowser.ungroupTab = () => { throw new Error('again'); };
  win.gZenFolders.createFolder = (list) => {
    list[0].group = {};
    throw new Error('original');
  };
  await assert.rejects(apply(win, [{ name: 'N', tabIds: [1, 2] }], tabs), /original/);
});

test('snapshot files are optional and failures are ignored', async () => {
  const run = async (io) => {
    const win = createZenWindowMock();
    const tabs = tabsOf(win, makeTab(1), makeTab(2));
    delete win.PathUtils;
    delete win.IOUtils;
    Object.assign(win, io);
    await apply(win, [{ name: 'N', tabIds: [1, 2] }], tabs);
    return win;
  };
  const PathUtils = { profileDir: '/p', join: (...p) => p.join('/') };
  assert.equal((await z.rollbackZenState(await run({}))).restored, true);
  await run({ PathUtils, IOUtils: { readJSON: async () => ({}), writeJSON: async () => { throw new Error('ro'); } } });
  let written;
  globalThis.PathUtils = PathUtils;
  globalThis.IOUtils = { readJSON: async () => [{ ts: -1 }, { ts: -2 }], writeJSON: async (_p, v) => (written = v) };
  const win = await run({});
  await z.rollbackZenState(win);
  assert.deepEqual(written.map((d) => d.ts), [-1]);
  delete globalThis.PathUtils;
  delete globalThis.IOUtils;
  await assert.rejects(z.rollbackZenState(null), /unavailable/);
  const fresh = await z.rollbackZenState({ gBrowser: {} });
  assert.equal(fresh.reason, 'no snapshots');
});

test('rollback handles closed tabs, every group removal API and reorder fallbacks', async () => {
  for (const variant of ['removeTabGroup', 'remove', 'after', 'throws', 'nomove']) {
    const win = createZenWindowMock();
    const tabs = tabsOf(win, makeTab(1), makeTab(2), makeTab(3, { workspace: null }), makeTab(4), makeTab(5));
    await apply(win, [{ name: 'N', tabIds: [1, 2, 3, 4] }], tabs, { mode: 'groups', workspaceId: 'ws-1' });
    const grp = win._plainGroups[0];
    tabs[0].isConnected = false;
    tabs[2].setAttribute('zen-workspace-id', 'elsewhere');
    tabs[3].pinned = true;
    win.gBrowser.ungroupTab = () => {};
    grp.tabs = [];
    if (variant === 'remove') {
      delete win.gBrowser.removeTabGroup;
      grp.remove = () => (grp.isConnected = false);
    }
    if (variant === 'after' || variant === 'nomove') delete win.gBrowser.moveTabBefore;
    if (variant === 'nomove') delete win.gBrowser.moveTabAfter;
    if (variant === 'throws') win.gBrowser.moveTabBefore = () => { throw new Error('x'); };
    assert.equal((await z.rollbackZenState(win)).restored, true);
  }
});

test('rollback skips removed groups and tolerates a snapshot without tabs', async () => {
  const win = createZenWindowMock();
  const tabs = tabsOf(win, makeTab(1), makeTab(2));
  await apply(win, [{ name: 'N', tabIds: [1, 2] }], tabs);
  win._folders[0].isConnected = false;
  assert.equal((await z.rollbackZenState(win)).undoneGroups.length, 1);
  win.__zenAiTabsSnapshots = [{ ts: 1, moves: [], createdGroups: [null, { isConnected: true }] }];
  assert.equal((await z.rollbackZenState(win)).restored, true);
  win.__zenAiTabsSnapshots = [{ ts: 1, moves: [{ tab: makeTab(5, { workspace: null }) }], createdGroups: [], originalOrder: [] }];
  assert.equal((await z.rollbackZenState(win)).restored, true);
});

test('disk restore matches tabs by url and removes emptied groups', async () => {
  for (const variant of ['folder', 'removeTabGroup', 'remove']) {
    const win = createZenWindowMock();
    const tabs = tabsOf(win, makeTab(1, { url: 'https://a.com', pinned: true }), makeTab(2, { url: 'https://b.com', workspace: 'ws-2' }), null);
    tabs[0].group = { tabs: [] };
    let gone = 0;
    const emptied = el({ label: 'Gone', 'zen-workspace-id': 'ws-1' }, { id: 'e' });
    if (variant === 'folder') Object.assign(emptied, { tagName: 'zen-folder', isZenFolder: true, delete: async () => gone++ });
    if (variant === 'removeTabGroup') win.gBrowser.removeTabGroup = () => gone++;
    if (variant === 'remove') {
      delete win.gBrowser.removeTabGroup;
      emptied.remove = () => gone++;
    }
    const mode = variant === 'folder' ? undefined : 'groups';
    const tabless = el({ label: 'Gone', 'zen-workspace-id': 'ws-1' }, { tabs: undefined, remove: () => {} });
    const nodes = [emptied, el({ label: 'Keep', 'zen-workspace-id': 'ws-1' }), el({ label: 'Gone', 'zen-workspace-id': 'ws-1' }, { tabs: [tabs[1]], tagName: emptied.tagName })];
    if (variant === 'remove') nodes.push(tabless);
    win.gZenWorkspaces.workspaceElement = () => null;
    win.gZenWorkspaces.activeWorkspaceElement = null;
    win.document.querySelectorAll = () => nodes;
    await win.IOUtils.writeJSON('/tmp/zen-profile/zen-ai-tabs-snapshots.json', [
      {
        ts: 7,
        mode,
        workspaceId: 'ws-1',
        createdGroupNames: ['Gone'],
        moves: [
          { url: 'https://a.com', title: 'Tab 1', wasPinned: false },
          { url: 'https://b.com', title: '', wasPinned: true, origWorkspaceId: 'ws-2' },
          { url: 'https://missing.com' },
          { url: 'https://b.com', origWorkspaceId: 'ws-3' },
        ],
      },
    ]);
    const res = await z.rollbackZenState(win);
    assert.equal(res.fromDisk, true);
    assert.equal(gone, 1);
  }
  const win = createZenWindowMock();
  delete win.gBrowser.tabs;
  await win.IOUtils.writeJSON('/tmp/zen-profile/zen-ai-tabs-snapshots.json', [{ ts: 1 }]);
  assert.equal((await z.rollbackZenState(win)).fromDisk, true);
});

test('closeDuplicateZenTabs skips protected and failing tabs', () => {
  const tabs = [{ isConnected: false }, { pinned: true }, {}];
  const win = { gBrowser: { removeTab: () => { throw new Error('x'); } } };
  assert.equal(z.closeDuplicateZenTabs(win, new Map(tabs.map((t, i) => [i, t])), [0, 1, 2, 9]), 0);
  assert.equal(z.closeDuplicateZenTabs(win), 0);
});

test('cleanup removes and merges through every API', async () => {
  await assert.rejects(z.cleanupZenFolders(null), /unavailable/);
  assert.deepEqual(await z.cleanupZenFolders({ gBrowser: {} }), { removedEmpty: 0, merged: 0 });
  assert.deepEqual(await z.cleanupZenFolders({ gBrowser: {} }, { mode: 'groups' }), { removedEmpty: 0, merged: 0 });

  for (const variant of ['removeTabGroup', 'remove']) {
    const removed = [];
    const tab = () => makeTab(1);
    const node = (label, extra = {}) => {
      const n = el(label ? { label } : {}, extra);
      n.remove = () => removed.push(n);
      return n;
    };
    const nodes = [
      null,
      node('', { isConnected: false }),
      node('', { tagName: 'zen-workspace-collapsible-pins' }),
      node('', { isZenFolder: true }),
      el({ 'split-view-group': '' }),
      el({ 'zen-workspace-id': 'other' }),
      node('', { tabs: undefined }),
      node('', { tabs: [tab()] }),
      node('A', { tabs: [tab()] }),
      node('A', { tabs: [tab(), null, { isConnected: false }, makeTab(2, { attrs: [['zen-empty-tab', '']] })] }),
      node('A', { tabs: [tab()] }),
    ];
    nodes[10].tabs = [tab()];
    let moved = 0;
    const win = {
      document: { querySelectorAll: () => nodes },
      gBrowser: {
        moveTabToExistingGroup: () => moved++,
        ...(variant === 'removeTabGroup' ? { removeTabGroup: (n) => removed.push(n) } : {}),
      },
    };
    const res = await z.cleanupZenFolders(win, { mode: 'groups', workspaceId: 'ws-1' });
    assert.deepEqual(res, { removedEmpty: 1, merged: 2 });
    assert.equal(moved, 2);
    nodes[10].isConnected = true;
    const again = await z.cleanupZenFolders(win, { mode: 'groups', workspaceId: 'ws-1', mergeDuplicates: false });
    assert.equal(again.merged, 0);
  }
});

test('cleanup deletes duplicate folders and drops connected leftovers', async () => {
  const folder = (extra) => el({ label: 'F' }, { tagName: 'zen-folder', isZenFolder: true, tabs: [makeTab(1)], addTabs() {}, delete: async () => {}, ...extra });
  let dropped = 0;
  const leftover = folder({ remove: () => dropped++ });
  leftover.delete = async () => (leftover.tabs = []);
  const tabless = folder({ remove: () => dropped++ });
  tabless.delete = async () => (tabless.tabs = undefined);
  const sticky = folder({ tabs: [makeTab(3), null, { isConnected: false }, makeTab(4, { attrs: [['zen-empty-tab', '']] })] });
  const win = {
    document: { querySelectorAll: () => [folder(), leftover, tabless, folder({ tabs: [makeTab(2)] }), sticky] },
    gBrowser: { tabContainer: { _invalidateCachedTabs() {} } },
  };
  assert.equal((await z.cleanupZenFolders(win)).merged, 4);
  assert.equal(dropped, 2);
});
