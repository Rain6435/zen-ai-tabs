import assert from 'node:assert/strict';

export function makeTab(id, { url = 'https://example.com', label = `Tab ${id}`, workspace = 'ws-1', pinned = false, hidden = false, group = null, attrs = [] } = {}) {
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

export function createZenWindowMock() {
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
