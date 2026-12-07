#!/usr/bin/env node
/**
 * Siteimprove snapshot
 *
 * Pulls per-page accessibility issue counts (A / AA / ARIA) for the College of
 * Education sites from the Siteimprove API and writes them to
 * public/siteimprove-snapshot.json, so the dashboard can show Siteimprove figures
 * to every visitor without a live API call or API key.
 *
 * The output has exactly the SiteimproveData shape that
 * app/components/SiteimproveService.ts produces after a live sync
 * ({ pages: { [url without trailing slash]: SiteimprovePageIssue }, lastFetched,
 * totalPagesWithIssues }) plus a top-level `generatedAt` ISO timestamp. The
 * fetching and merging mirror app/api/siteimprove/route.ts (one request series per
 * conformance level, because a multi-level filter makes the API return 500).
 *
 * Only Siteimprove sites and page URLs that pass isAllowedHost() (CoE allowlist in
 * scripts/lib/url-utils.mjs) are included. Note that Siteimprove only lists pages
 * that HAVE confirmed issues, so a page missing from the snapshot either has no
 * confirmed A/AA/ARIA issues or was not crawled.
 *
 * Credentials: SITEIMPROVE_EMAIL and SITEIMPROVE_API_KEY from the environment,
 * falling back to .env.local / .env in the repo root. They are never printed.
 *
 * Requests are sequential, at most ~4 per second, with backoff on 429 / 5xx.
 * If any site fails, the existing snapshot is kept unless --allow-partial is given.
 *
 * Usage:
 *   node scripts/siteimprove-snapshot.mjs                    # write public/siteimprove-snapshot.json
 *   node scripts/siteimprove-snapshot.mjs --out other.json   # write somewhere else
 *   node scripts/siteimprove-snapshot.mjs --allow-partial    # write even if some sites failed
 */

import { readFileSync, writeFileSync, existsSync, renameSync, statSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isAllowedHost, noiseReason } from './lib/url-utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const OUT_PATH = outIdx !== -1 && args[outIdx + 1]
  ? resolve(process.cwd(), args[outIdx + 1])
  : resolve(ROOT, 'public/siteimprove-snapshot.json');
const ALLOW_PARTIAL = args.includes('--allow-partial');

const BASE_URL = 'https://api.eu.siteimprove.com/v2';
const CONFORMANCE_LEVELS = ['a', 'aa', 'aria'];
const PAGE_SIZE = 100;
const MAX_RESULT_PAGES = 50; // same cap as app/api/siteimprove/route.ts
const MIN_REQUEST_GAP_MS = 250; // sequential requests, at most ~4/sec
const MAX_ATTEMPTS_RATE_LIMIT = 6; // 429
const MAX_ATTEMPTS_OTHER = 3; // 5xx / network errors
const REQUEST_TIMEOUT_MS = 60_000;

// ── Credentials (env first, then .env.local / .env; values are never logged) ──
function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, 'utf-8').replace(/^﻿/, '');
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && !process.env[key]) process.env[key] = val;
  }
}
if (!process.env.SITEIMPROVE_EMAIL || !process.env.SITEIMPROVE_API_KEY) {
  loadEnvFile(resolve(ROOT, '.env.local'));
  loadEnvFile(resolve(ROOT, '.env'));
}
const EMAIL = process.env.SITEIMPROVE_EMAIL;
const API_KEY = process.env.SITEIMPROVE_API_KEY;
if (!EMAIL || !API_KEY) {
  console.error('Missing SITEIMPROVE_EMAIL or SITEIMPROVE_API_KEY (environment or .env.local).');
  process.exit(1);
}
const AUTH = 'Basic ' + Buffer.from(`${EMAIL}:${API_KEY}`).toString('base64');

// ── HTTP with throttling and backoff ──
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastRequestAt = 0;
let requestCount = 0;

