// Zen AI Tabs — Sine mod entry point for chrome://browser/content/browser.xhtml.
import { toPromptLines, cleanDomain, cleanTitle } from './src/core/sanitize.js';
import {
  applyRules,
  mergeGroupPlans,
  findDuplicateTabs,
  tabSignature,
  recordUndoFeedback,
  recordMoveFeedback,
} from './src/core/rules.js';
import { callProvider, validateGroups, DEFAULT_MODELS, DEFAULT_ENDPOINTS } from './src/adapters/aiProvider.js';
import {
  classifyChromeLocal,
  classifySingleTabLocal,
  resetChromeLocalEngine,
  LOCAL_PROFILES,
} from './zen/localChrome.mjs';
import {
  withZenLock,
  captureZenState,
  enrichZenState,
  applyZenGroupDiff,
  rollbackZenState,
  closeDuplicateZenTabs,
  cleanupZenFolders,
  getTabUrl,
  getTabTitle,
  installWindowSyncPatch,
  uninstallWindowSyncPatch,
} from './zen/zenTabManager.mjs';

const PREF_PREFIX = 'extensions.zen-ai-tabs.';
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const ICON_URL =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 48 48' width='48' height='48'%3E%3Cdefs%3E%3ClinearGradient id='bg' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0%25' stop-color='%232563eb'/%3E%3Cstop offset='55%25' stop-color='%236d4aff'/%3E%3Cstop offset='100%25' stop-color='%239333ea'/%3E%3C/linearGradient%3E%3CradialGradient id='glow' cx='78%25' cy='22%25' r='55%25'%3E%3Cstop offset='0%25' stop-color='%2338bdf8' stop-opacity='0.45'/%3E%3Cstop offset='100%25' stop-color='%2338bdf8' stop-opacity='0'/%3E%3C/radialGradient%3E%3C/defs%3E%3Crect width='48' height='48' rx='12' fill='url(%23bg)'/%3E%3Crect width='48' height='48' rx='12' fill='url(%23glow)'/%3E%3Crect x='0.75' y='0.75' width='46.5' height='46.5' rx='11.25' fill='none' stroke='%23ffffff' stroke-opacity='0.22' stroke-width='1.5'/%3E%3Cpath d='M9.5 18.2a3.2 3.2 0 0 1 3.2-3.2h5.8c.85 0 1.65.36 2.2 1l1.5 1.7H27a2.6 2.6 0 0 1 2.6 2.6v1.5H9.5z' fill='%23ffffff' fill-opacity='0.58'/%3E%3Crect x='9.5' y='21.5' width='26.5' height='17' rx='4.2' fill='%23ffffff' fill-opacity='0.96'/%3E%3Crect x='13.5' y='25.8' width='12.5' height='3.2' rx='1.6' fill='%234f46e5' fill-opacity='0.9'/%3E%3Crect x='13.5' y='31.2' width='18.5' height='3.2' rx='1.6' fill='%237c3aed' fill-opacity='0.54'/%3E%3Cpath d='M36 6.8C36.6 10.7 37.9 12 41.8 12.6C37.9 13.2 36.6 14.5 36 18.4C35.4 14.5 34.1 13.2 30.2 12.6C34.1 12 35.4 10.7 36 6.8Z' fill='%23ffffff'/%3E%3Ccircle cx='28.2' cy='9.6' r='1.4' fill='%23ffffff' fill-opacity='0.88'/%3E%3C/svg%3E";

const IDS = {
  button: 'zen-ai-tabs-button',
  panel: 'zen-ai-tabs-panel',
  key: 'zen-ai-tabs-key-tidy',
  keyUndo: 'zen-ai-tabs-key-undo',
  cmdTidy: 'zen-ai-tabs-cmd-tidy',
  cmdUndo: 'zen-ai-tabs-cmd-undo',
};

