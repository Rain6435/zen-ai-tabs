import { DEFAULT_MODELS, DEFAULT_ENDPOINTS } from '../adapters/aiProvider.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
let saveChain = Promise.resolve();
let keyDirty = false;
let pendingPreview = null;
let pendingDupIds = null;

const COLOR_HEX = {
  grey: '#8e8e93',
  blue: '#3b82f6',
  red: '#ef4444',
  yellow: '#eab308',
  green: '#22c55e',
  pink: '#ec4899',
  purple: '#a855f7',
  cyan: '#06b6d4',
  orange: '#f97316',
};

// state: '' | 'ok' | 'err' | 'busy' (true is accepted as 'err')
function setStatus(text, state = '') {
  statusEl.textContent = text;
  statusEl.dataset.state = state === true ? 'err' : state;
}

async function loadSettings() {
  const { settings = {} } = await browser.storage.local.get('settings');
  return settings;
}

function saveSettings(patchOrFn) {
  const run = saveChain.then(async () => {
    const s = await loadSettings();
    const patch = typeof patchOrFn === 'function' ? patchOrFn(s) : patchOrFn;
    if (!patch) return s;
    const next = { ...s, ...patch };
    await browser.storage.local.set({ settings: next });
    return next;
  });
  saveChain = run.catch(() => {});
  return run;
}

async function requestEndpointPermission(rawUrl) {
  if (!rawUrl || !globalThis.browser?.permissions?.request) return true;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
    return await browser.permissions.request({ origins: [`${u.origin}/*`] });
  } catch {
    return true;
  }
}

async function refreshFields() {
  const s = await loadSettings();
  const p = s.provider || 'gemini';
  const isClaude = p === 'claude';
  const isCustom = p === 'custom';
  const oauthOn = isClaude && s.claudeAuth === 'oauth';

  $('provider').value = p;
  $('endpointField').hidden = !isCustom;
  $('endpoint').value = s.customEndpoint || '';
  $('endpoint').placeholder = DEFAULT_ENDPOINTS.custom;

  $('key').value = oauthOn ? '' : s.keys?.[p] || '';
  $('key').placeholder = oauthOn
    ? 'OAuth token saved (paste to replace)'
    : isCustom
      ? 'Optional (leave blank for Ollama)'
      : 'API key';
  $('keyHint').textContent = isCustom
    ? 'Optional Bearer token for remote servers; blank for local Ollama.'
    : 'Stored locally in this browser only.';

  $('model').value = s.models?.[p] || '';
  $('model').placeholder = oauthOn ? DEFAULT_MODELS.claudeOauth : (DEFAULT_MODELS[p] || '');
  keyDirty = false;

  $('oauthRow').hidden = !isClaude;
  $('oauthToggle').checked = oauthOn;
  const info = $('oauthInfo');
  info.hidden = !oauthOn;
  if (oauthOn) {
    const exp = s.oauth?.expiresAt;
    info.textContent = exp
      ? `OAuth token expires ${new Date(exp).toLocaleString()}`
      : 'OAuth token saved (no expiry recorded)';
  }

  $('previewToggle').checked = !!s.previewBeforeApply;
  $('collapseToggle').checked = !!s.collapseNew;
  $('hibernateToggle').checked = !!s.hibernateCollapsed;
  $('rules').value = s.rules || '';
  $('customPrompt').value = s.customPrompt || '';
  $('autoTidyThreshold').value = s.autoTidyThreshold ? String(s.autoTidyThreshold) : '';
}

// Accepts either raw sk-ant-oat01-* accessToken or full ~/.claude/.credentials.json.
function parseOauthPaste(text) {
  const trimmed = String(text || '').trim();
  try {
    const parsed = JSON.parse(trimmed);
    const o = parsed?.claudeAiOauth ?? parsed?.oauth;
    if (o?.accessToken) return { accessToken: o.accessToken.trim(), expiresAt: o.expiresAt ?? null };
  } catch {
    /* not JSON: check raw OAuth token format */
  }
  if (/^sk-ant-oat\d*-/i.test(trimmed)) {
    return { accessToken: trimmed, expiresAt: null };
  }
  return null;
}

