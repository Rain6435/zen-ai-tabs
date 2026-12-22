import test from 'node:test';
import assert from 'node:assert/strict';
import {
  captureZenState,
  collectOtherWorkspaces,
  enrichZenState,
  applyZenGroupDiff,
  rollbackZenState,
  installWindowSyncPatch,
  uninstallWindowSyncPatch,
  closeDuplicateZenTabs,
  cleanupZenFolders,
} from '../zen/zenTabManager.mjs';

function makeTab(id, { url = 'https://example.com', label = `Tab ${id}`, workspace = 'ws-1', pinned = false, hidden = false, group = null, attrs = [] } = {}) {
  const attrMap = new Map(attrs);
  if (workspace) attrMap.set('zen-workspace-id', workspace);
  return {
    id,
    label,
    pinned,
    hidden,
    group,
    isConnected: true,
    linkedBrowser: { currentURI: { spec: url } },
    hasAttribute: (name) => attrMap.has(name),
    getAttribute: (name) => attrMap.get(name) ?? null,
    setAttribute: (name, val) => attrMap.set(name, String(val)),
  };
}

function createZenWindowMock() {
  const ws1TabsContainer = { firstChild: { id: 'anchor-ws1' } };
  const folders = [];
  const plainGroups = [];
  const allTabs = [];
  const flushed = [];
  const prefs = new Map([['browser.tabs.groups.enabled', false]]);
  let nextGroupSeq = 1;

  const discarded = [];
  const wsMoves = [];
  const diskFiles = new Map();
  const workspaces = [
    { uuid: 'ws-1', name: 'Personal' },
    { uuid: 'ws-2', name: 'Work' },
  ];

  const win = {
    closed: false,
    PathUtils: {
      profileDir: '/tmp/zen-profile',
      join: (...parts) => parts.join('/'),
    },
    IOUtils: {
      async readJSON(p) {
        if (!diskFiles.has(p)) throw new Error('ENOENT');
        return structuredClone(diskFiles.get(p));
      },
      async writeJSON(p, val) {
        diskFiles.set(p, structuredClone(val));
      },
    },
    document: {
      documentElement: { hasAttribute: () => false },
      getElementById: (id) => [...folders, ...plainGroups].find((g) => g.id === id) || null,
      querySelectorAll: (sel) => (sel === 'zen-folder' ? folders : plainGroups),
    },
    Services: {
      prefs: {
        getBoolPref: (k, d) => (prefs.has(k) ? prefs.get(k) : d),
        setBoolPref: (k, v) => prefs.set(k, v),
      },
      wm: {
        getEnumerator: () => [win],
      },
    },
    gZenWorkspaces: {
      activeWorkspace: 'ws-1',
      getWorkspaces: () => workspaces,
      moveTabsToWorkspace(tabs, targetWs) {
        for (const t of tabs) {
          t.setAttribute?.('zen-workspace-id', targetWs);
          wsMoves.push({ id: t.id, ws: targetWs });
        }
      },
      moveTabToWorkspace(t, targetWs) {
        t.setAttribute?.('zen-workspace-id', targetWs);
        wsMoves.push({ id: t.id, ws: targetWs });
      },
      activeWorkspaceElement: {
        tabsContainer: ws1TabsContainer,
        pinnedTabsContainer: {
          querySelectorAll: (sel) => (sel === 'zen-folder' ? folders : []),
        },
      },
      workspaceElement: (id) =>
        id === 'ws-1'
          ? win.gZenWorkspaces.activeWorkspaceElement
          : {
              tabsContainer: { firstChild: { id: `anchor-${id}` } },
              pinnedTabsContainer: {
                querySelectorAll: (sel) =>
                  sel === 'zen-folder' ? folders.filter((f) => f.getAttribute?.('zen-workspace-id') === id) : [],
              },
            },
      updateTabsContainersCalls: 0,
      updateTabsContainers() {
        this.updateTabsContainersCalls++;
      },
    },
    gBrowser: {
      tabs: allTabs,
      selectedTab: null,
      TabStateFlusher: {
        flush(browser) {
          flushed.push(browser);
        },
      },
      discardBrowser(tab) {
        discarded.push(tab.id);
        tab.setAttribute?.('pending', 'true');
      },
      removeTab(tab) {
        tab.isConnected = false;
        const idx = allTabs.indexOf(tab);
        if (idx !== -1) allTabs.splice(idx, 1);
      },
      pinTab(t) {
        t.pinned = true;
      },
      unpinTab(t) {
        t.pinned = false;
      },
      ungroupTab(t) {
        const g = t.group;
        if (g) g.tabs = g.tabs.filter((x) => x !== t);
        t.group = null;
      },
      moveTabBefore(tab, ref) {
        const from = allTabs.indexOf(tab);
        if (from !== -1) allTabs.splice(from, 1);
        const to = allTabs.indexOf(ref);
        if (to !== -1) allTabs.splice(to, 0, tab);
        else allTabs.push(tab);
      },
      moveTabAfter(tab, ref) {
        const from = allTabs.indexOf(tab);
        if (from !== -1) allTabs.splice(from, 1);
        const to = allTabs.indexOf(ref);
        if (to !== -1) allTabs.splice(to + 1, 0, tab);
        else allTabs.push(tab);
      },
      moveTabToExistingGroup(t, grp) {
        if (t.group) this.ungroupTab(t);
        t.group = grp;
        if (!grp.tabs.includes(t)) grp.tabs.push(t);
      },
      addTabGroup(tabs, opts = {}) {
        assert.ok(opts.insertBefore, 'insertBefore must be non-null in Zen');
        const grp = {
          tagName: 'tab-group',
          id: opts.id || `grp-${nextGroupSeq++}`,
          label: opts.label || '',
          color: opts.color || 'blue',
          collapsed: false,
          isZenFolder: false,
          isConnected: true,
          documentGlobal: win,
          tabs: [...tabs],
          attrs: new Map(),
          hasAttribute: (k) => grp.attrs.has(k) || (k === 'collapsed' && grp.collapsed),
          getAttribute: (k) => grp.attrs.get(k) ?? null,
          setAttribute: (k, v) => grp.attrs.set(k, String(v)),
        };
        for (const t of tabs) t.group = grp;
        plainGroups.push(grp);
        return grp;
      },
      removeTabGroup(grp) {
        grp.isConnected = false;
        const idx = plainGroups.indexOf(grp);
        if (idx !== -1) plainGroups.splice(idx, 1);
      },
    },
    gZenFolders: {
      createFolder(tabs, opts = {}) {
        const emptyTab = makeTab(9999, { url: 'about:blank', pinned: true, attrs: [['zen-empty-tab', '']] });
        const folder = {
          tagName: 'zen-folder',
          id: `folder-${nextGroupSeq++}`,
          label: opts.label,
          isZenFolder: true,
          collapsed: !!opts.collapsed,
          isConnected: true,
          tabs: [emptyTab],
          attrs: new Map([['zen-workspace-id', opts.workspaceId || 'ws-1']]),
          hasAttribute: (k) => folder.attrs.has(k),
          getAttribute: (k) => folder.attrs.get(k) ?? null,
          addTabs(newTabs) {
            for (const t of newTabs) {
              t.group = folder;
              folder.tabs.push(t);
            }
          },
          async delete() {
            folder.isConnected = false;
            const idx = folders.indexOf(folder);
            if (idx !== -1) folders.splice(idx, 1);
          },
        };
        for (const t of tabs) {
          win.gBrowser.pinTab(t);
          t.group = folder;
          folder.tabs.push(t);
        }
        folders.push(folder);
        return folder;
      },
    },
    gZenWindowSync: {
      originalCalls: 0,
      on_TabGroupCreate(ev) {
        this.originalCalls++;
        return ev;
      },
      getItemFromWindow: () => null,
    },
    _prefs: prefs,
    _folders: folders,
    _plainGroups: plainGroups,
    _flushed: flushed,
    _discarded: discarded,
    _wsMoves: wsMoves,
    _diskFiles: diskFiles,
  };
  return win;
}

