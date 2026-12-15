// Chrome-scope local AI pipeline for Zen Browser via EngineProcess.sys.mjs:
//   1. Embed tabs + existing groups (title + domain + sanitized URL hint + loaded-page snippet)
//      using a configurable ensemble of local embedders:
//      - max (default): smart-tab-embedding + bge-base-en-v1.5 + gte-base + all-mpnet-base-v2
//      - balanced: smart-tab-embedding + all-MiniLM-L6-v2 + bge-small-en-v1.5
//      - fast: smart-tab-embedding only
//   2. Fuse per-model cosine distances via z-normalisation (batch stats blended with priors).
//   3. Cluster non-generic tabs with average-linkage agglomerative clustering.
//   4. Attach coherent clusters/strong singletons to existing Zen folders/groups.
//   5. Optional Qwen2.5-0.5B-Instruct critic peels borderline outliers from loose clusters.
//   6. Name each new cluster via Mozilla/smart-tab-topic (text2text-generation).
import { COLORS, MAX_NAME, ProviderError } from '../src/adapters/aiProvider.js';
import { extractDomainBase } from '../src/core/sanitize.js';
import { tabSignature, feedbackPairSet } from '../src/core/rules.js';

export const DEFAULT_CLUSTER_DISTANCE = 0.85; // raw cosine distance (single-model helper)
export const DEFAULT_CLUSTER_Z = -1.4; // fused z-distance cut for max-quality ensemble
export const DEFAULT_EXISTING_Z = -1.5; // mean fused z-distance for a whole cluster to join an existing group
export const DEFAULT_EXISTING_SINGLE_Z = -1.8; // stricter bar for a lone tab
const EXISTING_MARGIN_Z = 0.1;
const PRIOR_WEIGHT = 60; // pseudo-pairs given to the per-model prior distance stats
const CRITIC_CHECK_Z = -0.95; // only ask the optional LLM critic about members looser than this
const CRITIC_MAX_CALLS = 6;

// Prior pairwise cosine-distance mean/std per model, measured on a labelled ~76-tab set.
// They stabilise z-normalisation for small tab batches.
export const EMBEDDING_MODELS = [
  { key: 'moz', modelId: 'Mozilla/smart-tab-embedding', required: true, prior: { mu: 0.94, sd: 0.106 } },
  { key: 'bgeB', modelId: 'Xenova/bge-base-en-v1.5', dtype: 'q8', prior: { mu: 0.461, sd: 0.056 } },
  { key: 'gteB', modelId: 'Xenova/gte-base', dtype: 'q8', prior: { mu: 0.287, sd: 0.034 } },
  { key: 'mpnet', modelId: 'Xenova/all-mpnet-base-v2', dtype: 'q8', prior: { mu: 0.855, sd: 0.092 } },
  { key: 'mini', modelId: 'Xenova/all-MiniLM-L6-v2', dtype: 'q8', prior: { mu: 0.9, sd: 0.098 } },
  { key: 'bge', modelId: 'Xenova/bge-small-en-v1.5', dtype: 'q8', prior: { mu: 0.558, sd: 0.069 } },
];

export const LOCAL_PROFILES = {
  max: { extraModels: ['bgeB', 'gteB', 'mpnet'], clusterZ: -1.4, existingZ: -1.5 },
  balanced: { extraModels: ['mini', 'bge'], clusterZ: -1.3, existingZ: -1.5 },
  fast: { extraModels: [], clusterZ: -1.3, existingZ: -1.5 },
};
export const DEFAULT_EXTRA_MODELS = LOCAL_PROFILES.max.extraModels;

const CREATE_ENGINE_TIMEOUT_MS = 120000;
const RUN_ENGINE_TIMEOUT_MS = 60000;
const MAX_EMBED_CHARS = 500;
const MAX_EMBED_CACHE = 500;
const MAX_NEW_GROUPS = 12;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'how', 'from', 'that', 'this', 'your', 'you', 'are', 'was', 'were',
  'has', 'have', 'had', 'not', 'but', 'can', 'all', 'new', 'more', 'about', 'into', 'use', 'using',
  'what', 'why', 'when', 'where', 'who', 'which', 'com', 'org', 'net', 'edu', 'gov', 'www', 'http',
  'https', 'html', 'php', 'jsp', 'asp', 'page', 'home', 'index', 'welcome', 'login', 'sign', 'app',
]);

