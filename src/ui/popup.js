import { DEFAULT_MODELS } from '../adapters/aiProvider.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
let saveChain = Promise.resolve();
let keyDirty = false;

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

async function refreshFields() {
  const s = await loadSettings();
  const p = s.provider || 'gemini';
  const isClaude = p === 'claude';
  const oauthOn = isClaude && s.claudeAuth === 'oauth';
  $('provider').value = p;
  $('key').value = oauthOn ? '' : s.keys?.[p] || '';
  $('key').placeholder = oauthOn ? 'OAuth token saved (paste to replace)' : 'API key';
  $('model').value = s.models?.[p] || '';
  $('model').placeholder = oauthOn ? DEFAULT_MODELS.claudeOauth : (DEFAULT_MODELS[p] || '');
  keyDirty = false;
  const isLocal = p === 'local';
  $('keyField').hidden = isLocal;
  $('modelField').hidden = isLocal;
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
  const p = $('provider').value || 'gemini';
  const modelVal = $('model').value.trim();
  const keyVal = $('key').value.trim();
  const oauthChecked = $('oauthToggle').checked;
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

$('oauthToggle').addEventListener('change', async (e) => {
  await saveSettings({ claudeAuth: e.target.checked ? 'oauth' : 'apikey' });
  await refreshFields();
});

$('model').addEventListener('change', async () => {
  await flushInputs({ refresh: false });
});

function setBusy(busy) {
  $('tidy').disabled = busy;
  $('undo').disabled = busy;
}

$('tidy').addEventListener('click', async () => {
  const selectedProvider = $('provider').value;
  if (selectedProvider === 'local') {
    // Must run first in the click's user gesture; optional permission gates browser.trial.ml visibility.
    const granted = await browser.permissions.request({ permissions: ['trialML'] });
    if (!granted) return setStatus('Permission trialML was not granted', 'err');
    if (typeof browser.trial?.ml?.createEngine !== 'function') {
      return setStatus(
        'Firefox on-device AI not available. Set browser.ml.enable and extensions.ml.enabled to true in about:config, then restart.',
        'err'
      );
    }
  }
  setBusy(true);
  setStatus('Grouping tabs…', 'busy');
  try {
    await flushInputs({ refresh: true });
    const win = await browser.windows.getCurrent();
    const r = await browser.runtime.sendMessage({ type: 'tidy', windowId: win.id });
    if (!r?.ok) return setStatus(r?.error || 'Failed', 'err');
    if (!r.groups) return setStatus(r.msg || 'No groups created');
    const t = r.timings;
    setStatus(
      `Created ${r.groups} group${r.groups === 1 ? '' : 's'} · ${r.tabs} tabs` +
      (r.dropped ? ` · ${r.dropped} invalid IDs dropped` : '') + '\n' +
      `sanitize ${t.sanitizeMs.toFixed(0)} ms · API ${t.apiMs.toFixed(0)} ms · apply ${t.applyMs.toFixed(0)} ms`,
      'ok'
    );
  } catch (e) {
    setStatus(e.message || String(e), 'err');
  } finally {
    setBusy(false);
  }
});

$('undo').addEventListener('click', async () => {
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