test('captureZenState filters to active workspace and skips empty/glance/essential/pinned/split-view tabs', () => {
  const win = createZenWindowMock();
  const splitGroup = { id: 'sv-1', hasAttribute: (a) => a === 'split-view-group' };
  const t1 = makeTab(1, { url: 'https://github.com/a', label: 'A', workspace: 'ws-1' });
  const t2 = makeTab(2, { url: 'https://docs.python.org', label: 'B', workspace: 'ws-1' });
  const tOtherWs = makeTab(3, { url: 'https://other.com', workspace: 'ws-2' });
  const tPinned = makeTab(4, { url: 'https://pinned.com', pinned: true, workspace: 'ws-1' });
  const tEmpty = makeTab(5, { url: 'about:blank', attrs: [['zen-empty-tab', '']], workspace: 'ws-1' });
  const tGlance = makeTab(6, { url: 'https://glance.com', attrs: [['zen-glance-tab', 'true']], workspace: 'ws-1' });
  const tEssential = makeTab(7, { url: 'https://ess.com', attrs: [['zen-essential', '']], workspace: 'ws-1' });
  const tSplit = makeTab(8, { url: 'https://split.com', group: splitGroup, workspace: 'ws-1' });
  win.gBrowser.tabs.push(t1, t2, tOtherWs, tPinned, tEmpty, tGlance, tEssential, tSplit);

  const state = captureZenState(win, { mode: 'folders' });
  assert.equal(state.tabs.length, 2);
  assert.deepEqual(
    [...state.tabById.values()].map((t) => t.id),
    [1, 2]
  );
});