const embedStates = new Map(); // model key -> { enginePromise, queue, cache, failed }
let topicEnginePromise = null;
let topicQueue = Promise.resolve();
let criticEnginePromise = null;
let criticQueue = Promise.resolve();

function stateFor(key) {
  if (!embedStates.has(key)) {
    embedStates.set(key, { enginePromise: null, queue: Promise.resolve(), cache: new Map(), failed: false });
  }
  return embedStates.get(key);
}

export function resetChromeLocalEngine() {
  embedStates.clear();
  topicEnginePromise = null;
  topicQueue = Promise.resolve();
  criticEnginePromise = null;
  criticQueue = Promise.resolve();
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ProviderError(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function ensureMlEnabledPref(win) {
  try {
    if (!win?.Services?.prefs?.getBoolPref?.('browser.ml.enable', false)) {
      win?.Services?.prefs?.setBoolPref?.('browser.ml.enable', true);
    }
  } catch {
    /* ignore if pref is locked */
  }
}

function isRecoverableEngineError(err) {
  return /(Port does not exist|closed|not created|timed out|ActorDestroyed)/i.test(
    String(err?.message || err)
  );
}

function averageVectors(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  if (typeof rows[0] === 'number') return rows.slice();
  const dim = rows[0]?.length || 0;
  if (!dim) return null;
  const avg = new Array(dim).fill(0);
  let count = 0;
  for (const row of rows) {
    if (!row || row.length !== dim) continue;
    for (let i = 0; i < dim; i++) avg[i] += Number(row[i]) || 0;
    count++;
  }
  if (!count) return null;
  for (let i = 0; i < dim; i++) avg[i] /= count;
  return avg;
}

export function l2Normalize(vec) {
  if (!vec || !vec.length) return null;
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (!norm) return null;
  const out = new Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

export function poolEmbedding(raw) {
  if (!raw) return null;
  let vec = null;
  if (Array.isArray(raw?.[0]?.embedding)) {
    vec = averageVectors(raw[0].embedding);
  } else if (Array.isArray(raw?.embedding)) {
    vec = averageVectors(raw.embedding);
  } else if (Array.isArray(raw?.[0])) {
    vec = averageVectors(raw[0]);
  } else if (Array.isArray(raw)) {
    vec = averageVectors(raw);
  } else if (raw?.data && typeof raw.data.length === 'number') {
    const flat = Array.from(raw.data, (v) => Number(v) || 0);
    if (flat.length > 0) {
      const dims = Array.isArray(raw.dims) ? raw.dims : null;
      if (dims && dims.length === 3 && dims[1] > 1 && dims[2] > 0 && flat.length >= dims[1] * dims[2]) {
        const tokens = dims[1];
        const dim = dims[2];
        const rows = [];
        for (let t = 0; t < tokens; t++) {
          rows.push(flat.slice(t * dim, (t + 1) * dim));
        }
        vec = averageVectors(rows);
      } else {
        vec = flat;
      }
    }
  }
  return l2Normalize(vec);
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

// Lance-Williams average-linkage hierarchical clustering over cosine distance (1 - cosineSim).
export function agglomerativeClusterCosine(vectors, distanceThreshold = DEFAULT_CLUSTER_DISTANCE) {
  const n = vectors.length;
  if (n === 0) return [];
  if (n === 1) return [[0]];

  const normed = vectors.map((v) => l2Normalize(v));
  const members = vectors.map((_, i) => [i]);
  const active = new Set(vectors.map((_, i) => i));
  const size = new Array(n).fill(1);
  const D = Array.from({ length: n }, () => new Array(n).fill(2));

  for (let i = 0; i < n; i++) {
    D[i][i] = 0;
    for (let j = i + 1; j < n; j++) {
      const dist = normed[i] && normed[j] ? 1 - cosineSimilarity(normed[i], normed[j]) : 2;
      D[i][j] = D[j][i] = dist;
    }
  }

  while (active.size > 1) {
    const act = [...active];
    let mi = -1;
    let mj = -1;
    let md = Infinity;
    for (let a = 0; a < act.length; a++) {
      for (let b = a + 1; b < act.length; b++) {
        const d = D[act[a]][act[b]];
        if (d < md) {
          md = d;
          mi = act[a];
          mj = act[b];
        }
      }
    }
    if (mi === -1 || md > distanceThreshold) break;

    const si = size[mi];
    const sj = size[mj];
    const denom = si + sj;
    for (const m of active) {
      if (m === mi || m === mj) continue;
      const mergedDist = (si * D[mi][m] + sj * D[mj][m]) / denom;
      D[mi][m] = D[m][mi] = mergedDist;
    }
    members[mi].push(...members[mj]);
    size[mi] = denom;
    active.delete(mj);
  }

  return [...active].map((id) => members[id]);
}

// Average-linkage agglomerative clustering over a precomputed distance matrix.
export function agglomerativeClusterMatrix(D0, threshold) {
  const n = D0.length;
  if (n === 0) return [];
  const D = D0.map((r) => r.slice());
  const members = D.map((_, i) => [i]);
  const active = new Set(D.map((_, i) => i));
  const size = new Array(n).fill(1);
  while (active.size > 1) {
    const act = [...active];
    let mi = -1;
    let mj = -1;
    let md = Infinity;
    for (let a = 0; a < act.length; a++) {
      for (let b = a + 1; b < act.length; b++) {
        const d = D[act[a]][act[b]];
        if (d < md) {
          md = d;
          mi = act[a];
          mj = act[b];
        }
      }
    }
    if (mi === -1 || md > threshold) break;
    for (const m of active) {
      if (m === mi || m === mj) continue;
      D[mi][m] = D[m][mi] = (size[mi] * D[mi][m] + size[mj] * D[mj][m]) / (size[mi] + size[mj]);
    }
    members[mi].push(...members[mj]);
    size[mi] += size[mj];
    active.delete(mj);
  }
  return [...active].map((id) => members[id]);
}

const GENERIC_WORDS = new Set([
  'inbox', 'home', 'homepage', 'login', 'signin', 'dashboard', 'calendar', 'untitled', 'document',
  'new', 'tab', 'feed', 'news', 'welcome', 'meeting', 'week', 'search', 'google', 'mail', 'gmail',
  'docs', 'drive', 'sheets', 'slides', 'com', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct',
  'nov', 'dec', 'of', 'compose', 'archive', 'snooze', 'notifications', 'settings', 'account', 'profile',
]);

// True for pages whose title, URL path, and snippet say nothing beyond the site itself
// (Gmail Inbox, YouTube homepage, Zoom launch, ...). Left ungrouped.
export function isGenericTab(tab) {
  const title = String(tab?.title || '').toLowerCase().replace(/\(\d+\)/g, '');
  const hint = String(tab?.urlHint || '').toLowerCase();
  const snippet = String(tab?.snippet || '').toLowerCase();
  const domain = String(tab?.domain || '').toLowerCase();
  const domParts = domain.split('.').filter((p) => p.length >= 2);
  const base = extractDomainBase(domain);
  const nonGeneric = (str) =>
    str
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .filter(
        (w) =>
          !GENERIC_WORDS.has(w) &&
          !/^\d+$/.test(w) &&
          !domParts.includes(w) &&
          !(base && (base.includes(w) || w.includes(base)))
      );
  if (nonGeneric(title).length > 0) return false;
  if (nonGeneric(hint).length > 0) return false;
  if (nonGeneric(snippet).length >= 6) return false;
  return true;
}

// Per-model cosine-distance statistics (batch stats blended with the model's prior).
function distanceStats(vecs, prior) {
  const xs = [];
  for (let i = 0; i < vecs.length; i++) {
    if (!vecs[i]) continue;
    for (let j = i + 1; j < vecs.length; j++) {
      if (vecs[j]) xs.push(1 - cosineSimilarity(vecs[i], vecs[j]));
    }
  }
  if (!xs.length) return { ...prior };
  const mu = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mu) ** 2, 0) / xs.length) || prior.sd;
  const w = xs.length / (xs.length + PRIOR_WEIGHT);
  return { mu: w * mu + (1 - w) * prior.mu, sd: w * sd + (1 - w) * prior.sd };
}

// spaces: [{ vecs: (number[]|null)[], mu, sd }] -> fused z-distance between rows i and j.
function fusedZ(spaces, i, j, spacesB = spaces) {
  let sum = 0;
  let cnt = 0;
  for (let k = 0; k < spaces.length; k++) {
    const a = spaces[k].vecs[i];
    const b = spacesB[k].vecs[j];
    if (!a || !b) continue;
    sum += ((1 - cosineSimilarity(a, b)) - spaces[k].mu) / spaces[k].sd;
    cnt++;
  }
  return cnt ? sum / cnt : Infinity;
}

export function fusedDistanceMatrix(spaces, n, sigs = null, feedbackSets = null) {
  const D = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let z = fusedZ(spaces, i, j);
      if (Number.isFinite(z) && sigs && feedbackSets) {
        const pk = feedbackSets.pairKey(sigs[i], sigs[j]);
        if (feedbackSets.cannotLink.has(pk)) z = Math.max(z + 2.5, 1.5);
        else if (feedbackSets.mustLink.has(pk)) z = Math.min(z - 1.2, -1.0);
      }
      D[i][j] = D[j][i] = Number.isFinite(z) ? z : 99;
    }
  }
  return D;
}

