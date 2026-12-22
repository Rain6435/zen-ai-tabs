import test from 'node:test';
import assert from 'node:assert/strict';
import * as tm from '../src/core/tabManager.js';
import { createBrowser } from './helpers/browserMock.mjs';

const t = (id, extra = {}) => ({ id, url: `https://s${id}.com`, ...extra });
const use = (opts) => (globalThis.browser = createBrowser(opts));

test('missing tabGroups API is reported', async () => {
  globalThis.browser = {};
  await assert.rejects(tm.captureSanitizedState(1), /unavailable/);
});

test('withLock continues after a failure', async () => {
  await assert.rejects(tm.withLock(() => Promise.reject(new Error('a'))));
  assert.equal(await tm.withLock(() => 2), 2);
});

test('capture, snapshot and list handle sparse data', async () => {
  const b = use({
    tabs: [t(1, { active: true, groupId: 5 }), t(2, { groupId: undefined }), t(3, { pinned: true, groupId: 6 })],
    groups: [{ id: 5 }, { id: 6 }, { id: 7, color: 'zen-workspace-color', title: undefined, collapsed: true }],
  });
  const state = await tm.captureSanitizedState(1);
  assert.equal(state.activeId, 1);
  assert.deepEqual(state.existingGroups, [{ id: 5, name: '', color: 'blue' }]);
  b.tabList[0].active = false;
  assert.equal((await tm.captureSanitizedState(1)).activeId, null);
  const snap = await tm.captureSnapshot(1);
  assert.equal(snap.tabs[1].groupId, -1);
  assert.equal(snap.groups[2].color, null);
  assert.equal((await tm.listSnapshots())[0].tabs, 3);
});

test('applyGroupDiff skips invalid plans', async () => {
  use({ tabs: [t(1), t(2, { pinned: true }), t(3, { groupId: 9 })] });
  for (const diff of [undefined, { groups: [{ name: '', tabIds: [1] }, { name: 'x', tabIds: [1, 2, 3, 99] }, { name: 'y' }] }]) {
    assert.deepEqual(await tm.applyGroupDiff(diff, 1), { snapshotTs: null, applied: [] });
  }
});

test('applyGroupDiff reuses groups, creates new ones and hibernates', async () => {
  const b = use({
    tabs: [t(1, { active: true }), t(2), t(3), t(4), t(5), t(6, { groupId: 5 }), t(7)],
    groups: [{ id: 5, title: 'Old', collapsed: true }],
  });
  const res = await tm.applyGroupDiff(
    { groups: [
      { name: 'old', tabIds: [1, 2] },
      { name: 'New', color: 'red', tabIds: [3, 4] },
      { name: 'new', tabIds: [5, 1] },
    ] },
    1,
    { collapseNew: true, hibernateCollapsed: true }
  );
  assert.equal(res.applied.length, 3);
  assert.deepEqual(b.discarded, [2, 3, 4, 5]);
  assert.equal(res.hibernated, 4);
});

test('hibernation skips when only the active tab moved and tolerates discard errors', async () => {
  let b = use({ tabs: [t(1, { active: true }), t(6, { groupId: 5 })], groups: [{ id: 5, title: 'Old', collapsed: true }] });
  const opts = { collapseNew: true, hibernateCollapsed: true };
  assert.equal((await tm.applyGroupDiff({ groups: [{ name: 'Old', tabIds: [1] }] }, 1, opts)).hibernated, 0);
  b = use({ tabs: [t(1, { active: true })] });
  assert.equal((await tm.applyGroupDiff({ groups: [{ name: 'R', tabIds: [1], fromRule: true }] }, 1, opts)).hibernated, 0);
  b = use({ tabs: [t(2), t(3), t(4), t(6, { groupId: 5 })], groups: [{ id: 5, title: 'Old', collapsed: true }] });
  b.tabs.discard = async () => { throw new Error('nope'); };
  const res = await tm.applyGroupDiff({ groups: [{ name: 'Old', tabIds: [2] }, { name: 'N', tabIds: [3, 4] }] }, 1, opts);
  assert.equal(res.hibernated, 3);
});

test('a failed apply restores the layout and drops its snapshot', async () => {
  const b = use({ tabs: [t(1), t(2)] });
  b.tabGroups.update = async () => { throw new Error('update failed'); };
  await assert.rejects(tm.applyGroupDiff({ groups: [{ name: 'N', tabIds: [1, 2] }] }, 1), /update failed/);
  assert.deepEqual(b.tabList.map((x) => x.groupId), [-1, -1]);
  assert.deepEqual(b.storageData.snapshots, []);
});

test('cleanup failures during recovery do not mask the original error', async () => {
  for (const mode of ['read', 'write']) {
    const b = use({ tabs: [t(1), t(2)] });
    const { get, set } = b.storage.local;
    b.tabGroups.update = async () => {
      b.tabs.query = async () => { throw new Error('gone'); };
      if (mode === 'read') b.storage.local.get = async () => { throw new Error('read'); };
      else b.storage.local.set = async () => { throw new Error('write'); };
      throw new Error('original');
    };
    await assert.rejects(tm.applyGroupDiff({ groups: [{ name: 'N', tabIds: [1, 2] }] }, 1), /original/);
    Object.assign(b.storage.local, { get, set });
  }
});

test('rollback restores groups, pinned folders, closed tabs and move errors', async () => {
  const b = use({ tabs: [t(1), t(2)] });
  assert.equal((await tm.rollbackLastState()).restored, false);
  b.groupList.push({ id: 5, windowId: 1, color: 'blue', title: 'Live' });
  b.storageData.snapshots = [{
    ts: 1,
    windowId: 1,
    tabs: [
      { id: 1, index: 1, groupId: 5 },
      { id: 2, index: 0, groupId: 8 },
      { id: 3, index: 2, groupId: -1 },
      { id: 4, index: 3, groupId: 9 },
    ],
    groups: [{ id: 5, title: 'A', color: 'red', collapsed: true }],
  }];
  b.tabList.push({ id: 4, windowId: 1, groupId: -1, index: 3 });
  b.storageData.snapshots[0].tabs[3].pinned = true;
  b.tabs.move = async () => { throw new Error('pinned'); };
  assert.equal((await tm.rollbackLastState()).restored, true);
  assert.equal(b.groupList[0].title, 'A');
  assert.equal(b.tabList.find((x) => x.id === 4).groupId, -1);
});

test('rollback ungroups tabs that were loose, including records without a groupId', async () => {
  const b = use({ tabs: [t(1, { groupId: 7 }), t(2, { groupId: undefined })] });
  b.storageData.snapshots = [{ ts: 1, windowId: 1, groups: [], tabs: [{ id: 1, index: 0 }, { id: 2, index: 1 }] }];
  await tm.rollbackLastState();
  assert.equal(b.tabList[0].groupId, -1);
});

test('untitled groups are matched without a title', async () => {
  const b = use({ tabs: [t(1), t(2), t(6, { groupId: 5 })], groups: [{ id: 5 }] });
  delete b.groupList[0].title;
  assert.equal((await tm.applyGroupDiff({ groups: [{ name: 'N', tabIds: [1, 2] }] }, 1)).applied.length, 1);
});

test('closeDuplicateTabs ignores empty input', async () => {
  const b = use();
  assert.deepEqual(await tm.closeDuplicateTabs(), { closed: 0 });
  assert.deepEqual(await tm.closeDuplicateTabs(null), { closed: 0 });
  assert.deepEqual(await tm.closeDuplicateTabs([1, null]), { closed: 1 });
  assert.deepEqual(b.removed, [1]);
});