test('folders mode creates Zen Folders, merges 1 tab into existing folder, and rollback unpins + deletes created folders', async () => {
  const win = createZenWindowMock();
  const existingFolder = win.gZenFolders.createFolder([], { label: '📚 Docs', workspaceId: 'ws-1' });
  const t1 = makeTab(10, { url: 'https://github.com/1', label: 'Repo 1' });
  const t2 = makeTab(11, { url: 'https://github.com/2', label: 'Repo 2' });
  const t3 = makeTab(12, { url: 'https://developer.mozilla.org', label: 'MDN' });
  win.gBrowser.tabs.push(t1, t2, t3);

  const state = captureZenState(win, { mode: 'folders' });
  assert.deepEqual(state.existingGroups.map((g) => g.name), ['📚 Docs']);

  const idByTab = new Map([...state.tabById.entries()].map(([id, tab]) => [tab, id]));
  const res = await applyZenGroupDiff(
    win,
    {
      groups: [
        { name: '💻 Dev', color: 'blue', tabIds: [idByTab.get(t1), idByTab.get(t2)] },
        { name: '📚 Docs', color: 'green', tabIds: [idByTab.get(t3)] },
      ],
    },
    state.tabById,
    { mode: 'folders', workspaceId: 'ws-1', collapseNew: true }
  );

  assert.equal(res.applied.length, 2);
  assert.equal(win._folders.length, 2);
  const newFolder = win._folders.find((f) => f.label === '💻 Dev');
  assert.equal(newFolder.collapsed, true);
  assert.equal(t1.pinned, true);
  assert.equal(t2.pinned, true);
  assert.equal(t3.pinned, true);
  assert.equal(t3.group, existingFolder);
  assert.ok(win._flushed.length >= 1);

  const undo = await rollbackZenState(win);
  assert.equal(undo.ok, true);
  assert.equal(undo.restored, true);
  assert.equal(t1.pinned, false);
  assert.equal(t1.group, null);
  assert.equal(t3.pinned, false);
  assert.equal(t3.group, null);
  assert.equal(win._folders.length, 1); // existingFolder preserved, newFolder deleted
  assert.deepEqual(win.gBrowser.tabs.map((t) => t.id), [10, 11, 12]);
});

test('groups mode anchors addTabGroup, patches ZenWindowSync safely, and uninstalls cleanly', async () => {
  const win1 = createZenWindowMock();
  const win2 = createZenWindowMock();
  // Share ZenWindowSync singleton as Zen does across browser windows
  win2.gZenWindowSync = win1.gZenWindowSync;
  win1.Services.wm.getEnumerator = () => [win1, win2];

  const t1a = makeTab(101, { url: 'https://a.com', label: 'A' });
  const t1b = makeTab(102, { url: 'https://b.com', label: 'B' });
  win1.gBrowser.tabs.push(t1a, t1b);

  const t2a = makeTab(201, { url: 'https://a.com', label: 'A' });
  const t2b = makeTab(202, { url: 'https://b.com', label: 'B' });
  win2.gBrowser.tabs.push(t2a, t2b);
  win2.gZenWindowSync.getItemFromWindow = (targetWin, tabId) =>
    targetWin === win2 ? (tabId === 101 ? t2a : tabId === 102 ? t2b : null) : null;

  const state = captureZenState(win1, { mode: 'groups' });
  const ids = [...state.tabById.keys()];
  const res = await applyZenGroupDiff(
    win1,
    { groups: [{ name: '🌐 Web', color: 'cyan', tabIds: ids }] },
    state.tabById,
    { mode: 'groups', workspaceId: 'ws-1' }
  );

  assert.equal(res.applied.length, 1);
  assert.equal(win1._prefs.get('browser.tabs.groups.enabled'), true);
  assert.equal(win1._plainGroups.length, 1);
  assert.equal(t1a.pinned, false);

  // Trigger patched ZenWindowSync on plain group -> mirrors into win2 with non-null insertBefore
  win1.gZenWindowSync.on_TabGroupCreate({ target: win1._plainGroups[0] });
  assert.equal(win2._plainGroups.length, 1);
  assert.equal(win2._plainGroups[0].alreadySynced, true);
  assert.equal(win1.gZenWindowSync.originalCalls, 0);

  // Trigger on Zen Folder -> delegates to original handler
  const folder = win1.gZenFolders.createFolder([], { label: 'Folder' });
  win1.gZenWindowSync.on_TabGroupCreate({ target: folder });
  assert.equal(win1.gZenWindowSync.originalCalls, 1);

  // Rollback ungroups and removes created group
  const undo = await rollbackZenState(win1);
  assert.equal(undo.restored, true);
  assert.equal(win1._plainGroups.length, 0);
  assert.equal(t1a.group, null);

  // Uninstall restores original ZenWindowSync handler
  assert.equal(installWindowSyncPatch(win1), true);
  assert.equal(uninstallWindowSyncPatch(win1), true);
  assert.equal(win1.gZenWindowSync.__zenAiTabsPatched, undefined);
});