export function extractClusterKeywords(tabs, maxKeywords = 5, { minDocs = 2 } = {}) {
  const counts = new Map();
  for (const t of tabs || []) {
    const seenInTab = new Set();
    const raw = [t?.title, t?.urlHint, String(t?.snippet || '').slice(0, 140)].filter(Boolean).join(' ');
    const tokens = raw
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
    for (const tok of tokens) {
      if (!seenInTab.has(tok)) {
        seenInTab.add(tok);
        counts.set(tok, (counts.get(tok) || 0) + 1);
      }
    }
    const domainBase = extractDomainBase(t?.domain || '');
    if (domainBase.length >= 3 && !STOPWORDS.has(domainBase) && !seenInTab.has(domainBase)) {
      seenInTab.add(domainBase);
      counts.set(domainBase, (counts.get(domainBase) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, df]) => df >= minDocs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxKeywords)
    .map(([word]) => word);
}

export function buildTopicPrompt(tabs) {
  const repTabs = (tabs || []).slice(0, 6);
  const keywords = extractClusterKeywords(repTabs, 5, { minDocs: 2 });
  const docs = repTabs
    .map((t) => {
      const title = String(t?.title || '').replace(/\s+/g, ' ').trim();
      const hint = String(t?.urlHint || '').replace(/\s+/g, ' ').trim();
      if (hint && title.length < 24 && !title.toLowerCase().includes(hint.toLowerCase())) {
        return title ? `${title} (${hint})` : hint;
      }
      return title || hint || String(t?.domain || '');
    })
    .filter(Boolean);
  if (keywords.length) {
    return `Topic from keywords: ${keywords.join(', ')}. titles: \n${docs.join(' \n')}`;
  }
  return `Topic from keywords: titles: \n${docs.join(' \n')}`;
}

function cutAtDuplicateWords(phrase) {
  const words = phrase.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return phrase;
  const seen = new Set();
  for (let i = 0; i < words.length; i++) {
    let base = words[i].toLowerCase();
    if (base.length > 3 && base.endsWith('s')) base = base.slice(0, -1);
    if (seen.has(base)) return words.slice(0, i).join(' ');
    seen.add(base);
  }
  return words.join(' ');
}

function toTitleCase(str) {
  return str
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function cleanTopicLabel(rawText, fallbackTabs = []) {
  let label = String(rawText || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^[.:,;!?-]+|[.:,;!?-]+$/g, '')
    .trim();

  label = cutAtDuplicateWords(label);

  const lower = label.toLowerCase();
  if (!label || lower === 'none' || lower === 'adult content' || !/[a-z0-9]/i.test(label)) {
    const kws = extractClusterKeywords(fallbackTabs, 2, { minDocs: 1 });
    if (kws.length) {
      label = toTitleCase(kws.join(' '));
    } else {
      const counts = new Map();
      for (const t of fallbackTabs || []) {
        const base = extractDomainBase(t?.domain || '');
        if (base) counts.set(base, (counts.get(base) || 0) + 1);
      }
      const topBase = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'Tabs';
      label = toTitleCase(topBase);
    }
  } else if (label === label.toLowerCase()) {
    label = toTitleCase(label);
  }

  const chars = [...label];
  if (chars.length <= MAX_NAME) return label;
  const cut = chars.slice(0, MAX_NAME).join('');
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= 4 ? cut.slice(0, lastSpace) : cut).trim();
}

async function createEngineWithHubFallback(win, opts, hubs = ['huggingface', 'mozilla']) {
  ensureMlEnabledPref(win);
  const { createEngine } = win.ChromeUtils.importESModule(
    'chrome://global/content/ml/EngineProcess.sys.mjs'
  );
  let lastErr = null;
  for (const modelHub of hubs) {
    try {
      return await withTimeout(
        createEngine({ ...opts, modelHub }),
        CREATE_ENGINE_TIMEOUT_MS,
        `Local ML engine (${opts.modelId})`
      );
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new ProviderError(`Failed to initialize ML engine ${opts.modelId}`);
}

function getEmbeddingEngine(win, model) {
  if (!win?.ChromeUtils?.importESModule) {
    throw new ProviderError('ChromeUtils.importESModule is unavailable outside browser chrome scope.');
  }
  const st = stateFor(model.key);
  if (!st.enginePromise) {
    st.enginePromise = createEngineWithHubFallback(win, {
      taskName: 'feature-extraction',
      modelId: model.modelId,
      engineId: `zen-ai-tabs-embedding-${model.key}`,
      ...(model.dtype ? { dtype: model.dtype } : {}),
    }).catch((err) => {
      st.enginePromise = null;
      throw err;
    });
  }
  return st.enginePromise;
}

function getTopicEngine(win) {
  if (!win?.ChromeUtils?.importESModule) {
    throw new ProviderError('ChromeUtils.importESModule is unavailable outside browser chrome scope.');
  }
  if (!topicEnginePromise) {
    topicEnginePromise = createEngineWithHubFallback(win, {
      taskName: 'text2text-generation',
      modelId: 'Mozilla/smart-tab-topic',
      engineId: 'zen-ai-tabs-topic',
      dtype: 'q8',
    }).catch((err) => {
      topicEnginePromise = null;
      throw err;
    });
  }
  return topicEnginePromise;
}

function runSerializedEmbedding(win, model, req) {
  const st = stateFor(model.key);
  const run = async () => {
    const engine = await getEmbeddingEngine(win, model);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, `Local embedding inference (${model.key})`);
  };
  const next = st.queue.then(run, run).catch(async (err) => {
    if (!isRecoverableEngineError(err)) throw err;
    st.enginePromise = null;
    return run();
  });
  st.queue = next.catch(() => {});
  return next;
}

function getCriticEngine(win) {
  if (!win?.ChromeUtils?.importESModule) {
    throw new ProviderError('ChromeUtils.importESModule is unavailable outside browser chrome scope.');
  }
  if (!criticEnginePromise) {
    criticEnginePromise = createEngineWithHubFallback(win, {
      taskName: 'text-generation',
      modelId: 'onnx-community/Qwen2.5-0.5B-Instruct',
      engineId: 'zen-ai-tabs-critic',
      dtype: 'q4',
    }).catch((err) => {
      criticEnginePromise = null;
      throw err;
    });
  }
  return criticEnginePromise;
}

function runSerializedTopic(win, req) {
  const exec = async () => {
    const engine = await getTopicEngine(win);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, 'Local topic naming');
  };
  const next = topicQueue.then(exec, exec).catch(async (err) => {
    if (!isRecoverableEngineError(err)) throw err;
    topicEnginePromise = null;
    const engine = await getTopicEngine(win);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, 'Local topic naming');
  });
  topicQueue = next.catch(() => {});
  return next;
}

