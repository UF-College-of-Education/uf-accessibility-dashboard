// app/components/SiteimproveService.ts

/**
 * Siteimprove Integration Service
 *
 * Fetches accessibility issues (A, AA, ARIA) from Siteimprove API
 * and matches them to dashboard pages by URL.
 * Pulls data for ALL sites in the account.
 * Data is stored in localStorage only (no Google Sheets).
 *
 * CACHING: Data is cached for 1 hour. Auto-sync only fetches fresh data
 * if the cache is stale. Users can force re-sync via the button.
 *
 * SNAPSHOT: public/siteimprove-snapshot.json (written by
 * scripts/siteimprove-snapshot.mjs) has the same SiteimproveData shape plus
 * `generatedAt`. It is a static file, so every visitor gets Siteimprove figures
 * without an API key or live API call. A live sync newer than the snapshot wins.
 */

const STORAGE_KEY = 'uf-accessibility-siteimprove-data';
const CACHE_DURATION_MS = 60 * 60 * 1000; // 1 hour
const SNAPSHOT_URL = '/siteimprove-snapshot.json';

// ============================================
// TYPES
// ============================================

export interface SiteimprovePageIssue {
  pageId: number;
  url: string;
  title: string;
  issues: number;
  occurrences: number;
  aIssues: number;
  aaIssues: number;
  ariaIssues: number;
  aOccurrences: number;
  aaOccurrences: number;
  ariaOccurrences: number;
}

export interface SiteimproveData {
  pages: Record<string, SiteimprovePageIssue>; // keyed by normalized URL
  lastFetched: string;
  totalPagesWithIssues: number;
}

/** Static snapshot from scripts/siteimprove-snapshot.mjs (live syncs never have generatedAt). */
export interface SiteimproveSnapshot extends SiteimproveData {
  generatedAt: string;
}

export function isSiteimproveSnapshot(data: SiteimproveData | null | undefined): data is SiteimproveSnapshot {
  return !!data && typeof (data as Partial<SiteimproveSnapshot>).generatedAt === 'string';
}

function fetchedAtMs(data: SiteimproveData | null | undefined): number {
  const t = data ? Date.parse(data.lastFetched) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
}

/** The more recently fetched of two data sets (the first one on a tie). */
export function pickFresherSiteimproveData(
  a: SiteimproveData | null | undefined,
  b: SiteimproveData | null | undefined
): SiteimproveData | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return fetchedAtMs(b) > fetchedAtMs(a) ? b : a;
}

/** "Dec 7, 2026, 3:04 PM EST" (Eastern time, like the data-freshness row). */
export function formatSiteimproveDate(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 'an unknown date';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(t));
}

/** One-line description of which Siteimprove data is shown, for the sync button's tooltip. */
export function describeSiteimproveData(data: SiteimproveData | null | undefined): string {
  if (!data) return 'No Siteimprove data loaded. Click to fetch live data from Siteimprove.';
  const count = `${data.totalPagesWithIssues} page${data.totalPagesWithIssues === 1 ? '' : 's'} with issues`;
  return isSiteimproveSnapshot(data)
    ? `Showing the Siteimprove snapshot from ${formatSiteimproveDate(data.generatedAt)} (${count}). Click to fetch live data.`
    : `Showing live Siteimprove data synced ${formatSiteimproveDate(data.lastFetched)} (${count}). Click to re-sync.`;
}

let snapshotRequest: Promise<SiteimproveSnapshot | null> | null = null;

/**
 * Load the static snapshot (once per page load). Resolves to null if the file is
 * missing or malformed, so callers can fall back to a live sync.
 */
export function loadSiteimproveSnapshot(): Promise<SiteimproveSnapshot | null> {
  if (!snapshotRequest) {
    snapshotRequest = fetch(SNAPSHOT_URL, { cache: 'no-cache' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown): SiteimproveSnapshot | null => {
        if (typeof data !== 'object' || data === null) return null;
        const d = data as Partial<SiteimproveSnapshot>;
        if (typeof d.generatedAt !== 'string' || Number.isNaN(Date.parse(d.generatedAt))) return null;
        if (typeof d.pages !== 'object' || d.pages === null) return null;
        return {
          pages: d.pages,
          generatedAt: d.generatedAt,
          lastFetched: typeof d.lastFetched === 'string' ? d.lastFetched : d.generatedAt,
          totalPagesWithIssues:
            typeof d.totalPagesWithIssues === 'number' ? d.totalPagesWithIssues : Object.keys(d.pages).length,
        };
      })
      .catch((err: unknown) => {
        console.warn('Could not load the Siteimprove snapshot:', err);
        snapshotRequest = null; // let a later caller retry
        return null;
      });
  }
  return snapshotRequest;
}

