import { callProvider, validateGroups, DEFAULT_MODELS, DEFAULT_ENDPOINTS } from './adapters/aiProvider.js';
import { toPromptLines } from './core/sanitize.js';
import { applyRules, mergeGroupPlans, findDuplicateTabs } from './core/rules.js';
import {
  withLock,
  captureSanitizedState,
  applyGroupDiff,
  rollbackLastState,
  listSnapshots,
  closeDuplicateTabs,
} from './core/tabManager.js';

async function loadSettings() {
  const { settings = {} } = await browser.storage.local.get('settings');
  const provider = settings.provider || 'gemini';
  let credential = settings.keys?.[provider] || '';
  if (provider === 'claude' && settings.claudeAuth === 'oauth') {
    const o = settings.oauth || {};
    if (!o.accessToken) throw new Error('No Claude OAuth token saved. Paste ~/.claude/.credentials.json in the popup.');
    if (o.expiresAt && o.expiresAt < Date.now()) {
      throw new Error('Claude OAuth token expired. Run `claude` to re-authenticate, then re-copy ~/.claude/.credentials.json.');
    }
    credential = { type: 'oauth', token: o.accessToken };
  }
  let model = settings.models?.[provider] || DEFAULT_MODELS[provider];
  // Haiku 5.5 rejects Claude OAuth tokens without Claude Code headers; Haiku 4.5 accepts them.
  if (provider === 'claude' && credential?.type === 'oauth' && !settings.models?.claude) {
    model = DEFAULT_MODELS.claudeOauth;
  }
  return {
    provider,
    apiKey: credential,
    model,
    endpoint: provider === 'custom' ? (settings.customEndpoint || DEFAULT_ENDPOINTS.custom) : '',
    rules: settings.rules || '',
    customPrompt: settings.customPrompt || '',
    collapseNew: !!settings.collapseNew,
    hibernateCollapsed: !!settings.hibernateCollapsed,
    autoTidyThreshold: Math.max(0, Number(settings.autoTidyThreshold) || 0),
    previewBeforeApply: !!settings.previewBeforeApply,
  };
}

function hasCredential(provider, apiKey) {
  if (provider === 'custom') return true;
  if (!apiKey) return false;
  if (typeof apiKey === 'object') return !!apiKey.token;
  return true;
}

async function planGroups(windowId) {
  const cfg = await loadSettings();
  const { provider, apiKey, model, endpoint, rules, customPrompt } = cfg;
  if (!rules.trim() && !hasCredential(provider, apiKey)) {
    throw new Error(`No API key set for ${provider}`);
  }

  const t0 = performance.now();
  const state = await captureSanitizedState(windowId);
  const t1 = performance.now();
  if (state.tabs.length === 0 || (state.tabs.length < 2 && state.existingGroups.length === 0 && !rules.trim())) {
    return {
      ok: true,
      windowId,
      groups: [],
      dropped: 0,
      msg: 'Nothing to group',
      timings: { sanitizeMs: t1 - t0, apiMs: 0, totalMs: t1 - t0 },
      cfg,
    };
  }

  const { matchedGroups, remaining } = applyRules(state.compressed, state.existingGroups, rules);
  let aiGroups = [];
  let dropped = 0;
  let t2 = t1;

  const canGroupRemaining =
    remaining.length >= 2 || (remaining.length === 1 && (state.existingGroups.length > 0 || matchedGroups.length > 0));
  if (canGroupRemaining) {
    if (!hasCredential(provider, apiKey)) {
      if (matchedGroups.length === 0) {
        throw new Error(`No API key set for ${provider}`);
      }
    } else {
      const existingWithRules = [
        ...state.existingGroups,
        ...matchedGroups.map((g) => ({ name: g.name, color: g.color })),
      ];
      const raw = await callProvider(provider, remaining, apiKey, model, existingWithRules, {
        customPrompt,
        endpoint,
      });
      t2 = performance.now();
      const remainingAllowed = new Set(remaining.map((t) => t.id));
      const res = validateGroups(raw, remainingAllowed, existingWithRules.map((g) => g.name));
      aiGroups = res.groups;
      dropped = res.dropped;
    }
  }

  const groups = mergeGroupPlans(matchedGroups, aiGroups);
  return {
    ok: true,
    windowId,
    groups,
    dropped,
    tabs: state.tabs.map((t) => ({ id: t.id, title: t.title || '', url: t.url || '' })),
    promptTokensApprox: Math.ceil(toPromptLines(remaining).length / 4),
    timings: { sanitizeMs: t1 - t0, apiMs: t2 - t1, totalMs: t2 - t0 },
    cfg,
  };
}

