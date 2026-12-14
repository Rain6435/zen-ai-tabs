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

export function captureZenState(win, { mode = 'folders' } = {}) {
  if (!win?.gBrowser) {
    throw new Error('Zen gBrowser is unavailable in this window.');
  }
  const workspaceId = getActiveWorkspaceId(win);
  const tabs = [];
  const tabById = new Map();
  let nextId = 1;

  for (const tab of Array.from(win.gBrowser.tabs || [])) {
    if (!isEligibleZenTab(win, tab, workspaceId)) continue;
    const id = nextId++;
    const url = getTabUrl(win, tab);
    const title = getTabTitle(tab);
    tabById.set(id, tab);
    tabs.push({ id, url, title });
  }

  const existingGroups = collectExistingGroups(win, workspaceId, mode);
  return {
    workspaceId,
    mode,
    tabs,
    compressed: compressTabs(tabs),
    tabById,
    existingGroups,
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

export async function applyZenGroupDiff(
  win,
  diff,
  tabById,
  { mode = 'folders', workspaceId = null, collapseNew = false } = {}
) {
  if (!win?.gBrowser) throw new Error('Zen gBrowser is unavailable in this window.');
  if (mode === 'folders' && typeof win.gZenFolders?.createFolder !== 'function') {
    throw new Error('Zen Folders API (gZenFolders.createFolder) is unavailable; switch grouping mode to Unpinned Tab Groups.');
  }

  const wsId = workspaceId ?? getActiveWorkspaceId(win);
  const wsEl = getWorkspaceElement(win, wsId);
  const existingList = collectExistingGroups(win, wsId, mode);
  const existingByLower = new Map(existingList.map((g) => [g.name.toLowerCase(), g]));
  const plannedNewNames = new Set();
  const usedTabs = new Set();
  const planned = [];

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
    const key = String(g.name || '').trim().toLowerCase();
    const isExisting = existingByLower.has(key) || plannedNewNames.has(key);
    const minSize = isExisting ? 1 : 2;
    if (!key || tabs.length < minSize) continue;
    for (const t of tabs) usedTabs.add(t);
    if (!isExisting) plannedNewNames.add(key);
    planned.push({ name: g.name, color: g.color, tabs });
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
        prevSibling: t.previousElementSibling || null,
        nextSibling: t.nextElementSibling || null,
      });
    }
  }

  const applied = [];
  try {
    for (const g of planned) {
      const existing = existingList.find((x) => x.name.toLowerCase() === g.name.toLowerCase())?.el;

      if (mode === 'folders') {
        if (existing) {
          for (const t of g.tabs) {
            win.gBrowser.pinTab?.(t);
            if (wsId) t.setAttribute?.('zen-workspace-id', wsId);
          }
          if (typeof existing.addTabs === 'function') {
            existing.addTabs(g.tabs);
          } else {
            for (const t of g.tabs) win.gBrowser.moveTabToExistingGroup?.(t, existing);
          }
          for (const t of g.tabs) {
            win.gBrowser.TabStateFlusher?.flush?.(t.linkedBrowser);
          }
          applied.push({ groupId: existing.id, count: g.tabs.length });
        } else {
          const folder = win.gZenFolders.createFolder(g.tabs, {
            label: g.name,
            workspaceId: wsId,
            collapsed: !!collapseNew,
          });
          snapshot.createdGroups.push(folder);
          existingList.push({ id: folder.id, name: g.name, el: folder });
          applied.push({ groupId: folder.id, count: g.tabs.length });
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
          }
          applied.push({ groupId: existing.id, count: g.tabs.length });
        } else {
          const anchor = wsEl?.tabsContainer?.firstChild || g.tabs[0];
          const grp = win.gBrowser.addTabGroup(g.tabs, {
            label: g.name,
            color: g.color,
            insertBefore: anchor,
          });
          if (grp) {
            if (wsId) grp.setAttribute?.('zen-workspace-id', wsId);
            if (g.color) grp.color = g.color;
            if (collapseNew) grp.collapsed = true;
            snapshot.createdGroups.push(grp);
            existingList.push({ id: grp.id, name: g.name, color: g.color, el: grp });
            applied.push({ groupId: grp.id, count: g.tabs.length });
          }
        }
      }
    }

    win.gZenWorkspaces?.updateTabsContainers?.();
    const ring = getRing(win);
    ring.push(snapshot);
    if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);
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
    if (snap.workspaceId) {
      t.setAttribute?.('zen-workspace-id', snap.workspaceId);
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

export async function rollbackZenState(win) {
  if (!win?.gBrowser) throw new Error('Zen gBrowser is unavailable in this window.');
  const ring = getRing(win);
  if (!ring.length) return { ok: true, restored: false, reason: 'no snapshots' };
  const snap = ring[ring.length - 1];
  await restoreZenSnapshot(win, snap);
  ring.pop();
  return { ok: true, restored: true, ts: snap.ts };
}

export function listZenSnapshots(win) {
  return getRing(win).map((s) => ({
    ts: s.ts,
    mode: s.mode,
    workspaceId: s.workspaceId,
    tabs: s.moves.length,
  }));
}
