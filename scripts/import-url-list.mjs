#!/usr/bin/env node
/**
 * Import a plain-text URL list (one URL per line) into public/sites-data1.json.
 * Only ADDS pages — never removes or changes existing ones.
 *
 * - Skips URLs already on the dashboard (sites-data1.json, sites-data.json, Noah's web mapper),
 *   ignoring trailing-slash / case differences.
 * - Skips non-CoE hosts and crawl noise (query strings, template placeholders, xmlrpc.php,
 *   calendar views, pagination, tag/category/author archives).
 * - Attaches each URL to the most specific existing site card by baseUrl.
 *
 * Usage:
 *   node scripts/import-url-list.mjs <file> [--dry-run]
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isAllowedHost, noiseReason, canonicalUrl, dedupKey, findSiteForUrl, pathWithinSite } from './lib/url-utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DRY_RUN = process.argv.includes('--dry-run');
const inputFile = process.argv.slice(2).find(a => !a.startsWith('--'));
const NOAH_URL = 'https://raw.githubusercontent.com/noah-n-pham/uf-web-mapper/main/public/data.json';

if (!inputFile || !existsSync(inputFile)) {
  console.error('Usage: node scripts/import-url-list.mjs <file> [--dry-run]');
  process.exit(1);
}

const sites1Path = resolve(ROOT, 'public/sites-data1.json');
const data1 = JSON.parse(readFileSync(sites1Path, 'utf-8'));
const readSubsites = p => (existsSync(p) ? (JSON.parse(readFileSync(p, 'utf-8')).subsites || []) : []);
const sites2 = readSubsites(resolve(ROOT, 'public/sites-data.json'));

let noahSites = [];
try {
  const res = await fetch(NOAH_URL, { signal: AbortSignal.timeout(15000) });
  if (res.ok) noahSites = (await res.json()).subsites || [];
} catch (err) {
  console.log(`Could not fetch Noah's data (${err.message}); duplicates against it won't be detected`);
}

// Everything the dashboard already shows (same sources DataService.ts merges)
const knownKeys = new Set();
const allSites = [];
const seenIds = new Set();
for (const site of [...data1.subsites, ...sites2, ...noahSites]) {
  for (const p of site.pages || []) if (p.url) knownKeys.add(dedupKey(p.url));
  if (site.id && !seenIds.has(site.id)) { allSites.push(site); seenIds.add(site.id); }
}

const lines = readFileSync(inputFile, 'utf-8').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
const skipped = {};
const skip = r => { skipped[r] = (skipped[r] || 0) + 1; };
const addedBySite = {};
let added = 0;

// Pass 1: offline filters
const candidates = [];
const candidateKeys = new Set();
for (const raw of lines) {
  let url;
  try { url = canonicalUrl(raw); } catch { skip('invalid'); continue; }
  if (!isAllowedHost(url)) { skip('not-coe-host'); continue; }
  const reason = noiseReason(raw) || noiseReason(url);
  if (reason) { skip(reason); continue; }
  if (knownKeys.has(dedupKey(url))) { skip('already-on-dashboard'); continue; }
  if (candidateKeys.has(dedupKey(url))) { skip('duplicate-in-list'); continue; }
  candidateKeys.add(dedupKey(url));
  candidates.push(url);
}

// Pass 2: keep only URLs that load as themselves (not 404/410, not a redirect to a different page)
async function liveCheck(url) {
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CoE-Accessibility-Dashboard/1.0)' } });
    if (res.status === 404 || res.status === 410) return `http-${res.status}`;
    if (!res.ok) return null; // transient/other errors: keep, the 404 checker will revisit
    if (dedupKey(res.url) !== dedupKey(url)) return 'redirects-elsewhere';
    return null;
  } catch {
    return null;
  }
}
console.log(`Checking ${candidates.length} candidate URLs over HTTP...`);
const verified = [];
const queue = [...candidates];
await Promise.all(Array.from({ length: 10 }, async () => {
  while (queue.length) {
    const url = queue.shift();
    const problem = await liveCheck(url);
    if (problem) skip(problem); else verified.push(url);
  }
}));
verified.sort();

for (const url of verified) {
  const match = findSiteForUrl(url, allSites);
  if (!match) { skip('no-matching-site'); continue; }

  // Pages must live in sites-data1.json; create a stub entry if the site only exists in another source.
  let target = data1.subsites.find(s => s.id === match.id);
  if (!target) {
    target = { id: match.id, baseUrl: match.baseUrl, title: match.title || match.baseUrl, isLive: match.isLive !== false, pages: [] };
    data1.subsites.push(target);
  }

  const path = pathWithinSite(url, target);
  const slug = path.split('/').filter(Boolean).pop() || 'Home';
  const title = slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  target.pages = target.pages || [];
  target.pages.push({ path, title, url });
  knownKeys.add(dedupKey(url));
  addedBySite[target.id] = (addedBySite[target.id] || 0) + 1;
  added++;
}

console.log(`Read ${lines.length} lines from ${inputFile}`);
console.log(`Added ${added} new pages`);
for (const [id, n] of Object.entries(addedBySite).sort((a, b) => b[1] - a[1])) console.log(`  ${id}: +${n}`);
console.log(`Skipped: ${JSON.stringify(skipped)}`);

if (DRY_RUN) {
  console.log('\nDRY RUN — no files modified.');
  process.exit(0);
}
if (added > 0) {
  data1.lastUpdated = new Date().toISOString().split('T')[0];
  writeFileSync(sites1Path, JSON.stringify(data1, null, 2) + '\n');
  console.log('Saved public/sites-data1.json');
}
