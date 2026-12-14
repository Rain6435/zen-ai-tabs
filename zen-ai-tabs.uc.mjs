// Zen AI Tabs — Sine mod entry point for chrome://browser/content/browser.xhtml.
import { toPromptLines } from './src/core/sanitize.js';
import { callProvider, validateGroups, DEFAULT_MODELS } from './src/adapters/aiProvider.js';
import { classifyChromeLocal, resetChromeLocalEngine, LOCAL_PROFILES } from './zen/localChrome.mjs';
import {
  withZenLock,
  captureZenState,
  enrichZenState,
  applyZenGroupDiff,
  rollbackZenState,
  installWindowSyncPatch,
  uninstallWindowSyncPatch,
} from './zen/zenTabManager.mjs';

const PREF_PREFIX = 'extensions.zen-ai-tabs.';
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const ICON_URL =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 48 48'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0%25' stop-color='%233b6ef5'/%3E%3Cstop offset='100%25' stop-color='%238b5cf6'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='48' height='48' rx='12' fill='url(%23g)'/%3E%3Cpath d='M15 15h18v4.2L20.5 29.8H33V34H15v-4.2L27.5 19.2H15z' fill='%23fff'/%3E%3C/svg%3E";

const IDS = {
  button: 'zen-ai-tabs-button',
  panel: 'zen-ai-tabs-panel',
  key: 'zen-ai-tabs-key-tidy',
};

function getStrPref(name, fallback = '') {
  try {
    return Services.prefs.getStringPref(`${PREF_PREFIX}${name}`, fallback);
  } catch {
    return fallback;
  }
}

function setStrPref(name, value) {
  try {
    Services.prefs.setStringPref(`${PREF_PREFIX}${name}`, String(value ?? ''));
  } catch {
    /* ignore pref errors */
  }
}

function getBoolPref(name, fallback = false) {
  try {
    return Services.prefs.getBoolPref(`${PREF_PREFIX}${name}`, fallback);
  } catch {
    return fallback;
  }
}

function setBoolPref(name, value) {
  try {
    Services.prefs.setBoolPref(`${PREF_PREFIX}${name}`, !!value);
  } catch {
    /* ignore pref errors */
  }
}

function parseOauthPaste(text) {
  const trimmed = String(text || '').trim();
  try {
    const parsed = JSON.parse(trimmed);
    const o = parsed?.claudeAiOauth ?? parsed?.oauth;
    if (o?.accessToken) {
      return {
        accessToken: o.accessToken.trim(),
        expiresAt: o.expiresAt != null ? String(o.expiresAt) : '',
      };
    }
  } catch {
    /* not JSON */
  }
  if (/^sk-ant-oat\d*-/i.test(trimmed)) {
    return { accessToken: trimmed, expiresAt: '' };
  }
  return null;
}

function h(tag, attrs = {}, children = []) {
  const node = document.createElementNS(HTML_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'text') node.textContent = String(v);
    else if (k === 'className') node.className = v;
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child != null) node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function waitForZenReady(timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const container =
        document.getElementById('zen-sidebar-foot-buttons') ||
        document.getElementById('nav-bar-customization-target') ||
        document.getElementById('nav-bar');
      if (window.gBrowser && window.gZenWorkspaces && container) {
        return resolve(container);
      }
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error('Zen UI did not become ready in time'));
      }
      setTimeout(check, 100);
    };
    check();
  });
}

