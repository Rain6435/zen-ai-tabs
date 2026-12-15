// Browser-side state machine: sanitized capture, atomic group application, FIFO snapshots, rollback.
// Requires the `browser` global (Firefox/Zen WebExtension APIs).
import { compressTabs, selectEligibleTabs } from './sanitize.js';
import { VALID_TAB_GROUP_COLORS } from '../adapters/aiProvider.js';

export const RING_SIZE = 10;
const SNAP_KEY = 'snapshots';

let chain = Promise.resolve();
// Serializes all mutating operations so overlapping popup clicks cannot interleave tab moves.
export function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

function ensureTabGroupsApi() {
  if (
    typeof browser?.tabGroups?.query !== 'function' ||
    typeof browser?.tabGroups?.update !== 'function' ||
    typeof browser?.tabs?.group !== 'function'
  ) {
    throw new Error(
      'browser.tabGroups API is unavailable. Requires Firefox 140+; on Zen Browser use the native Sine mod included in this repo.'
    );
  }
}

// Excludes cross-workspace Zen Folders (color "zen-workspace-color" / pinned-only) and Split Views.
function filterManageableGroups(groups, tabs) {
  const activeUnpinnedGroupIds = new Set(
    tabs
      .filter((t) => !t.pinned && t.groupId != null && t.groupId !== -1)
      .map((t) => t.groupId)
  );
  return groups.filter(
    (g) => VALID_TAB_GROUP_COLORS.includes(g.color) && activeUnpinnedGroupIds.has(g.id)
  );
}

export async function captureSanitizedState(windowId) {
  ensureTabGroupsApi();
  const tabs = await browser.tabs.query({ windowId });
  const eligible = selectEligibleTabs(tabs);
  const rawGroups = await browser.tabGroups.query({ windowId });
  const groups = filterManageableGroups(rawGroups, tabs);
  return {
    windowId,
    activeId: tabs.find((t) => t.active)?.id ?? null,
    tabs: eligible,
    compressed: compressTabs(eligible),
    existingGroups: groups.map((g) => ({ id: g.id, name: g.title || '', color: g.color })),
  };
}

async function readRing() {
  const { [SNAP_KEY]: ring = [] } = await browser.storage.local.get(SNAP_KEY);
  return ring;
}

async function writeRing(ring) {
  await browser.storage.local.set({ [SNAP_KEY]: ring.slice(-RING_SIZE) });
}

// Records window-wide layout: index, group membership, and group metadata.
export async function captureSnapshot(windowId) {
  ensureTabGroupsApi();
  const tabs = await browser.tabs.query({ windowId });
  const groups = await browser.tabGroups.query({ windowId });
  const snapshot = {
    ts: Date.now(),
    windowId,
    tabs: tabs.map((t) => ({ id: t.id, index: t.index, groupId: t.groupId ?? -1, pinned: !!t.pinned })),
    groups: groups.map((g) => ({
      id: g.id,
      title: g.title || '',
      color: VALID_TAB_GROUP_COLORS.includes(g.color) ? g.color : null,
      collapsed: !!g.collapsed,
    })),
  };
  const ring = await readRing();
  ring.push(snapshot);
  await writeRing(ring);
  return snapshot;
}

export async function listSnapshots() {
  return (await readRing()).map((s) => ({ ts: s.ts, windowId: s.windowId, tabs: s.tabs.length }));
}

