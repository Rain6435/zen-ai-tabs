// Pure ESM, no browser globals (shared with bench/).

const AFFIX = /\s[-|–—·•:]\s(?:[^-|–—·•:]{1,40})$/;
const MAX_TITLE = 80;

export function cleanDomain(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.protocol.replace(':', '');
    return u.hostname.replace(/^(www\d?|m|mobile|amp)\./, '');
  } catch {
    return 'local';
  }
}

export function extractDomainBase(domain) {
  const parts = String(domain || '').toLowerCase().split('.').filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0];
  if (parts.length >= 3 && parts[parts.length - 2].length <= 3 && parts[parts.length - 1].length === 2) {
    return parts[parts.length - 3];
  }
  return parts[parts.length - 2];
}

export function cleanTitle(title, domain) {
  let t = (title || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  // Drop trailing " - Site Name" affixes when the affix matches the site's domain base.
  const base = extractDomainBase(domain);
  for (let i = 0; i < 2; i++) {
    const m = t.match(AFFIX);
    if (!m) break;
    const tail = m[0].slice(3).toLowerCase();
    if (base.length >= 3 && tail.includes(base)) t = t.slice(0, m.index).trim();
    else break;
  }
  if (t.length > MAX_TITLE) t = t.slice(0, MAX_TITLE - 1) + '…';
  return t || domain;
}

const SAFE_SEARCH_PARAMS = new Set(['q', 'query', 'search_query', 'k', 'text', 'topic']);
const SKIP_PATH_PARTS = new Set([
  'www', 'en', 'us', 'uk', 'index', 'home', 'page', 'pages', 'post', 'posts', 'article',
  'articles', 'p', 'd', 'u', 'v', 's', 'dp', 'gp', 'ref', 'comments', 'comment', 'status',
  'wiki', 'blob', 'tree', 'main', 'master', 'latest', 'docs', 'doc', 'watch', 'channel',
  'user', 'users', 'u0', 'mail', 'inbox', 'feed', 'explore', 'search',
]);

// Extracts readable topic keywords from a URL path and whitelisted search params,
// stripping numeric IDs, hex hashes, UUIDs, and auth/tracking query parameters.
export function extractUrlHint(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    if (u.protocol === 'file:') {
      const seg = decodeURIComponent(u.pathname || '').split('/').filter(Boolean).pop() || '';
      return seg.replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[-_+]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    }
    return '';
  }

  const tokens = [];
  const seen = new Set();
  const pushWord = (raw) => {
    const w = raw.replace(/\.[a-z0-9]{1,5}$/i, '').trim();
    const low = w.toLowerCase();
    if (low.length < 2 || low.length > 32) return;
    if (/^\d+$/.test(low)) return;
    if (/^[0-9a-f]{8,}$/i.test(low)) return;
    if (SKIP_PATH_PARTS.has(low)) return;
    if (seen.has(low)) return;
    seen.add(low);
    tokens.push(w);
  };

  for (const key of SAFE_SEARCH_PARAMS) {
    const val = u.searchParams.get(key);
    if (val) {
      for (const part of val.split(/[\s/+_-]+/)) pushWord(part);
    }
  }

  let path = u.pathname || '/';
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep raw pathname */
  }
  for (const seg of path.split('/').filter(Boolean)) {
    if (/^[0-9a-f-]{16,}$/i.test(seg)) continue;
    const cleaned = seg.replace(/\.(html?|php|aspx?|jsp|md)$/i, '');
    for (const part of cleaned.split(/[-_+]+/)) pushWord(part);
  }

  return tokens.join(' ').slice(0, 60).trim();
}

// Converts browser tab objects into the dense prompt representation: [ID | domain | title]
export function compressTabs(tabs) {
  return tabs.map((t) => {
    const domain = cleanDomain(t.url);
    const urlHint = extractUrlHint(t.url);
    return { id: t.id, domain, title: cleanTitle(t.title, domain), ...(urlHint ? { urlHint } : {}) };
  });
}

export function toPromptLines(compressed) {
  return compressed.map((t) => `[${t.id} | ${t.domain} | ${t.title}]`).join('\n');
}

// Eligible: not pinned, not hidden, http(s)/file URL, optionally filter containers, not already grouped (unless includeGrouped).
export function selectEligibleTabs(tabs, { includeGrouped = false, includeContainers = true } = {}) {
  return tabs.filter((t) =>
    !t.pinned &&
    !t.hidden &&
    (includeContainers || !t.cookieStoreId || t.cookieStoreId === 'firefox-default') &&
    (t.url && /^(https?:|file:)/.test(t.url)) &&
    (includeGrouped || t.groupId === -1 || t.groupId == null)
  );
}