function runSerializedCritic(win, req) {
  const exec = async () => {
    const engine = await getCriticEngine(win);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, 'Local LLM critic');
  };
  const next = criticQueue.then(exec, exec).catch(async (err) => {
    if (!isRecoverableEngineError(err)) throw err;
    criticEnginePromise = null;
    const engine = await getCriticEngine(win);
    return withTimeout(engine.run(req), RUN_ENGINE_TIMEOUT_MS, 'Local LLM critic');
  });
  criticQueue = next.catch(() => {});
  return next;
}

function extractChatReply(res) {
  const g = Array.isArray(res) ? res[0]?.generated_text : res?.generated_text;
  if (Array.isArray(g)) return String(g[g.length - 1]?.content || '').trim();
  return String(g || '').trim();
}

// Optional coherence check: inspects loose border members inside size>=3 clusters,
// or loose 2-tab pairs, and asks Qwen2.5-0.5B YES/NO whether they share a topic.
async function auditClustersWithCritic(win, clusters, embeddable, D, compressed) {
  let calls = 0;
  const audited = [];
  for (const rawCluster of clusters) {
    let cur = [...rawCluster];
    if (cur.length === 2 && calls < CRITIC_MAX_CALLS && D[cur[0]][cur[1]] > CRITIC_CHECK_Z) {
      const a = compressed[embeddable[cur[0]]];
      const b = compressed[embeddable[cur[1]]];
      const messages = [
        { role: 'system', content: 'You audit browser tab groups. Reply strictly YES or NO.' },
        {
          role: 'user',
          content: `Do these two tabs belong in the same specific topic group?\n- ${a.title} (${a.domain})\n- ${b.title} (${b.domain})`,
        },
      ];
      calls++;
      try {
        const res = await runSerializedCritic(win, {
          args: [messages],
          options: { max_new_tokens: 4, do_sample: false },
        });
        if (/^no\b/i.test(extractChatReply(res))) continue;
      } catch {
        /* keep pair on critic failure */
      }
    }
    if (cur.length >= 3 && calls < CRITIC_MAX_CALLS) {
      let checksForCluster = 0;
      while (cur.length >= 3 && checksForCluster < 2 && calls < CRITIC_MAX_CALLS) {
        let worst = -1;
        let worstMean = -Infinity;
        for (const k of cur) {
          const mean = cur.reduce((s, o) => s + (o === k ? 0 : D[k][o]), 0) / (cur.length - 1);
          if (mean > worstMean) {
            worstMean = mean;
            worst = k;
          }
        }
        if (worst < 0 || worstMean <= CRITIC_CHECK_Z) break;
        const others = cur
          .filter((k) => k !== worst)
          .slice(0, 5)
          .map((k) => {
            const t = compressed[embeddable[k]];
            return `- ${t.title} (${t.domain})`;
          })
          .join('\n');
        const cand = compressed[embeddable[worst]];
        const messages = [
          { role: 'system', content: 'You audit browser tab groups. Reply strictly YES or NO.' },
          {
            role: 'user',
            content: `Group tabs:\n${others}\nDoes this tab belong on the same topic?\n- ${cand.title} (${cand.domain})`,
          },
        ];
        calls++;
        checksForCluster++;
        try {
          const res = await runSerializedCritic(win, {
            args: [messages],
            options: { max_new_tokens: 4, do_sample: false },
          });
          const ans = extractChatReply(res);
          if (/^no\b/i.test(ans)) {
            cur = cur.filter((k) => k !== worst);
            continue;
          }
        } catch {
          break;
        }
        break;
      }
    }
    if (cur.length >= 2) audited.push(cur);
  }
  return audited;
}

