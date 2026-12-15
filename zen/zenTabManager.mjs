// Chrome-scope Zen Browser tab & folder manager.
// Supports Native Zen Folders (gZenFolders) and patched Unpinned Tab Groups (gBrowser.addTabGroup).
import { compressTabs, cleanDomain, cleanTitle } from '../src/core/sanitize.js';

export const RING_SIZE = 10;

const RING_PROP = '__zenAiTabsSnapshots';
const LOCK_PROP = '__zenAiTabsLock';
const fallbackState = {};

function getHost(win) {
  return win && typeof win === 'object' ? win : fallbackState;
}

export function withZenLock(win, fn) {
  const host = getHost(win);
  const prev = host[LOCK_PROP] || Promise.resolve();
  const run = prev.then(fn, fn);
  host[LOCK_PROP] = run.catch(() => {});
  return run;
}

function getRing(win) {
  const host = getHost(win);
  if (!Array.isArray(host[RING_PROP])) host[RING_PROP] = [];
  return host[RING_PROP];
}

export function getTabUrl(win, tab) {
  const browser =
    tab?.linkedBrowser ||
    tab?._linkedBrowser ||
    win?.gBrowser?.getBrowserForTab?.(tab);
  return browser?.currentURI?.spec || '';
}

export function getTabTitle(tab) {
  if (!tab) return '';
  const attr = tab.getAttribute?.('label');
  if (attr && attr.trim()) return attr.trim();
  if (typeof tab.label === 'string' && tab.label.trim()) return tab.label.trim();
  const labelEl = tab.querySelector?.('.tab-label, .tab-text');
  return (labelEl?.textContent || '').trim();
}

export function getActiveWorkspaceId(win) {
  return win?.gZenWorkspaces?.activeWorkspace || null;
}

export function getWorkspaceElement(win, workspaceId) {
  if (!win?.gZenWorkspaces) return null;
  if (workspaceId && typeof win.gZenWorkspaces.workspaceElement === 'function') {
    return win.gZenWorkspaces.workspaceElement(workspaceId) || win.gZenWorkspaces.activeWorkspaceElement || null;
  }
  return win.gZenWorkspaces.activeWorkspaceElement || null;
}

function getGroupLabel(el) {
  if (typeof el?.label === 'string' && el.label.trim()) return el.label.trim();
  return (el?.getAttribute?.('label') || '').trim();
}

function isTabInWorkspace(tab, workspaceId) {
  return !workspaceId || tab?.getAttribute?.('zen-workspace-id') === workspaceId;
}

function collectSampleTitles(win, el, max = 6) {
  const out = [];
  for (const tab of Array.from(el?.tabs || [])) {
    if (!tab || tab.isConnected === false || tab.hasAttribute?.('zen-empty-tab')) continue;
    const url = getTabUrl(win, tab);
    const domain = cleanDomain(url);
    const title = cleanTitle(getTabTitle(tab), domain);
    if (title) {
      out.push(domain && domain !== 'local' ? `${title} (${domain})` : title);
    }
    if (out.length >= max) break;
  }
  return out;
}

function collectExistingGroups(win, workspaceId, mode) {
  const wsEl = getWorkspaceElement(win, workspaceId);
  const out = [];
  const seen = new Set();

  if (mode === 'folders') {
    const nodes = wsEl?.pinnedTabsContainer?.querySelectorAll?.('zen-folder')
      ?? win?.document?.querySelectorAll?.('zen-folder')
      ?? [];
    for (const el of nodes) {
      if (!el || el.isConnected === false) continue;
      if (el.tagName?.toLowerCase?.() === 'zen-workspace-collapsible-pins') continue;
      if (workspaceId && el.getAttribute?.('zen-workspace-id') && el.getAttribute('zen-workspace-id') !== workspaceId) {
        continue;
      }
      if (seen.has(el)) continue;
      seen.add(el);
      const name = getGroupLabel(el);
      if (name) out.push({ id: el.id, name, el, sampleTitles: collectSampleTitles(win, el) });
    }
    return out;
  }

  const nodes = wsEl?.tabsContainer?.querySelectorAll?.('tab-group')
    ?? win?.document?.querySelectorAll?.('tab-group')
    ?? [];
  for (const el of nodes) {
    if (!el || el.isConnected === false) continue;
    if (el.isZenFolder || el.tagName?.toLowerCase?.() === 'zen-folder') continue;
    if (el.hasAttribute?.('split-view-group')) continue;
    if (workspaceId) {
      const groupWs = el.getAttribute?.('zen-workspace-id');
      const hasWsTab = Array.from(el.tabs || []).some((t) => t?.getAttribute?.('zen-workspace-id') === workspaceId);
      if (groupWs && groupWs !== workspaceId) continue;
      if (!groupWs && !hasWsTab && !wsEl?.tabsContainer) continue;
    }
    if (seen.has(el)) continue;
    seen.add(el);
    const name = getGroupLabel(el);
    if (name) out.push({ id: el.id, name, color: el.color, el, sampleTitles: collectSampleTitles(win, el) });
  }
  return out;
}