/** Seconds or HTTP-date from a Retry-After header, in ms (null if absent/invalid). */
function retryAfterMs(res) {
  const value = res.headers.get('retry-after');
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

function backoffMs(attempt) {
  return Math.min(60_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
}

async function apiGet(path) {
  let rateLimitAttempts = 0;
  let otherAttempts = 0;
  for (;;) {
    const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    requestCount++;

    let res;
    try {
      res = await fetch(`${BASE_URL}${path}`, {
        headers: { Authorization: AUTH, Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      otherAttempts++;
      if (otherAttempts >= MAX_ATTEMPTS_OTHER) throw new Error(`network error for ${path}: ${err.message}`);
      const delay = backoffMs(otherAttempts);
      console.log(`    network error (${err.message}); retrying in ${Math.round(delay / 1000)}s`);
      await sleep(delay);
      continue;
    }

    if (res.ok) return res.json();

    if (res.status === 429) {
      rateLimitAttempts++;
      if (rateLimitAttempts >= MAX_ATTEMPTS_RATE_LIMIT) throw new Error(`still rate limited (429) for ${path}`);
      const delay = Math.min(120_000, retryAfterMs(res) ?? backoffMs(rateLimitAttempts + 1));
      console.log(`    rate limited (429); waiting ${Math.round(delay / 1000)}s`);
      await res.body?.cancel();
      await sleep(delay);
      continue;
    }

    const body = (await res.text()).substring(0, 200);
    if (res.status >= 500) {
      otherAttempts++;
      if (otherAttempts < MAX_ATTEMPTS_OTHER) {
        const delay = backoffMs(otherAttempts);
        console.log(`    HTTP ${res.status}; retrying in ${Math.round(delay / 1000)}s`);
        await sleep(delay);
        continue;
      }
    }
    const error = new Error(`Siteimprove ${res.status} for ${path}: ${body}`);
    error.status = res.status;
    throw error;
  }
}

// ── Siteimprove calls (mirroring app/api/siteimprove/route.ts) ──
async function fetchAllSites() {
  const sites = [];
  let page = 1;
  let totalPages = 1;
  while (page <= totalPages && page <= 20) {
    const data = await apiGet(`/sites?page_size=${PAGE_SIZE}&page=${page}`);
    for (const s of data.items || []) sites.push({ id: s.id, name: s.site_name, url: s.url || '' });
    totalPages = data.total_pages || 1;
    page++;
  }
  return sites;
}

/** All pages with confirmed issues for one conformance level (a, aa or aria). */
async function fetchAllPagesForConformance(siteId, conformance) {
  const allPages = [];
  let page = 1;
  let totalPages = 1;
  while (page <= totalPages && page <= MAX_RESULT_PAGES) {
    const data = await apiGet(
      `/sites/${siteId}/a11y/issue_kinds/confirmed/pages?conformance=${conformance}&page_size=${PAGE_SIZE}&page=${page}`
    );
    if (data.items) allPages.push(...data.items);
    totalPages = data.total_pages || 1;
    page++;
  }
  if (totalPages > MAX_RESULT_PAGES) {
    console.log(`    warning: ${conformance} has ${totalPages} result pages; only the first ${MAX_RESULT_PAGES} were read`);
  }
  return allPages;
}

const LEVEL_FIELDS = {
  a: ['aIssues', 'aOccurrences'],
  aa: ['aaIssues', 'aaOccurrences'],
  aria: ['ariaIssues', 'ariaOccurrences'],
};

/** Merge one site's per-level page lists by URL, as the API route's fetchPages action does. */
function mergeSitePages(pagesByLevel) {
  const pageMap = new Map();
  for (const level of CONFORMANCE_LEVELS) {
    const [issuesKey, occKey] = LEVEL_FIELDS[level];
    for (const p of pagesByLevel[level] || []) {
      const url = p.url || '';
      let entry = pageMap.get(url);
      if (!entry) {
        entry = {
          pageId: p.id, url, title: p.title || '',
          issues: 0, occurrences: 0,
          aIssues: 0, aaIssues: 0, ariaIssues: 0,
          aOccurrences: 0, aaOccurrences: 0, ariaOccurrences: 0,
        };
        pageMap.set(url, entry);
      }
      entry[issuesKey] = p.issues || 0;
      entry[occKey] = p.occurrences || 0;
      entry.issues += p.issues || 0;
      entry.occurrences += p.occurrences || 0;
    }
  }
  return Array.from(pageMap.values());
}

// ── Main ──
const startedAt = Date.now();
console.log('Fetching Siteimprove sites...');
const allSites = await fetchAllSites();
const sites = allSites.filter((s) => isAllowedHost(s.url));
console.log(`Found ${allSites.length} sites in the account; ${sites.length} are College of Education sites.\n`);

// URLs the dashboard lists (same three sources as the dashboard). Crawl noise such as
// event-calendar date views (?tribe-bar-date=...) is dropped unless the dashboard lists it.
const dashboardUrls = new Set();
const addListed = (data) => {
  for (const s of data?.subsites || []) for (const p of s.pages || []) {
    const u = p.url || p.path;
    if (u) dashboardUrls.add(String(u).replace(/\/$/, ''));
  }
};
for (const f of ['public/sites-data1.json', 'public/sites-data.json']) {
  try { addListed(JSON.parse(readFileSync(resolve(ROOT, f), 'utf-8'))); } catch { /* optional file */ }
}
try {
  const res = await fetch('https://raw.githubusercontent.com/noah-n-pham/uf-web-mapper/main/public/data.json',
    { signal: AbortSignal.timeout(15000) });
  if (res.ok) addListed(await res.json());
} catch { /* the local lists still apply */ }

// Merge across sites keyed like syncAllSiteimproveData (URL without trailing slash; if a
// URL appears under several sites, keep the highest count per level).
const pagesMap = {};
const failedSites = [];
let skippedOffHost = 0;
let skippedNoise = 0;

for (const [i, site] of sites.entries()) {
  const label = `[${i + 1}/${sites.length}] ${site.name || site.url} (${site.url})`;
  try {
    const pagesByLevel = {};
    for (const level of CONFORMANCE_LEVELS) {
      pagesByLevel[level] = await fetchAllPagesForConformance(site.id, level);
    }
    const sitePages = mergeSitePages(pagesByLevel);
    let kept = 0;
    for (const page of sitePages) {
      if (!page.url) continue;
      if (!isAllowedHost(page.url)) { skippedOffHost++; continue; }
      const key = page.url.replace(/\/$/, '');
      if (!dashboardUrls.has(key) && noiseReason(page.url)) { skippedNoise++; continue; }
      kept++;
      const existing = pagesMap[key];
      if (existing) {
        for (const f of ['aIssues', 'aaIssues', 'ariaIssues', 'aOccurrences', 'aaOccurrences', 'ariaOccurrences']) {
          existing[f] = Math.max(existing[f], page[f]);
        }
        existing.issues = existing.aIssues + existing.aaIssues + existing.ariaIssues;
        existing.occurrences = existing.aOccurrences + existing.aaOccurrences + existing.ariaOccurrences;
      } else {
        pagesMap[key] = page;
      }
    }
    console.log(`${label}: ${kept} pages with issues`);
  } catch (err) {
    failedSites.push({ site, error: err.message });
    console.log(`${label}: FAILED — ${err.message}`);
  }
}

const generatedAt = new Date().toISOString();
const snapshot = {
  generatedAt,
  lastFetched: generatedAt,
  totalPagesWithIssues: Object.keys(pagesMap).length,
  pages: pagesMap,
};

console.log(`\n${'='.repeat(60)}`);
console.log(`Sites: ${sites.length - failedSites.length}/${sites.length} fetched`);
console.log(`Pages with issues: ${snapshot.totalPagesWithIssues}`);
if (skippedOffHost) console.log(`Skipped ${skippedOffHost} page URLs outside the CoE allowlist`);
if (skippedNoise) console.log(`Skipped ${skippedNoise} crawl-noise URLs (calendar views, query strings...) not listed on the dashboard`);
console.log(`API requests: ${requestCount}, ${Math.round((Date.now() - startedAt) / 1000)}s`);
console.log('='.repeat(60));

if (sites.length === 0 || failedSites.length === sites.length) {
  console.error('\nNo site could be fetched; snapshot not written.');
  process.exit(1);
}
if (failedSites.length > 0 && !ALLOW_PARTIAL) {
  console.error(
    `\n${failedSites.length} site(s) failed; the existing snapshot was kept. ` +
    'Re-run later, or pass --allow-partial to write the snapshot without them.'
  );
  process.exit(2);
}

// Compact JSON, written to a temp file first so a half-written snapshot is never served.
const tmpPath = `${OUT_PATH}.tmp`;
writeFileSync(tmpPath, JSON.stringify(snapshot));
renameSync(tmpPath, OUT_PATH);
const kb = (statSync(OUT_PATH).size / 1024).toFixed(1);
console.log(`\nWrote ${OUT_PATH} (${kb} KB, generatedAt ${generatedAt})`);
if (failedSites.length) console.log(`Warning: ${failedSites.length} site(s) missing from this snapshot (--allow-partial).`);