async function embedText(win, model, rawText) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, MAX_EMBED_CHARS);
  if (!text) return null;
  const cache = stateFor(model.key).cache;
  if (cache.has(text)) {
    const hit = cache.get(text);
    cache.delete(text);
    cache.set(text, hit);
    return hit;
  }
  const res = await runSerializedEmbedding(win, model, {
    args: [[text]],
    options: { pooling: 'mean', normalize: true },
  });
  const vec = poolEmbedding(res);
  if (vec) {
    if (cache.size >= MAX_EMBED_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(text, vec);
  }
  return vec;
}

// Embed texts with every model in parallel. Optional models that fail are dropped for this run.
async function embedAll(win, models, texts) {
  const results = await Promise.all(
    models.map(async (model) => {
      const st = stateFor(model.key);
      if (st.failed && !model.required) return null;
      try {
        const vecs = [];
        for (const t of texts) vecs.push(await embedText(win, model, t));
        return { model, vecs };
      } catch (err) {
        if (model.required) throw err;
        st.failed = true;
        return null;
      }
    })
  );
  return results.filter(Boolean);
}

export function buildEmbedInput(t) {
  const title = String(t?.title || '').trim();
  const domain = String(t?.domain || '').trim();
  let head = title || domain;
  if (domain && domain !== 'local' && title && !title.toLowerCase().includes(domain.toLowerCase())) {
    head = `${title} (${domain})`;
  }
  const lowHead = head.toLowerCase();
  const hint = String(t?.urlHint || '').trim();
  if (hint) {
    const novel = hint.split(/\s+/).filter((w) => w && !lowHead.includes(w.toLowerCase()));
    if (novel.length) head += ` - ${novel.join(' ')}`;
  }
  const snippet = String(t?.snippet || '').replace(/\s+/g, ' ').trim();
  if (snippet && !lowHead.includes(snippet.toLowerCase().slice(0, 30))) {
    head += `: ${snippet}`;
  }
  return head;
}

