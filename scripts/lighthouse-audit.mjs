#!/usr/bin/env node
/**
 * Lighthouse Accessibility Audit Script (Node API, one Chrome at a time per process)
 * Runs Lighthouse for EVERY page — accessibility score ONLY.
 * Records the score, the failing rules (rule id → affected elements) and the
 * previous score. Auto-retries failed pages up to 5 passes.
 * Output: public/lighthouse-scores.json
 *
 * Usage:
 *   node scripts/lighthouse-audit.mjs                 # one process, writes the output directly
 *
 *   # Faster: split the pages across N separate processes (each runs its own
 *   # Chrome; parallel runs inside one process are unreliable), then merge.
 *   node scripts/lighthouse-audit.mjs --shard=1/4     # ...and 2/4, 3/4, 4/4 in other terminals
 *   node scripts/lighthouse-audit.mjs --merge         # after all shards finish
 *
 * Shards write to .lighthouse-shards/ (git-ignored) and can be restarted; pages
 * scored in the last 24 hours are skipped. --merge combines the shard files
 * into public/lighthouse-scores.json (newest result per page wins), drops pages
 * that are no longer in the site lists, and deletes the shard files.
 */

import lighthouse from 'lighthouse';
import * as chromeLauncher from 'chrome-launcher';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const CONCURRENCY = 1;
const MAX_PASSES = 5;

// --shard=k/n and --merge (see header)
const cliArgs = process.argv.slice(2);
const MERGE = cliArgs.includes('--merge');
let shardIndex = 0;
let shardCount = 1;
const shardArg = cliArgs.find(a => a.startsWith('--shard='));
if (shardArg) {
  const m = shardArg.slice('--shard='.length).match(/^(\d+)\/(\d+)$/);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) {
    console.error('--shard must look like 1/4 (this shard / number of shards)');
    process.exit(1);
  }
  shardIndex = Number(m[1]) - 1;
  shardCount = Number(m[2]);
}
const SHARD_DIR = resolve(ROOT, '.lighthouse-shards');

// Load all 3 data sources (matching dashboard behavior)
const sites1Path = resolve(ROOT, 'public/sites-data1.json');
const sites2Path = resolve(ROOT, 'public/sites-data.json');
const noahUrl = 'https://raw.githubusercontent.com/noah-n-pham/uf-web-mapper/main/public/data.json';

const sites1 = JSON.parse(readFileSync(sites1Path, 'utf-8')).subsites || [];
let sites2 = [];
if (existsSync(sites2Path)) {
  try { sites2 = JSON.parse(readFileSync(sites2Path, 'utf-8')).subsites || []; } catch {}
}

// Fetch Noah's data
let noahSites = [];
let noahLoaded = false;
try {
  console.log('📥 Fetching Noah\'s web mapper data...');
  const res = await fetch(noahUrl, { signal: AbortSignal.timeout(15000) });
  if (res.ok) {
    const data = await res.json();
    noahSites = data.subsites || [];
    noahLoaded = true;
    console.log(`   Found ${noahSites.length} sites from Noah's data`);
  }
} catch (err) {
  console.log(`   ⚠️ Could not fetch Noah's data: ${err.message}`);
}

// Merge all sites — use URL as dedup key
const sites = [...sites1];
const seenSiteIds = new Set(sites1.map(s => s.id));

// Add sites-data.json pages (new URLs only)
for (const site of sites2) {
  if (seenSiteIds.has(site.id)) {
    const existing = sites.find(s => s.id === site.id);
    const existingUrls = new Set((existing.pages || []).map(p => p.url));
    for (const page of (site.pages || [])) {
      if (page.url && !existingUrls.has(page.url)) {
        existing.pages = existing.pages || [];
        existing.pages.push(page);
      }
    }
  } else {
    sites.push(site);
    seenSiteIds.add(site.id);
  }
}

// Add Noah's data (new URLs only)
for (const site of noahSites) {
  if (seenSiteIds.has(site.id)) {
    const existing = sites.find(s => s.id === site.id);
    const existingUrls = new Set((existing.pages || []).map(p => p.url));
    for (const page of (site.pages || [])) {
      if (page.url && !existingUrls.has(page.url)) {
        existing.pages = existing.pages || [];
        existing.pages.push(page);
      }
    }
  } else {
    sites.push(site);
    seenSiteIds.add(site.id);
  }
}

console.log(`📊 Merged ${sites.length} sites from all 3 sources`);

