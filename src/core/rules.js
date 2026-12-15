// Pure ESM rules, duplicate-tab detection, and user-feedback memory helpers.
// Shared between the Zen Sine mod and the Firefox WebExtension.
import { COLORS, MAX_NAME } from '../adapters/aiProvider.js';
import { cleanDomain, cleanTitle } from './sanitize.js';

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'mc_cid', 'mc_eid',
  'igshid', 'si', 'feature', 'ref', 'ref_src', 'ref_url', 'spm', 'ved', 'ei',
]);

// Parses rule lines formatted as:
//   "github.com, *.atlassian.net -> 💻 Work [blue]"
//   "title:invoice, quickbooks.com -> Finance"
// Supports newline or ';' separators between rules.
export function parseRules(rawText) {
  const rules = [];
  const lines = String(rawText || '').split(/[\r\n;]+/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const arrowIdx = trimmed.indexOf('->');
    const fatIdx = trimmed.indexOf('=>');
    const idx = arrowIdx !== -1 && (fatIdx === -1 || arrowIdx < fatIdx) ? arrowIdx : fatIdx;
    if (idx <= 0) continue;

    const lhs = trimmed.slice(0, idx).trim();
    let rhs = trimmed.slice(idx + 2).trim();
    if (!lhs || !rhs) continue;

    let color = null;
    const colorMatch = rhs.match(/\s*\[([a-z]+)\]\s*$/i);
    if (colorMatch) {
      const candidate = colorMatch[1].toLowerCase();
      if (COLORS.includes(candidate)) color = candidate;
      rhs = rhs.slice(0, colorMatch.index).trim();
    }
    const name = [...rhs].slice(0, MAX_NAME).join('').trim();
    if (!name) continue;

    const matchers = lhs
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pat) => {
        if (/^title:/i.test(pat)) {
          return { kind: 'title', value: pat.slice(6).trim().toLowerCase() };
        }
        return { kind: 'domain', value: pat.toLowerCase().replace(/^https?:\/\//, '').split('/')[0] };
      })
      .filter((m) => m.value);

    if (matchers.length) rules.push({ matchers, name, color });
  }
  return rules;
}

function domainMatches(domain, pattern) {
  if (!domain || !pattern) return false;
  const d = domain.toLowerCase();
  if (pattern.startsWith('*.')) {
    const root = pattern.slice(2);
    return d === root || d.endsWith(`.${root}`);
  }
  return d === pattern || d.endsWith(`.${pattern}`);
}

function tabMatchesRule(tab, rule) {
  const titleLow = String(tab?.title || '').toLowerCase();
  const hintLow = String(tab?.urlHint || '').toLowerCase();
  return rule.matchers.some((m) => {
    if (m.kind === 'title') {
      return titleLow.includes(m.value) || hintLow.includes(m.value);
    }
    return domainMatches(tab?.domain, m.value);
  });
}

// Applies user-defined rules before AI/ML runs. A rule can form a single-tab group
// (when matching an existing group OR creating an explicit named rule bucket).
export function applyRules(compressed, existingGroups = [], rulesText = '') {
  const rules = Array.isArray(rulesText) ? rulesText : parseRules(rulesText);
  if (!rules.length || !Array.isArray(compressed) || !compressed.length) {
    return { matchedGroups: [], remaining: compressed || [] };
  }

  const existingByLower = new Map(
    (existingGroups || []).map((g) => {
      const name = typeof g === 'string' ? g : g?.name;
      return [String(name || '').trim().toLowerCase(), String(name || '').trim()];
    })
  );

  const byKey = new Map();
  const ordered = [];
  const remaining = [];

  for (const tab of compressed) {
    const matched = rules.find((r) => tabMatchesRule(tab, r));
    if (!matched) {
      remaining.push(tab);
      continue;
    }
    const key = matched.name.toLowerCase();
    const canonicalName = existingByLower.get(key) || matched.name;
    if (!byKey.has(key)) {
      const rec = {
        name: canonicalName,
        color: matched.color || COLORS[ordered.length % COLORS.length],
        tabIds: [],
        fromRule: true,
      };
      byKey.set(key, rec);
      ordered.push(rec);
    }
    byKey.get(key).tabIds.push(tab.id);
  }

  return { matchedGroups: ordered, remaining };
}

// Merges deterministic rule-matched groups with AI/ML-suggested groups, preserving existing/rule names.
export function mergeGroupPlans(ruleGroups = [], aiGroups = []) {
  const byKey = new Map();
  const ordered = [];
  const usedIds = new Set();

  const add = (g) => {
    const name = [...String(g?.name || '').trim()].slice(0, MAX_NAME).join('').trim();
    const key = name.toLowerCase();
    if (!name) return;
    const ids = (g.tabIds || []).filter((id) => {
      if (usedIds.has(id)) return false;
      usedIds.add(id);
      return true;
    });
    if (!ids.length) return;
    if (byKey.has(key)) {
      byKey.get(key).tabIds.push(...ids);
    } else {
      const rec = {
        name,
        color: COLORS.includes(g.color) ? g.color : COLORS[ordered.length % COLORS.length],
        tabIds: ids,
        ...(g.workspace ? { workspace: g.workspace } : {}),
        ...(g.fromRule ? { fromRule: true } : {}),
      };
      byKey.set(key, rec);
      ordered.push(rec);
    }
  };

  for (const g of ruleGroups) add(g);
  for (const g of aiGroups) add(g);
  return ordered;
}