test('enrichZenState extracts DOM snippets for loaded tabs and skips pending tabs', async () => {
  const win = createZenWindowMock();
  const loaded = makeTab(1, { url: 'https://tokio.rs/overview', label: 'Overview' });
  loaded.linkedBrowser.browsingContext = {
    currentWindowGlobal: {
      getActor(name) {
        assert.equal(name, 'PageExtractor');
        return {
          async getText() {
            return { text: 'Overview - Tokio is an asynchronous runtime for the Rust programming language.' };
          },
        };
      },
    },
  };
  let touchedPending = false;
  const pending = makeTab(2, { url: 'https://example.org/sleep', label: 'Sleeping Tab', attrs: [['pending', 'true']] });
  pending.linkedBrowser.browsingContext = {
    currentWindowGlobal: {
      getActor() {
        touchedPending = true;
        return null;
      },
    },
  };
  win.gBrowser.tabs.push(loaded, pending);
  const state = captureZenState(win, { mode: 'folders' });
  await enrichZenState(win, state, { timeoutMs: 500 });

  assert.equal(touchedPending, false);
  assert.match(state.compressed[0].snippet, /^Tokio is an asynchronous runtime/);
  assert.equal(state.compressed[1].snippet, undefined);
});

test('collectOtherWorkspaces, cross-workspace move + undo, and undoneGroups feedback metadata', async () => {
  const win = createZenWindowMock();
  const t1 = makeTab(1, { url: 'https://jira.company.com/1', label: 'Sprint 4', workspace: 'ws-1' });
  const t2 = makeTab(2, { url: 'https://github.com/org/api', label: 'API PR', workspace: 'ws-1' });
  const ws2Tab = makeTab(3, { url: 'https://linear.app/work', label: 'Roadmap', workspace: 'ws-2' });
  win.gBrowser.tabs.push(t1, t2, ws2Tab);

  const others = collectOtherWorkspaces(win, 'ws-1');
  assert.equal(others.length, 1);
  assert.equal(others[0].name, 'Work');
  assert.match(others[0].sampleTitles[0], /Roadmap/);

  const state = captureZenState(win, { mode: 'folders', includeWorkspaces: true });
  assert.equal(state.workspaces.length, 1);

  const ids = [...state.tabById.keys()];
  const res = await applyZenGroupDiff(
    win,
    { groups: [{ name: 'Sprint', color: 'blue', workspace: 'Work', tabIds: ids }] },
    state.tabById,
    { mode: 'folders', workspaceId: 'ws-1', collapseNew: true, hibernateCollapsed: true }
  );
  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0].workspaceId, 'ws-2');
  assert.equal(t1.getAttribute('zen-workspace-id'), 'ws-2');
  assert.equal(win._discarded.length, 2);

  const undo = await rollbackZenState(win);
  assert.equal(undo.restored, true);
  assert.equal(undo.undoneGroups.length, 1);
  assert.equal(undo.undoneGroups[0].length, 2);
  assert.equal(t1.getAttribute('zen-workspace-id'), 'ws-1');
  assert.equal(t2.getAttribute('zen-workspace-id'), 'ws-1');
  assert.equal(win._folders.length, 0);
});

