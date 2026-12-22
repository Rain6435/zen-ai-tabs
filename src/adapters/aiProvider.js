// Unified BYOK adapter. Pure ESM; uses global fetch only. No telemetry, no proxy.
import { toPromptLines } from '../core/sanitize.js';

export const COLORS = ['blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
export const VALID_TAB_GROUP_COLORS = ['grey', ...COLORS];
export const MAX_NAME = 18;
export const DEFAULT_MODELS = {
  gemini: 'gemini-3.1-flash-lite',
  claude: 'claude-haiku-5-5',
  claudeOauth: 'claude-haiku-4-5-20251001',
  openai: 'gpt-6-luna',
  custom: 'llama3.2',
};
export const DEFAULT_ENDPOINTS = {
  custom: 'http://localhost:11434/v1/chat/completions',
};
const TIMEOUT_MS = 20000;

export const GROUP_SCHEMA = {
  type: 'object',
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'emoji + short name, <= 18 chars' },
          color: { type: 'string', enum: COLORS },
          tabIds: { type: 'array', items: { type: 'integer' } },
        },
        required: ['name', 'color', 'tabIds'],
        additionalProperties: false,
      },
    },
  },
  required: ['groups'],
  additionalProperties: false,
};

function buildSchema(opts = {}) {
  const workspaces = Array.isArray(opts?.workspaces) ? opts.workspaces.filter(Boolean) : [];
  if (!workspaces.length) return GROUP_SCHEMA;
  return {
    ...GROUP_SCHEMA,
    properties: {
      groups: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ...GROUP_SCHEMA.properties.groups.items.properties,
            workspace: {
              type: 'string',
              description: `Optional target workspace (${workspaces.map((w) => w.name).join(', ')})`,
            },
          },
          required: ['name', 'color', 'tabIds'],
          additionalProperties: false,
        },
      },
    },
  };
}

const SYSTEM = [
  'You cluster browser tabs into topical groups.',
  'Input lines are "[ID | domain | title]". Output only the JSON defined by the schema.',
  'Rules: each tabId may appear in at most one group; only use IDs from the input;',
  'reuse an existing group name exactly when a tab fits it; create at most 8 new groups;',
  'do not create new groups with fewer than 2 tabs (1 tab is allowed when reusing an existing group name); leave unrelated tabs out.',
  'Group name: one emoji then a short label, max 18 characters.',
].join(' ');

function buildSystemPrompt(opts = {}) {
  const parts = [SYSTEM];
  const workspaces = Array.isArray(opts?.workspaces) ? opts.workspaces.filter(Boolean) : [];
  if (workspaces.length) {
    const desc = workspaces.map((w) => JSON.stringify(w.name)).join(', ');
    parts.push(`Optional workspace routing: if a group clearly belongs in another existing workspace (${desc}), set "workspace" to that exact workspace name; otherwise omit "workspace".`);
  }
  const custom = String(opts?.customPrompt || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (custom) {
    parts.push(`User instructions: ${custom}`);
  }
  return parts.join(' ');
}

export class ProviderError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}

function buildUserPrompt(compressed, existingGroups) {
  const existing = existingGroups.length
    ? `Existing groups (reuse exact name when applicable): ${existingGroups.map((g) => JSON.stringify(g.name)).join(', ')}\n`
    : '';
  return `${existing}Tabs:\n${toPromptLines(compressed)}`;
}