// Load known 404 pages — skip them entirely
const fourOhFourPath = resolve(ROOT, 'public/404-pages.json');
let known404s = new Set();
if (existsSync(fourOhFourPath)) {
  try {
    const raw = JSON.parse(readFileSync(fourOhFourPath, 'utf-8'));
    known404s = new Set(raw.urls || []);
    console.log(`📋 Loaded ${known404s.size} known 404 pages from 404-pages.json — skipping them`);
  } catch {}
}

// Build flat list of all pages (excluding known 404s)
const allPages = [];
let skipped404 = 0;
for (const site of sites) {
  const pages = site.pages || [];
  if (pages.length === 0 && site.baseUrl) {
    if (known404s.has(site.baseUrl)) { skipped404++; } else {
      allPages.push({ siteId: site.id, url: site.baseUrl });
    }
  } else {
    for (const page of pages) {
      if (page.url && page.url.startsWith('http')) {
        if (known404s.has(page.url)) { skipped404++; } else {
          allPages.push({ siteId: site.id, url: page.url });
        }
      }
    }
  }
}

// Dedup by URL
const seenUrls = new Set();
const dedupedPages = [];
for (const p of allPages) {
  if (!seenUrls.has(p.url)) {
    seenUrls.add(p.url);
    dedupedPages.push(p);
  }
}
const allPagesDeduped = dedupedPages;
console.log(`📊 ${allPagesDeduped.length} unique pages to process (${skipped404} known 404s skipped, ${allPages.length - dedupedPages.length} duplicates removed)`);

// Lighthouse config — accessibility only, minimal work
const lhConfig = {
  extends: 'lighthouse:default',
  settings: {
    onlyCategories: ['accessibility'],
    disableStorageReset: true,
    skipAudits: ['screenshot-thumbnails', 'final-screenshot', 'full-page-screenshot'],
  },
};

const lhFlags = {
  output: 'json',
  logLevel: 'error',
  maxWaitForLoad: 45000,
};

// Prevent Windows EPERM crash from chrome-launcher temp dir cleanup
process.on('uncaughtException', (err) => {
  if (err.code === 'EPERM' && err.path?.includes('lighthouse')) {
    return;
  }
  console.error('Uncaught:', err);
  process.exit(1);
});

const scoresPath = resolve(ROOT, 'public/lighthouse-scores.json');
// Where this process writes: the real file, or its own shard file
const outPath = shardCount > 1
  ? resolve(SHARD_DIR, `shard-${shardIndex + 1}-of-${shardCount}.json`)
  : scoresPath;

function readScores(path) {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    return raw && raw.pages ? raw : null;
  } catch {
    return null;
  }
}

function loadExisting() {
  // A shard resumes from its own file; otherwise start from the real file.
  const fromOut = readScores(outPath);
  if (fromOut) return fromOut;
  if (outPath !== scoresPath && existsSync(outPath)) {
    // Never start over from scratch because of a damaged shard file.
    throw new Error(`Could not read ${outPath}; fix or delete it and rerun this shard.`);
  }
  const fromMain = readScores(scoresPath);
  if (fromMain) return fromMain;
  if (existsSync(scoresPath)) {
    throw new Error(`Could not read ${scoresPath}; restore it (git checkout) before scanning.`);
  }
  return { pages: {}, sites: {} };
}

// Write to a temp file and rename, so a reader (or a kill) never sees half a file
function writeScoresAtomic(path, results) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(results, null, 2));
  renameSync(tmp, path);
}

// Entries from the old script stored 0 when Lighthouse couldn't score a page.
// Real zeros from this script always carry `issues`.
function isUsableScore(data) {
  return data.score !== null && data.score !== undefined && !data.error && !(data.score === 0 && !data.issues);
}

function recalcSiteAverages(results) {
  const siteScores = {};
  for (const [, data] of Object.entries(results.pages)) {
    const sid = data.siteId;
    if (!sid) continue;
    if (!siteScores[sid]) siteScores[sid] = { total: 0, count: 0, scanned: 0 };
    siteScores[sid].scanned++;
    if (isUsableScore(data)) {
      siteScores[sid].total += data.score;
      siteScores[sid].count++;
    }
  }
  for (const [sid, s] of Object.entries(siteScores)) {
    results.sites[sid] = {
      avgScore: s.count > 0 ? Math.round(s.total / s.count) : null,
      pageCount: sites.find(x => x.id === sid)?.pages?.length || 0,
      scannedCount: s.scanned,
      lastRun: new Date().toISOString(),
    };
  }
}