test('rollbackZenState falls back to persisted disk snapshot after in-memory ring is cleared', async () => {
  const win = createZenWindowMock();
  const t1 = makeTab(1, { url: 'https://news.ycombinator.com', label: 'HN', workspace: 'ws-1' });
  const t2 = makeTab(2, { url: 'https://lobste.rs', label: 'Lobsters', workspace: 'ws-1' });
  win.gBrowser.tabs.push(t1, t2);
  win.gBrowser.selectedTab = t1;

  const state = captureZenState(win, { mode: 'folders' });
  await applyZenGroupDiff(
    win,
    { groups: [{ name: 'News', color: 'orange', tabIds: [...state.tabById.keys()] }] },
    state.tabById,
    { mode: 'folders', workspaceId: 'ws-1', collapseNew: true, hibernateCollapsed: true }
  );
  // Active tab t1 must not be discarded; background tab t2 is discarded
  assert.deepEqual(win._discarded, [2]);
  assert.ok(win._diskFiles.has('/tmp/zen-profile/zen-ai-tabs-snapshots.json'));

  // Wipe in-memory ring to simulate browser restart
  delete win.__zenAiTabsSnapshots;
  const diskUndo = await rollbackZenState(win);
  assert.equal(diskUndo.ok, true);
  assert.equal(diskUndo.restored, true);
  assert.equal(diskUndo.fromDisk, true);
  assert.equal(t1.group, null);
  assert.equal(t2.group, null);
  assert.equal(win._folders.length, 0);
});

test('closeDuplicateZenTabs and cleanupZenFolders clean empty and merge duplicate folders', async () => {
  const win = createZenWindowMock();
  const keep = makeTab(1, { url: 'https://a.com', label: 'Keep', workspace: 'ws-1' });
  const dup = makeTab(2, { url: 'https://a.com?utm_source=x', label: 'Dup', workspace: 'ws-1' });
  const c1 = makeTab(3, { url: 'https://b.com', label: 'B1', workspace: 'ws-1' });
  const c2 = makeTab(4, { url: 'https://c.com', label: 'C1', workspace: 'ws-1' });
  win.gBrowser.tabs.push(keep, dup, c1, c2);
  win.gBrowser.selectedTab = keep;

  const tabById = new Map([[1, keep], [2, dup]]);
  // Passing keep (selected) + dup closes only dup
  assert.equal(closeDuplicateZenTabs(win, tabById, [1, 2]), 1);
  assert.equal(dup.isConnected, false);
  assert.equal(keep.isConnected, true);

  // Create one empty folder + two folders both named "Dev"
  win.gZenFolders.createFolder([], { label: 'Empty', workspaceId: 'ws-1' });
  win.gZenFolders.createFolder([c1], { label: 'Dev', workspaceId: 'ws-1' });
  win.gZenFolders.createFolder([c2], { label: 'dev', workspaceId: 'ws-1' });

  const cleaned = await cleanupZenFolders(win, { workspaceId: 'ws-1', mode: 'folders', mergeDuplicates: true });
  assert.deepEqual(cleaned, { removedEmpty: 1, merged: 1 });
  assert.equal(win._folders.length, 1);
  assert.equal(win._folders[0].label, 'Dev');
  assert.ok(win._folders[0].tabs.includes(c1) && win._folders[0].tabs.includes(c2));
});

test('undo keeps a never-grouped tab in its original position', async () => {
  for (const loose of [1, 3, 5]) {
    const win = createZenWindowMock();
    const tabs = [1, 2, 3, 4, 5].map((n) => makeTab(n, { url: `https://s${n}.com` }));
    win.gBrowser.tabs.push(...tabs);
    const state = captureZenState(win, { mode: 'folders' });
    const tabIds = [...state.tabById].filter(([, t]) => t.id !== loose).map(([id]) => id);
    await applyZenGroupDiff(win, { groups: [{ name: 'G', color: 'blue', tabIds }] }, state.tabById, {
      mode: 'folders',
      workspaceId: 'ws-1',
    });
    // Zen moves foldered tabs into the pinned area, ahead of the loose tab.
    win.gBrowser.tabs.sort((a, b) => Number(a.id === loose) - Number(b.id === loose));
    await rollbackZenState(win);
    assert.deepEqual(win.gBrowser.tabs.map((t) => t.id), [1, 2, 3, 4, 5], `loose tab ${loose}`);
  }
});