async function flushInputs({ refresh = false } = {}) {
  let savedOauth = false;
  const modelVal = $('model').value.trim();
  const keyVal = $('key').value.trim();
  const oauthChecked = $('oauthToggle').checked;
  const endpointVal = $('endpoint').value.trim();
  const rulesVal = $('rules').value;
  const customPromptVal = $('customPrompt').value;
  const autoTidyVal = Math.max(0, parseInt($('autoTidyThreshold').value || '0', 10) || 0);
  const previewVal = $('previewToggle').checked;
  const collapseVal = $('collapseToggle').checked;
  const hibernateVal = $('hibernateToggle').checked;
  const dirty = keyDirty;
  keyDirty = false;

  await saveSettings((s) => {
    const curProvider = s.provider || 'gemini';
    const patch = {};
    const prevModel = s.models?.[curProvider] || '';
    if (modelVal !== prevModel) {
      const nextModels = { ...(s.models || {}) };
      if (modelVal) nextModels[curProvider] = modelVal;
      else delete nextModels[curProvider];
      patch.models = nextModels;
    }
    if (curProvider === 'custom' && endpointVal !== (s.customEndpoint || '')) {
      patch.customEndpoint = endpointVal;
    }
    if (rulesVal !== (s.rules || '')) patch.rules = rulesVal;
    if (customPromptVal !== (s.customPrompt || '')) patch.customPrompt = customPromptVal;
    if (autoTidyVal !== (Number(s.autoTidyThreshold) || 0)) patch.autoTidyThreshold = autoTidyVal;
    if (previewVal !== !!s.previewBeforeApply) patch.previewBeforeApply = previewVal;
    if (collapseVal !== !!s.collapseNew) patch.collapseNew = collapseVal;
    if (hibernateVal !== !!s.hibernateCollapsed) patch.hibernateCollapsed = hibernateVal;

    if (dirty) {
      if (!keyVal) {
        if (curProvider === 'claude' && s.claudeAuth === 'oauth') {
          patch.oauth = {};
        } else {
          const nextKeys = { ...(s.keys || {}) };
          delete nextKeys[curProvider];
          patch.keys = nextKeys;
        }
      } else if (curProvider === 'claude') {
        const oauth = parseOauthPaste(keyVal);
        if (oauth) {
          patch.claudeAuth = 'oauth';
          patch.oauth = oauth;
          savedOauth = true;
        } else if (oauthChecked) {
          patch.claudeAuth = 'oauth';
          patch.oauth = { accessToken: keyVal, expiresAt: null };
          savedOauth = true;
        } else {
          patch.claudeAuth = 'apikey';
          patch.keys = { ...(s.keys || {}), claude: keyVal };
        }
      } else {
        patch.keys = { ...(s.keys || {}), [curProvider]: keyVal };
      }
    }
    return Object.keys(patch).length ? patch : null;
  });

  if (savedOauth) setStatus('Claude OAuth token saved');
  if (refresh && dirty) await refreshFields();
}

$('provider').addEventListener('change', async (e) => {
  await flushInputs({ refresh: false });
  await saveSettings({ provider: e.target.value });
  await refreshFields();
});

$('key').addEventListener('input', () => {
  keyDirty = true;
});

$('key').addEventListener('change', async () => {
  await flushInputs({ refresh: true });
});

$('endpoint').addEventListener('change', async () => {
  await flushInputs({ refresh: false });
  await requestEndpointPermission($('endpoint').value);
});

$('oauthToggle').addEventListener('change', async (e) => {
  await saveSettings({ claudeAuth: e.target.checked ? 'oauth' : 'apikey' });
  await refreshFields();
});

$('model').addEventListener('change', () => flushInputs({ refresh: false }));
$('previewToggle').addEventListener('change', () => flushInputs({ refresh: false }));
$('collapseToggle').addEventListener('change', () => flushInputs({ refresh: false }));
$('hibernateToggle').addEventListener('change', () => flushInputs({ refresh: false }));
$('rules').addEventListener('change', () => flushInputs({ refresh: false }));
$('customPrompt').addEventListener('change', () => flushInputs({ refresh: false }));
$('autoTidyThreshold').addEventListener('change', () => flushInputs({ refresh: false }));

function setBusy(busy) {
  $('tidy').disabled = busy;
  $('undo').disabled = busy;
  $('findDups').disabled = busy;
  $('applyPreview').disabled = busy;
  $('closeDups').disabled = busy;
}

function hidePreview() {
  pendingPreview = null;
  $('previewCard').hidden = true;
  $('previewList').replaceChildren();
}

function hideDups() {
  pendingDupIds = null;
  $('dupsCard').hidden = true;
  $('dupsSummary').textContent = '';
}

function renderPreview(plan) {
  pendingPreview = plan;
  const list = $('previewList');
  list.replaceChildren();
  const titleById = new Map((plan.tabs || []).map((t) => [t.id, t.title || t.url || String(t.id)]));

  plan.groups.forEach((g, idx) => {
    const row = document.createElement('div');
    row.className = 'preview-row';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = true;
    cb.dataset.index = String(idx);

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = COLOR_HEX[g.color] || COLOR_HEX.blue;

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'preview-name';
    nameInput.value = g.name;
    nameInput.dataset.index = String(idx);
    nameInput.title = g.tabIds.map((id) => titleById.get(id) || id).join('\n');

    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = g.fromRule ? `${g.tabIds.length} (rule)` : String(g.tabIds.length);

    row.append(cb, dot, nameInput, count);
    list.append(row);
  });

  $('previewCard').hidden = false;
}

