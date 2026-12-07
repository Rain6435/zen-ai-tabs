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

// Converts browser tab objects into the dense prompt representation: [ID | domain | title]
export function compressTabs(tabs) {
  return tabs.map((t) => {
    const domain = cleanDomain(t.url);
    return { id: t.id, domain, title: cleanTitle(t.title, domain) };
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