export function collectOtherWorkspaces(win, activeWsId) {
  const list = win?.gZenWorkspaces?.getWorkspaces?.();
  if (!Array.isArray(list) || list.length <= 1) return [];
  const allTabs = Array.from(win?.gBrowser?.tabs || []);
  const out = [];
  for (const ws of list) {
    if (!ws?.uuid || ws.uuid === activeWsId || !ws.name) continue;
    const sampleTitles = [];
    for (const tab of allTabs) {
      if (!tab || tab.isConnected === false || tab.hasAttribute?.('zen-empty-tab')) continue;
      if (tab.getAttribute?.('zen-workspace-id') !== ws.uuid) continue;
      const url = getTabUrl(win, tab);
      const domain = cleanDomain(url);
      const title = cleanTitle(getTabTitle(tab), domain);
      if (title) sampleTitles.push(domain && domain !== 'local' ? `${title} (${domain})` : title);
      if (sampleTitles.length >= 5) break;
    }
    out.push({ id: ws.uuid, name: ws.name, sampleTitles });
  }
  return out;
}

function isEligibleZenTab(win, tab, workspaceId) {
  if (!tab || tab.isConnected === false) return false;
  if (tab.pinned || tab.hidden || tab.group) return false;
  if (tab.hasAttribute?.('zen-empty-tab')) return false;
  if (tab.hasAttribute?.('zen-glance-tab')) return false;
  if (tab.hasAttribute?.('zen-essential')) return false;
  if (!isTabInWorkspace(tab, workspaceId)) return false;
  const url = getTabUrl(win, tab);
  return /^(https?:|file:)/.test(url);
}

export function captureZenState(win, { mode = 'folders', includeWorkspaces = false } = {}) {
  if (!win?.gBrowser) {
    throw new Error('Zen gBrowser is unavailable in this window.');
  }
  const workspaceId = getActiveWorkspaceId(win);
  const tabs = [];
  const tabById = new Map();
  let nextId = 1;
  let activeId = null;
  const selectedTab = win.gBrowser.selectedTab || null;

  for (const tab of Array.from(win.gBrowser.tabs || [])) {
    if (!isEligibleZenTab(win, tab, workspaceId)) continue;
    const id = nextId++;
    const url = getTabUrl(win, tab);
    const title = getTabTitle(tab);
    tabById.set(id, tab);
    if (tab === selectedTab) activeId = id;
    tabs.push({ id, url, title, discarded: !!tab.hasAttribute?.('pending') });
  }

  const existingGroups = collectExistingGroups(win, workspaceId, mode);
  const workspaces = includeWorkspaces ? collectOtherWorkspaces(win, workspaceId) : [];
  return {
    workspaceId,
    mode,
    activeId,
    tabs,
    compressed: compressTabs(tabs),
    tabById,
    existingGroups,
    workspaces,
  };
}

function cleanPageSnippet(rawText, title, maxChars = 220) {
  let text = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (title && text.toLowerCase().startsWith(title.toLowerCase())) {
    text = text.slice(title.length).replace(/^[\s\-|–—:·•]+/, '').trim();
  }
  if (text.length < 15) return '';
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= 40 ? cut.slice(0, lastSpace) : cut).trim();
}