$('tidy').addEventListener('click', async () => {
  hideDups();
  hidePreview();
  setBusy(true);
  setStatus('Grouping tabs…', 'busy');
  try {
    await flushInputs({ refresh: true });
    if ($('provider').value === 'custom' && $('endpoint').value.trim()) {
      const okPerm = await requestEndpointPermission($('endpoint').value);
      if (!okPerm) {
        setStatus('Permission denied for custom endpoint origin', 'err');
        return;
      }
    }
    const win = await browser.windows.getCurrent();
    if ($('previewToggle').checked) {
      const plan = await browser.runtime.sendMessage({ type: 'plan', windowId: win.id });
      if (!plan?.ok) return setStatus(plan?.error || 'Failed', 'err');
      if (!plan.groups?.length) return setStatus(plan.msg || 'No matching groups found');
      renderPreview(plan);
      setStatus(`Previewing ${plan.groups.length} group${plan.groups.length === 1 ? '' : 's'} — edit & apply`);
      return;
    }

    const r = await browser.runtime.sendMessage({ type: 'tidy', windowId: win.id });
    if (!r?.ok) return setStatus(r?.error || 'Failed', 'err');
    if (!r.groups) return setStatus(r.msg || 'No groups created');
    const t = r.timings;
    setStatus(
      `Created ${r.groups} group${r.groups === 1 ? '' : 's'} · ${r.tabs} tabs` +
        (r.hibernated ? ` · ${r.hibernated} hibernated` : '') +
        (r.dropped ? ` · ${r.dropped} invalid IDs dropped` : '') +
        '\n' +
        `sanitize ${t.sanitizeMs.toFixed(0)} ms · API ${t.apiMs.toFixed(0)} ms · apply ${t.applyMs.toFixed(0)} ms`,
      'ok',
    );
  } catch (e) {
    setStatus(e.message || String(e), 'err');
  } finally {
    setBusy(false);
  }
});

$('applyPreview').addEventListener('click', async () => {
  if (!pendingPreview) return;
  const rows = $('previewList').querySelectorAll('.preview-row');
  const selected = [];
  for (const row of rows) {
    const cb = row.querySelector('input[type="checkbox"]');
    const nameInput = row.querySelector('.preview-name');
    const idx = Number(cb?.dataset.index);
    const orig = pendingPreview.groups[idx];
    if (!cb?.checked || !orig) continue;
    const name = nameInput.value.trim() || orig.name;
    selected.push({ ...orig, name });
  }
  const windowId = pendingPreview.windowId;
  hidePreview();
  if (!selected.length) return setStatus('No groups selected');

  setBusy(true);
  setStatus('Applying selected groups…', 'busy');
  try {
    const r = await browser.runtime.sendMessage({ type: 'apply', windowId, groups: selected });
    if (!r?.ok) return setStatus(r?.error || 'Apply failed', 'err');
    setStatus(
      `Applied ${r.groups} group${r.groups === 1 ? '' : 's'} · ${r.tabs} tabs` +
        (r.hibernated ? ` · ${r.hibernated} hibernated` : ''),
      'ok',
    );
  } catch (e) {
    setStatus(e.message || String(e), 'err');
  } finally {
    setBusy(false);
  }
});

$('cancelPreview').addEventListener('click', () => {
  hidePreview();
  setStatus('Preview cancelled');
});

$('findDups').addEventListener('click', async () => {
  hidePreview();
  hideDups();
  setBusy(true);
  try {
    const win = await browser.windows.getCurrent();
    const r = await browser.runtime.sendMessage({ type: 'dups', windowId: win.id });
    if (!r?.ok) return setStatus(r?.error || 'Duplicate check failed', 'err');
    if (!r.closeIds?.length) return setStatus('No duplicate tabs found', 'ok');
    pendingDupIds = r.closeIds;
    $('dupsSummary').textContent = `Found ${r.closeIds.length} duplicate tab${r.closeIds.length === 1 ? '' : 's'} across ${r.duplicates.length} URL${r.duplicates.length === 1 ? '' : 's'}.`;
    $('dupsCard').hidden = false;
  } catch (e) {
    setStatus(e.message || String(e), 'err');
  } finally {
    setBusy(false);
  }
});

$('closeDups').addEventListener('click', async () => {
  if (!pendingDupIds?.length) return hideDups();
  setBusy(true);
  try {
    const win = await browser.windows.getCurrent();
    const r = await browser.runtime.sendMessage({ type: 'closeDups', windowId: win.id, tabIds: pendingDupIds });
    hideDups();
    if (!r?.ok) return setStatus(r?.error || 'Close duplicates failed', 'err');
    setStatus(`Closed ${r.closed} duplicate tab${r.closed === 1 ? '' : 's'}`, 'ok');
  } catch (e) {
    setStatus(e.message || String(e), 'err');
  } finally {
    setBusy(false);
  }
});

$('dismissDups').addEventListener('click', () => hideDups());

$('undo').addEventListener('click', async () => {
  hidePreview();
  hideDups();
  setBusy(true);
  try {
    const r = await browser.runtime.sendMessage({ type: 'undo' });
    if (!r?.ok) return setStatus(r?.error || 'Undo failed', 'err');
    setStatus(r.restored ? 'Restored previous layout' : (r.reason || 'Nothing to undo'), r.restored ? 'ok' : '');
  } catch (e) {
    setStatus(e.message || String(e), 'err');
  } finally {
    setBusy(false);
  }
});

refreshFields();
