import test from 'node:test';
import assert from 'node:assert/strict';
import {
  captureSanitizedState,
  applyGroupDiff,
  rollbackLastState,
  closeDuplicateTabs,
} from '../src/core/tabManager.js';

function createBrowserMock({ tabs = [], groups = [], failUpdateOnInvalidColor = true } = {}) {
  const storage = {};
  let nextGroupId = 100;
  const tabList = tabs.map((t) => ({ ...t }));
  const groupList = groups.map((g) => ({ ...g }));
  const updateCalls = [];
  const discardedIds = [];
  const removedIds = [];
  let throwOnMove = false;
  let throwOnGroup = false;

  const browserMock = {
    _tabList: tabList,
    _groupList: groupList,
    _updateCalls: updateCalls,
    _discardedIds: discardedIds,
    _removedIds: removedIds,
    _storage: storage,
    setThrowOnMove(v) {
      throwOnMove = v;
    },
    setThrowOnGroup(v) {
      throwOnGroup = v;
    },
    storage: {
      local: {
        async get(key) {
          return key in storage ? { [key]: structuredClone(storage[key]) } : {};
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) storage[k] = structuredClone(v);
        },
      },
    },
    tabs: {
      async query({ windowId }) {
        return tabList.filter((t) => t.windowId === windowId).map((t) => ({ ...t }));
      },
      async group({ tabIds, groupId, createProperties }) {
        if (throwOnGroup) throw new Error('group failed');
        const gid = groupId ?? nextGroupId++;
        if (groupId == null) {
          groupList.push({ id: gid, windowId: createProperties.windowId, title: '', color: 'blue', collapsed: false });
        }
        for (const id of tabIds) {
          const t = tabList.find((x) => x.id === id);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      async ungroup(tabIds) {
        for (const id of tabIds) {
          const t = tabList.find((x) => x.id === id);
          if (t) t.groupId = -1;
        }
      },
      async move(tabId, { index }) {
        if (throwOnMove) throw new Error('move failed');
        const t = tabList.find((x) => x.id === tabId);
        if (t) t.index = index;
      },
      async discard(tabIds) {
        const list = Array.isArray(tabIds) ? tabIds : [tabIds];
        discardedIds.push(...list);
        for (const id of list) {
          const t = tabList.find((x) => x.id === id);
          if (t) t.discarded = true;
        }
      },
      async remove(tabIds) {
        const list = Array.isArray(tabIds) ? tabIds : [tabIds];
        removedIds.push(...list);
        for (const id of list) {
          const idx = tabList.findIndex((x) => x.id === id);
          if (idx !== -1) tabList.splice(idx, 1);
        }
      },
    },
    tabGroups: {
      async query({ windowId }) {
        return groupList.filter((g) => g.windowId === windowId).map((g) => ({ ...g }));
      },
      async update(groupId, props) {
        updateCalls.push({ groupId, props: { ...props } });
        if (failUpdateOnInvalidColor && props.color === 'zen-workspace-color') {
          throw new Error('Invalid color enum zen-workspace-color');
        }
        const g = groupList.find((x) => x.id === groupId);
        if (g) Object.assign(g, props);
      },
    },
  };
  return browserMock;
}

test('tabManager throws clear error when browser.tabGroups is missing', async () => {
  const prev = globalThis.browser;
  globalThis.browser = { tabs: { query: async () => [] } };
  try {
    await assert.rejects(() => captureSanitizedState(1), /tabGroups API is unavailable/);
  } finally {
    globalThis.browser = prev;
  }
});

test('tabManager filters Zen Folders, preserves existing group metadata on 1-tab merge, and skips empty snapshots', async () => {
  const prev = globalThis.browser;
  const mock = createBrowserMock({
    tabs: [
      { id: 1, windowId: 1, index: 0, pinned: true, hidden: false, groupId: 10, url: 'https://a.com', title: 'Pin' },
      { id: 2, windowId: 1, index: 1, pinned: false, hidden: false, groupId: 20, url: 'https://b.com', title: 'Existing 1' },
      { id: 3, windowId: 1, index: 2, pinned: false, hidden: false, groupId: -1, url: 'https://c.com', title: 'Existing 2' },
    ],
    groups: [
      { id: 10, windowId: 1, title: 'ZenFolder', color: 'zen-workspace-color', collapsed: false },
      { id: 11, windowId: 1, title: 'OtherWSFolder', color: 'blue', collapsed: false }, // no unpinned tabs in windowId
      { id: 20, windowId: 1, title: 'Reading', color: 'purple', collapsed: true },
    ],
  });
  globalThis.browser = mock;

  try {
    const state = await captureSanitizedState(1);
    assert.deepEqual(state.existingGroups, [{ id: 20, name: 'Reading', color: 'purple' }]);

    // No-op diff must not push any snapshot
    const noopRes = await applyGroupDiff({ groups: [] }, 1);
    assert.equal(noopRes.snapshotTs, null);
    assert.equal(mock._storage.snapshots, undefined);

    // 1-tab merge into existing group "Reading" must NOT overwrite purple/collapsed
    const applyRes = await applyGroupDiff({ groups: [{ name: 'reading', color: 'blue', tabIds: [3] }] }, 1);
    assert.equal(applyRes.applied.length, 1);
    assert.equal(mock._updateCalls.length, 0);
    const readingGroup = mock._groupList.find((g) => g.id === 20);
    assert.equal(readingGroup.color, 'purple');
    assert.equal(readingGroup.collapsed, true);

    // Undo returns { ok: true, restored: true } and skips ZenFolder invalid color
    const undoRes = await rollbackLastState();
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.restored, true);
    assert.equal(mock._tabList.find((t) => t.id === 3).groupId, -1);

    // Empty ring returns { ok: true, restored: false }
    const emptyUndo = await rollbackLastState();
    assert.deepEqual(emptyUndo, { ok: true, restored: false, reason: 'no snapshots' });
  } finally {
    globalThis.browser = prev;
  }
});