// Applies { groups: [{name, color, tabIds, fromRule}] } to the window. Snapshot first; auto-restore on failure.
export async function applyGroupDiff(diff, windowId, { collapseNew = false, hibernateCollapsed = false } = {}) {
  ensureTabGroupsApi();
  const liveTabsList = await browser.tabs.query({ windowId });
  const liveTabs = new Map(liveTabsList.map((t) => [t.id, t]));
  const activeId = liveTabsList.find((t) => t.active)?.id ?? null;
  const rawGroupsNow = await browser.tabGroups.query({ windowId });
  const groupsNow = filterManageableGroups(rawGroupsNow, liveTabsList);

  const existingNamesLower = new Set(groupsNow.map((x) => (x.title || '').toLowerCase()));
  const plannedNewNames = new Set();
  const usedTabIds = new Set();
  const planned = [];
  for (const g of diff?.groups || []) {
    // Re-validate against live state: tab may have closed, moved, or been grouped since capture.
    const tabIds = (g.tabIds || []).filter((id) => {
      if (usedTabIds.has(id)) return false;
      const t = liveTabs.get(id);
      return t && !t.pinned && (t.groupId === -1 || t.groupId == null);
    });
    const key = String(g.name || '').trim().toLowerCase();
    const isExisting = existingNamesLower.has(key) || plannedNewNames.has(key);
    const minSize = isExisting || g.fromRule ? 1 : 2;
    if (!key || tabIds.length < minSize) continue;
    for (const id of tabIds) usedTabIds.add(id);
    if (!isExisting) plannedNewNames.add(key);
    planned.push({ name: g.name, color: g.color, tabIds });
  }

  if (planned.length === 0) {
    return { snapshotTs: null, applied: [] };
  }

  const snapshot = await captureSnapshot(windowId);
  const applied = [];
  let hibernated = 0;
  try {
    for (const g of planned) {
      const existing = groupsNow.find((x) => (x.title || '').toLowerCase() === g.name.toLowerCase());
      if (existing) {
        await browser.tabs.group({ tabIds: g.tabIds, groupId: existing.id });
        applied.push({ groupId: existing.id, count: g.tabIds.length });
        if (hibernateCollapsed && existing.collapsed && typeof browser.tabs.discard === 'function') {
          const toDiscard = g.tabIds.filter((id) => id !== activeId);
          if (toDiscard.length) {
            await browser.tabs.discard(toDiscard).catch(() => {});
            hibernated += toDiscard.length;
          }
        }
      } else {
        const groupId = await browser.tabs.group({ tabIds: g.tabIds, createProperties: { windowId } });
        await browser.tabGroups.update(groupId, { title: g.name, color: g.color, collapsed: !!collapseNew });
        groupsNow.push({ id: groupId, title: g.name, color: g.color, collapsed: !!collapseNew });
        applied.push({ groupId, count: g.tabIds.length });
        if (collapseNew && hibernateCollapsed && typeof browser.tabs.discard === 'function') {
          const toDiscard = g.tabIds.filter((id) => id !== activeId);
          if (toDiscard.length) {
            await browser.tabs.discard(toDiscard).catch(() => {});
            hibernated += toDiscard.length;
          }
        }
      }
    }
    return { snapshotTs: snapshot.ts, applied, hibernated };
  } catch (err) {
    await restoreSnapshot(snapshot).catch(() => {});
    const ring = await readRing().catch(() => null);
    if (ring) {
      await writeRing(ring.filter((s) => s.ts !== snapshot.ts)).catch(() => {});
    }
    throw err;
  }
}

async function restoreSnapshot(snap) {
  const liveTabs = await browser.tabs.query({ windowId: snap.windowId });
  const liveIds = new Set(liveTabs.map((t) => t.id));
  const liveGroupsById = new Set((await browser.tabGroups.query({ windowId: snap.windowId })).map((g) => g.id));
  const relevant = snap.tabs.filter((t) => liveIds.has(t.id));

  // 1. Ungroup tabs that were ungrouped at snapshot time but are grouped now.
  const toUngroup = relevant
    .filter((t) => (t.groupId ?? -1) === -1)
    .map((t) => liveTabs.find((x) => x.id === t.id))
    .filter((t) => t && (t.groupId ?? -1) !== -1 && typeof browser.tabs.ungroup === 'function')
    .map((t) => t.id);
  if (toUngroup.length) await browser.tabs.ungroup(toUngroup);

  // 2. Restore group membership and metadata per original group (skip pinned-only groups / Zen Folders).
  const byGroup = new Map();
  for (const t of relevant) {
    if ((t.groupId ?? -1) === -1) continue;
    if (!byGroup.has(t.groupId)) byGroup.set(t.groupId, []);
    byGroup.get(t.groupId).push(t);
  }
  for (const [origGroupId, groupTabs] of byGroup) {
    if (groupTabs.every((t) => t.pinned)) continue;
    const ids = groupTabs.map((t) => t.id);
    const meta = snap.groups.find((g) => g.id === origGroupId) || {};
    const target = liveGroupsById.has(origGroupId)
      ? await browser.tabs.group({ tabIds: ids, groupId: origGroupId })
      : await browser.tabs.group({ tabIds: ids, createProperties: { windowId: snap.windowId } });
    const updateProps = { title: meta.title || '', collapsed: !!meta.collapsed };
    if (VALID_TAB_GROUP_COLORS.includes(meta.color)) {
      updateProps.color = meta.color;
    }
    await browser.tabGroups.update(target, updateProps);
  }

  // 3. Restore indexes in ascending order (best-effort; closed/pinned edge cases skipped).
  for (const t of [...relevant].sort((a, b) => a.index - b.index)) {
    try {
      await browser.tabs.move(t.id, { index: t.index, windowId: snap.windowId });
    } catch {
      /* tab closed mid-restore or index constrained by pinned tabs */
    }
  }
}

// Restores newest snapshot before removing it from the FIFO ring.
export async function rollbackLastState() {
  ensureTabGroupsApi();
  const ring = await readRing();
  if (!ring.length) return { ok: true, restored: false, reason: 'no snapshots' };
  const snap = ring[ring.length - 1];
  await restoreSnapshot(snap);
  await writeRing(ring.slice(0, -1));
  return { ok: true, restored: true, ts: snap.ts };
}

export async function closeDuplicateTabs(tabIds = []) {
  const ids = (tabIds || []).filter((id) => id != null);
  if (!ids.length) return { closed: 0 };
  await browser.tabs.remove(ids);
  return { closed: ids.length };
}
