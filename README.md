# UF College of Education Accessibility Dashboard

Tracks accessibility remediation across the College of Education websites on `education.ufl.edu`: which pages have been fixed, who is working on them, and what automated checks (Lighthouse and Siteimprove) still report. The target standard is WCAG 2.1 Level AA.

**Production:** https://uf-accessibility-dashboard.vercel.app

## Pages

| Route | Purpose |
|-------|---------|
| `/` | Audit home: site and page selector, audit history, and the status dashboard |
| `/status` | Status Check: completion by site and page, assignments, notes, site priority, and Lighthouse / Siteimprove results for each page |
| `/team-progress` | Completed pages per team member and completions per day |
| `/results`, `/scan-results`, `/lighthouse-results` | Reports for scans started from the home page |

## How it works

- **Site and page lists** come from `public/sites-data1.json` (primary), `public/sites-data.json`, and the [uf-web-mapper](https://github.com/noah-n-pham/uf-web-mapper) data file, merged in the browser (`app/components/DataService.ts`).
- **Page status** (status, assignee, notes, site priority, team list) is stored in a Google Sheet. The browser talks only to `/api/sheets`, which forwards a fixed set of actions to a Google Apps Script web app. Each browser also keeps a local cache.
- **Automated results** are static JSON files in `public/`, refreshed with the scripts in `scripts/` and deployed with the site:
  - `lighthouse-scores.json`: Lighthouse accessibility score, failing rules and previous score per page
  - `siteimprove-snapshot.json`: pages with confirmed Siteimprove A / AA / ARIA issues
  - `404-pages.json`: pages that return 404 or 410
  - `theme-data.json`: WordPress theme (Divi) per site
- **Hosting:** Vercel. Every push to `main` deploys to production.

## Local development

Requirements: Node.js 20 or later, npm, Git.

```bash
git clone https://github.com/UF-College-of-Education/uf-accessibility-dashboard.git
cd uf-accessibility-dashboard
npm install
cp .env.example .env.local    # then fill in the values (Windows: copy .env.example .env.local)
npm run dev                   # http://localhost:3000
```

Other commands: `npm run build` (production build), `npm run lint`.

### Environment variables

Set these in `.env.local` for local work and in Vercel (Settings > Environment Variables) for production. Never commit real values.

| Variable | Used by | Notes |
|----------|---------|-------|
| `NEXT_PUBLIC_GOOGLE_SCRIPT_URL` | `/api/sheets` | Apps Script web app URL. Read only by the server proxy; the prefix is historical. Required for status sync. |
| `SHEETS_SHARED_SECRET` | `/api/sheets` | Optional. Must match the Apps Script property `SHARED_SECRET`; when both are set, the script rejects requests that do not come through the proxy. |
| `SITEIMPROVE_EMAIL`, `SITEIMPROVE_API_KEY` | `/api/siteimprove`, Siteimprove scripts | Required for live Siteimprove sync and for refreshing the snapshot. |
| `PAGESPEED_API_KEY` | `/api/lighthouse` | Optional key for the PageSpeed Insights API. |
| `GITHUB_TOKEN`, `SAVE_SCAN_SECRET` | `/api/save-scan-to-github` | Optional. On Vercel the route refuses writes unless the request sends the matching `x-save-scan-secret` header. |
| `NEXT_PUBLIC_N8N_WEBHOOK_URL` | Real Scan | Optional, local only (see below). |

## Google Sheets sync

### Setup

1. In the Google Sheet, open **Extensions > Apps Script** and paste the code from [`apps-script/Code.js`](apps-script/Code.js). Use the settings in `apps-script/appsscript.json`.
2. **Deploy > New deployment > Web app**, execute as yourself, access "Anyone". Put the web app URL in `NEXT_PUBLIC_GOOGLE_SCRIPT_URL`.
3. To update the script later without changing its URL, use **Deploy > Manage deployments > Edit > New version**, or with [clasp](https://github.com/google/clasp): `clasp push`, `clasp create-version`, `clasp update-deployment <deploymentId> -V <version>`. Do not commit the web app URL, deployment ids or `.clasp.json`.

### Behaviour

- Every write runs under an Apps Script lock, so simultaneous saves cannot create duplicate rows.
- Changing a status, assignee or notes sends only that field, so a browser with stale data cannot overwrite a teammate's newer edit to a different field.
- Rows are matched by URL (trailing slash and letter case are ignored). All rows that share a URL are updated together.
- **Add missing pages** sends insert-only batches (`syncPages` with `insertOnly: true`, enforced by the proxy). It never changes existing rows.
- Removing a team member also removes them from the sheet's Team list, which is the list every browser shows.

### Sheet columns (Status tab)

| A | B | C | D | E | F | G |
|---|---|---|---|---|---|---|
| Site Name | Page (hyperlink) | Assigned To | Status | Notes | Updated At | Completed At |

Columns F and G are written by the script whenever a row changes through the dashboard; older rows may be blank. Team Progress uses Completed At for its daily chart.

## Refreshing the data

Run from the repository root, review the changes in `public/`, then commit and push.

| Task | Command | Output |
|------|---------|--------|
| Add new pages from Siteimprove | `node scripts/pull-siteimprove.mjs` (`--dry-run` to preview) | `public/sites-data1.json` (adds only; College of Education hosts only; crawl noise skipped) |
| Add new pages from a URL list | `node scripts/import-url-list.mjs <file>` | `public/sites-data1.json` (adds only; each URL is checked live) |
| Find removed pages | `node scripts/remove-404s.mjs` | `public/404-pages.json` (404 and 410) |
| Detect site themes | `node scripts/detect-themes.mjs` | `public/theme-data.json` |
| Lighthouse accessibility scan | `node scripts/lighthouse-audit.mjs` | `public/lighthouse-scores.json` |
| Siteimprove issue snapshot | `node scripts/siteimprove-snapshot.mjs` | `public/siteimprove-snapshot.json` |
| Compare Lighthouse and Siteimprove | `node scripts/compare-lighthouse-siteimprove.mjs [report.md]` | Markdown report (nothing in `public/`) |

The dashboard shows the Siteimprove snapshot immediately and only syncs live from the Siteimprove API when the snapshot is more than a day old or someone clicks **Siteimprove**.

### Faster Lighthouse scans

One process scans about one page every 8 seconds, so a full scan of roughly 2,800 pages takes about 6 hours. Split it across separate processes and merge the results. Each process needs about 0.7 GB of RAM; on a 24-core, 32 GB laptop, 12 processes scanned about 80 pages per minute (a full scan in 35 to 40 minutes).

```powershell
# Start 12 shards in the background; merge once they have all finished
1..12 | ForEach-Object { Start-Process node -ArgumentList "scripts/lighthouse-audit.mjs","--shard=$_/12" -WindowStyle Hidden }
node scripts/lighthouse-audit.mjs --merge
```

- Shards write to `.lighthouse-shards/` (ignored by Git) and can be stopped and restarted; pages scored in the last 24 hours are skipped.
- `--merge` keeps the newest result for each page and drops pages that are no longer in any site list.
- Pages that return 404 or 410 are skipped; add them to `public/404-pages.json` with `scripts/remove-404s.mjs`.
- `scripts/schedule-lighthouse.bat` creates a weekly Windows scheduled task that runs a single-process scan and pushes the result.

## Real Scan (optional, local only)

The home page can run a full axe-core scan of a page through a local [n8n](https://n8n.io) workflow that drives Chromium with Playwright. It cannot run on Vercel.

1. Install n8n and Playwright in a separate folder: `npm install n8n playwright`, then `npx playwright install chromium`.
2. Start n8n with Playwright allowed in Code nodes:
   ```powershell
   $env:NODE_FUNCTION_ALLOW_EXTERNAL = "playwright"
   $env:NODE_PATH = "<n8n folder>\node_modules"
   npx n8n
   ```
3. In n8n (http://localhost:5678), create a workflow: **Webhook** (POST, path `uf-accessibility-scan`) > **Code** (below) > **Respond to Webhook** (all incoming items). Activate it.
4. Set `NEXT_PUBLIC_N8N_WEBHOOK_URL=http://localhost:5678/webhook/uf-accessibility-scan` and run `npm run dev`.

<details>
<summary>Code node (Playwright + axe-core)</summary>

```javascript
const playwright = require('playwright');
const results = [];

for (const item of $input.all()) {
  const url = item.json.url;
  const browser = await playwright.chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const page = await browser.newPage();

  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    await page.addScriptTag({ url: 'https://cdnjs.cloudflare.com/ajax/libs/axe-core/4.8.2/axe.min.js' });
    const axeResults = await page.evaluate(async () => await axe.run());

    const issues = axeResults.violations.map(v => ({
      id: v.id,
      impact: v.impact,
      description: v.description,
      help: v.help,
      helpUrl: v.helpUrl,
      nodes: v.nodes.map(n => ({ html: n.html, target: n.target.join(', '), failureSummary: n.failureSummary })),
    }));

    results.push({
      json: {
        url,
        title: await page.title(),
        issues,
        totalIssues: issues.length,
        criticalCount: issues.filter(i => i.impact === 'critical').length,
        seriousCount: issues.filter(i => i.impact === 'serious').length,
        moderateCount: issues.filter(i => i.impact === 'moderate').length,
        minorCount: issues.filter(i => i.impact === 'minor').length,
        scannedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    results.push({ json: { url, error: error.message, issues: [], totalIssues: 0 } });
  } finally {
    await browser.close();
  }
}

return results;
```

</details>

## Project structure

```
app/
  page.tsx                  Audit home
  status/, team-progress/   Status Check and Team Progress pages
  results/, scan-results/, lighthouse-results/   Scan reports
  api/
    sheets/                 Proxy to the Google Apps Script (fixed list of actions)
    siteimprove/            Live Siteimprove API calls (server-side credentials)
    lighthouse/             PageSpeed Insights / Lighthouse endpoint
    save-scan-to-github/    Saves scan results to the repository (protected on Vercel)
  components/
    StatusCheckPage.tsx     Status dashboard
    GoogleSheetsService.ts  Sheet sync and local cache
    SiteimproveService.ts   Siteimprove snapshot and live sync
    DataService.ts          Site and page lists
components/dashboard/       Status dashboard UI (site cards, stat cards, team progress, Lighthouse details)
apps-script/                Google Apps Script source for the sheet backend
scripts/                    Data refresh scripts (see "Refreshing the data")
public/                     Site lists and generated data files
```

## Troubleshooting

**Statuses do not load or save**
- Check that `NEXT_PUBLIC_GOOGLE_SCRIPT_URL` is set (Vercel: redeploy after changing environment variables).
- Open `/api/sheets?action=getAllData` on the dashboard; it should return JSON with `"success": true`.
- If `SHEETS_SHARED_SECRET` is set, it must exactly match the Apps Script `SHARED_SECRET` property.

**No Siteimprove figures**
- Check that `public/siteimprove-snapshot.json` exists, or that the Siteimprove credentials are set for live sync.

**Real Scan does not respond**
- Confirm n8n is running on port 5678 (`netstat -ano | findstr :5678`) and the workflow is active.

## Tech stack

Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, Lighthouse 13 with chrome-launcher, Google Sheets and Apps Script, Siteimprove API v2, Vercel.

## Maintainers

UF College of Education web accessibility team. Report problems through GitHub issues.
