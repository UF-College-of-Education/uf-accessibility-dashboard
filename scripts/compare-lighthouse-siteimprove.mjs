#!/usr/bin/env node
/**
 * Compare Lighthouse and Siteimprove accessibility results, page by page.
 *
 * Reads public/lighthouse-scores.json (scripts/lighthouse-audit.mjs) and
 * public/siteimprove-snapshot.json (scripts/siteimprove-snapshot.mjs) and prints
 * a Markdown report: coverage, how the two tools agree, the pages where they
 * disagree most, the most common failing Lighthouse rules, and the sites with
 * the most problems.
 *
 * Usage:
 *   node scripts/compare-lighthouse-siteimprove.mjs              # print to stdout
 *   node scripts/compare-lighthouse-siteimprove.mjs report.md    # write to a file
 *
 * Notes:
 * - The Siteimprove snapshot only lists pages WITH confirmed A/AA/ARIA issues, so
 *   a scored Lighthouse page that is missing from it counts as "0 Siteimprove issues".
 * - Lighthouse entries with an error, a 404, or the old "0 with no rule details"
 *   placeholder are treated as unscored.
 */

import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lh = JSON.parse(readFileSync(resolve(ROOT, 'public/lighthouse-scores.json'), 'utf-8'));
const si = JSON.parse(readFileSync(resolve(ROOT, 'public/siteimprove-snapshot.json'), 'utf-8'));

const norm = u => String(u || '').trim().toLowerCase()
  .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
const siteOf = u => {
  const path = norm(u).replace(/^[^/]+/, '');
  return path.split('/').filter(Boolean)[0] || '(home)';
};
const usable = p => p && p.score !== null && p.score !== undefined && !p.error && p.status !== 404
  && !(p.score === 0 && !p.issues);

// Lighthouse: scored pages only
const lhPages = new Map();
for (const [url, p] of Object.entries(lh.pages || {})) {
  if (usable(p)) lhPages.set(norm(url), { url, score: p.score, issues: p.issues || null, prev: p.prevScore });
}
const lhWithRules = [...lhPages.values()].filter(p => p.issues).length;

// Siteimprove: pages with confirmed issues
const siPages = new Map();
for (const [url, p] of Object.entries(si.pages || {})) {
  siPages.set(norm(url), { url, issues: p.issues || 0, occ: p.occurrences || 0, a: p.aIssues || 0, aa: p.aaIssues || 0, aria: p.ariaIssues || 0 });
}

const both = [...lhPages.keys()].filter(k => siPages.has(k));
const onlyLh = [...lhPages.keys()].filter(k => !siPages.has(k));
const onlySi = [...siPages.keys()].filter(k => !lhPages.has(k));

// Pairs over all scored Lighthouse pages (missing from Siteimprove = 0 issues)
const pairs = [...lhPages.entries()].map(([k, p]) => ({ k, url: p.url, score: p.score, si: siPages.get(k)?.issues || 0 }));

function pearson(xs, ys) {
  const n = xs.length; if (n < 3) return NaN;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN;
}
const r = pearson(pairs.map(p => p.score), pairs.map(p => p.si));

const lhBucket = s => (s === 100 ? '100' : s >= 90 ? '90–99' : s >= 70 ? '70–89' : '< 70');
const siBucket = n => (n === 0 ? '0' : n <= 2 ? '1–2' : n <= 5 ? '3–5' : '6+');
const LHB = ['100', '90–99', '70–89', '< 70'], SIB = ['0', '1–2', '3–5', '6+'];
const grid = Object.fromEntries(LHB.map(b => [b, Object.fromEntries(SIB.map(s => [s, 0]))]));
pairs.forEach(p => grid[lhBucket(p.score)][siBucket(p.si)]++);

const avg = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const fmt = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '—');
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '—');

// Disagreements
const lhHighSiMany = pairs.filter(p => p.score >= 95 && p.si >= 5).sort((a, b) => b.si - a.si);
const lhLowSiNone = pairs.filter(p => p.score < 80 && p.si === 0).sort((a, b) => a.score - b.score);

// Lighthouse rules
const ruleCounts = {};
for (const p of lhPages.values()) for (const [rule, n] of Object.entries(p.issues || {})) {
  ruleCounts[rule] = ruleCounts[rule] || { pages: 0, elements: 0 };
  ruleCounts[rule].pages++; ruleCounts[rule].elements += n;
}
const topRules = Object.entries(ruleCounts).sort((a, b) => b[1].pages - a[1].pages).slice(0, 15);

// Regressions since the previous scan
const regressions = [...lhPages.values()].filter(p => p.prev != null && p.score < p.prev).sort((a, b) => (a.score - a.prev) - (b.score - b.prev));
const improvements = [...lhPages.values()].filter(p => p.prev != null && p.score > p.prev).length;