// Extracts short boilerplate-free DOM text from already-loaded tabs using Gecko's
// built-in PageExtractor actor under a strict time budget. Discarded/pending tabs are untouched.
export async function enrichZenState(win, state, { timeoutMs = 600, maxTabs = 80, maxSnippetChars = 220 } = {}) {
  if (!state?.compressed?.length || !state?.tabById) return state;
  const tasks = [];
  for (const item of state.compressed.slice(0, maxTabs)) {
    const tab = state.tabById.get(item.id);
    if (!tab || tab.isConnected === false || tab.hasAttribute?.('pending')) continue;
    const browser = tab.linkedBrowser || tab._linkedBrowser || win?.gBrowser?.getBrowserForTab?.(tab);
    const wg = browser?.browsingContext?.currentWindowGlobal;
    const spec = browser?.currentURI?.spec || '';
    if (!wg?.getActor || !/^https?:/i.test(spec)) continue;
    tasks.push(
      Promise.resolve()
        .then(async () => {
          const actor = wg.getActor('PageExtractor');
          const res = await actor?.getText?.({ removeBoilerplate: true });
          const snippet = cleanPageSnippet(res?.text, item.title, maxSnippetChars);
          if (snippet) item.snippet = snippet;
        })
        .catch(() => {})
    );
  }
  if (!tasks.length) return state;
  let timer;
  await Promise.race([
    Promise.allSettled(tasks),
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  return state;
}

// Replaces ZenWindowSync's plain-group create handler so other windows never call addTabGroup([]).
export function installWindowSyncPatch(win) {
  const sync = win?.gZenWindowSync;
  if (!sync || typeof sync.on_TabGroupCreate !== 'function') return false;

  if (!sync.__zenAiTabsWindows) sync.__zenAiTabsWindows = new Set();
  sync.__zenAiTabsWindows.add(win);

  if (sync.__zenAiTabsPatched) return true;
  const original = sync.on_TabGroupCreate;
  sync.__zenAiTabsOriginalOnTabGroupCreate = original;
  sync.__zenAiTabsPatched = true;

  sync.on_TabGroupCreate = function (aEvent) {
    const group = aEvent?.target;
    const sourceWindow = group?.documentGlobal;
    const isPlainGroup =
      group?.tagName?.toLowerCase?.() === 'tab-group' &&
      !group.isZenFolder &&
      !group.hasAttribute?.('split-view-group') &&
      !group.alreadySynced &&
      !!group.id &&
      !!sourceWindow?.gBrowser;

    if (!isPlainGroup) {
      return original.call(this, aEvent);
    }

    const tabs = Array.from(group.tabs || []).filter((t) => !t?.hasAttribute?.('zen-empty-tab'));
    if (!tabs.length) {
      return original.call(this, aEvent);
    }

    const services = sourceWindow.Services || win?.Services || globalThis.Services;
    const windows = services?.wm?.getEnumerator?.('navigator:browser');
    if (!windows) return undefined;

    for (const targetWin of windows) {
      if (
        !targetWin ||
        targetWin === sourceWindow ||
        targetWin.closed ||
        targetWin._zenClosingWindow ||
        targetWin.gZenWindowSync !== this ||
        targetWin.gZenWorkspaces?.privateWindowOrDisabled ||
        targetWin.document?.documentElement?.hasAttribute?.('zen-unsynced-window')
      ) {
        continue;
      }
      if (this.getItemFromWindow?.(targetWin, group.id) || targetWin.document?.getElementById?.(group.id)) {
        continue;
      }

      const mirroredTabs = tabs
        .map((t) => this.getItemFromWindow?.(targetWin, t.id))
        .filter((t) => t && t.isConnected !== false);
      if (!mirroredTabs.length) continue;

      const wsId = group.getAttribute?.('zen-workspace-id') || getActiveWorkspaceId(targetWin);
      const wsEl = getWorkspaceElement(targetWin, wsId);
      const insertBefore = wsEl?.tabsContainer?.firstChild || mirroredTabs[0];

      const newGroup = targetWin.gBrowser.addTabGroup(mirroredTabs, {
        id: group.id,
        label: group.label ?? group.getAttribute?.('label') ?? '',
        color: group.color,
        insertBefore,
      });
      if (newGroup) {
        if (newGroup.id !== group.id) newGroup.id = group.id;
        newGroup.alreadySynced = true;
        if (wsId) newGroup.setAttribute?.('zen-workspace-id', wsId);
        if (typeof group.collapsed === 'boolean') newGroup.collapsed = group.collapsed;
      }
    }
    return undefined;
  };

  return true;
}

export function uninstallWindowSyncPatch(win) {
  const sync = win?.gZenWindowSync;
  if (!sync || !sync.__zenAiTabsPatched) return false;
  sync.__zenAiTabsWindows?.delete(win);
  if (!sync.__zenAiTabsWindows || sync.__zenAiTabsWindows.size === 0) {
    if (typeof sync.__zenAiTabsOriginalOnTabGroupCreate === 'function') {
      sync.on_TabGroupCreate = sync.__zenAiTabsOriginalOnTabGroupCreate;
    }
    delete sync.__zenAiTabsOriginalOnTabGroupCreate;
    delete sync.__zenAiTabsPatched;
    delete sync.__zenAiTabsWindows;
  }
  return true;
}

function captureOriginalOrder(win, workspaceId) {
  return Array.from(win?.gBrowser?.tabs || []).filter(
    (t) =>
      t &&
      t.isConnected !== false &&
      !t.pinned &&
      !t.hasAttribute?.('zen-empty-tab') &&
      !t.hasAttribute?.('zen-essential') &&
      isTabInWorkspace(t, workspaceId)
  );
}

const SNAP_FILE = 'zen-ai-tabs-snapshots.json';

function getSnapPath(win) {
  const pathUtils = win?.PathUtils || globalThis.PathUtils;
  const ioUtils = win?.IOUtils || globalThis.IOUtils;
  if (!pathUtils?.profileDir || !ioUtils?.readJSON || !ioUtils?.writeJSON) return null;
  return { path: pathUtils.join(pathUtils.profileDir, SNAP_FILE), io: ioUtils };
}

async function readDiskSnapshots(win) {
  const h = getSnapPath(win);
  if (!h) return [];
  try {
    const data = await h.io.readJSON(h.path);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function writeDiskSnapshots(win, list) {
  const h = getSnapPath(win);
  if (!h) return;
  try {
    await h.io.writeJSON(h.path, list.slice(-RING_SIZE));
  } catch {
    /* ignore disk write failure */
  }
}

function serializeSnapshot(win, snap) {
  return {
    ts: snap.ts,
    mode: snap.mode,
    workspaceId: snap.workspaceId,
    createdGroupNames: snap.createdGroups.map((g) => getGroupLabel(g)).filter(Boolean),
    moves: snap.moves.map((m) => ({
      url: getTabUrl(win, m.tab),
      title: getTabTitle(m.tab),
      wasPinned: !!m.wasPinned,
      origWorkspaceId: m.origWorkspaceId || snap.workspaceId || null,
    })),
  };
}

function resolveWorkspaceTarget(win, workspaceName, defaultWsId) {
  if (!workspaceName) return defaultWsId;
  const list = win?.gZenWorkspaces?.getWorkspaces?.();
  if (!Array.isArray(list)) return defaultWsId;
  const target = list.find((w) => w?.name?.trim()?.toLowerCase() === String(workspaceName).trim().toLowerCase());
  return target?.uuid || defaultWsId;
}

function maybeHibernateTabs(win, tabs, shouldHibernate) {
  if (!shouldHibernate || typeof win?.gBrowser?.discardBrowser !== 'function') return;
  const selected = win.gBrowser.selectedTab;
  for (const t of tabs) {
    if (!t || t === selected || t.selected || t.isConnected === false) continue;
    try {
      win.gBrowser.discardBrowser(t, { forceDiscard: false });
    } catch {
      /* ignore browser that cannot be discarded */
    }
  }
}

export async function applyZenGroupDiff(
  win,
  diff,
  tabById,
  { mode = 'folders', workspaceId = null, collapseNew = false, hibernateCollapsed = false } = {}
) {
  if (!win?.gBrowser) throw new Error('Zen gBrowser is unavailable in this window.');
  if (mode === 'folders' && typeof win.gZenFolders?.createFolder !== 'function') {
    throw new Error('Zen Folders API (gZenFolders.createFolder) is unavailable; switch grouping mode to Unpinned Tab Groups.');
  }

  const wsId = workspaceId ?? getActiveWorkspaceId(win);
  const usedTabs = new Set();
  const planned = [];
  const existingCache = new Map();
  const getExistingForWs = (targetWs) => {
    const k = targetWs || '__default__';
    if (!existingCache.has(k)) {
      const list = collectExistingGroups(win, targetWs, mode);
      existingCache.set(k, {
        list,
        lower: new Set(list.map((g) => g.name.toLowerCase())),
        plannedLower: new Set(),
      });
    }
    return existingCache.get(k);
  };

  for (const g of diff?.groups || []) {
    const tabs = [];
    for (const id of g.tabIds || []) {
      const t = tabById?.get(id);
      if (!t || usedTabs.has(t) || t.isConnected === false || t.pinned || t.group) continue;
      if (t.hasAttribute?.('zen-empty-tab') || t.hasAttribute?.('zen-glance-tab') || t.hasAttribute?.('zen-essential')) {
        continue;
      }
      tabs.push(t);
    }
    const targetWs = resolveWorkspaceTarget(win, g.workspace, wsId);
    const cache = getExistingForWs(targetWs);
    const key = String(g.name || '').trim().toLowerCase();
    const isExisting = cache.lower.has(key) || cache.plannedLower.has(key);
    const minSize = isExisting || g.fromRule ? 1 : 2;
    if (!key || tabs.length < minSize) continue;
    for (const t of tabs) usedTabs.add(t);
    if (!isExisting) cache.plannedLower.add(key);
    planned.push({ name: g.name, color: g.color, tabs, targetWs });
  }

  if (planned.length === 0) {
    return { snapshotTs: null, applied: [] };
  }

  if (mode === 'groups') {
    try {
      if (!win.Services?.prefs?.getBoolPref?.('browser.tabs.groups.enabled', false)) {
        win.Services?.prefs?.setBoolPref?.('browser.tabs.groups.enabled', true);
      }
    } catch {
      /* ignore pref errors in restricted contexts */
    }
    installWindowSyncPatch(win);
  }

  const originalOrder = captureOriginalOrder(win, wsId);
  const snapshot = {
    ts: Date.now(),
    mode,
    workspaceId: wsId,
    originalOrder,
    moves: [],
    createdGroups: [],
  };
  for (const g of planned) {
    for (const t of g.tabs) {
      snapshot.moves.push({
        tab: t,
        wasPinned: !!t.pinned,
        origWorkspaceId: t.getAttribute?.('zen-workspace-id') || wsId,
        prevSibling: t.previousElementSibling || null,
        nextSibling: t.nextElementSibling || null,
      });
    }
  }

  const applied = [];
  try {
    for (const g of planned) {
      const targetWs = g.targetWs;
      const wsEl = getWorkspaceElement(win, targetWs);
      const { list: existingList } = getExistingForWs(targetWs);

      // Route tabs to target workspace first when moving across workspaces.
      if (targetWs && targetWs !== wsId) {
        for (const t of g.tabs) t.setAttribute?.('zen-workspace-id', targetWs);
        if (typeof win.gZenWorkspaces?.moveTabsToWorkspace === 'function') {
          win.gZenWorkspaces.moveTabsToWorkspace(g.tabs, targetWs);
        }
      }

      const existing = existingList.find((x) => x.name.toLowerCase() === g.name.toLowerCase())?.el;

      if (mode === 'folders') {
        if (existing) {
          for (const t of g.tabs) {
            win.gBrowser.pinTab?.(t);
            if (targetWs) t.setAttribute?.('zen-workspace-id', targetWs);
          }
          if (typeof existing.addTabs === 'function') {
            existing.addTabs(g.tabs);
          } else {
            for (const t of g.tabs) win.gBrowser.moveTabToExistingGroup?.(t, existing);
          }
          for (const t of g.tabs) {
            win.gBrowser.TabStateFlusher?.flush?.(t.linkedBrowser);
          }
          if (existing.collapsed) maybeHibernateTabs(win, g.tabs, hibernateCollapsed);
          applied.push({ groupId: existing.id, count: g.tabs.length, workspaceId: targetWs });
        } else {
          const folder = win.gZenFolders.createFolder(g.tabs, {
            label: g.name,
            workspaceId: targetWs,
            collapsed: !!collapseNew,
          });
          snapshot.createdGroups.push(folder);
          existingList.push({ id: folder.id, name: g.name, el: folder });
          if (collapseNew) maybeHibernateTabs(win, g.tabs, hibernateCollapsed);
          applied.push({ groupId: folder.id, count: g.tabs.length, workspaceId: targetWs });
        }
      } else {
        if (existing) {
          const wasCollapsed = !!existing.hasAttribute?.('collapsed') || !!existing.collapsed;
          if (wasCollapsed) existing.collapsed = false;
          for (const t of g.tabs) {
            win.gBrowser.moveTabToExistingGroup?.(t, existing);
          }
          if (wasCollapsed) {
            if (typeof win.setTimeout === 'function') {
              win.setTimeout(() => {
                if (existing.isConnected !== false) existing.collapsed = true;
              }, 0);
            } else {
              existing.collapsed = true;
            }
            maybeHibernateTabs(win, g.tabs, hibernateCollapsed);
          }
          applied.push({ groupId: existing.id, count: g.tabs.length, workspaceId: targetWs });
        } else {
          const anchor = wsEl?.tabsContainer?.firstChild || g.tabs[0];
          const grp = win.gBrowser.addTabGroup(g.tabs, {
            label: g.name,
            color: g.color,
            insertBefore: anchor,
          });
          if (grp) {
            if (targetWs) grp.setAttribute?.('zen-workspace-id', targetWs);
            if (g.color) grp.color = g.color;
            if (collapseNew) grp.collapsed = true;
            snapshot.createdGroups.push(grp);
            existingList.push({ id: grp.id, name: g.name, color: g.color, el: grp });
            if (collapseNew) maybeHibernateTabs(win, g.tabs, hibernateCollapsed);
            applied.push({ groupId: grp.id, count: g.tabs.length, workspaceId: targetWs });
          }
        }
      }
    }

    win.gZenWorkspaces?.updateTabsContainers?.();
    const ring = getRing(win);
    ring.push(snapshot);
    if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);
    const disk = await readDiskSnapshots(win);
    disk.push(serializeSnapshot(win, snapshot));
    await writeDiskSnapshots(win, disk);
    return { snapshotTs: snapshot.ts, applied };
  } catch (err) {
    await restoreZenSnapshot(win, snapshot).catch(() => {});
    throw err;
  }
}

async function restoreZenSnapshot(win, snap) {
  const movedTabs = new Set();
  for (const m of snap.moves) {
    const t = m.tab;
    if (!t || t.isConnected === false) continue;
    movedTabs.add(t);
    if (t.group) {
      win.gBrowser.ungroupTab?.(t);
    }
    if (!m.wasPinned && t.pinned) {
      win.gBrowser.unpinTab?.(t);
    }
    const targetWs = m.origWorkspaceId || snap.workspaceId;
    if (targetWs && t.getAttribute?.('zen-workspace-id') !== targetWs) {
      t.setAttribute?.('zen-workspace-id', targetWs);
      win.gZenWorkspaces?.moveTabToWorkspace?.(t, targetWs);
    }
  }

  for (const grp of snap.createdGroups) {
    if (!grp || grp.isConnected === false) continue;
    const realTabs = Array.from(grp.tabs || []).filter((t) => !t?.hasAttribute?.('zen-empty-tab'));
    if (realTabs.length === 0) {
      if (grp.isZenFolder && typeof grp.delete === 'function') {
        await grp.delete();
      } else if (typeof win.gBrowser.removeTabGroup === 'function') {
        await win.gBrowser.removeTabGroup(grp);
      } else {
        grp.remove?.();
      }
    }
  }

  // Restore original relative tab order from right to left.
  const order = (snap.originalOrder || []).filter((t) => t && t.isConnected !== false && !t.pinned);
  for (let i = order.length - 1; i >= 0; i--) {
    const tab = order[i];
    if (!movedTabs.has(tab)) continue;
    try {
      const nextTab = order.slice(i + 1).find((candidate) => candidate !== tab && candidate.isConnected !== false);
      if (nextTab && typeof win.gBrowser.moveTabBefore === 'function') {
        win.gBrowser.moveTabBefore(tab, nextTab);
      } else {
        const prevTab = [...order.slice(0, i)].reverse().find((candidate) => candidate !== tab && candidate.isConnected !== false);
        if (prevTab && typeof win.gBrowser.moveTabAfter === 'function') {
          win.gBrowser.moveTabAfter(tab, prevTab);
        }
      }
    } catch {
      /* best-effort tab reordering */
    }
  }

  win.gZenWorkspaces?.updateTabsContainers?.();
}

async function restoreDiskSnapshot(win, diskSnap) {
  const allTabs = Array.from(win?.gBrowser?.tabs || []).filter((t) => t && t.isConnected !== false);
  for (const m of diskSnap.moves || []) {
    const t = allTabs.find((cand) => getTabUrl(win, cand) === m.url && (!m.title || getTabTitle(cand) === m.title));
    if (!t) continue;
    if (t.group) win.gBrowser.ungroupTab?.(t);
    if (!m.wasPinned && t.pinned) win.gBrowser.unpinTab?.(t);
    const targetWs = m.origWorkspaceId || diskSnap.workspaceId;
    if (targetWs && t.getAttribute?.('zen-workspace-id') !== targetWs) {
      t.setAttribute?.('zen-workspace-id', targetWs);
      win.gZenWorkspaces?.moveTabToWorkspace?.(t, targetWs);
    }
  }
  const namesLower = new Set((diskSnap.createdGroupNames || []).map((n) => n.toLowerCase()));
  if (namesLower.size) {
    const groups = collectExistingGroups(win, diskSnap.workspaceId, diskSnap.mode || 'folders');
    for (const g of groups) {
      if (!namesLower.has(g.name.toLowerCase())) continue;
      const realTabs = Array.from(g.el?.tabs || []).filter((t) => !t?.hasAttribute?.('zen-empty-tab'));
      if (realTabs.length === 0) {
        if (g.el?.isZenFolder && typeof g.el.delete === 'function') await g.el.delete();
        else if (typeof win.gBrowser.removeTabGroup === 'function') await win.gBrowser.removeTabGroup(g.el);
        else g.el?.remove?.();
      }
    }
  }
  win.gZenWorkspaces?.updateTabsContainers?.();
}

function collectUndoneGroupMeta(win, snap) {
  const groups = [];
  for (const grp of snap.createdGroups || []) {
    const list = [];
    for (const t of Array.from(grp?.tabs || [])) {
      if (!t || t.isConnected === false || t.hasAttribute?.('zen-empty-tab')) continue;
      const url = getTabUrl(win, t);
      const domain = cleanDomain(url);
      const title = cleanTitle(getTabTitle(t), domain);
      if (title || domain) list.push({ title, domain });
    }
    if (list.length >= 2) groups.push(list);
  }
  return groups;
}

export async function rollbackZenState(win) {
  if (!win?.gBrowser) throw new Error('Zen gBrowser is unavailable in this window.');
  const ring = getRing(win);
  if (ring.length) {
    const snap = ring[ring.length - 1];
    const undoneGroups = collectUndoneGroupMeta(win, snap);
    await restoreZenSnapshot(win, snap);
    ring.pop();
    const disk = await readDiskSnapshots(win);
    if (disk.length) {
      const next = disk.filter((d) => d.ts !== snap.ts);
      await writeDiskSnapshots(win, next.length === disk.length ? disk.slice(0, -1) : next);
    }
    return { ok: true, restored: true, ts: snap.ts, undoneGroups };
  }

  const disk = await readDiskSnapshots(win);
  if (!disk.length) return { ok: true, restored: false, reason: 'no snapshots' };
  const last = disk[disk.length - 1];
  await restoreDiskSnapshot(win, last);
  await writeDiskSnapshots(win, disk.slice(0, -1));
  return { ok: true, restored: true, ts: last.ts, fromDisk: true, undoneGroups: [] };
}

export function listZenSnapshots(win) {
  return getRing(win).map((s) => ({
    ts: s.ts,
    mode: s.mode,
    workspaceId: s.workspaceId,
    tabs: s.moves.length,
  }));
}

export function closeDuplicateZenTabs(win, tabById, closeIds = []) {
  let closed = 0;
  for (const id of closeIds) {
    const t = tabById?.get(id);
    if (!t || t.isConnected === false || t.pinned || t === win?.gBrowser?.selectedTab) continue;
    try {
      win.gBrowser.removeTab(t);
      closed++;
    } catch {
      /* ignore undeletable tab */
    }
  }
  return closed;
}

// Deletes empty Zen Folders/Tab Groups and optionally merges duplicate-named ones in active workspace.
export async function cleanupZenFolders(win, { workspaceId = null, mode = 'folders', mergeDuplicates = true } = {}) {
  if (!win?.gBrowser) throw new Error('Zen gBrowser is unavailable in this window.');
  const wsId = workspaceId ?? getActiveWorkspaceId(win);
  const wsEl = getWorkspaceElement(win, wsId);
  let removedEmpty = 0;
  let merged = 0;

  const listNodes = () =>
    mode === 'folders'
      ? Array.from(wsEl?.pinnedTabsContainer?.querySelectorAll?.('zen-folder') ?? win.document?.querySelectorAll?.('zen-folder') ?? [])
      : Array.from(wsEl?.tabsContainer?.querySelectorAll?.('tab-group') ?? win.document?.querySelectorAll?.('tab-group') ?? []);

  const byName = new Map();
  for (const el of listNodes()) {
    if (!el || el.isConnected === false) continue;
    if (el.tagName?.toLowerCase?.() === 'zen-workspace-collapsible-pins') continue;
    if (mode === 'groups' && (el.isZenFolder || el.hasAttribute?.('split-view-group'))) continue;
    if (wsId && el.getAttribute?.('zen-workspace-id') && el.getAttribute('zen-workspace-id') !== wsId) continue;

    const realTabs = Array.from(el.tabs || []).filter((t) => t && t.isConnected !== false && !t.hasAttribute?.('zen-empty-tab'));
    if (realTabs.length === 0) {
      if (el.isZenFolder && typeof el.delete === 'function') await el.delete();
      else if (typeof win.gBrowser.removeTabGroup === 'function') await win.gBrowser.removeTabGroup(el);
      else el.remove?.();
      removedEmpty++;
      continue;
    }

    if (mergeDuplicates) {
      const key = getGroupLabel(el).toLowerCase();
      if (!key) continue;
      if (!byName.has(key)) {
        byName.set(key, el);
      } else {
        const primary = byName.get(key);
        if (typeof primary.addTabs === 'function') primary.addTabs(realTabs);
        else for (const t of realTabs) win.gBrowser.moveTabToExistingGroup?.(t, primary);
        win.gBrowser.tabContainer?._invalidateCachedTabs?.();
        if (el.isZenFolder && typeof el.delete === 'function') await el.delete();
        else if (typeof win.gBrowser.removeTabGroup === 'function') await win.gBrowser.removeTabGroup(el);
        else el.remove?.();
        if (el.isConnected) {
          const leftoverReal = Array.from(el.tabs || []).filter((t) => t && t.isConnected !== false && !t.hasAttribute?.('zen-empty-tab'));
          if (leftoverReal.length === 0) el.remove?.();
        }
        merged++;
      }
    }
  }

  if (removedEmpty || merged) win.gZenWorkspaces?.updateTabsContainers?.();
  return { removedEmpty, merged };
}