test('tabManager removes snapshot when apply fails and keeps snapshot if rollback fails', async () => {
  const prev = globalThis.browser;
  const mock = createBrowserMock({
    tabs: [
      { id: 1, windowId: 1, index: 0, pinned: false, hidden: false, groupId: -1, url: 'https://a.com', title: 'A' },
      { id: 2, windowId: 1, index: 1, pinned: false, hidden: false, groupId: -1, url: 'https://b.com', title: 'B' },
    ],
    groups: [],
  });
  globalThis.browser = mock;

  try {
    mock.setThrowOnGroup(true);
    await assert.rejects(
      () => applyGroupDiff({ groups: [{ name: 'Dev', color: 'blue', tabIds: [1, 2] }] }, 1),
      /group failed/
    );
    assert.equal((mock._storage.snapshots || []).length, 0);

    mock.setThrowOnGroup(false);
    await applyGroupDiff({ groups: [{ name: 'Dev', color: 'blue', tabIds: [1, 2] }] }, 1);
    assert.equal(mock._storage.snapshots.length, 1);

    // Simulate failure during restore before ring write
    mock.tabs.ungroup = async () => {
      throw new Error('ungroup exploded');
    };
    await assert.rejects(() => rollbackLastState(), /ungroup exploded/);
    assert.equal(mock._storage.snapshots.length, 1);
  } finally {
    globalThis.browser = prev;
  }
});

test('tabManager allows fromRule singletons, collapses/hibernates background tabs, and closes duplicates', async () => {
  const prev = globalThis.browser;
  const mock = createBrowserMock({
    tabs: [
      { id: 1, windowId: 1, index: 0, pinned: false, hidden: false, active: true, groupId: -1, url: 'https://github.com/a', title: 'Repo A' },
      { id: 2, windowId: 1, index: 1, pinned: false, hidden: false, active: false, groupId: -1, url: 'https://docs.rs/tokio', title: 'Tokio' },
      { id: 3, windowId: 1, index: 2, pinned: false, hidden: false, active: false, groupId: -1, url: 'https://github.com/a?utm_source=x', title: 'Repo A Dup' },
    ],
    groups: [],
  });
  globalThis.browser = mock;

  try {
    const state = await captureSanitizedState(1);
    assert.equal(state.activeId, 1);

    // 1-tab group is dropped unless fromRule is set
    const aiSingle = await applyGroupDiff({ groups: [{ name: 'Docs', color: 'cyan', tabIds: [2] }] }, 1);
    assert.equal(aiSingle.applied.length, 0);

    const res = await applyGroupDiff(
      {
        groups: [
          { name: 'Code', color: 'blue', tabIds: [1], fromRule: true },
          { name: 'Docs', color: 'green', tabIds: [2], fromRule: true },
        ],
      },
      1,
      { collapseNew: true, hibernateCollapsed: true },
    );
    assert.equal(res.applied.length, 2);
    assert.equal(res.hibernated, 1);
    assert.deepEqual(mock._discardedIds, [2]); // active tab 1 is NOT discarded
    assert.ok(mock._groupList.every((g) => g.collapsed === true));

    const dupRes = await closeDuplicateTabs([3]);
    assert.deepEqual(dupRes, { closed: 1 });
    assert.deepEqual(mock._removedIds, [3]);
    assert.deepEqual(await closeDuplicateTabs([]), { closed: 0 });
  } finally {
    globalThis.browser = prev;
  }
});
