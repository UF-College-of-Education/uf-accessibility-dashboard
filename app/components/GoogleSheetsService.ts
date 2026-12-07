// app/components/GoogleSheetsService.ts

/**
 * Google Sheets Integration Service
 * 
 * This service handles:
 * 1. Adding pages that are missing from Google Sheets (never overwrites existing rows)
 * 2. Syncing status changes from website to sheet
 * 3. Reading status from sheet back to website (AUTO-LOAD ON PAGE OPEN)
 * 4. Site Prioritization (NEW) - Priority 1,2,3,4 for sites
 * 
 * SETUP REQUIRED:
 * Add to .env.local AND Vercel Environment Variables:
 * NEXT_PUBLIC_GOOGLE_SCRIPT_URL=your_web_app_url_here
 */

// ============================================
// CONFIGURATION
// ============================================

// All Google Sheets communication goes through /api/sheets server-side proxy.
// This avoids CORS issues, redirect issues, and removes the need for
// the client to know the Google Script URL.

/**
 * POST to Google Apps Script via server-side proxy.
 */
async function postToGoogleScriptWithResult(
  data: Record<string, unknown>
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  try {
    const response = await fetch('/api/sheets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });

    const result = await response.json();
    if (!result.success) {
      console.error('Google Sheets POST failed:', result.error);
      return { ok: false, error: String(result.error || 'Unknown error') };
    }

    return { ok: true, data: result.data };
  } catch (error) {
    console.error('Google Sheets POST error:', error);
    return { ok: false, error: String(error) };
  }
}

async function postToGoogleScript(data: Record<string, unknown>): Promise<boolean> {
  return (await postToGoogleScriptWithResult(data)).ok;
}

// Sheet IDs (for direct reading via CSV export)
const STATUS_SHEET_ID = '1ntgfO0PeVULOCA-Q1eLfoEJwW-izHlPpP1FvWvVk2UM';

// ============================================
// STATUS OPTIONS - UPDATED WITH ARCHIVE
// ============================================

export type PageStatusType = 'not-started' | 'working' | 'issues' | 'completed' | 'archive-pending' | 'archived' | '404';

// Map between dashboard values and sheet values
const STATUS_MAP_TO_SHEET: Record<PageStatusType, string> = {
  'not-started': 'Not Started',
  'working': 'Working on it',
  'issues': 'Facing Issues',
  'completed': 'Completed',
  'archive-pending': 'Archive It',
  'archived': 'Archived',
  '404': '404 - Not Found'
};

const STATUS_MAP_FROM_SHEET: Record<string, PageStatusType> = {
  'Not Started': 'not-started',
  'Working on it': 'working',
  'Working On': 'working', // legacy value still present in some sheet rows
  'Facing Issues': 'issues',
  'Completed': 'completed',
  'Archive It': 'archive-pending',
  'Archived': 'archived',
  '404 - Not Found': '404',
  // Also handle lowercase variants
  'not started': 'not-started',
  'working on it': 'working',
  'working on': 'working',
  'facing issues': 'issues',
  'completed': 'completed',
  'archive it': 'archive-pending',
  'archived': 'archived',
  '404 - not found': '404',
};

export const STATUS_OPTIONS: { value: PageStatusType; label: string; color: string; bgColor: string }[] = [
  { value: 'not-started', label: 'Not Started', color: 'text-gray-900', bgColor: 'bg-gray-100' },
  { value: 'working', label: 'Working on it', color: 'text-blue-600', bgColor: 'bg-blue-100' },
  { value: 'issues', label: 'Facing Issues', color: 'text-orange-600', bgColor: 'bg-orange-100' },
  { value: 'completed', label: 'Completed', color: 'text-green-600', bgColor: 'bg-green-100' },
  { value: 'archive-pending', label: 'Archive It', color: 'text-indigo-600', bgColor: 'bg-indigo-100' },
  { value: 'archived', label: 'Archived', color: 'text-red-600', bgColor: 'bg-red-100' },
  { value: '404', label: '404 - Not Found', color: 'text-gray-600', bgColor: 'bg-gray-100' },
];

// ============================================
// INTERFACES
// ============================================

/** Page fields the sheet stores per row. Writes name the ones they change. */
export type PageField = 'status' | 'assignedTo' | 'notes';

/** One page as read from the sheet. Timestamps are ISO strings, '' if the row has none. */
export interface SheetPageStatus {
  status: PageStatusType;
  assignedTo: string;
  notes: string;
  /** When the row was last written through the dashboard (column F). */
  updatedAt?: string;
  /** When the row was set to Completed (column G). */
  completedAt?: string;
}

export interface PageStatus {
  siteId: string;
  siteName: string;
  pageUrl: string;
  pageTitle: string;
  status: PageStatusType;
  assignedTo: string;
  updatedDate: string;
  notes: string;
}

export interface TeamMember {
  name: string;
  email: string;
  role: string;
}

export interface ScanResultData {
  id: string;
  date: string;
  pageUrl: string;
  pageTitle: string;
  siteName: string;
  totalIssues: number;
  criticalCount: number;
  seriousCount: number;
  moderateCount: number;
  minorCount: number;
  lighthousePerformance: number;
  lighthouseAccessibility: number;
  lighthouseBestPractices: number;
  lighthouseSeo: number;
  issues: string;
  source: 'manual' | 'auto';
}

export interface SiteData {
  id: string;
  title: string;
  baseUrl: string;
  pages: { title: string; url: string }[];
}

export interface SitePriority {
  siteId: string;
  priority: 1 | 2 | 3 | 4 | null;
  updatedDate: string;
}

// ============================================
// LOCAL STORAGE KEYS
// ============================================

const STORAGE_KEYS = {
  PAGE_STATUSES: 'uf-accessibility-page-statuses',
  TEAM_MEMBERS: 'uf-accessibility-team-members',
  SCAN_RESULTS: 'uf-accessibility-scan-results',
  LAST_SYNC: 'uf-accessibility-last-sync',
  SITE_PRIORITIES: 'uf-accessibility-site-priorities',
};

/**
 * localStorage.setItem that never throws. The page-status cache is large
 * (~750 KB), so a QuotaExceededError is possible; it is logged and the caller
 * carries on (e.g. still sends the change to Google Sheets).
 */
function safeSetItem(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (error) {
    console.error(`Could not save "${key}" to localStorage:`, error);
    return false;
  }
}

// ============================================
// GOOGLE SHEETS API FUNCTIONS
// ============================================

/**
 * Check if Google Sheets sync is configured
 * Always true now — the server-side proxy handles the URL.
 */
export function isGoogleSheetsConfigured(): boolean {
  return true;
}

/**
 * ⭐ Fetch ALL data from Google Sheets on page load
 * This is the key function that enables sharing data between users!
 */
export async function fetchAllDataFromSheet(
  options: {
    /** Fall back to the published-CSV reader if the API fails (default true). */
    allowCsvFallback?: boolean;
  } = {}
): Promise<{
  success: boolean;
  statuses: Record<string, SheetPageStatus>;
  teamMembers: string[];
  sitePriorities?: Record<string, { priority: 1 | 2 | 3 | 4 | null }>;
  error?: string;
}> {
  const { allowCsvFallback = true } = options;
  try {
    // Fetch via server-side proxy to avoid CORS issues
    const response = await fetch(`/api/sheets?action=getAllData`, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();

    if (data.success) {
      console.log('✅ Loaded data from Google Sheets:', data);
      
      // Convert sheet data to our format
      const statuses: Record<string, SheetPageStatus> = {};

      if (data.pages && Array.isArray(data.pages)) {
        data.pages.forEach((row: {
          url?: string; status?: string; assignedTo?: string; notes?: string;
          updatedAt?: string; completedAt?: string;
        }) => {
          if (row.url) {
            const rawStatus = row.status || '';
            const newStatus = STATUS_MAP_FROM_SHEET[rawStatus] || STATUS_MAP_FROM_SHEET[rawStatus.toLowerCase()] || 'not-started';
            const existing = statuses[row.url];

            // If this URL already has a real status, don't overwrite with "not-started"
            // This handles duplicate rows in the sheet where old rows still say Not Started
            if (existing && existing.status !== 'not-started' && newStatus === 'not-started') {
              return; // Keep the existing non-default status
            }

            statuses[row.url] = {
              status: newStatus,
              assignedTo: row.assignedTo || existing?.assignedTo || '',
              notes: row.notes || existing?.notes || '',
              updatedAt: row.updatedAt || existing?.updatedAt || '',
              completedAt: row.completedAt || existing?.completedAt || '',
            };
          }
        });
      }

      // Convert site priorities
      const sitePriorities: Record<string, { priority: 1 | 2 | 3 | 4 | null }> = {};
      if (data.sitePriorities && typeof data.sitePriorities === 'object') {
        Object.keys(data.sitePriorities).forEach(siteId => {
          sitePriorities[siteId] = {
            priority: data.sitePriorities[siteId].priority || null
          };
        });
      }

      return {
        success: true,
        statuses,
        teamMembers: data.teamMembers || [],
        sitePriorities,
      };
    }

    return { success: false, statuses: {}, teamMembers: [], sitePriorities: {}, error: data.error || 'Unknown error' };
  } catch (error) {
    console.error('Error fetching from Google Sheets:', error);

    if (!allowCsvFallback) {
      return { success: false, statuses: {}, teamMembers: [], sitePriorities: {}, error: String(error) };
    }

    // Fallback: Try CSV method
    console.log('Trying CSV fallback...');
    const csvStatuses = await fetchStatusesFromSheetCSV();
    
    return {
      success: Object.keys(csvStatuses).length > 0,
      statuses: csvStatuses,
      teamMembers: [],
      sitePriorities: {},
      error: Object.keys(csvStatuses).length > 0 ? undefined : String(error),
    };
  }
}

/**
 * Fallback: Read statuses from Google Sheets via published CSV
 */
async function fetchStatusesFromSheetCSV(): Promise<Record<string, SheetPageStatus>> {
  try {
    // Try to read from published CSV
    const url = `https://docs.google.com/spreadsheets/d/${STATUS_SHEET_ID}/gviz/tq?tqx=out:csv&sheet=Status&t=${Date.now()}`;
    
    const response = await fetch(url, { 
      cache: 'no-store',
      headers: {
        'Accept': 'text/csv',
      }
    });
    
    if (!response.ok) {
      console.warn('Could not fetch CSV from Google Sheets');
      return {};
    }
    
    const csvText = await response.text();
    
    // Check if HTML (sheet not published)
    if (csvText.includes('<!DOCTYPE') || csvText.includes('<html')) {
      console.warn('Sheet not published. Go to File → Share → Publish to web');
      return {};
    }
    
    const rows = parseCSV(csvText);
    const statuses: Record<string, { status: PageStatusType; assignedTo: string; notes: string }> = {};
    
    // Find column indices from header row
    const headerRow = rows[0] || [];
    const urlColIndex = headerRow.findIndex(h => h.toLowerCase().includes('url') || h.toLowerCase().includes('page'));
    const statusColIndex = headerRow.findIndex(h => h.toLowerCase().includes('status'));
    const assignedColIndex = headerRow.findIndex(h => h.toLowerCase().includes('assigned'));
    const notesColIndex = headerRow.findIndex(h => h.toLowerCase().includes('notes'));
    
    // Skip header row, parse data
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      
      // Try to extract URL - it might be in a HYPERLINK formula
      let pageUrl = '';
      
      if (urlColIndex >= 0 && row[urlColIndex]) {
        const cellValue = row[urlColIndex];
        // Check if it's a hyperlink formula: =HYPERLINK("url", "title")
        const hyperlinkMatch = cellValue.match(/=HYPERLINK\s*\(\s*"([^"]+)"/i);
        if (hyperlinkMatch) {
          pageUrl = hyperlinkMatch[1];
        } else if (cellValue.startsWith('http')) {
          pageUrl = cellValue;
        }
      }
      
      // Also check column C (index 2) for URL as that's common
      if (!pageUrl && row[2] && row[2].startsWith('http')) {
        pageUrl = row[2];
      }
      
      if (pageUrl) {
        const status = statusColIndex >= 0 ? row[statusColIndex] : '';
        const assignedTo = assignedColIndex >= 0 ? row[assignedColIndex] : '';
        const notes = notesColIndex >= 0 ? row[notesColIndex] : '';
        const newStatus = STATUS_MAP_FROM_SHEET[status] || STATUS_MAP_FROM_SHEET[status?.toLowerCase()] || 'not-started';
        const existing = statuses[pageUrl];

        // Don't let duplicate "Not Started" rows overwrite real statuses
        if (existing && existing.status !== 'not-started' && newStatus === 'not-started') {
          continue;
        }

        statuses[pageUrl] = {
          status: newStatus,
          assignedTo: assignedTo || existing?.assignedTo || '',
          notes: notes || existing?.notes || '',
        };
      }
    }
    
    console.log('✅ Loaded from CSV:', Object.keys(statuses).length, 'pages');
    return statuses;
  } catch (error) {
    console.error('Error fetching CSV from Google Sheets:', error);
    return {};
  }
}

export interface ExportResult {
  /** True only if every missing page was confirmed added (or nothing was missing). */
  success: boolean;
  /** Missing pages whose write the sheet confirmed. */
  pagesExported?: number;
  /** Pages with progress in this browser that already have a sheet row (left untouched). */
  pagesSkipped?: number;
  /** Missing pages whose write was not confirmed. */
  pagesFailed?: number;
  error?: string;
}

// Pages per insert-only batch. The proxy rejects batches over 200.
const EXPORT_BATCH_SIZE = 100;

/** Loose URL key used only to decide "this page already has a row". */
function urlKey(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Add pages that are missing from Google Sheets.
 *
 * Only pages that have progress in this browser (status other than
 * Not Started, an assignee or notes) AND no row in the sheet are sent.
 * Rows that already exist are never written: the sheet is re-read first,
 * because this browser's cache can be hours old and re-sending it would
 * revert teammates' newer edits. The pages go in insert-only batches, so the
 * Apps Script checks again (under its lock) and skips any URL that gained a
 * row in the meantime.
 */
export async function exportAllPagesToSheet(sites: SiteData[]): Promise<ExportResult> {
  try {
    // Read the sheet as it is right now. No CSV fallback: its URL parsing is
    // heuristic, and a URL it misses would look "missing" and get overwritten.
    const sheet = await fetchAllDataFromSheet({ allowCsvFallback: false });
    if (!sheet.success) {
      return {
        success: false,
        pagesExported: 0,
        error: `Could not read the Google Sheet, so nothing was sent (${sheet.error || 'unknown error'}).`,
      };
    }

    const sheetUrls = new Set(Object.keys(sheet.statuses).map(urlKey));
    if (sheetUrls.size === 0) {
      // Far more likely a read problem than a truly empty sheet. Don't risk
      // writing this browser's stale data over rows that do exist.
      return {
        success: false,
        pagesExported: 0,
        error: 'The Google Sheet returned no rows, so nothing was sent. Check the sheet and try again.',
      };
    }

    const localStatuses = getAllPageStatusesLocal();
    const pagesToAdd: {
      url: string; title: string; siteName: string; status: string; assignedTo: string; notes: string;
    }[] = [];
    const seen = new Set<string>();
    let skipped = 0;

    sites.forEach(site => {
      site.pages.forEach(page => {
        const key = urlKey(page.url);
        if (seen.has(key)) return; // same page listed under more than one site
        seen.add(key);

        const localStatus = localStatuses[page.url];
        // Skip untouched pages; sending thousands of empty rows times out.
        if (!localStatus || (localStatus.status === 'not-started' && !localStatus.assignedTo && !localStatus.notes)) {
          return;
        }
        if (sheetUrls.has(key)) {
          skipped++;
          return;
        }
        const sheetStatus = STATUS_MAP_TO_SHEET[localStatus.status];
        if (!sheetStatus) return;

        pagesToAdd.push({
          url: page.url,
          title: page.title || page.url,
          siteName: site.title || site.id,
          status: sheetStatus,
          assignedTo: localStatus.assignedTo || '',
          notes: localStatus.notes || '',
        });
      });
    });

    console.log(`Adding ${pagesToAdd.length} pages missing from the sheet (${skipped} already have rows)...`);

    // One insert-only request per batch; count only rows the sheet confirms it added.
    let added = 0;
    let failed = 0;
    let lastError = '';
    for (let i = 0; i < pagesToAdd.length; i += EXPORT_BATCH_SIZE) {
      const batch = pagesToAdd.slice(i, i + EXPORT_BATCH_SIZE);
      const result = await postToGoogleScriptWithResult({ action: 'syncPages', insertOnly: true, pages: batch });
      if (result.ok) {
        const inserted = Number(result.data?.inserted);
        added += Number.isFinite(inserted) ? inserted : batch.length;
        // Pages that gained a row since the sheet was read are skipped by the script.
        if (Number.isFinite(inserted)) skipped += batch.length - inserted;
      } else {
        failed += batch.length;
        lastError = result.error || lastError;
      }
    }

    if (failed > 0) {
      return {
        success: false,
        pagesExported: added,
        pagesSkipped: skipped,
        pagesFailed: failed,
        error: `Added ${added} of ${pagesToAdd.length} missing pages; ${failed} could not be confirmed (${lastError || 'unknown error'}). Try again later.`,
      };
    }

    if (typeof window !== 'undefined') {
      safeSetItem(STORAGE_KEYS.LAST_SYNC, new Date().toISOString());
    }

    return { success: true, pagesExported: added, pagesSkipped: skipped, pagesFailed: 0 };
  } catch (error) {
    console.error('Error adding missing pages to Google Sheets:', error);
    return { success: false, error: String(error) };
  }
}

export interface UpdateStatusOptions {
  /**
   * Only these fields are written to an existing row; the others keep what is
   * in the sheet, so a stale value in this browser can't undo a teammate's edit.
   * Omit to write all three (legacy behaviour).
   */
  fields?: PageField[];
  /** Used only if the page has no row yet and the script creates one. */
  siteName?: string;
  title?: string;
}

/**
 * Update a single page status in Google Sheets
 */
export async function updateStatusInSheet(
  pageUrl: string,
  status: PageStatusType,
  assignedTo: string,
  notes?: string,
  options: UpdateStatusOptions = {}
): Promise<boolean> {
  try {
    const payload: Record<string, unknown> = {
      action: 'updateStatus',
      pageUrl: pageUrl,
      status: STATUS_MAP_TO_SHEET[status],
      assignedTo: assignedTo,
      notes: notes || ''
    };
    if (options.fields && options.fields.length > 0) payload.fields = options.fields;
    if (options.siteName) payload.siteName = options.siteName;
    if (options.title) payload.title = options.title;

    const success = await postToGoogleScript(payload);

    if (success) {
      console.log('✅ Status synced to Google Sheets for:', pageUrl);
    }
    return success;
  } catch (error) {
    console.error('Error updating Google Sheets:', error);
    return false;
  }
}

/**
 * Add team member to Google Sheets
 */
export async function addTeamMemberToSheet(name: string): Promise<boolean> {
  try {
    return await postToGoogleScript({ action: 'addTeamMember', name });
  } catch (error) {
    console.error('Error adding team member to sheet:', error);
    return false;
  }
}

/**
 * ⭐ NEW: Update site priority in Google Sheets
 */
export async function updateSitePriorityInSheet(
  siteId: string,
  priority: 1 | 2 | 3 | 4 | null
): Promise<boolean> {
  try {
    return await postToGoogleScript({
      action: 'updateSitePriority',
      siteId: siteId,
      priority: priority
    });
  } catch (error) {
    console.error('Error updating site priority in Google Sheets:', error);
    return false;
  }
}

/**
 * Parse CSV text into 2D array
 */
function parseCSV(csvText: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let insideQuotes = false;
  
  for (let i = 0; i < csvText.length; i++) {
    const char = csvText[i];
    const nextChar = csvText[i + 1];
    
    if (char === '"') {
      if (insideQuotes && nextChar === '"') {
        currentCell += '"';
        i++;
      } else {
        insideQuotes = !insideQuotes;
      }
    } else if (char === ',' && !insideQuotes) {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if ((char === '\n' || char === '\r') && !insideQuotes) {
      if (currentCell || currentRow.length > 0) {
        currentRow.push(currentCell.trim());
        if (currentRow.some(cell => cell !== '')) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentCell = '';
      }
      if (char === '\r' && nextChar === '\n') {
        i++;
      }
    } else {
      currentCell += char;
    }
  }
  
  if (currentCell || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    if (currentRow.some(cell => cell !== '')) {
      rows.push(currentRow);
    }
  }
  
  return rows;
}

// ============================================
// LOCAL STORAGE FUNCTIONS
// ============================================

/**
 * Save page status to localStorage AND sync to Google Sheets
 */
export function savePageStatusLocal(pageUrl: string, status: {
  status: PageStatusType;
  assignedTo: string;
  notes: string;
}, options: UpdateStatusOptions = {}): void {
  if (typeof window === 'undefined') return;

  // Cache locally first. A failure here (e.g. quota exceeded) must not stop
  // the change from reaching the sheet.
  try {
    const existing = JSON.parse(localStorage.getItem(STORAGE_KEYS.PAGE_STATUSES) || '{}');
    existing[pageUrl] = {
      ...status,
      updatedDate: new Date().toISOString(),
    };
    localStorage.setItem(STORAGE_KEYS.PAGE_STATUSES, JSON.stringify(existing));
  } catch (error) {
    console.error('Could not cache page status locally; still sending to Google Sheets:', error);
  }

  // Sync to Google Sheets with logging
  console.log('📤 Syncing to Google Sheets:', pageUrl, options.fields || 'all fields');
  updateStatusInSheet(pageUrl, status.status, status.assignedTo, status.notes, options)
    .then(success => {
      if (success) {
        console.log('✅ Saved to Google Sheets:', pageUrl);
      } else {
        console.error('❌ Failed to save to Google Sheets:', pageUrl);
      }
    })
    .catch(err => {
      console.error('❌ Error saving to Google Sheets:', pageUrl, err);
    });
}

/**
 * Get all page statuses from localStorage
 */
export function getAllPageStatusesLocal(): Record<string, {
  status: PageStatusType;
  assignedTo: string;
  notes: string;
  updatedDate: string;
}> {
  if (typeof window === 'undefined') return {};
  return JSON.parse(localStorage.getItem(STORAGE_KEYS.PAGE_STATUSES) || '{}');
}

/**
 * ⭐ Merge sheet data into localStorage
 * Google Sheets is the single source of truth.
 * Sheet data ALWAYS overwrites localStorage to ensure all browsers see the same data.
 */
export function mergeSheetDataIntoLocal(
  sheetStatuses: Record<string, SheetPageStatus>
): Record<string, { status: PageStatusType; assignedTo: string; notes: string; updatedDate: string }> {
  if (typeof window === 'undefined') return {};

  // Load existing local data to preserve updatedDate timestamps
  let existing: Record<string, { status: PageStatusType; assignedTo: string; notes: string; updatedDate: string }> = {};
  try {
    existing = JSON.parse(localStorage.getItem(STORAGE_KEYS.PAGE_STATUSES) || '{}');
  } catch (error) {
    console.error('Could not read cached page statuses; starting fresh:', error);
  }

  // Google Sheets is source of truth for status/assignedTo/notes, and for the
  // date when the row has one (rows written since the timestamp columns were
  // added). For a completed page that date is when it was completed, which is
  // what Team Progress charts. Older rows have no timestamp: keep this
  // browser's date if nothing changed, stamp "now" if it changed since this
  // browser last looked, and leave it unknown ('') for a page this browser has
  // never seen, rather than counting the whole sheet as done today.
  const merged: Record<string, { status: PageStatusType; assignedTo: string; notes: string; updatedDate: string }> = {};
  const now = new Date().toISOString();

  Object.keys(sheetStatuses).forEach(url => {
    const sheet = sheetStatuses[url];
    const local = existing[url];

    const sheetDate = sheet.status === 'completed'
      ? (sheet.completedAt || sheet.updatedAt || '')
      : (sheet.updatedAt || '');
    let updatedDate: string;
    if (sheetDate) {
      updatedDate = sheetDate;
    } else if (!local) {
      updatedDate = '';
    } else if (local.status !== sheet.status || local.assignedTo !== sheet.assignedTo) {
      updatedDate = now;
    } else {
      updatedDate = local.updatedDate || '';
    }

    merged[url] = {
      status: sheet.status,
      assignedTo: sheet.assignedTo,
      notes: sheet.notes,
      updatedDate,
    };
  });

  // If this write fails (quota), localStorage keeps the previous copy. Callers
  // can use the returned map instead of re-reading localStorage.
  safeSetItem(STORAGE_KEYS.PAGE_STATUSES, JSON.stringify(merged));
  return merged;
}

/**
 * Save team members to localStorage (local only; adding a member syncs via addTeamMember)
 */
export function saveTeamMembersLocal(members: TeamMember[]): void {
  if (typeof window === 'undefined') return;
  safeSetItem(STORAGE_KEYS.TEAM_MEMBERS, JSON.stringify(members));
}

/**
 * Get team members from localStorage
 */
export function getTeamMembersLocal(): TeamMember[] {
  if (typeof window === 'undefined') return [];
  
  const stored = localStorage.getItem(STORAGE_KEYS.TEAM_MEMBERS);
  if (stored) {
    return JSON.parse(stored);
  }
  
  // Default team members
  return [
    { name: 'Noah', email: '', role: 'Team Member' },
    { name: 'Abhi', email: '', role: 'Team Member' },
    { name: 'Ayush', email: '', role: 'Team Member' },
  ];
}

/**
 * Add team member locally and to sheet
 */
export function addTeamMember(name: string): TeamMember[] {
  const members = getTeamMembersLocal();
  // Names are case-insensitive ("surya" and "Surya" are the same person)
  if (members.some(m => m.name.trim().toLowerCase() === name.trim().toLowerCase())) {
    return members;
  }
  const newMember: TeamMember = { name, email: '', role: 'Team Member' };
  members.push(newMember);
  saveTeamMembersLocal(members);
  
  // Sync to sheet
  addTeamMemberToSheet(name);
  
  return members;
}

/**
 * Remove team member from the sheet's Team list
 */
export async function removeTeamMemberFromSheet(name: string): Promise<boolean> {
  try {
    return await postToGoogleScript({ action: 'removeTeamMember', name });
  } catch (error) {
    console.error('Error removing team member from sheet:', error);
    return false;
  }
}

/**
 * Remove team member locally and from the sheet (case-insensitive). Pages
 * already assigned to them keep their assignee.
 */
export function removeTeamMember(name: string): TeamMember[] {
  const key = name.trim().toLowerCase();
  const members = getTeamMembersLocal().filter(m => m.name.trim().toLowerCase() !== key);
  saveTeamMembersLocal(members);

  // Sync to sheet so the name doesn't come back on the next load
  removeTeamMemberFromSheet(name).then(ok => {
    if (!ok) console.error('❌ Could not remove team member from Google Sheets:', name);
  });

  return members;
}

// ============================================
// ⭐ NEW: SITE PRIORITY FUNCTIONS
// ============================================

/**
 * Get all site priorities from localStorage
 */
export function getAllSitePrioritiesLocal(): Record<string, SitePriority> {
  if (typeof window === 'undefined') return {};
  const stored = localStorage.getItem(STORAGE_KEYS.SITE_PRIORITIES);
  if (!stored) return {};

  try {
    return JSON.parse(stored);
  } catch (e) {
    console.error('Error parsing site priorities:', e);
    return {};
  }
}

/**
 * Save site priority locally AND sync to Google Sheets
 */
export function saveSitePriorityLocal(
  siteId: string,
  priority: 1 | 2 | 3 | 4 | null
): void {
  if (typeof window === 'undefined') return;

  const existing = getAllSitePrioritiesLocal();
  existing[siteId] = {
    siteId,
    priority,
    updatedDate: new Date().toISOString(),
  };
  safeSetItem(STORAGE_KEYS.SITE_PRIORITIES, JSON.stringify(existing));

  // Also sync to Google Sheets (fire and forget)
  updateSitePriorityInSheet(siteId, priority);
}

/**
 * Get priority for a specific site
 */
export function getSitePriority(siteId: string): 1 | 2 | 3 | 4 | null {
  const priorities = getAllSitePrioritiesLocal();
  return priorities[siteId]?.priority || null;
}

/**
 * Merge sheet site priorities into localStorage
 */
export function mergeSitePrioritiesIntoLocal(
  sheetPriorities: Record<string, { priority: 1 | 2 | 3 | 4 | null }>
): void {
  if (typeof window === 'undefined') return;

  const existing = getAllSitePrioritiesLocal();

  Object.keys(sheetPriorities).forEach(siteId => {
    existing[siteId] = {
      siteId,
      priority: sheetPriorities[siteId].priority,
      updatedDate: new Date().toISOString(),
    };
  });

  safeSetItem(STORAGE_KEYS.SITE_PRIORITIES, JSON.stringify(existing));
}

/**
 * Sort sites by priority (1,2,3,4 first, then null at end)
 */
export function sortSitesByPriority(sites: SiteData[]): SiteData[] {
  const priorities = getAllSitePrioritiesLocal();

  return [...sites].sort((a, b) => {
    const priorityA = priorities[a.id]?.priority ?? 999;
    const priorityB = priorities[b.id]?.priority ?? 999;

    return priorityA - priorityB;
  });
}

// ============================================
// SCAN RESULTS FUNCTIONS
// ============================================

export function saveScanResultLocal(result: ScanResultData): void {
  if (typeof window === 'undefined') return;
  
  const existing = JSON.parse(localStorage.getItem(STORAGE_KEYS.SCAN_RESULTS) || '[]');
  existing.unshift(result);
  
  const trimmed = existing.slice(0, 100);
  safeSetItem(STORAGE_KEYS.SCAN_RESULTS, JSON.stringify(trimmed));
}

export function getScanResultsLocal(): ScanResultData[] {
  if (typeof window === 'undefined') return [];
  return JSON.parse(localStorage.getItem(STORAGE_KEYS.SCAN_RESULTS) || '[]');
}

export function getLatestScanForPageLocal(pageUrl: string): ScanResultData | null {
  const results = getScanResultsLocal();
  const pageResults = results
    .filter(r => r.pageUrl === pageUrl)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  return pageResults[0] || null;
}

// ============================================
// LAST SYNC INFO
// ============================================

export function getLastSyncTime(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(STORAGE_KEYS.LAST_SYNC);
}

export function setLastSyncTime(): void {
  if (typeof window === 'undefined') return;
  safeSetItem(STORAGE_KEYS.LAST_SYNC, new Date().toISOString());
}