(async () => {
  if (window.__zenAiTabsTeardown) {
    try {
      window.__zenAiTabsTeardown();
    } catch {
      /* ignore stale teardown */
    }
  }

  let buttonHost;
  try {
    buttonHost = await waitForZenReady();
  } catch (e) {
    console.warn('[Zen AI Tabs]', e.message);
    return;
  }

  // Remove any stale DOM nodes from a prior load.
  for (const id of Object.values(IDS)) {
    document.getElementById(id)?.remove();
  }

  // Build XUL arrow panel + HTML UI safely without innerHTML.
  const panel = document.createXULElement('panel');
  panel.id = IDS.panel;
  panel.setAttribute('type', 'arrow');
  panel.setAttribute('orient', 'vertical');
  panel.setAttribute('noautofocus', 'false');

  const modeSelect = h('select', { id: 'zen-ai-tabs-mode' }, [
    h('option', { value: 'folders', text: 'Native Zen Folders (pins tabs)' }),
    h('option', { value: 'groups', text: 'Unpinned Tab Groups' }),
  ]);
  const collapseCheck = h('input', { id: 'zen-ai-tabs-collapse', type: 'checkbox' });
  const providerSelect = h('select', { id: 'zen-ai-tabs-provider' }, [
    h('option', { value: 'gemini', text: 'Google Gemini' }),
    h('option', { value: 'claude', text: 'Anthropic Claude' }),
    h('option', { value: 'openai', text: 'OpenAI' }),
    h('option', { value: 'local', text: 'Local On-Device (Firefox ML)' }),
  ]);
  const keyInput = h('input', {
    id: 'zen-ai-tabs-key',
    type: 'password',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const keyHint = h('span', { className: 'zat-hint', text: 'Stored locally in Zen prefs only.' });
  const keyField = h('label', { className: 'zat-field', id: 'zen-ai-tabs-key-field' }, [
    h('span', { text: 'API key' }),
    keyInput,
    keyHint,
  ]);
  const oauthToggle = h('input', { id: 'zen-ai-tabs-oauth', type: 'checkbox' });
  const oauthRow = h('label', { className: 'zat-switch', id: 'zen-ai-tabs-oauth-row', hidden: '' }, [
    h('span', { text: 'Claude OAuth (Pro/Max), not an API key' }),
    oauthToggle,
    h('span', { className: 'zat-track', 'aria-hidden': 'true' }),
  ]);
  const oauthInfo = h('div', { className: 'zat-hint', id: 'zen-ai-tabs-oauth-info', hidden: '' });
  const modelInput = h('input', {
    id: 'zen-ai-tabs-model',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const modelField = h('label', { className: 'zat-field', id: 'zen-ai-tabs-model-field' }, [
    h('span', { text: 'Model' }),
    modelInput,
    h('span', { className: 'zat-hint', text: 'Leave blank for the default.' }),
  ]);
  const tidyBtn = h('button', { id: 'zen-ai-tabs-tidy', className: 'zat-primary', type: 'button', text: 'Tidy ungrouped' });
  const undoBtn = h('button', { id: 'zen-ai-tabs-undo', className: 'zat-ghost', type: 'button', text: 'Undo' });
  const statusEl = h('div', { id: 'zen-ai-tabs-status', role: 'status', 'aria-live': 'polite' });

  const container = h('div', { className: 'zat-root' }, [
    h('header', { className: 'zat-header' }, [
      h('div', { className: 'zat-mark', 'aria-hidden': 'true', text: 'Z' }),
      h('div', {}, [
        h('h1', { className: 'zat-title', text: 'Zen AI Tabs' }),
        h('div', { className: 'zat-subtitle', text: 'Group workspace tabs with AI' }),
      ]),
    ]),
    h('div', { className: 'zat-card' }, [
      h('label', { className: 'zat-field' }, [h('span', { text: 'Grouping mode' }), modeSelect]),
      h('label', { className: 'zat-switch' }, [
        h('span', { text: 'Collapse new folders / groups' }),
        collapseCheck,
        h('span', { className: 'zat-track', 'aria-hidden': 'true' }),
      ]),
      h('label', { className: 'zat-field' }, [h('span', { text: 'Provider' }), providerSelect]),
      keyField,
      oauthRow,
      oauthInfo,
      modelField,
    ]),
    h('div', { className: 'zat-actions' }, [tidyBtn, undoBtn]),
    statusEl,
  ]);
  panel.appendChild(container);

  const mainPopupSet = document.getElementById('mainPopupSet') || document.documentElement;
  mainPopupSet.appendChild(panel);

  let keyDirty = false;

  function setStatus(text, state = '') {
    statusEl.textContent = text;
    if (state) statusEl.dataset.state = state;
    else delete statusEl.dataset.state;
  }

  function setBusy(busy) {
    tidyBtn.disabled = busy;
    undoBtn.disabled = busy;
  }

  function syncPanelFromPrefs() {
    const mode = getStrPref('mode', 'folders');
    const provider = getStrPref('provider', 'gemini');
    const oauthOn = provider === 'claude' && getBoolPref('claude-oauth', false);
    const isClaude = provider === 'claude';
    const isLocal = provider === 'local';

    modeSelect.value = mode === 'groups' ? 'groups' : 'folders';
    collapseCheck.checked = getBoolPref('collapse-new', false);
    providerSelect.value = ['gemini', 'claude', 'openai', 'local'].includes(provider) ? provider : 'gemini';
    modelInput.value = getStrPref('model', '');
    modelInput.placeholder = oauthOn ? DEFAULT_MODELS.claudeOauth : (DEFAULT_MODELS[providerSelect.value] || '');

    keyField.hidden = isLocal;
    modelField.hidden = isLocal;
    oauthRow.hidden = !isClaude;
    oauthToggle.checked = oauthOn;

    if (!isLocal) {
      const savedKey = getStrPref(`key.${providerSelect.value}`, '');
      keyInput.value = oauthOn ? '' : savedKey;
      keyInput.placeholder = oauthOn ? 'OAuth token saved (paste to replace)' : 'API key';
    }
    keyDirty = false;

    oauthInfo.hidden = !oauthOn;
    if (oauthOn) {
      const expStr = getStrPref('claude-oauth-expires', '');
      const exp = expStr ? Number(expStr) : 0;
      oauthInfo.textContent = exp
        ? `OAuth token expires ${new Date(exp).toLocaleString()}`
        : 'OAuth token saved (no expiry recorded)';
    }
  }

  function flushInputs({ refresh = false } = {}) {
    const provider = providerSelect.value || 'gemini';
    const modelVal = modelInput.value.trim();
    if (modelVal !== getStrPref('model', '')) {
      setStrPref('model', modelVal);
    }

    if (keyDirty && provider !== 'local') {
      keyDirty = false;
      const keyVal = keyInput.value.trim();
      if (!keyVal) {
        setStrPref(`key.${provider}`, '');
        if (provider === 'claude') setStrPref('claude-oauth-expires', '');
      } else if (provider === 'claude') {
        const oauth = parseOauthPaste(keyVal);
        if (oauth) {
          setBoolPref('claude-oauth', true);
          setStrPref('key.claude', oauth.accessToken);
          setStrPref('claude-oauth-expires', oauth.expiresAt);
          setStatus('Claude OAuth token saved');
        } else if (oauthToggle.checked) {
          setBoolPref('claude-oauth', true);
          setStrPref('key.claude', keyVal);
          setStrPref('claude-oauth-expires', '');
          setStatus('Claude OAuth token saved');
        } else {
          setBoolPref('claude-oauth', false);
          setStrPref('key.claude', keyVal);
          setStrPref('claude-oauth-expires', '');
        }
      } else {
        setStrPref(`key.${provider}`, keyVal);
      }
      if (refresh) syncPanelFromPrefs();
    }
  }

  function loadRunConfig() {
    const mode = getStrPref('mode', 'folders') === 'groups' ? 'groups' : 'folders';
    const collapseNew = getBoolPref('collapse-new', false);
    const provider = getStrPref('provider', 'gemini');
    const oauthOn = provider === 'claude' && getBoolPref('claude-oauth', false);
    const customModel = getStrPref('model', '').trim();
    let credential = provider === 'local' ? '' : getStrPref(`key.${provider}`, '').trim();

    if (provider === 'claude' && oauthOn) {
      if (!credential) {
        throw new Error('No Claude OAuth token saved. Paste ~/.claude/.credentials.json or an sk-ant-oat token.');
      }
      const expStr = getStrPref('claude-oauth-expires', '');
      const exp = expStr ? Number(expStr) : 0;
      if (exp && exp < Date.now()) {
        throw new Error('Claude OAuth token expired. Re-authenticate `claude` and paste fresh credentials.');
      }
      credential = { type: 'oauth', token: credential };
    } else if (provider !== 'local' && !credential) {
      throw new Error(`No API key set for ${provider}`);
    }

    let model = customModel || DEFAULT_MODELS[provider];
    if (provider === 'claude' && oauthOn && !customModel) {
      model = DEFAULT_MODELS.claudeOauth;
    }
    return { mode, collapseNew, provider, apiKey: credential, model };
  }

  async function runTidy() {
    flushInputs({ refresh: true });
    setBusy(true);
    setStatus('Grouping tabs…', 'busy');
    try {
      const result = await withZenLock(window, async () => {
        const { mode, collapseNew, provider, apiKey, model } = loadRunConfig();
        const t0 = performance.now();
        const state = captureZenState(window, { mode });
        if (provider === 'local') {
          await enrichZenState(window, state);
        }
        const t1 = performance.now();

        if (state.tabs.length === 0 || (state.tabs.length < 2 && state.existingGroups.length === 0)) {
          return { ok: true, groups: 0, tabs: 0, msg: 'Nothing to group' };
        }

        const existingNames = state.existingGroups.map((g) => g.name);
        const allowed = new Set(state.tabs.map((t) => t.id));
        const rawProfile = getStrPref('local-profile', getBoolPref('local-extra-models', true) ? 'max' : 'fast');
        const profile = LOCAL_PROFILES[rawProfile] ? rawProfile : 'max';
        const llmCritic = getBoolPref('local-llm-critic', false);
        const raw =
          provider === 'local'
            ? await classifyChromeLocal(state.compressed, state.existingGroups, {
                win: window,
                profile,
                llmCritic,
              })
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

        const appliedRes = await applyZenGroupDiff(window, { groups }, state.tabById, {
          mode,
          workspaceId: state.workspaceId,
          collapseNew,
        });
        const t3 = performance.now();
        const tabsGrouped = appliedRes.applied.reduce((n, g) => n + g.count, 0);
        return {
          ok: true,
          groups: appliedRes.applied.length,
          tabs: tabsGrouped,
          dropped,
          promptTokensApprox: Math.ceil(toPromptLines(state.compressed).length / 4),
          timings: { sanitizeMs: t1 - t0, apiMs: t2 - t1, applyMs: t3 - t2, totalMs: t3 - t0 },
        };
      });

      if (!result.groups) {
        setStatus(result.msg || 'No groups created');
      } else {
        const t = result.timings;
        setStatus(
          `Created/updated ${result.groups} group${result.groups === 1 ? '' : 's'} · ${result.tabs} tabs` +
            (result.dropped ? ` · ${result.dropped} invalid IDs dropped` : '') +
            '\n' +
            `sanitize ${t.sanitizeMs.toFixed(0)} ms · AI ${t.apiMs.toFixed(0)} ms · apply ${t.applyMs.toFixed(0)} ms`,
          'ok'
        );
      }
    } catch (e) {
      setStatus(e.message || String(e), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function runUndo() {
    setBusy(true);
    try {
      const r = await withZenLock(window, () => rollbackZenState(window));
      if (!r?.ok) setStatus(r?.error || 'Undo failed', 'err');
      else setStatus(r.restored ? 'Restored previous layout' : (r.reason || 'Nothing to undo'), r.restored ? 'ok' : '');
    } catch (e) {
      setStatus(e.message || String(e), 'err');
    } finally {
      setBusy(false);
    }
  }

  modeSelect.addEventListener('change', (e) => {
    const val = e.target.value === 'groups' ? 'groups' : 'folders';
    setStrPref('mode', val);
    if (val === 'groups') installWindowSyncPatch(window);
  });
  collapseCheck.addEventListener('change', (e) => setBoolPref('collapse-new', e.target.checked));
  providerSelect.addEventListener('change', (e) => {
    flushInputs({ refresh: false });
    setStrPref('provider', e.target.value);
    syncPanelFromPrefs();
  });
  keyInput.addEventListener('input', () => {
    keyDirty = true;
  });
  keyInput.addEventListener('change', () => flushInputs({ refresh: true }));
  oauthToggle.addEventListener('change', (e) => {
    setBoolPref('claude-oauth', e.target.checked);
    syncPanelFromPrefs();
  });
  modelInput.addEventListener('change', () => flushInputs({ refresh: false }));
  tidyBtn.addEventListener('click', () => runTidy());
  undoBtn.addEventListener('click', () => runUndo());
  panel.addEventListener('popupshowing', () => syncPanelFromPrefs());

  // Toolbar button
  const btn = document.createXULElement('toolbarbutton');
  btn.id = IDS.button;
  btn.setAttribute('label', 'Zen AI Tabs');
  btn.setAttribute('tooltiptext', 'Group workspace tabs with AI');
  btn.setAttribute('class', 'toolbarbutton-1 chromeclass-toolbar-additional zen-sidebar-action-button');
  btn.setAttribute('image', ICON_URL);
  btn.addEventListener('command', () => {
    if (panel.state === 'open') {
      panel.hidePopup();
    } else {
      syncPanelFromPrefs();
      panel.openPopup(btn, 'after_end', 0, 0, false, false);
    }
  });
  const createNewBtn = buttonHost.querySelector('#zen-create-new-button');
  if (createNewBtn) {
    buttonHost.insertBefore(btn, createNewBtn);
  } else {
    buttonHost.appendChild(btn);
  }

  // Keyboard shortcut: Accel+Shift+Y (avoid inline oncommand attribute to satisfy browser.xhtml CSP)
  let keyEl = null;
  let cmdEl = null;
  const keyset = document.getElementById('mainKeyset');
  const cmdset = document.getElementById('mainCommandSet');
  if (keyset) {
    keyEl = document.createXULElement('key');
    keyEl.id = IDS.key;
    keyEl.setAttribute('key', 'Y');
    keyEl.setAttribute('modifiers', 'accel,shift');
    if (cmdset) {
      cmdEl = document.createXULElement('command');
      cmdEl.id = 'zen-ai-tabs-cmd-tidy';
      cmdEl.addEventListener('command', () => runTidy());
      cmdset.appendChild(cmdEl);
      keyEl.setAttribute('command', cmdEl.id);
    } else {
      keyEl.addEventListener('command', () => runTidy());
    }
    keyset.appendChild(keyEl);
  }

  // Sync panel if user changes prefs in about:preferences -> Sine Mods.
  const prefObserver = {
    observe() {
      syncPanelFromPrefs();
    },
  };
  Services.prefs.addObserver(PREF_PREFIX, prefObserver);

  if (getStrPref('mode', 'folders') === 'groups') {
    installWindowSyncPatch(window);
  }
  syncPanelFromPrefs();

  const teardown = () => {
    try {
      Services.prefs.removeObserver(PREF_PREFIX, prefObserver);
    } catch {
      /* ignore */
    }
    btn.remove();
    panel.remove();
    keyEl?.remove();
    cmdEl?.remove();
    uninstallWindowSyncPatch(window);
    resetChromeLocalEngine();
    delete window.__zenAiTabsTeardown;
  };

  window.__zenAiTabsTeardown = teardown;
  if (typeof window.addUnloadListener === 'function') {
    window.addUnloadListener(teardown);
  }
})();