const DOT_HEX = {
  blue: '#3b82f6',
  red: '#ef4444',
  yellow: '#eab308',
  green: '#22c55e',
  pink: '#ec4899',
  purple: '#a855f7',
  cyan: '#06b6d4',
  orange: '#f97316',
  grey: '#94a3b8',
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

function getFeedbackStore() {
  try {
    return JSON.parse(getStrPref('feedback', '{}'));
  } catch {
    return {};
  }
}

function saveFeedbackStore(store) {
  setStrPref('feedback', JSON.stringify(store));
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

  for (const id of Object.values(IDS)) {
    document.getElementById(id)?.remove();
  }

  const panel = document.createXULElement('panel');
  panel.id = IDS.panel;
  panel.setAttribute('type', 'arrow');
  panel.setAttribute('orient', 'vertical');
  panel.setAttribute('noautofocus', 'false');

  const modeSelect = h('select', { id: 'zen-ai-tabs-mode' }, [
    h('option', { value: 'folders', text: 'Native Zen Folders (pins tabs)' }),
    h('option', { value: 'groups', text: 'Unpinned Tab Groups' }),
  ]);
  const previewCheck = h('input', { id: 'zen-ai-tabs-preview', type: 'checkbox' });
  const collapseCheck = h('input', { id: 'zen-ai-tabs-collapse', type: 'checkbox' });
  const hibernateCheck = h('input', { id: 'zen-ai-tabs-hibernate', type: 'checkbox' });
  const workspaceCheck = h('input', { id: 'zen-ai-tabs-workspaces', type: 'checkbox' });

  const providerSelect = h('select', { id: 'zen-ai-tabs-provider' }, [
    h('option', { value: 'gemini', text: 'Google Gemini' }),
    h('option', { value: 'claude', text: 'Anthropic Claude' }),
    h('option', { value: 'openai', text: 'OpenAI' }),
    h('option', { value: 'custom', text: 'Custom / Ollama (OpenAI-compatible)' }),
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
  const endpointInput = h('input', {
    id: 'zen-ai-tabs-endpoint',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: DEFAULT_ENDPOINTS.custom,
  });
  const endpointField = h('label', { className: 'zat-field', id: 'zen-ai-tabs-endpoint-field', hidden: '' }, [
    h('span', { text: 'Endpoint URL' }),
    endpointInput,
    h('span', { className: 'zat-hint', text: 'Ollama: http://localhost:11434/v1/chat/completions' }),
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

  const rulesInput = h('textarea', {
    id: 'zen-ai-tabs-rules',
    placeholder: 'github.com, *.jira.net -> 💻 Work [blue]',
    spellcheck: 'false',
  });
  const promptInput = h('input', {
    id: 'zen-ai-tabs-prompt',
    type: 'text',
    placeholder: 'e.g. Prefix names with emoji, group by project',
  });
  const autoTidySelect = h('select', { id: 'zen-ai-tabs-auto-tidy' }, [
    h('option', { value: '0', text: 'Off' }),
    h('option', { value: '10', text: '10 tabs' }),
    h('option', { value: '15', text: '15 tabs' }),
    h('option', { value: '20', text: '20 tabs' }),
    h('option', { value: '30', text: '30 tabs' }),
  ]);
  const autoSortCheck = h('input', { id: 'zen-ai-tabs-auto-sort', type: 'checkbox' });

  const moreDetails = h('details', { className: 'zat-more' }, [
    h('summary', { text: 'Rules, Workspaces & Automation' }),
    h('div', { className: 'zat-more-body' }, [
      h('label', { className: 'zat-switch' }, [
        h('span', { text: 'Hibernate collapsed tabs' }),
        hibernateCheck,
        h('span', { className: 'zat-track', 'aria-hidden': 'true' }),
      ]),
      h('label', { className: 'zat-switch' }, [
        h('span', { text: 'Route across Zen Workspaces' }),
        workspaceCheck,
        h('span', { className: 'zat-track', 'aria-hidden': 'true' }),
      ]),
      h('label', { className: 'zat-switch' }, [
        h('span', { text: 'Auto-sort new tabs into groups' }),
        autoSortCheck,
        h('span', { className: 'zat-track', 'aria-hidden': 'true' }),
      ]),
      h('label', { className: 'zat-field' }, [
        h('span', { text: 'Auto-tidy threshold' }),
        autoTidySelect,
      ]),
      h('label', { className: 'zat-field' }, [
        h('span', { text: 'Domain / title rules' }),
        rulesInput,
      ]),
      h('label', { className: 'zat-field' }, [
        h('span', { text: 'Custom AI prompt' }),
        promptInput,
      ]),
    ]),
  ]);

  const previewBox = h('div', { className: 'zat-preview', id: 'zen-ai-tabs-preview-box', hidden: '' });
  const tidyBtn = h('button', { id: 'zen-ai-tabs-tidy', className: 'zat-primary', type: 'button', text: 'Tidy ungrouped' });
  const undoBtn = h('button', { id: 'zen-ai-tabs-undo', className: 'zat-ghost', type: 'button', text: 'Undo' });
  const dupBtn = h('button', { id: 'zen-ai-tabs-dups', className: 'zat-mini', type: 'button', text: 'Find Dupes' });
  const cleanBtn = h('button', { id: 'zen-ai-tabs-clean', className: 'zat-mini', type: 'button', text: 'Clean Empty' });
  const statusEl = h('div', { id: 'zen-ai-tabs-status', role: 'status', 'aria-live': 'polite' });

  const container = h('div', { className: 'zat-root' }, [
    h('header', { className: 'zat-header' }, [
      h('img', { className: 'zat-mark', src: ICON_URL, alt: '', 'aria-hidden': 'true' }),
      h('div', {}, [
        h('h1', { className: 'zat-title', text: 'Zen AI Tabs' }),
        h('div', { className: 'zat-subtitle', text: 'Group workspace tabs with AI' }),
      ]),
    ]),
    h('div', { className: 'zat-card' }, [
      h('label', { className: 'zat-field' }, [h('span', { text: 'Grouping mode' }), modeSelect]),
      h('label', { className: 'zat-switch' }, [
        h('span', { text: 'Preview & rename before applying' }),
        previewCheck,
        h('span', { className: 'zat-track', 'aria-hidden': 'true' }),
      ]),
      h('label', { className: 'zat-switch' }, [
        h('span', { text: 'Collapse new folders / groups' }),
        collapseCheck,
        h('span', { className: 'zat-track', 'aria-hidden': 'true' }),
      ]),
      h('label', { className: 'zat-field' }, [h('span', { text: 'Provider' }), providerSelect]),
      endpointField,
      keyField,
      oauthRow,
      oauthInfo,
      modelField,
      moreDetails,
    ]),
    previewBox,
    h('div', { className: 'zat-actions' }, [tidyBtn, undoBtn]),
    h('div', { className: 'zat-tools' }, [dupBtn, cleanBtn]),
    statusEl,
  ]);
  panel.appendChild(container);

  const mainPopupSet = document.getElementById('mainPopupSet') || document.documentElement;
  mainPopupSet.appendChild(panel);

  let keyDirty = false;
  let pendingPreview = null;
  let armedDupes = null;
  let busyState = false;
  let internalMutation = false;

  function setStatus(text, state = '') {
    statusEl.textContent = text;
    if (state) statusEl.dataset.state = state;
    else delete statusEl.dataset.state;
  }

  function setBusy(busy) {
    busyState = busy;
    tidyBtn.disabled = busy;
    undoBtn.disabled = busy;
    dupBtn.disabled = busy;
    cleanBtn.disabled = busy;
  }

  function clearDuplicateArm() {
    armedDupes = null;
    dupBtn.textContent = 'Find Dupes';
  }

  function clearPreview() {
    pendingPreview = null;
    previewBox.hidden = true;
    previewBox.textContent = '';
    tidyBtn.textContent = 'Tidy ungrouped';
    undoBtn.textContent = 'Undo';
  }

  function syncPanelFromPrefs() {
    const mode = getStrPref('mode', 'folders');
    const provider = getStrPref('provider', 'gemini');
    const oauthOn = provider === 'claude' && getBoolPref('claude-oauth', false);
    const isClaude = provider === 'claude';
    const isCustom = provider === 'custom';
    const isLocal = provider === 'local';

    modeSelect.value = mode === 'groups' ? 'groups' : 'folders';
    previewCheck.checked = getBoolPref('preview-before-apply', false);
    collapseCheck.checked = getBoolPref('collapse-new', false);
    hibernateCheck.checked = getBoolPref('hibernate-collapsed', false);
    workspaceCheck.checked = getBoolPref('route-workspaces', false);
    autoSortCheck.checked = getBoolPref('auto-sort-new', false);
    autoTidySelect.value = ['0', '10', '15', '20', '30'].includes(getStrPref('auto-tidy-threshold', '0'))
      ? getStrPref('auto-tidy-threshold', '0')
      : '0';
    rulesInput.value = getStrPref('rules', '');
    promptInput.value = getStrPref('custom-prompt', '');

    providerSelect.value = ['gemini', 'claude', 'openai', 'custom', 'local'].includes(provider) ? provider : 'gemini';
    modelInput.value = getStrPref('model', '');
    modelInput.placeholder = oauthOn ? DEFAULT_MODELS.claudeOauth : (DEFAULT_MODELS[providerSelect.value] || '');
    endpointInput.value = getStrPref('custom-endpoint', DEFAULT_ENDPOINTS.custom);

    keyField.hidden = isLocal;
    modelField.hidden = isLocal;
    endpointField.hidden = !isCustom;
    oauthRow.hidden = !isClaude;
    oauthToggle.checked = oauthOn;

    if (!isLocal) {
      const savedKey = getStrPref(`key.${providerSelect.value}`, '');
      keyInput.value = oauthOn ? '' : savedKey;
      keyInput.placeholder = oauthOn
        ? 'OAuth token saved (paste to replace)'
        : isCustom
          ? 'API key (optional for Ollama)'
          : 'API key';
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
    if (modelVal !== getStrPref('model', '')) setStrPref('model', modelVal);

    const rulesVal = rulesInput.value;
    if (rulesVal !== getStrPref('rules', '')) setStrPref('rules', rulesVal);

    const promptVal = promptInput.value.trim();
    if (promptVal !== getStrPref('custom-prompt', '')) setStrPref('custom-prompt', promptVal);

    const epVal = endpointInput.value.trim();
    if (epVal !== getStrPref('custom-endpoint', DEFAULT_ENDPOINTS.custom)) {
      setStrPref('custom-endpoint', epVal || DEFAULT_ENDPOINTS.custom);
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
    const hibernateCollapsed = getBoolPref('hibernate-collapsed', false);
    const routeWorkspaces = getBoolPref('route-workspaces', false);
    const fallbackLocal = getBoolPref('fallback-local', true);
    const rules = getStrPref('rules', '');
    const customPrompt = getStrPref('custom-prompt', '').trim();
    const endpoint = getStrPref('custom-endpoint', DEFAULT_ENDPOINTS.custom).trim();
    const configuredProvider = getStrPref('provider', 'gemini');
    let provider = configuredProvider;
    const oauthOn = provider === 'claude' && getBoolPref('claude-oauth', false);
    const customModel = getStrPref('model', '').trim();
    let credential = provider === 'local' ? '' : getStrPref(`key.${provider}`, '').trim();
    let fallbackNote = '';

    if (provider === 'claude' && oauthOn) {
      if (!credential) {
        if (fallbackLocal) {
          provider = 'local';
          fallbackNote = ' (no Claude OAuth token — used Local On-Device)';
        } else {
          throw new Error('No Claude OAuth token saved. Paste ~/.claude/.credentials.json or an sk-ant-oat token.');
        }
      } else {
        const expStr = getStrPref('claude-oauth-expires', '');
        const exp = expStr ? Number(expStr) : 0;
        if (exp && exp < Date.now()) {
          throw new Error('Claude OAuth token expired. Re-authenticate `claude` and paste fresh credentials.');
        }
        credential = { type: 'oauth', token: credential };
      }
    } else if (provider !== 'local' && provider !== 'custom' && !credential) {
      if (fallbackLocal) {
        provider = 'local';
        fallbackNote = ` (no ${configuredProvider} key — used Local On-Device)`;
      } else {
        throw new Error(`No API key set for ${provider}`);
      }
    }

    let model = customModel || DEFAULT_MODELS[provider];
    if (provider === 'claude' && oauthOn && !customModel) {
      model = DEFAULT_MODELS.claudeOauth;
    }
    return {
      mode,
      collapseNew,
      hibernateCollapsed,
      routeWorkspaces,
      rules,
      customPrompt,
      endpoint,
      provider,
      apiKey: credential,
      model,
      fallbackNote,
    };
  }

  async function computeGroupPlan(state, cfg) {
    const { matchedGroups, remaining } = applyRules(state.compressed, state.existingGroups, cfg.rules);
    const combinedExisting = [
      ...state.existingGroups,
      ...matchedGroups.map((g) => ({ name: g.name, sampleTitles: [] })),
    ];

    let aiGroups = [];
    let dropped = 0;

    if (remaining.length >= 2 || (remaining.length >= 1 && combinedExisting.length > 0)) {
      const rawProfile = getStrPref('local-profile', getBoolPref('local-extra-models', true) ? 'max' : 'fast');
      const profile = LOCAL_PROFILES[rawProfile] ? rawProfile : 'max';
      const llmCritic = getBoolPref('local-llm-critic', false);
      const feedback = getBoolPref('learn-feedback', true) ? getFeedbackStore() : null;
      const workspaces = cfg.routeWorkspaces ? state.workspaces : [];

      const raw =
        cfg.provider === 'local'
          ? await classifyChromeLocal(remaining, combinedExisting, {
              win: window,
              profile,
              llmCritic,
              feedback,
              workspaces,
            })
          : await callProvider(cfg.provider, remaining, cfg.apiKey, cfg.model, combinedExisting, {
              customPrompt: cfg.customPrompt,
              endpoint: cfg.endpoint,
              workspaces,
            });

      const allowed = new Set(remaining.map((t) => t.id));
      const existingNames = combinedExisting.map((g) => g.name);
      const validated = validateGroups(raw, allowed, existingNames, { allowedWorkspaces: workspaces });
      aiGroups = validated.groups;
      dropped = validated.dropped;
    }

    return {
      groups: mergeGroupPlans(matchedGroups, aiGroups),
      dropped,
    };
  }

  function renderPreview(plan, state, cfg, timings) {
    previewBox.textContent = '';
    const rows = [];
    previewBox.appendChild(
      h('div', {
        className: 'zat-preview-head',
        text: `Proposed groups (${plan.groups.length})${cfg.fallbackNote}`,
      })
    );
    const byId = new Map(state.compressed.map((t) => [t.id, t]));
    for (const g of plan.groups) {
      const chk = h('input', { type: 'checkbox', checked: 'checked' });
      const nameIn = h('input', { type: 'text', value: g.name });
      const dot = h('span', { className: 'zat-dot' });
      dot.style.background = DOT_HEX[g.color] || DOT_HEX.blue;
      const titlesTooltip = g.tabIds
        .map((id) => byId.get(id)?.title || '')
        .filter(Boolean)
        .join('\n');
      const countText = `${g.tabIds.length}${g.workspace ? ` → ${g.workspace}` : ''}`;
      const countEl = h('span', { className: 'zat-count', text: countText, title: titlesTooltip });
      previewBox.appendChild(h('div', { className: 'zat-preview-row', title: titlesTooltip }, [chk, dot, nameIn, countEl]));
      rows.push({ chk, nameIn, orig: g });
    }
    pendingPreview = { rows, state, cfg, timings, dropped: plan.dropped };
    previewBox.hidden = false;
    tidyBtn.textContent = 'Apply selected';
    undoBtn.textContent = 'Cancel';
  }

  async function applyPreviewPlan() {
    const p = pendingPreview;
    if (!p) return;
    setBusy(true);
    setStatus('Applying selected groups…', 'busy');
    try {
      const selectedGroups = p.rows
        .filter((r) => r.chk.checked && r.nameIn.value.trim())
        .map((r) => ({ ...r.orig, name: r.nameIn.value.trim() }));
      if (!selectedGroups.length) {
        clearPreview();
        setStatus('No groups selected');
        return;
      }
      const res = await withZenLock(window, async () => {
        internalMutation = true;
        try {
          const t2 = performance.now();
          const appliedRes = await applyZenGroupDiff(window, { groups: selectedGroups }, p.state.tabById, {
            mode: p.cfg.mode,
            workspaceId: p.state.workspaceId,
            collapseNew: p.cfg.collapseNew,
            hibernateCollapsed: p.cfg.hibernateCollapsed,
          });
          const applyMs = performance.now() - t2;
          return {
            groups: appliedRes.applied.length,
            tabs: appliedRes.applied.reduce((n, g) => n + g.count, 0),
            applyMs,
          };
        } finally {
          internalMutation = false;
        }
      });
      const note = p.cfg.fallbackNote || '';
      const timings = p.timings;
      clearPreview();
      setStatus(
        `Created/updated ${res.groups} group${res.groups === 1 ? '' : 's'} · ${res.tabs} tabs${note}\n` +
          `sanitize ${timings.sanitizeMs.toFixed(0)} ms · AI ${timings.apiMs.toFixed(0)} ms · apply ${res.applyMs.toFixed(0)} ms`,
        'ok'
      );
    } catch (e) {
      setStatus(e.message || String(e), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function runTidy({ interactive = true } = {}) {
    if (pendingPreview) return applyPreviewPlan();
    flushInputs({ refresh: true });
    clearDuplicateArm();
    setBusy(true);
    setStatus('Grouping tabs…', 'busy');
    try {
      const result = await withZenLock(window, async () => {
        const cfg = loadRunConfig();
        const t0 = performance.now();
        const state = captureZenState(window, {
          mode: cfg.mode,
          includeWorkspaces: cfg.routeWorkspaces,
        });
        if (cfg.provider === 'local') {
          await enrichZenState(window, state);
        }
        const t1 = performance.now();

        if (state.tabs.length === 0 || (state.tabs.length < 2 && state.existingGroups.length === 0)) {
          return { ok: true, groups: 0, tabs: 0, msg: 'Nothing to group' };
        }

        const plan = await computeGroupPlan(state, cfg);
        const t2 = performance.now();

        if (plan.groups.length === 0) {
          return {
            ok: true,
            groups: 0,
            tabs: 0,
            dropped: plan.dropped,
            msg: `No matching groups found${cfg.fallbackNote}`,
            timings: { sanitizeMs: t1 - t0, apiMs: t2 - t1, applyMs: 0, totalMs: t2 - t0 },
          };
        }

        if (interactive && getBoolPref('preview-before-apply', false)) {
          return {
            ok: true,
            preview: true,
            plan,
            state,
            cfg,
            timings: { sanitizeMs: t1 - t0, apiMs: t2 - t1 },
          };
        }

        internalMutation = true;
        let appliedRes;
        try {
          appliedRes = await applyZenGroupDiff(window, { groups: plan.groups }, state.tabById, {
            mode: cfg.mode,
            workspaceId: state.workspaceId,
            collapseNew: cfg.collapseNew,
            hibernateCollapsed: cfg.hibernateCollapsed,
          });
        } finally {
          internalMutation = false;
        }
        const t3 = performance.now();
        const tabsGrouped = appliedRes.applied.reduce((n, g) => n + g.count, 0);
        return {
          ok: true,
          groups: appliedRes.applied.length,
          tabs: tabsGrouped,
          dropped: plan.dropped,
          fallbackNote: cfg.fallbackNote,
          promptTokensApprox: Math.ceil(toPromptLines(state.compressed).length / 4),
          timings: { sanitizeMs: t1 - t0, apiMs: t2 - t1, applyMs: t3 - t2, totalMs: t3 - t0 },
        };
      });

      if (result.preview) {
        if (panel.state !== 'open') panel.openPopup(btn, 'after_end', 0, 0, false, false);
        renderPreview(result.plan, result.state, result.cfg, result.timings);
        setStatus('Review groups below and click Apply selected');
      } else if (!result.groups) {
        setStatus(result.msg || 'No groups created');
      } else {
        const t = result.timings;
        setStatus(
          `Created/updated ${result.groups} group${result.groups === 1 ? '' : 's'} · ${result.tabs} tabs` +
            (result.dropped ? ` · ${result.dropped} invalid IDs dropped` : '') +
            (result.fallbackNote || '') +
            '\n' +
            `sanitize ${t.sanitizeMs.toFixed(0)} ms · AI ${t.apiMs.toFixed(0)} ms · apply ${t.applyMs.toFixed(0)} ms`,
          'ok'
        );
      }
      return result;
    } catch (e) {
      setStatus(e.message || String(e), 'err');
      return { ok: false, error: e.message || String(e) };
    } finally {
      setBusy(false);
    }
  }

  async function runUndo() {
    if (pendingPreview) {
      clearPreview();
      setStatus('Cancelled preview');
      return { ok: true, cancelled: true };
    }
    setBusy(true);
    try {
      const r = await withZenLock(window, async () => {
        internalMutation = true;
        try {
          return await rollbackZenState(window);
        } finally {
          internalMutation = false;
        }
      });
      if (!r?.ok) {
        setStatus(r?.error || 'Undo failed', 'err');
      } else if (r.restored) {
        if (r.undoneGroups?.length && getBoolPref('learn-feedback', true)) {
          const nextFb = recordUndoFeedback(
            getFeedbackStore(),
            r.undoneGroups.map((grp) => grp.map((t) => tabSignature(t)))
          );
          saveFeedbackStore(nextFb);
        }
        setStatus(r.fromDisk ? 'Restored layout from previous session' : 'Restored previous layout', 'ok');
      } else {
        setStatus(r.reason || 'Nothing to undo');
      }
      return r;
    } catch (e) {
      setStatus(e.message || String(e), 'err');
      return { ok: false, error: e.message || String(e) };
    } finally {
      setBusy(false);
    }
  }

  async function handleDuplicates() {
    if (armedDupes) {
      setBusy(true);
      try {
        const closed = await withZenLock(window, () =>
          closeDuplicateZenTabs(window, armedDupes.tabById, armedDupes.closeIds)
        );
        clearDuplicateArm();
        setStatus(`Closed ${closed} duplicate tab${closed === 1 ? '' : 's'}`, closed ? 'ok' : '');
      } finally {
        setBusy(false);
      }
      return;
    }
    const mode = getStrPref('mode', 'folders') === 'groups' ? 'groups' : 'folders';
    const state = captureZenState(window, { mode });
    const res = findDuplicateTabs(state.tabs, { activeId: state.activeId });
    if (!res.closeIds.length) {
      setStatus('No duplicate ungrouped tabs found');
      return;
    }
    armedDupes = { tabById: state.tabById, closeIds: res.closeIds };
    dupBtn.textContent = `Close Dupes (${res.closeIds.length})`;
    const preview = res.duplicates
      .slice(0, 4)
      .map((d) => `· ${d.title} (${d.closeIds.length} extra)`)
      .join('\n');
    setStatus(`Found ${res.closeIds.length} duplicate tab(s):\n${preview}\nClick Close Dupes to remove.`, 'busy');
  }

  async function handleCleanup() {
    setBusy(true);
    try {
      const mode = getStrPref('mode', 'folders') === 'groups' ? 'groups' : 'folders';
      const r = await withZenLock(window, () => cleanupZenFolders(window, { mode, mergeDuplicates: true }));
      if (!r.removedEmpty && !r.merged) setStatus('No empty or duplicate groups found');
      else setStatus(`Removed ${r.removedEmpty} empty · merged ${r.merged} duplicate`, 'ok');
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
  previewCheck.addEventListener('change', (e) => setBoolPref('preview-before-apply', e.target.checked));
  collapseCheck.addEventListener('change', (e) => setBoolPref('collapse-new', e.target.checked));
  hibernateCheck.addEventListener('change', (e) => setBoolPref('hibernate-collapsed', e.target.checked));
  workspaceCheck.addEventListener('change', (e) => setBoolPref('route-workspaces', e.target.checked));
  autoSortCheck.addEventListener('change', (e) => setBoolPref('auto-sort-new', e.target.checked));
  autoTidySelect.addEventListener('change', (e) => setStrPref('auto-tidy-threshold', e.target.value));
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
  endpointInput.addEventListener('change', () => flushInputs({ refresh: false }));
  rulesInput.addEventListener('change', () => flushInputs({ refresh: false }));
  promptInput.addEventListener('change', () => flushInputs({ refresh: false }));
  tidyBtn.addEventListener('click', () => runTidy({ interactive: true }));
  undoBtn.addEventListener('click', () => runUndo());
  dupBtn.addEventListener('click', () => handleDuplicates());
  cleanBtn.addEventListener('click', () => handleCleanup());
  panel.addEventListener('popupshowing', () => {
    clearDuplicateArm();
    syncPanelFromPrefs();
  });

  // Feedback learning + background auto-tidy & auto-sort new tabs.
  let autoTidyTimer = null;
  const newTabOpenedAt = new WeakMap();
  const sortTimers = new WeakMap();
  const lastGroupByTab = new WeakMap();

  function tabSigFromElement(tab) {
    const url = getTabUrl(window, tab);
    const domain = cleanDomain(url);
    const title = cleanTitle(getTabTitle(tab), domain);
    return tabSignature({ title, domain });
  }

  function snapshotGroupMembers(grp) {
    return Array.from(grp?.tabs || [])
      .filter((t) => t && t.isConnected !== false && !t.hasAttribute?.('zen-empty-tab'))
      .map((t) => tabSigFromElement(t));
  }

  function scheduleAutoTidy() {
    const threshold = Number(getStrPref('auto-tidy-threshold', '0')) || 0;
    if (threshold <= 0) return;
    clearTimeout(autoTidyTimer);
    autoTidyTimer = setTimeout(async () => {
      if (busyState || pendingPreview || panel.state === 'open') return;
      const mode = getStrPref('mode', 'folders') === 'groups' ? 'groups' : 'folders';
      try {
        const state = captureZenState(window, { mode });
        if (state.tabs.length >= threshold) {
          await runTidy({ interactive: false });
        }
      } catch {
        /* ignore background auto-tidy failure */
      }
    }, 8000);
  }

  function scheduleAutoSortTab(tab) {
    if (!getBoolPref('auto-sort-new', false)) return;
    if (!tab || tab.isConnected === false || tab.pinned || tab.group) return;
    const openedAt = newTabOpenedAt.get(tab) || 0;
    if (!openedAt || Date.now() - openedAt > 45000) return;
    const prevTimer = sortTimers.get(tab);
    if (prevTimer) clearTimeout(prevTimer);
    sortTimers.set(
      tab,
      setTimeout(async () => {
        if (busyState || tab.isConnected === false || tab.pinned || tab.group) return;
        const url = getTabUrl(window, tab);
        if (!/^https?:/i.test(url)) return;
        const domain = cleanDomain(url);
        const title = cleanTitle(getTabTitle(tab), domain);
        if (!title || /^(New Tab|Loading)/i.test(title)) return;
        const mode = getStrPref('mode', 'folders') === 'groups' ? 'groups' : 'folders';
        try {
          await withZenLock(window, async () => {
            if (tab.isConnected === false || tab.pinned || tab.group) return;
            const state = captureZenState(window, { mode });
            const foundEntry = [...state.tabById.entries()].find(([, t]) => t === tab);
            if (!foundEntry || !state.existingGroups.length) return;
            const tabItem = state.compressed.find((c) => c.id === foundEntry[0]);
            if (!tabItem) return;

            const { matchedGroups } = applyRules([tabItem], state.existingGroups, getStrPref('rules', ''));
            let targetName = matchedGroups[0]?.name || null;
            if (!targetName) {
              const rawProfile = getStrPref('local-profile', getBoolPref('local-extra-models', true) ? 'max' : 'fast');
              targetName = await classifySingleTabLocal(tabItem, state.existingGroups, {
                win: window,
                profile: LOCAL_PROFILES[rawProfile] ? rawProfile : 'max',
              });
            }
            if (!targetName) return;
            internalMutation = true;
            try {
              await applyZenGroupDiff(
                window,
                { groups: [{ name: targetName, color: 'blue', tabIds: [tabItem.id] }] },
                state.tabById,
                { mode, workspaceId: state.workspaceId, collapseNew: false }
              );
            } finally {
              internalMutation = false;
            }
          });
        } catch {
          /* ignore auto-sort error */
        }
      }, 2500)
    );
  }

  const onTabOpen = (e) => {
    const tab = e.target;
    if (tab) newTabOpenedAt.set(tab, Date.now());
    scheduleAutoTidy();
  };
  const onTabAttrModified = (e) => {
    const tab = e.target;
    if (!tab || tab.tagName?.toLowerCase?.() !== 'tab') return;
    scheduleAutoSortTab(tab);
    scheduleAutoTidy();
  };
  const onTabGrouped = (e) => {
    const tab = e.target;
    if (!tab || tab.tagName?.toLowerCase?.() !== 'tab') return;
    const prevGrp = lastGroupByTab.get(tab) || null;
    const curGrp = tab.group || null;
    lastGroupByTab.set(tab, curGrp);
    if (internalMutation || !curGrp || curGrp === prevGrp || !getBoolPref('learn-feedback', true)) return;
    const movedSig = tabSigFromElement(tab);
    const peerSigs = snapshotGroupMembers(curGrp).filter((s) => s !== movedSig);
    const oldPeerSigs = prevGrp ? snapshotGroupMembers(prevGrp).filter((s) => s !== movedSig) : [];
    if (peerSigs.length || oldPeerSigs.length) {
      saveFeedbackStore(recordMoveFeedback(getFeedbackStore(), movedSig, peerSigs, oldPeerSigs));
    }
  };
  const onTabUngrouped = (e) => {
    const tab = e.target;
    if (!tab || tab.tagName?.toLowerCase?.() !== 'tab') return;
    if (tab.group) lastGroupByTab.set(tab, tab.group);
  };

  window.addEventListener('TabOpen', onTabOpen);
  window.addEventListener('TabAttrModified', onTabAttrModified);
  window.addEventListener('TabGrouped', onTabGrouped);
  window.addEventListener('TabUngrouped', onTabUngrouped);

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

  // Keyboard shortcuts: Accel+Shift+Y (Tidy) & Accel+Shift+U (Undo), CSP-safe <command>
  let keyEl = null;
  let keyUndoEl = null;
  let cmdEl = null;
  let cmdUndoEl = null;
  const keyset = document.getElementById('mainKeyset');
  const cmdset = document.getElementById('mainCommandSet');
  if (keyset) {
    keyEl = document.createXULElement('key');
    keyEl.id = IDS.key;
    keyEl.setAttribute('key', 'Y');
    keyEl.setAttribute('modifiers', 'accel,shift');

    keyUndoEl = document.createXULElement('key');
    keyUndoEl.id = IDS.keyUndo;
    keyUndoEl.setAttribute('key', 'U');
    keyUndoEl.setAttribute('modifiers', 'accel,shift');

    if (cmdset) {
      cmdEl = document.createXULElement('command');
      cmdEl.id = IDS.cmdTidy;
      cmdEl.addEventListener('command', () => runTidy({ interactive: true }));
      cmdset.appendChild(cmdEl);
      keyEl.setAttribute('command', cmdEl.id);

      cmdUndoEl = document.createXULElement('command');
      cmdUndoEl.id = IDS.cmdUndo;
      cmdUndoEl.addEventListener('command', () => runUndo());
      cmdset.appendChild(cmdUndoEl);
      keyUndoEl.setAttribute('command', cmdUndoEl.id);
    } else {
      keyEl.addEventListener('command', () => runTidy({ interactive: true }));
      keyUndoEl.addEventListener('command', () => runUndo());
    }
    keyset.appendChild(keyEl);
    keyset.appendChild(keyUndoEl);
  }

  window.zenAiTabsCommands = {
    tidy: () => runTidy({ interactive: true }),
    undo: () => runUndo(),
    findDuplicates: () => handleDuplicates(),
    cleanup: () => handleCleanup(),
  };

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
    clearTimeout(autoTidyTimer);
    window.removeEventListener('TabOpen', onTabOpen);
    window.removeEventListener('TabAttrModified', onTabAttrModified);
    window.removeEventListener('TabGrouped', onTabGrouped);
    window.removeEventListener('TabUngrouped', onTabUngrouped);
    try {
      Services.prefs.removeObserver(PREF_PREFIX, prefObserver);
    } catch {
      /* ignore */
    }
    btn.remove();
    panel.remove();
    keyEl?.remove();
    keyUndoEl?.remove();
    cmdEl?.remove();
    cmdUndoEl?.remove();
    uninstallWindowSyncPatch(window);
    resetChromeLocalEngine();
    delete window.zenAiTabsCommands;
    delete window.__zenAiTabsTeardown;
  };

  window.__zenAiTabsTeardown = teardown;
  if (typeof window.addUnloadListener === 'function') {
    window.addUnloadListener(teardown);
  }
})();