async function checkHttp(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(10000) });
    return res.status;
  } catch {
    return null;
  }
}

// The last real score before this run, kept across failed attempts and retries
function prevScoreOf(prev) {
  if (!prev) return {};
  if (!prev.error && isUsableScore(prev)) return { prevScore: prev.score };
  return prev.prevScore != null ? { prevScore: prev.prevScore } : {};
}

async function scanPage(url, siteId, idx, total, results) {
  // Quick HTTP check first — skip 404s without launching Chrome
  const httpStatus = await checkHttp(url);
  if (httpStatus === 404 || httpStatus === 410) { // 410 Gone = page removed on purpose
    results.pages[url] = { siteId, score: null, lastRun: new Date().toISOString(), status: 404 };
    console.log(`[${idx}/${total}] 🚫 404 — ${url}`);
    return true;
  }

  let chrome;
  try {
    chrome = await chromeLauncher.launch({
      chromeFlags: ['--headless', '--no-sandbox', '--disable-gpu'],
    });

    const result = await lighthouse(url, { ...lhFlags, port: chrome.port }, lhConfig);
    const lhr = result.lhr;
    const category = lhr.categories?.accessibility;

    // No score (page failed to render, runtime error...) is NOT a 0 — record it as an error so it's retried
    if (lhr.runtimeError || category?.score === null || category?.score === undefined) {
      results.pages[url] = { siteId, score: null, lastRun: new Date().toISOString(), error: true,
        ...prevScoreOf(results.pages[url]) };
      console.log(`[${idx}/${total}] ⚠️ no score (${lhr.runtimeError?.code || 'unknown'}) — ${url}`);
      return false;
    }

    const score = Math.round(category.score * 100);

    // Failing accessibility rules → number of affected elements, e.g. { "color-contrast": 12, "image-alt": 3 }
    const issues = {};
    for (const ref of category.auditRefs || []) {
      if (!ref.weight) continue; // skip manual/informative checks that don't affect the score
      const audit = lhr.audits[ref.id];
      if (audit && audit.score !== null && audit.score < 1) {
        issues[ref.id] = audit.details?.items?.length || 1;
      }
    }

    results.pages[url] = {
      siteId,
      score,
      lastRun: new Date().toISOString(),
      issues,
      // Previous score lets the dashboard flag regressions
      ...prevScoreOf(results.pages[url]),
    };
    console.log(`[${idx}/${total}] ✅ ${score} — ${url}`);
    return true;
  } catch (err) {
    results.pages[url] = { siteId, score: null, lastRun: new Date().toISOString(), error: true,
      ...prevScoreOf(results.pages[url]) };
    console.log(`[${idx}/${total}] ❌ ${url} — ${(err.message || '').substring(0, 60)}`);
    return false;
  } finally {
    if (chrome) {
      try { await chrome.kill(); } catch {}
    }
  }
}

async function runPass(passNum) {
  const existing = loadExisting();
  const results = { pages: { ...existing.pages }, sites: { ...existing.sites } };

  // This shard's pages (all of them when not sharding)
  const myPages = allPagesDeduped.filter((_, i) => i % shardCount === shardIndex);

  // Filter out already-scanned pages (within last 24 hours)
  const toScan = myPages.filter(p => {
    const prev = results.pages[p.url];
    // Skip 404 pages — no point retrying
    if (prev && prev.status === 404) return false;
    // Only skip pages scored recently by this version of the script (which records `issues`)
    if (prev && prev.score !== null && !prev.error && prev.issues) {
      const age = Date.now() - new Date(prev.lastRun).getTime();
      if (age < 24 * 60 * 60 * 1000) return false;
    }
    return true;
  });

  const skipped = myPages.length - toScan.length;
  const shardLabel = shardCount > 1 ? ` [shard ${shardIndex + 1}/${shardCount}]` : '';

  if (toScan.length === 0) {
    console.log(`\n🎉 Pass ${passNum}${shardLabel}: All ${myPages.length} pages already scored! Nothing to do.`);
    return 0;
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`🔄 Pass ${passNum}/${MAX_PASSES}${shardLabel}: ${toScan.length} pages to scan (${skipped} already done, ${myPages.length} total)`);
  console.log(`⚡ Running ${CONCURRENCY} parallel Chrome instances`);
  console.log(`${'='.repeat(60)}\n`);

  let completed = 0;
  let failedCount = 0;
  const passStart = Date.now();
  let batchNum = 0;

  for (let i = 0; i < toScan.length; i += CONCURRENCY) {
    const batch = toScan.slice(i, i + CONCURRENCY);
    batchNum++;

    const batchResults = await Promise.all(
      batch.map((p, j) => scanPage(p.url, p.siteId, i + j + 1, toScan.length, results))
    );

    completed += batchResults.filter(r => r).length;
    failedCount += batchResults.filter(r => !r).length;

    // Short pause so Chrome's temp profile is cleaned up before the next launch
    await new Promise(r => setTimeout(r, 500));

    recalcSiteAverages(results);
    writeScoresAtomic(outPath, results);

    const done = completed + failedCount;
    if (done > 0 && batchNum % 3 === 0) {
      const elapsed = (Date.now() - passStart) / 1000;
      const perPage = elapsed / done;
      const remaining = Math.round((toScan.length - i - batch.length) * perPage / 60);
      console.log(`  ⏱️  ${done}/${toScan.length} done, ~${remaining} min remaining (${perPage.toFixed(1)}s/page)\n`);
    }
  }

  recalcSiteAverages(results);
  writeScoresAtomic(outPath, results);

  const passTime = Math.round((Date.now() - passStart) / 60000);
  console.log(`\n✅ Pass ${passNum} done in ${passTime} min — ${completed} succeeded, ${failedCount} failed, ${skipped} skipped`);

  return failedCount;
}