export function normalizeUrlForDedup(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return String(rawUrl || '').trim();
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.href;
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) {
    const low = key.toLowerCase();
    if (low.startsWith('utm_') || TRACKING_PARAMS.has(low)) {
      u.searchParams.delete(key);
    }
  }
  u.searchParams.sort();
  let pathname = u.pathname || '/';
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const port = u.port ? `:${u.port}` : '';
  const search = u.searchParams.toString();
  return `${u.protocol}//${host}${port}${pathname}${search ? `?${search}` : ''}`;
}

// Finds duplicate tabs (identical normalized URLs). Keeps the active tab when present,
// otherwise keeps the first loaded (or first) tab.
export function findDuplicateTabs(tabs = [], { activeId = null } = {}) {
  const byNorm = new Map();
  for (const t of tabs) {
    if (!t?.url || !/^(https?:|file:)/.test(t.url)) continue;
    const key = normalizeUrlForDedup(t.url);
    if (!byNorm.has(key)) byNorm.set(key, []);
    byNorm.get(key).push(t);
  }

  const duplicates = [];
  const closeIds = [];
  for (const [key, list] of byNorm.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => {
      if (activeId != null) {
        if (a.id === activeId) return -1;
        if (b.id === activeId) return 1;
      }
      const aLoaded = a.discarded === false || a.pending === false ? 1 : 0;
      const bLoaded = b.discarded === false || b.pending === false ? 1 : 0;
      return bLoaded - aLoaded;
    });
    const keep = sorted[0];
    const drop = sorted.slice(1);
    const domain = cleanDomain(keep.url);
    duplicates.push({
      key,
      keepId: keep.id,
      closeIds: drop.map((d) => d.id),
      title: cleanTitle(keep.title, domain),
      domain,
    });
    for (const d of drop) closeIds.push(d.id);
  }

  return { duplicates, closeIds };
}

// Canonical signature used by feedback learning (never stores full URLs).
export function tabSignature(t) {
  const domain = String(t?.domain || cleanDomain(t?.url || '')).toLowerCase();
  const title = cleanTitle(t?.title || '', domain).toLowerCase();
  return `${title}|${domain}`;
}

function pairKey(sigA, sigB) {
  return sigA <= sigB ? `${sigA}::${sigB}` : `${sigB}::${sigA}`;
}

export function normalizeFeedback(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = {};
    }
  }
  const cannotLink = Array.isArray(obj?.cannotLink) ? obj.cannotLink.filter((x) => typeof x === 'string') : [];
  const mustLink = Array.isArray(obj?.mustLink) ? obj.mustLink.filter((x) => typeof x === 'string') : [];
  return { cannotLink, mustLink };
}

function pushUniqueBounded(list, item, maxEntries) {
  const idx = list.indexOf(item);
  if (idx !== -1) list.splice(idx, 1);
  list.push(item);
  if (list.length > maxEntries) list.splice(0, list.length - maxEntries);
}

// When the user undoes a run's newly created groups, softly discourage re-pairing tabs
// that were grouped together in that undone layout.
export function recordUndoFeedback(rawStore, tabSigsByGroup = [], maxEntries = 200) {
  const store = normalizeFeedback(rawStore);
  const mustSet = new Set(store.mustLink);
  for (const sigs of tabSigsByGroup) {
    if (!Array.isArray(sigs) || sigs.length < 2) continue;
    const capped = sigs.slice(0, 8);
    for (let i = 0; i < capped.length; i++) {
      for (let j = i + 1; j < capped.length; j++) {
        if (!capped[i] || !capped[j] || capped[i] === capped[j]) continue;
        const pk = pairKey(capped[i], capped[j]);
        mustSet.delete(pk);
        pushUniqueBounded(store.cannotLink, pk, maxEntries);
      }
    }
  }
  store.mustLink = [...mustSet];
  return store;
}

// When the user manually drags a tab into a target group, record soft must-link pairs
// with current group members and soft cannot-link pairs with members of its prior group.
export function recordMoveFeedback(rawStore, movedSig, targetMemberSigs = [], prevMemberSigs = [], maxEntries = 200) {
  const store = normalizeFeedback(rawStore);
  if (!movedSig) return store;
  const cannotSet = new Set(store.cannotLink);
  const mustSet = new Set(store.mustLink);

  for (const peer of targetMemberSigs.slice(0, 8)) {
    if (!peer || peer === movedSig) continue;
    const pk = pairKey(movedSig, peer);
    cannotSet.delete(pk);
    mustSet.delete(pk);
    mustSet.add(pk);
  }
  for (const oldPeer of prevMemberSigs.slice(0, 8)) {
    if (!oldPeer || oldPeer === movedSig) continue;
    const pk = pairKey(movedSig, oldPeer);
    mustSet.delete(pk);
    cannotSet.delete(pk);
    cannotSet.add(pk);
  }

  store.mustLink = [...mustSet].slice(-maxEntries);
  store.cannotLink = [...cannotSet].slice(-maxEntries);
  return store;
}

export function feedbackPairSet(rawStore) {
  const store = normalizeFeedback(rawStore);
  return {
    cannotLink: new Set(store.cannotLink),
    mustLink: new Set(store.mustLink),
    pairKey,
  };
}
