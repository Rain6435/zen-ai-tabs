// Firefox on-device provider via browser.trial.ml (experimental, optional permission "trialML").
// Zero-shot classification: each tab is scored against candidate labels (existing group names + fixed topics).
// Runs sequentially: the trial API does not allow parallel engines. No network calls after model download.
import { COLORS, ProviderError } from './aiProvider.js';

// Model labels (short, classifier-friendly) mapped to display names (<= 18 chars).
export const TOPIC_LABELS = {
  'software development': '💻 Dev',
  documentation: '📚 Docs',
  research: '🔬 Research',
  news: '📰 News',
  'social media': '💬 Social',
  video: '🎬 Video',
  music: '🎵 Music',
  shopping: '🛒 Shopping',
  finance: '💰 Finance',
  travel: '✈️ Travel',
  email: '📧 Email',
  entertainment: '🎮 Fun',
  education: '🎓 Learning',
  work: '💼 Work',
};
export const MIN_SCORE = 0.35;
const MAX_LABELS = 20;

export function localAvailable() {
  return typeof browser?.trial?.ml?.createEngine === 'function';
}

// Must be called from a user gesture (popup click). Returns true if granted.
export async function requestLocalPermission() {
  return browser.permissions.request({ permissions: ['trialML'] });
}

export function readScores(res) {
  const r = Array.isArray(res) ? res[0] : res;
  if (!r || !Array.isArray(r.labels) || !Array.isArray(r.scores)) {
    throw new ProviderError('Firefox on-device engine returned an unexpected result shape');
  }
  return r;
}

export function buildCandidateLabels(existingNames = []) {
  const displayToKey = new Map(Object.entries(TOPIC_LABELS).map(([k, v]) => [v.toLowerCase(), k]));
  const seen = new Set(Object.keys(TOPIC_LABELS).map((k) => k.toLowerCase()));
  const custom = [];
  for (const rawName of existingNames) {
    const name = String(rawName || '').trim();
    if (!name) continue;
    const lower = name.toLowerCase();
    if (seen.has(lower) || displayToKey.has(lower)) continue;
    seen.add(lower);
    custom.push(name);
  }
  return [...Object.keys(TOPIC_LABELS), ...custom].slice(0, MAX_LABELS);
}

// entries: Array<{ tabId, label, score }>
export function assembleLocalGroups(entries, existingNames = []) {
  const existingByLower = new Map();
  for (const rawName of existingNames) {
    const name = String(rawName || '').trim();
    if (name && !existingByLower.has(name.toLowerCase())) {
      existingByLower.set(name.toLowerCase(), name);
    }
  }

  const topicByLower = new Map(Object.entries(TOPIC_LABELS).map(([k, v]) => [k.toLowerCase(), v]));
  const resolveDisplayName = (label) => {
    const keyLower = String(label || '').toLowerCase();
    const topicDisplay = TOPIC_LABELS[label] ?? topicByLower.get(keyLower);
    if (topicDisplay && existingByLower.has(topicDisplay.toLowerCase())) {
      return existingByLower.get(topicDisplay.toLowerCase());
    }
    if (existingByLower.has(keyLower)) {
      return existingByLower.get(keyLower);
    }
    return topicDisplay ?? label;
  };

  const byDisplay = new Map();
  const seenTabs = new Set();
  for (const entry of entries) {
    if (!entry || entry.score < MIN_SCORE || seenTabs.has(entry.tabId)) continue;
    const displayName = resolveDisplayName(entry.label);
    if (!displayName) continue;
    seenTabs.add(entry.tabId);
    if (!byDisplay.has(displayName)) byDisplay.set(displayName, []);
    byDisplay.get(displayName).push(entry.tabId);
  }

  const groups = [...byDisplay.entries()]
    .filter(([name, ids]) => ids.length >= 2 || (existingByLower.has(name.toLowerCase()) && ids.length >= 1))
    .map(([name, tabIds], i) => ({
      name,
      color: COLORS[i % COLORS.length],
      tabIds,
    }));
  return { groups };
}

let engineReady = false;
let lastMlApi = null;

async function ensureTrialEngine() {
  if (lastMlApi !== browser.trial.ml) {
    engineReady = false;
    lastMlApi = browser.trial.ml;
  }
  if (engineReady) return;
  try {
    await browser.trial.ml.createEngine({ taskName: 'zero-shot-classification' });
  } catch (e) {
    if (!/already created/i.test(String(e?.message || e))) throw e;
  }
  engineReady = true;
}

// compressed: [{id, domain, title}]; existingNames: string[] of current group titles.
export async function classifyLocal(compressed, existingNames = []) {
  if (!localAvailable()) {
    throw new ProviderError(
      'Firefox on-device AI unavailable. Set browser.ml.enable and extensions.ml.enabled to true in about:config.'
    );
  }
  const labels = buildCandidateLabels(existingNames);
  await ensureTrialEngine();

  const scored = [];
  for (const t of compressed) {
    const req = { args: [`${t.domain}: ${t.title}`, labels], options: { multi_label: true } };
    let res;
    try {
      res = await browser.trial.ml.runEngine(req);
    } catch (e) {
      if (!/(not created|closed|Port does not exist)/i.test(String(e?.message || e))) throw e;
      engineReady = false;
      await ensureTrialEngine();
      res = await browser.trial.ml.runEngine(req);
    }
    const { labels: outLabels, scores } = readScores(res);
    if (!scores.length) continue;
    scored.push({ tabId: t.id, label: outLabels[0], score: scores[0] });
  }

  return assembleLocalGroups(scored, existingNames);
}