// ============================================
// API FUNCTIONS
// ============================================

/**
 * Fetch all pages with A/AA/ARIA issues for a specific site
 */
async function fetchSiteimprovePages(siteId: number): Promise<SiteimprovePageIssue[]> {
  const response = await fetch('/api/siteimprove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'fetchPages', siteId }),
  });

  const data = await response.json();

  if (!data.success) {
    console.error(`Siteimprove fetch failed for site ${siteId}:`, data.error);
    return [];
  }

  return data.pages;
}

/**
 * Check if cached data is still fresh (less than 1 hour old)
 */
export function isSiteimproveCacheFresh(): boolean {
  const data = getSiteimproveDataLocal();
  if (!data) return false;

  const age = Date.now() - new Date(data.lastFetched).getTime();
  return age < CACHE_DURATION_MS;
}

/**
 * Main function: Fetch Siteimprove data for ALL sites and merge into one URL map.
 * Data is cached in localStorage only — no Google Sheets.
 *
 * If force=false (default on page load), skips fetch if cache is fresh.
 * If force=true (manual button click), always fetches fresh data.
 */
export async function syncAllSiteimproveData(
  onProgress?: (message: string) => void,
  force: boolean = false
): Promise<SiteimproveData> {
  // Check cache first (unless forced)
  if (!force) {
    const cached = getSiteimproveDataLocal();
    if (cached && isSiteimproveCacheFresh()) {
      onProgress?.(`Using cached data (${cached.totalPagesWithIssues} pages, synced ${new Date(cached.lastFetched).toLocaleTimeString()})`);
      return cached;
    }
  }

  onProgress?.('Fetching Siteimprove sites...');

  // Fetch sites list
  const sitesRes = await fetch('/api/siteimprove?action=sites');
  const sitesData = await sitesRes.json();

  if (!sitesData.success) {
    throw new Error(sitesData.error || 'Failed to fetch Siteimprove sites');
  }

  const sites = (sitesData.sites || []) as { id: number; name: string }[];
  if (sites.length === 0) {
    throw new Error('No sites returned from Siteimprove');
  }
  onProgress?.(`Found ${sites.length} sites. Fetching A/AA/ARIA issues...`);

  // Fetch pages for all sites in parallel
  const allPagesArrays = await Promise.all(
    sites.map((site) => fetchSiteimprovePages(site.id))
  );

  // Merge all pages into one URL-keyed map
  const pagesMap: Record<string, SiteimprovePageIssue> = {};
  let totalCount = 0;

  for (const pages of allPagesArrays) {
    for (const page of pages) {
      if (page.url) {
        const normalizedUrl = page.url.replace(/\/$/, '');
        // If same URL from multiple sites, merge (take highest counts)
        const existing = pagesMap[normalizedUrl];
        if (existing) {
          existing.aIssues = Math.max(existing.aIssues, page.aIssues);
          existing.aaIssues = Math.max(existing.aaIssues, page.aaIssues);
          existing.ariaIssues = Math.max(existing.ariaIssues, page.ariaIssues);
          existing.aOccurrences = Math.max(existing.aOccurrences, page.aOccurrences);
          existing.aaOccurrences = Math.max(existing.aaOccurrences, page.aaOccurrences);
          existing.ariaOccurrences = Math.max(existing.ariaOccurrences, page.ariaOccurrences);
          existing.issues = existing.aIssues + existing.aaIssues + existing.ariaIssues;
          existing.occurrences = existing.aOccurrences + existing.aaOccurrences + existing.ariaOccurrences;
        } else {
          pagesMap[normalizedUrl] = { ...page };
          totalCount++;
        }
      }
    }
  }

  const result: SiteimproveData = {
    pages: pagesMap,
    lastFetched: new Date().toISOString(),
    totalPagesWithIssues: totalCount,
  };

  // Save to localStorage only
  if (typeof window !== 'undefined') {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(result));
  }

  onProgress?.(`Synced ${totalCount} pages with issues from ${sites.length} sites`);
  return result;
}

// ============================================
// LOCAL STORAGE FUNCTIONS
// ============================================

/**
 * Get cached Siteimprove data from localStorage
 */
export function getSiteimproveDataLocal(): SiteimproveData | null {
  if (typeof window === 'undefined') return null;

  const stored = localStorage.getItem(STORAGE_KEY);
  if (!stored) return null;

  try {
    return JSON.parse(stored);
  } catch {
    return null;
  }
}