async function applyPlannedGroups(windowId, groups, cfgOverride = null) {
  if (!groups || groups.length === 0) {
    return { ok: true, groups: 0, tabs: 0, msg: 'No matching groups found' };
  }
  const cfg = cfgOverride || (await loadSettings());
  const t0 = performance.now();
  const result = await applyGroupDiff({ groups }, windowId, {
    collapseNew: cfg.collapseNew,
    hibernateCollapsed: cfg.hibernateCollapsed,
  });
  const t1 = performance.now();
  const tabsGrouped = result.applied.reduce((n, g) => n + g.count, 0);
  return {
    ok: true,
    groups: result.applied.length,
    tabs: tabsGrouped,
    hibernated: result.hibernated || 0,
    applyMs: t1 - t0,
  };
}

async function tidy(windowId) {
  const plan = await planGroups(windowId);
  if (!plan.groups.length) {
    return {
      ok: true,
      groups: 0,
      tabs: 0,
      dropped: plan.dropped,
      msg: plan.msg || 'No matching groups found',
      timings: { ...plan.timings, applyMs: 0 },
    };
  }
  const applied = await applyPlannedGroups(windowId, plan.groups, plan.cfg);
  return {
    ...applied,
    dropped: plan.dropped,
    promptTokensApprox: plan.promptTokensApprox,
    timings: {
      sanitizeMs: plan.timings.sanitizeMs,
      apiMs: plan.timings.apiMs,
      applyMs: applied.applyMs,
      totalMs: plan.timings.totalMs + applied.applyMs,
    },
  };
}

async function findDups(windowId) {
  const tabs = await browser.tabs.query({ windowId });
  const activeId = tabs.find((t) => t.active)?.id ?? null;
  const nonPinned = tabs.filter((t) => !t.pinned);
  return { ok: true, ...findDuplicateTabs(nonPinned, { activeId }) };
}

const autoTidyTimers = new Map();

function scheduleAutoTidy(windowId) {
  if (windowId == null || windowId < 0) return;
  if (autoTidyTimers.has(windowId)) clearTimeout(autoTidyTimers.get(windowId));
  autoTidyTimers.set(
    windowId,
    setTimeout(async () => {
      autoTidyTimers.delete(windowId);
      try {
        const cfg = await loadSettings();
        if (!cfg.autoTidyThreshold) return;
        const tabs = await browser.tabs.query({ windowId });
        const ungrouped = tabs.filter((t) => !t.pinned && (t.groupId === -1 || t.groupId == null));
        if (ungrouped.length < cfg.autoTidyThreshold) return;
        await withLock(() => tidy(windowId));
      } catch {
        /* background auto-tidy never surfaces unhandled rejections */
      }
    }, 1500),
  );
}

if (globalThis.browser?.tabs?.onCreated) {
  browser.tabs.onCreated.addListener((tab) => {
    if (tab && !tab.pinned && !tab.incognito && tab.url && !tab.url.startsWith('about:blank')) {
      scheduleAutoTidy(tab.windowId);
    }
  });
}

if (globalThis.browser?.tabs?.onUpdated) {
  browser.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (changeInfo.status === 'complete' && tab && !tab.pinned && !tab.incognito) {
      scheduleAutoTidy(tab.windowId);
    }
  });
}

if (globalThis.browser?.runtime?.onMessage) {
  browser.runtime.onMessage.addListener((msg) => {
    switch (msg?.type) {
      case 'tidy':
        return withLock(() => tidy(msg.windowId)).catch((e) => ({ ok: false, error: e.message || String(e) }));
      case 'plan':
        return withLock(() => planGroups(msg.windowId))
          .then(({ cfg: _cfg, ...rest }) => rest)
          .catch((e) => ({ ok: false, error: e.message || String(e) }));
      case 'apply':
        return withLock(() => applyPlannedGroups(msg.windowId, msg.groups)).catch((e) => ({
          ok: false,
          error: e.message || String(e),
        }));
      case 'dups':
        return findDups(msg.windowId).catch((e) => ({ ok: false, error: e.message || String(e) }));
      case 'closeDups':
        return withLock(async () => {
          let ids = msg.tabIds;
          if (!ids) {
            const found = await findDups(msg.windowId);
            ids = found.closeIds;
          }
          const res = await closeDuplicateTabs(ids);
          return { ok: true, ...res };
        }).catch((e) => ({ ok: false, error: e.message || String(e) }));
      case 'undo':
        return withLock(() => rollbackLastState()).catch((e) => ({ ok: false, error: e.message || String(e) }));
      case 'snapshots':
        return listSnapshots();
      default:
        return undefined;
    }
  });
}