function normalizeExistingGroups(existingGroups = []) {
  const seen = new Set();
  const out = [];
  for (const item of existingGroups || []) {
    const name = typeof item === 'string' ? item.trim() : String(item?.name || '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const samples = Array.isArray(item?.sampleTitles) ? item.sampleTitles.filter(Boolean).slice(0, 6) : [];
    out.push({ name, sampleTitles: samples });
  }
  return out;
}

export async function classifyChromeLocal(
  compressed,
  existingGroups = [],
  {
    win = globalThis,
    profile = 'max',
    clusterZ,
    existingZ,
    existingSingleZ = DEFAULT_EXISTING_SINGLE_Z,
    extraModels,
    llmCritic = false,
    feedback = null,
    workspaces = [],
    workspaceZ = -1.6,
    onDebug = null,
  } = {}
) {
  if (!Array.isArray(compressed) || compressed.length === 0) {
    return { groups: [] };
  }

  const prof = LOCAL_PROFILES[profile] || LOCAL_PROFILES.max;
  const resolvedExtras = Array.isArray(extraModels) ? extraModels : prof.extraModels;
  const resolvedClusterZ = Number.isFinite(clusterZ) ? clusterZ : prof.clusterZ;
  const resolvedExistingZ = Number.isFinite(existingZ) ? existingZ : prof.existingZ;

  const models = EMBEDDING_MODELS.filter((m) => m.required || resolvedExtras.includes(m.key));
  const normalizedExisting = normalizeExistingGroups(existingGroups);
  const normalizedWorkspaces = normalizeExistingGroups(workspaces);

  // One text list: tabs first, then existing groups, then other workspaces.
  const tabTexts = compressed.map((t) => buildEmbedInput(t));
  const groupTexts = [];
  const groupRanges = [];
  for (const g of normalizedExisting) {
    const start = groupTexts.length;
    groupTexts.push(g.name, ...g.sampleTitles);
    groupRanges.push({ name: g.name, start, end: groupTexts.length });
  }
  const wsRanges = [];
  for (const ws of normalizedWorkspaces) {
    const start = groupTexts.length;
    groupTexts.push(ws.name, ...ws.sampleTitles);
    wsRanges.push({ name: ws.name, start, end: groupTexts.length });
  }
  const embedded = await embedAll(win, models, [...tabTexts, ...groupTexts]);
  const nTabs = compressed.length;

  const spaces = embedded.map(({ model, vecs }) => {
    const tabVecs = vecs.slice(0, nTabs);
    return { key: model.key, vecs: tabVecs, groupVecs: vecs.slice(nTabs), ...distanceStats(tabVecs, model.prior) };
  });
  const mozSpace = spaces.find((s) => s.key === 'moz');
  const hasVec = (i) => !!mozSpace?.vecs[i];
  const generic = compressed.map((t) => isGenericTab(t));
  const gspaces = spaces.map((s) => ({ ...s, vecs: s.groupVecs }));

  const mergedByGroup = new Map(); // groupName -> tab ids

  // Phase 1: cluster every non-generic tab on the fused distance. Generic app pages stay out.
  const embeddable = [];
  for (let i = 0; i < nTabs; i++) if (hasVec(i) && !generic[i]) embeddable.push(i);
  const sub = spaces.map((s) => ({ ...s, vecs: embeddable.map((i) => s.vecs[i]) }));
  const fbSets = feedback ? feedbackPairSet(feedback) : null;
  const sigs = fbSets ? embeddable.map((i) => tabSignature(compressed[i])) : null;
  const D = fusedDistanceMatrix(sub, embeddable.length, sigs, fbSets);
  const allClusters = agglomerativeClusterMatrix(D, resolvedClusterZ);

  // Phase 2: match clusters (and strong singletons) to existing groups.
  const minZToRange = (tabIdx, r) => {
    let minZ = Infinity;
    for (let t = r.start; t < r.end; t++) {
      const z = fusedZ(spaces, tabIdx, t, gspaces);
      if (z < minZ) minZ = z;
    }
    return minZ;
  };
  const ZG = embeddable.map((tabIdx) => groupRanges.map((g) => minZToRange(tabIdx, g)));
  const ZW = wsRanges.length ? embeddable.map((tabIdx) => wsRanges.map((ws) => minZToRange(tabIdx, ws))) : [];

  const pickBest = (scores) => {
    let best = -1;
    let bestZ = Infinity;
    let secondZ = Infinity;
    scores.forEach((z, g) => {
      if (z < bestZ) {
        secondZ = bestZ;
        bestZ = z;
        best = g;
      } else if (z < secondZ) {
        secondZ = z;
      }
    });
    return { best, bestZ, margin: secondZ - bestZ };
  };
  const newClusters = [];
  for (const cluster of allClusters) {
    if (groupRanges.length) {
      const mean = groupRanges.map((_, g) => cluster.reduce((sum, k) => sum + ZG[k][g], 0) / cluster.length);
      const { best, bestZ, margin } = pickBest(mean);
      const limit = cluster.length >= 2 ? resolvedExistingZ : existingSingleZ;
      if (best >= 0 && bestZ <= limit && margin >= EXISTING_MARGIN_Z) {
        const name = groupRanges[best].name;
        if (!mergedByGroup.has(name)) mergedByGroup.set(name, []);
        for (const k of cluster) mergedByGroup.get(name).push(compressed[embeddable[k]].id);
        continue;
      }
    }
    if (cluster.length >= 2) newClusters.push(cluster);
  }
  if (typeof onDebug === 'function') {
    onDebug({ embeddable, clusters: allClusters, ZG, groups: groupRanges.map((g) => g.name) });
  }
  let clusters = newClusters.sort((a, b) => b.length - a.length).slice(0, MAX_NEW_GROUPS);
  if (llmCritic && clusters.length) {
    clusters = await auditClustersWithCritic(win, clusters, embeddable, D, compressed);
  }

  // Phase 3: name each new cluster via Mozilla/smart-tab-topic (+ optional workspace suggestion).
  const outByLower = new Map();
  const orderedGroups = [];

  for (const [name, tabIds] of mergedByGroup.entries()) {
    const rec = { name, tabIds: [...tabIds] };
    outByLower.set(name.toLowerCase(), rec);
    orderedGroups.push(rec);
  }

  for (const cluster of clusters) {
    const centrality = (k) =>
      cluster.reduce((s, o) => s + (o === k ? 0 : D[k][o]), 0) / Math.max(1, cluster.length - 1);
    const sortedTabs = [...cluster].sort((a, b) => centrality(a) - centrality(b)).map((k) => compressed[embeddable[k]]);

    let workspace;
    if (wsRanges.length) {
      const meanWs = wsRanges.map((_, w) => cluster.reduce((sum, k) => sum + ZW[k][w], 0) / cluster.length);
      const { best, bestZ, margin } = pickBest(meanWs);
      if (best >= 0 && bestZ <= workspaceZ && margin >= EXISTING_MARGIN_Z) {
        workspace = wsRanges[best].name;
      }
    }

    const prompt = buildTopicPrompt(sortedTabs);
    let generatedText = '';
    try {
      const res = await runSerializedTopic(win, {
        args: [prompt],
        options: { max_length: 10 },
      });
      generatedText = Array.isArray(res)
        ? res[0]?.generated_text ?? ''
        : res?.generated_text ?? '';
    } catch {
      generatedText = '';
    }

    const name = cleanTopicLabel(generatedText, sortedTabs);
    const key = name.toLowerCase();
    const tabIds = sortedTabs.map((t) => t.id);

    if (outByLower.has(key)) {
      const existingRec = outByLower.get(key);
      existingRec.tabIds.push(...tabIds);
      if (workspace && !existingRec.workspace) existingRec.workspace = workspace;
    } else {
      const rec = { name, tabIds, ...(workspace ? { workspace } : {}) };
      outByLower.set(key, rec);
      orderedGroups.push(rec);
    }
  }

  return {
    groups: orderedGroups.map((g, i) => ({
      name: g.name,
      color: COLORS[i % COLORS.length],
      tabIds: g.tabIds,
      ...(g.workspace ? { workspace: g.workspace } : {}),
    })),
  };
}

// Fast single-tab classifier for background auto-sorting into an existing folder/group.
export async function classifySingleTabLocal(
  tab,
  existingGroups = [],
  { win = globalThis, profile = 'max', existingSingleZ = DEFAULT_EXISTING_SINGLE_Z } = {}
) {
  if (!tab || !existingGroups?.length || isGenericTab(tab)) return null;
  const res = await classifyChromeLocal([tab], existingGroups, {
    win,
    profile,
    existingSingleZ,
    llmCritic: false,
  });
  const g = res?.groups?.[0];
  return g && g.tabIds?.includes(tab.id) ? g.name : null;
}