// --merge: fold the shard files into public/lighthouse-scores.json
function mergeShards() {
  const files = existsSync(SHARD_DIR)
    ? readdirSync(SHARD_DIR).filter(f => /^shard-\d+-of-\d+\.json$/.test(f))
    : [];
  if (files.length === 0) {
    console.log('No shard files in .lighthouse-shards/; nothing to merge.');
    return;
  }

  const base = loadExisting();
  const pages = { ...base.pages };
  let taken = 0;
  for (const f of files) {
    const shard = readScores(resolve(SHARD_DIR, f));
    if (!shard) throw new Error(`Could not read ${f}; nothing was merged.`);
    for (const [url, entry] of Object.entries(shard.pages)) {
      const cur = pages[url];
      if (!cur || new Date(entry.lastRun || 0) > new Date(cur.lastRun || 0)) {
        pages[url] = entry;
        taken++;
      }
    }
  }

  // Drop pages that are no longer in any site list (or are now known 404s).
  // Skipped if Noah's list didn't load, since its pages would look removed.
  let pruned = 0;
  if (noahLoaded) {
    const current = new Set(allPagesDeduped.map(p => p.url));
    for (const url of Object.keys(pages)) {
      if (!current.has(url)) { delete pages[url]; pruned++; }
    }
  } else {
    console.log('⚠️  Noah\'s data did not load, so stale pages were not pruned.');
  }

  const results = { pages, sites: {} };
  recalcSiteAverages(results);
  writeScoresAtomic(scoresPath, results);
  for (const f of files) unlinkSync(resolve(SHARD_DIR, f));

  const all = Object.values(pages);
  const scored = all.filter(p => isUsableScore(p) && p.issues).length;
  const errors = all.filter(p => p.error).length;
  console.log(`✅ Merged ${files.length} shard file(s): ${taken} newer results taken, ${pruned} stale pages dropped.`);
  console.log(`   ${all.length} pages in public/lighthouse-scores.json: ${scored} scored by this version, ${errors} errors.`);
}

if (MERGE) {
  mergeShards();
  process.exit(0);
}

// Main: run up to MAX_PASSES, auto-retrying failed pages
const globalStart = Date.now();
let totalFailed = 0;

for (let pass = 1; pass <= MAX_PASSES; pass++) {
  const failedThisPass = await runPass(pass);

  if (failedThisPass === 0) {
    console.log(`\n🎉 All pages scored successfully!`);
    break;
  }

  if (pass < MAX_PASSES) {
    console.log(`\n⏳ ${failedThisPass} pages failed — starting retry pass ${pass + 1} in 10 seconds...`);
    await new Promise(r => setTimeout(r, 10000));
  } else {
    totalFailed = failedThisPass;
    console.log(`\n⚠️  ${failedThisPass} pages still failed after ${MAX_PASSES} passes.`);
  }
}

const totalTime = Math.round((Date.now() - globalStart) / 60000);
console.log(`\n📊 Total time: ${totalTime} min`);
console.log(shardCount > 1
  ? `📄 Shard results saved to ${outPath} — run with --merge once every shard is done`
  : `📄 Results saved to public/lighthouse-scores.json`);
