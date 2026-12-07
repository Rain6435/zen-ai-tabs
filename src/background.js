import { callProvider, validateGroups, DEFAULT_MODELS } from './adapters/aiProvider.js';
import { classifyLocal } from './adapters/localFirefox.js';
import { toPromptLines } from './core/sanitize.js';
import { withLock, captureSanitizedState, applyGroupDiff, rollbackLastState, listSnapshots } from './core/tabManager.js';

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
  return { provider, apiKey: credential, model };
}

async function tidy(windowId) {
  const { provider, apiKey, model } = await loadSettings();
  const needsKey = provider !== 'local';
  if (needsKey && (!apiKey || (typeof apiKey === 'object' && !apiKey.token))) {
    throw new Error(`No API key set for ${provider}`);
  }

  const t0 = performance.now();
  const state = await captureSanitizedState(windowId);
  const t1 = performance.now();
  if (state.tabs.length === 0 || (state.tabs.length < 2 && state.existingGroups.length === 0)) {
    return { ok: true, groups: 0, tabs: 0, msg: 'Nothing to group' };
  }

  const existingNames = state.existingGroups.map((g) => g.name);
  const allowed = new Set(state.tabs.map((t) => t.id));
  const raw =
    provider === 'local'
      ? await classifyLocal(state.compressed, existingNames)
      : await callProvider(provider, state.compressed, apiKey, model, state.existingGroups);
  const t2 = performance.now();
  const { groups, dropped } = validateGroups(raw, allowed, existingNames);

  if (groups.length === 0) {
    return {
      ok: true,
      groups: 0,
      tabs: 0,
      dropped,
      msg: 'No matching groups found',
      timings: { sanitizeMs: t1 - t0, apiMs: t2 - t1, applyMs: 0, totalMs: t2 - t0 },
    };
  }

  const result = await applyGroupDiff({ groups }, windowId);
  const t3 = performance.now();

  const tabsGrouped = result.applied.reduce((n, g) => n + g.count, 0);
  return {
    ok: true,
    groups: result.applied.length,
    tabs: tabsGrouped,
    dropped,
    promptTokensApprox: Math.ceil(toPromptLines(state.compressed).length / 4),
    timings: { sanitizeMs: t1 - t0, apiMs: t2 - t1, applyMs: t3 - t2, totalMs: t3 - t0 },
  };
}

browser.runtime.onMessage.addListener((msg) => {
  switch (msg?.type) {
    case 'tidy':
      return withLock(() => tidy(msg.windowId)).catch((e) => ({ ok: false, error: e.message || String(e) }));
    case 'undo':
      return withLock(() => rollbackLastState()).catch((e) => ({ ok: false, error: e.message || String(e) }));
    case 'snapshots':
      return listSnapshots();
    default:
      return undefined;
  }
});