async function post(url, headers, body, timeoutMs = TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const request = async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new ProviderError(`HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
    try {
      return JSON.parse(text);
    } catch {
      throw new ProviderError('Provider returned non-JSON body', res.status);
    }
  };
  return request().catch((e) => {
    if (e.name === 'AbortError') throw new ProviderError('Provider timeout');
    if (e instanceof TypeError) {
      throw new ProviderError(
        `Network/CORS error calling ${new URL(url).hostname} — check connectivity and extension site permissions (${e.message})`
      );
    }
    throw e;
  }).finally(() => clearTimeout(timer));
}

function parseJsonPayload(s) {
  if (typeof s !== 'string') return s;
  let cleaned = s.trim();
  const fence = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) cleaned = fence[1].trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(cleaned.slice(first, last + 1));
      } catch {
        /* fall through */
      }
    }
    throw new ProviderError('Model output is not valid JSON');
  }
}

export function normalizeChatEndpoint(endpoint) {
  const raw = String(endpoint || DEFAULT_ENDPOINTS.custom).trim();
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new ProviderError(`Invalid custom endpoint URL: ${raw}`);
  }
  if (!/^https?:$/i.test(u.protocol)) {
    throw new ProviderError('Custom endpoint URL must start with http:// or https://');
  }
  const path = u.pathname.replace(/\/+$/, '');
  if (!path) u.pathname = '/v1/chat/completions';
  else if (/\/v\d+$/i.test(path)) u.pathname = `${path}/chat/completions`;
  return u.href;
}

// Gemini: generateContent with responseMimeType + responseJsonSchema (REST, camelCase).
export async function callGemini(compressed, apiKey, model = DEFAULT_MODELS.gemini, existingGroups = [], opts = {}) {
  const data = await post(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { 'x-goog-api-key': apiKey },
    {
      systemInstruction: { parts: [{ text: buildSystemPrompt(opts) }] },
      contents: [{ role: 'user', parts: [{ text: buildUserPrompt(compressed, existingGroups) }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 4096,
        responseMimeType: 'application/json',
        responseJsonSchema: buildSchema(opts),
      },
    }
  );
  const candidate = data?.candidates?.[0];
  const text = candidate?.content?.parts
    ?.filter((p) => !p.thought)
    .map((p) => p.text ?? '')
    .join('');
  if (!text) {
    if (candidate?.finishReason === 'MAX_TOKENS') throw new ProviderError('Gemini output truncated (MAX_TOKENS)');
    throw new ProviderError('Gemini returned no content');
  }
  try {
    return parseJsonPayload(text);
  } catch (e) {
    if (candidate?.finishReason === 'MAX_TOKENS') throw new ProviderError('Gemini output truncated (MAX_TOKENS)');
    throw e;
  }
}

// Claude: single enforced tool call.
// credential: API key string, or { type: 'apikey' | 'oauth', token }.
// OAuth (Claude Pro/Max, from ~/.claude/.credentials.json) uses Bearer auth with the oauth beta flag;
// non-exempt models reject OAuth tokens outside Claude Code, so Haiku 4.5 is the OAuth default.
export async function callClaude(compressed, credential, model = DEFAULT_MODELS.claude, existingGroups = [], opts = {}) {
  const TOOL = 'apply_tab_groups';
  const auth = typeof credential === 'string' ? { type: 'apikey', token: credential } : credential;
  if (auth.type === 'oauth' && !/haiku/i.test(model)) {
    throw new ProviderError(
      'Claude OAuth tokens are limited to Haiku models. Leave Model blank for the OAuth default (claude-haiku-4-5-20251001).'
    );
  }
  const headers =
    auth.type === 'oauth'
      ? { authorization: `Bearer ${auth.token}`, 'anthropic-beta': 'oauth-2025-04-20' }
      : { 'x-api-key': auth.token };
  headers['anthropic-version'] = '2023-06-01';
  headers['anthropic-dangerous-direct-browser-access'] = 'true';

  const supportsTemperature = !/^(?:claude-(?:haiku|sonnet|opus)-|claude-)(?:5|6)(?:[-.]|$)/i.test(model);
  let data;
  try {
    data = await post('https://api.anthropic.com/v1/messages', headers, {
      model,
      max_tokens: 4096,
      ...(supportsTemperature ? { temperature: 0 } : {}),
      system: buildSystemPrompt(opts),
      tools: [{ name: TOOL, description: 'Apply the tab grouping plan.', input_schema: buildSchema(opts) }],
      tool_choice: { type: 'tool', name: TOOL },
      messages: [{ role: 'user', content: buildUserPrompt(compressed, existingGroups) }],
    });
  } catch (e) {
    if (auth.type === 'oauth' && e.status === 401) {
      // Keep Anthropic's own error text so the cause (token vs model) is visible.
      throw new ProviderError(`Claude OAuth rejected (${e.message}). If the token is fresh, check the model is claude-haiku-4-5-20251001.`, 401);
    }
    if (auth.type === 'oauth' && e.status === 429) {
      throw new ProviderError(
        `Claude OAuth rejected or rate-limited (${e.message}). If not at your 5-hour subscription limit, set Model to claude-haiku-4-5-20251001 (newer models require Claude Code client headers).`,
        429
      );
    }
    throw e;
  }
  const block = data?.content?.find((b) => b.type === 'tool_use' && b.name === TOOL);
  if (!block || typeof block.input !== 'object') {
    if (data?.stop_reason === 'max_tokens') throw new ProviderError('Claude output truncated (max_tokens)');
    throw new ProviderError('Claude returned no tool_use block');
  }
  return block.input;
}

// OpenAI: Chat Completions with strict json_schema.
export async function callOpenAI(compressed, apiKey, model = DEFAULT_MODELS.openai, existingGroups = [], opts = {}) {
  const payload = {
    model,
    max_completion_tokens: 4096,
    messages: [
      { role: 'system', content: buildSystemPrompt(opts) },
      { role: 'user', content: buildUserPrompt(compressed, existingGroups) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'apply_tab_groups', strict: true, schema: buildSchema(opts) },
    },
  };
  // gpt-6-luna supports reasoning_effort: 'none' for lowest latency; other models may reject it.
  if (/^gpt-6-luna(?:-|$)/i.test(model)) {
    payload.reasoning_effort = 'none';
  }
  const data = await post(
    'https://api.openai.com/v1/chat/completions',
    { authorization: `Bearer ${apiKey}` },
    payload
  );
  const choice = data?.choices?.[0];
  if (choice?.message?.refusal) throw new ProviderError(`OpenAI refused request: ${choice.message.refusal}`);
  const content = choice?.message?.content;
  if (!content) {
    if (choice?.finish_reason === 'length') throw new ProviderError('OpenAI output truncated (length)');
    throw new ProviderError('OpenAI returned no content');
  }
  try {
    return parseJsonPayload(content);
  } catch (e) {
    if (choice?.finish_reason === 'length') throw new ProviderError('OpenAI output truncated (length)');
    throw e;
  }
}

// OpenAI-compatible custom endpoint (Ollama, LM Studio, OpenRouter, vLLM, etc.).
export async function callOpenAICompatible(
  compressed,
  apiKey,
  model = DEFAULT_MODELS.custom,
  existingGroups = [],
  opts = {}
) {
  const endpoint = normalizeChatEndpoint(opts?.endpoint || DEFAULT_ENDPOINTS.custom);
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const system = `${buildSystemPrompt(opts)} Reply with a JSON object matching {"groups":[{"name":"...","color":"blue","tabIds":[1,2]}]}. Colors: ${COLORS.join(', ')}.`;
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: buildUserPrompt(compressed, existingGroups) },
  ];
  const baseBody = { model, temperature: 0, max_tokens: 4096, messages };

  let data;
  try {
    data = await post(endpoint, headers, { ...baseBody, response_format: { type: 'json_object' } }, 45000);
  } catch (e) {
    if (e.status === 400 || e.status === 422) {
      data = await post(endpoint, headers, baseBody, 45000);
    } else {
      throw e;
    }
  }
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new ProviderError('Custom endpoint returned no content');
  return parseJsonPayload(content);
}

const ADAPTERS = {
  gemini: callGemini,
  claude: callClaude,
  openai: callOpenAI,
  custom: callOpenAICompatible,
};

export function callProvider(provider, compressed, apiKey, model, existingGroups, opts = {}) {
  const fn = ADAPTERS[provider];
  if (!fn) throw new ProviderError(`Unknown provider: ${provider}`);
  return fn(compressed, apiKey, model || undefined, existingGroups, opts);
}

// Schema validation + sanitization of model output. Never trusts IDs or structure.
// allowedIds: Set<number> of tab IDs that were actually sent.
export function validateGroups(raw, allowedIds, existingGroupNames = [], { allowedWorkspaces = [] } = {}) {
  const existingSet = new Set(
    [...existingGroupNames].map((n) => String(n || '').trim().toLowerCase()).filter(Boolean)
  );
  const wsMap = new Map(
    (allowedWorkspaces || [])
      .map((w) => (typeof w === 'string' ? w : w?.name))
      .filter(Boolean)
      .map((name) => [name.trim().toLowerCase(), name.trim()])
  );
  const seen = new Set();
  const out = [];
  let dropped = 0;
  const list = Array.isArray(raw?.groups) ? raw.groups : [];
  for (const g of list) {
    const name = typeof g?.name === 'string' ? [...g.name.trim()].slice(0, MAX_NAME).join('') : '';
    const color = COLORS.includes(g?.color) ? g.color : 'blue';
    const ids = Array.isArray(g?.tabIds) ? g.tabIds : [];
    const clean = [];
    const localSeen = new Set();
    for (const id of ids) {
      if (Number.isInteger(id) && allowedIds.has(id) && !seen.has(id) && !localSeen.has(id)) {
        localSeen.add(id);
        clean.push(id);
      } else {
        dropped++;
      }
    }
    const minSize = existingSet.has(name.toLowerCase()) ? 1 : 2;
    if (!name || clean.length < minSize) continue;
    for (const id of clean) seen.add(id);
    const wsKey = typeof g?.workspace === 'string' ? g.workspace.trim().toLowerCase() : '';
    const workspace = wsKey && wsMap.has(wsKey) ? wsMap.get(wsKey) : undefined;
    out.push({ name, color, tabIds: clean, ...(workspace ? { workspace } : {}) });
  }
  return { groups: out, dropped };
}