// Sites
const sites = {};
const site = k => (sites[k] = sites[k] || { lh: [], lhBelow90: 0, siPages: 0, siIssues: 0 });
for (const p of lhPages.values()) { const s = site(siteOf(p.url)); s.lh.push(p.score); if (p.score < 90) s.lhBelow90++; }
for (const p of siPages.values()) { const s = site(siteOf(p.url)); s.siPages++; s.siIssues += p.issues; }
const siteRows = Object.entries(sites).map(([name, s]) => ({ name, lhAvg: avg(s.lh), lhN: s.lh.length, lhBelow90: s.lhBelow90, siPages: s.siPages, siIssues: s.siIssues }));
const bySi = [...siteRows].sort((a, b) => b.siIssues - a.siIssues).slice(0, 10);
const byLh = siteRows.filter(s => s.lhN >= 5).sort((a, b) => a.lhAvg - b.lhAvg).slice(0, 10);

const short = u => norm(u).replace(/^education\.ufl\.edu/, '') || '/';
const L = [];
L.push('# Lighthouse vs Siteimprove — accessibility comparison', '');
L.push(`Lighthouse data: ${lhPages.size} scored pages (${lhWithRules} with per-rule details from the latest scan). Siteimprove snapshot: ${siPages.size} pages with confirmed issues, generated ${si.generatedAt || si.lastFetched || 'unknown'}.`, '');
L.push('## Coverage', '');
L.push('| | Pages |', '|---|---:|');
L.push(`| Scored by Lighthouse and listed by Siteimprove (has issues) | ${both.length} |`);
L.push(`| Scored by Lighthouse, not listed by Siteimprove (no confirmed issues, or not crawled) | ${onlyLh.length} |`);
L.push(`| Listed by Siteimprove, no Lighthouse score | ${onlySi.length} |`, '');
L.push('## How the two tools agree', '');
L.push(`- Average Lighthouse score: **${fmt(avg(pairs.map(p => p.score)))}**; pages scoring 100: ${pct(pairs.filter(p => p.score === 100).length, pairs.length)}.`);
L.push(`- Average Siteimprove issues per page (0 when not listed): **${fmt(avg(pairs.map(p => p.si)), 2)}**.`);
L.push(`- Correlation between Lighthouse score and Siteimprove issue count: **r = ${fmt(r, 2)}** (negative = the tools agree; near 0 = they measure different things).`, '');
L.push(`| Lighthouse ↓ / Siteimprove issues → | ${SIB.join(' | ')} |`, `|---|${SIB.map(() => '---:').join('|')}|`);
for (const b of LHB) L.push(`| ${b} | ${SIB.map(s => grid[b][s]).join(' | ')} |`);
L.push('');
L.push(`## Lighthouse ≥ 95 but Siteimprove reports 5+ issues (${lhHighSiMany.length} pages)`, '');
L.push('Usually issues Lighthouse cannot detect automatically (e.g. link text, headings structure, PDFs, ARIA misuse).', '');
L.push('| Page | Lighthouse | Siteimprove issues |', '|---|---:|---:|');
lhHighSiMany.slice(0, 15).forEach(p => L.push(`| ${short(p.url)} | ${p.score} | ${p.si} |`));
L.push('');
L.push(`## Lighthouse < 80 but no Siteimprove issues (${lhLowSiNone.length} pages)`, '');
L.push('Often pages Siteimprove has not crawled, or rules it weighs differently (e.g. contrast).', '');
L.push('| Page | Lighthouse |', '|---|---:|');
lhLowSiNone.slice(0, 15).forEach(p => L.push(`| ${short(p.url)} | ${p.score} |`));
L.push('');
L.push(`## Most common failing Lighthouse rules (${lhWithRules} pages with rule details)`, '');
L.push('| Rule | Pages | Elements |', '|---|---:|---:|');
topRules.forEach(([rule, c]) => L.push(`| ${rule} | ${c.pages} | ${c.elements} |`));
L.push('');
L.push(`## Changes since the previous Lighthouse scan`, '');
L.push(`${regressions.length} pages scored lower than last time, ${improvements} scored higher.`, '');
if (regressions.length) {
  L.push('| Page | Before | Now |', '|---|---:|---:|');
  regressions.slice(0, 15).forEach(p => L.push(`| ${short(p.url)} | ${p.prev} | ${p.score} |`));
  L.push('');
}
L.push('## Sites with the most Siteimprove issues', '');
L.push('| Site | Siteimprove issues | Pages with issues | Lighthouse avg | Pages < 90 |', '|---|---:|---:|---:|---:|');
bySi.forEach(s => L.push(`| ${s.name} | ${s.siIssues} | ${s.siPages} | ${fmt(s.lhAvg)} | ${s.lhBelow90} |`));
L.push('');
L.push('## Sites with the lowest Lighthouse average (5+ scored pages)', '');
L.push('| Site | Lighthouse avg | Scored pages | Pages < 90 | Siteimprove issues |', '|---|---:|---:|---:|---:|');
byLh.forEach(s => L.push(`| ${s.name} | ${fmt(s.lhAvg)} | ${s.lhN} | ${s.lhBelow90} | ${s.siIssues} |`));
L.push('');

const out = L.join('\n');
if (process.argv[2]) {
  writeFileSync(resolve(process.cwd(), process.argv[2]), out);
  console.log(`Wrote ${process.argv[2]}`);
} else {
  console.log(out);
}
