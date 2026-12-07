/**
 * Shared helpers for scripts that add pages to public/sites-data1.json.
 * Used by pull-siteimprove.mjs and import-url-list.mjs.
 */

// Only College of Education sites belong on this dashboard.
// The Siteimprove account is shared with other UF units, so allowlist by host.
export const ALLOWED_HOST_SUFFIX = 'education.ufl.edu';

// CoE hosts that are deliberately left out of the dashboard.
export const EXCLUDED_HOSTS = [
  'ceecs.education.ufl.edu',
  'ufli.education.ufl.edu',
];

export function isAllowedHost(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  if (EXCLUDED_HOSTS.includes(host)) return false;
  return host === ALLOWED_HOST_SUFFIX || host.endsWith('.' + ALLOWED_HOST_SUFFIX);
}

/**
 * Returns a reason string if the URL is crawl noise rather than a page to audit,
 * or null if it should be kept. Only applied to NEW pages; existing pages are never removed.
 */
export function noiseReason(url) {
  let u;
  try { u = new URL(url); } catch { return 'invalid'; }
  const path = decodeURIComponent(u.pathname).toLowerCase();
  if (u.search) return 'query-string';
  if (path.includes('${') || path.includes('%7b')) return 'template-placeholder';
  if (/\/(xmlrpc\.php|wp-json|wp-admin|wp-login\.php|wp-content|feed)(\/|$)/.test(path)) return 'wordpress-system';
  if (/\.(pdf|docx?|xlsx?|pptx?|jpe?g|png|gif|svg|zip|mp4|mp3|ics)$/.test(path)) return 'file';
  if (/\/events?\/\d{4}-\d{2}/.test(path)) return 'calendar-date-view';
  if (/\/events?\/(list|month|day|week|today|photo|map|summary)(\/|$)/.test(path)) return 'calendar-view';
  if (/\/page\/\d+\/?$/.test(path)) return 'pagination';
  if (/\/(tag|category|author)\//.test(path)) return 'taxonomy-archive';
  return null;
}

/** Canonical form for comparing URLs: lowercase host, single slashes, trailing slash on non-file paths. */
export function canonicalUrl(url) {
  const u = new URL(url);
  let path = u.pathname.replace(/\/{2,}/g, '/');
  if (!/\.[a-z0-9]{2,5}$/i.test(path) && !path.endsWith('/')) path += '/';
  return `${u.protocol}//${u.hostname.toLowerCase()}${path}`;
}

/** Key used to detect duplicates regardless of trailing slash or case. */
export function dedupKey(url) {
  try { return canonicalUrl(url).toLowerCase(); } catch { return url.toLowerCase(); }
}

/**
 * Find the most specific existing site for a URL (longest matching baseUrl prefix),
 * so /prevention-intervention-network/... lands on the PIN site card, not the home site.
 */
export function findSiteForUrl(url, sites) {
  const key = dedupKey(url);
  let best = null;
  let bestLen = -1;
  for (const site of sites) {
    if (!site.baseUrl) continue;
    const base = dedupKey(site.baseUrl);
    if (key.startsWith(base) && base.length > bestLen) {
      best = site;
      bestLen = base.length;
    }
  }
  return best;
}

/** Path relative to the site's baseUrl, in the same style as existing entries ("/sub/page/"). */
export function pathWithinSite(url, site) {
  const full = new URL(url).pathname;
  const base = new URL(site.baseUrl).pathname.replace(/\/$/, '');
  const rel = full.toLowerCase().startsWith(base.toLowerCase()) ? full.slice(base.length) : full;
  return rel.startsWith('/') ? rel : '/' + rel;
}
