// ============================================
// GOOGLE APPS SCRIPT - UF Accessibility Dashboard
// v10 (2026-12-07): safer syncing
//  - LockService around every write (no more duplicate rows from simultaneous saves)
//  - Field-level updates: send `fields: ['status']` etc. and only those columns change
//    (requests without `fields` behave exactly like before: assignedTo/status/notes all written)
//  - Updates ALL rows that share a URL, so duplicates can't disagree
//  - URL matching ignores trailing slash and case
//  - New columns F "Updated At" and G "Completed At", returned by getAllData
//  - removeTeamMember action; team names are de-duplicated case-insensitively
//  - Optional shared secret (Script Property SHARED_SECRET). Not set = open, same as before.
//  - `fields: []` on updateStatus = dry run (finds rows, writes nothing) for testing
// Previous version (v8) is kept as deployment version 8 for rollback.
// ============================================

const STATUS_SHEET_NAME = 'Status';
const TEAM_SHEET_NAME = 'Team';
const SITES_SHEET_NAME = 'Sites';

// Status sheet columns (1-based)
const COL_SITE = 1, COL_PAGE = 2, COL_ASSIGNED = 3, COL_STATUS = 4, COL_NOTES = 5, COL_UPDATED_AT = 6, COL_COMPLETED_AT = 7;
const STATUS_COLUMNS = 7;
const UPDATABLE_FIELDS = ['assignedTo', 'status', 'notes'];

// ============================================
// AUTH (optional) + LOCKING
// ============================================

function isAuthorized_(provided) {
  const secret = PropertiesService.getScriptProperties().getProperty('SHARED_SECRET');
  return !secret || provided === secret;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) {
    return createJsonResponse({ success: false, error: 'Sheet is busy, please retry' });
  }
  try {
    return fn();
  } finally {
    SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

// ============================================
// HANDLE GET REQUESTS (Read data)
// ============================================

function doGet(e) {
  try {
    if (!isAuthorized_(e.parameter.secret)) {
      return createJsonResponse({ success: false, error: 'Unauthorized' });
    }
    const action = e.parameter.action || 'getAllData';

    if (action === 'getAllData') {
      return getAllData();
    }

    return createJsonResponse({ success: false, error: 'Unknown action: ' + action });
  } catch (error) {
    return createJsonResponse({ success: false, error: error.toString() });
  }
}

// ============================================
// HANDLE POST REQUESTS (Write data)
// ============================================

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (!isAuthorized_(data.secret)) {
      return createJsonResponse({ success: false, error: 'Unauthorized' });
    }
    const action = data.action;

    switch (action) {
      case 'syncPages':
        return withLock_(function () { return syncAllPages(data.pages, data.insertOnly === true); });
      case 'updateStatus':
        return withLock_(function () { return updateSinglePage(data); });
      case 'addTeamMember':
        return withLock_(function () { return addTeamMember(data.name); });
      case 'removeTeamMember':
        return withLock_(function () { return removeTeamMember(data.name); });
      case 'updateSitePriority':
        return withLock_(function () { return updateSitePriority(data); });
      default:
        return createJsonResponse({ success: false, error: 'Unknown action: ' + action });
    }
  } catch (error) {
    return createJsonResponse({ success: false, error: error.toString() });
  }
}

// ============================================
// URL HELPERS
// ============================================

function normalizeUrl_(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

function extractHyperlinkUrl_(formula) {
  if (!formula) return '';
  const m = String(formula).match(/=HYPERLINK\s*\(\s*"([^"]+)"/i);
  return m ? m[1] : '';
}

function toIso_(value) {
  if (!value) return '';
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
    return value.toISOString();
  }
  return String(value);
}

// Ensure the timestamp headers exist (only writes when missing)
function ensureTimestampHeaders_(sheet) {
  const header = sheet.getRange(1, COL_UPDATED_AT, 1, 2).getValues()[0];
  if (header[0] !== 'Updated At' || header[1] !== 'Completed At') {
    sheet.getRange(1, COL_UPDATED_AT, 1, 2).setValues([['Updated At', 'Completed At']])
      .setFontWeight('bold').setBackground('#4285f4').setFontColor('white').setHorizontalAlignment('center');
  }
}

// ============================================
// GET ALL DATA - reads hyperlinks + priorities + timestamps
// ============================================

function getAllData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let statusSheet = ss.getSheetByName(STATUS_SHEET_NAME);

  if (!statusSheet) {
    return createJsonResponse({
      success: true,
      pages: [],
      teamMembers: [],
      sitePriorities: {},
      lastUpdated: new Date().toISOString()
    });
  }

  const pages = [];
  const lastRow = statusSheet.getLastRow();

  if (lastRow > 1) {
    const values = statusSheet.getRange(2, 1, lastRow - 1, STATUS_COLUMNS).getValues();
    const pageRange = statusSheet.getRange(2, COL_PAGE, lastRow - 1, 1);
    const formulas = pageRange.getFormulas();
    const richTextValues = pageRange.getRichTextValues();

    for (let i = 0; i < values.length; i++) {
      const row = values[i];
      const siteName = row[COL_SITE - 1] || '';
      const pageTitle = row[COL_PAGE - 1] || '';
      const assignedTo = row[COL_ASSIGNED - 1] || '';
      const status = row[COL_STATUS - 1] || 'Not Started';
      const notes = row[COL_NOTES - 1] || '';

      let pageUrl = extractHyperlinkUrl_(formulas[i][0]);

      if (!pageUrl && richTextValues[i][0]) {
        const runs = richTextValues[i][0].getRuns();
        for (let j = 0; j < runs.length; j++) {
          const url = runs[j].getLinkUrl();
          if (url) { pageUrl = url; break; }
        }
      }

      if (!pageUrl && pageTitle && String(pageTitle).startsWith('http')) {
        pageUrl = pageTitle;
      }

      if (pageUrl || pageTitle) {
        pages.push({
          siteName: siteName,
          title: pageTitle,
          url: pageUrl || pageTitle,
          assignedTo: assignedTo,
          status: status,
          notes: notes,
          updatedAt: toIso_(row[COL_UPDATED_AT - 1]),
          completedAt: toIso_(row[COL_COMPLETED_AT - 1])
        });
      }
    }
  }

  return createJsonResponse({
    success: true,
    pages: pages,
    teamMembers: getTeamMembers(ss),
    sitePriorities: getSitePriorities(ss),
    lastUpdated: new Date().toISOString()
  });
}

// ============================================
// SYNC ALL PAGES (bulk)
// - Matches existing rows by URL only (v8 also matched by TITLE, which could overwrite a
//   different site's "Events"/"Contact Us" row).
// - insertOnly: true → only add pages that have no row; never touch existing rows.
// - Inserts are written in one batch.
// ============================================

function syncAllPages(pages, insertOnly) {
  if (!pages || !Array.isArray(pages)) {
    return createJsonResponse({ success: false, error: 'No pages provided' });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(STATUS_SHEET_NAME);
  if (!sheet) sheet = createStatusSheet(ss);

  const existingRows = {}; // normalized url -> [rows]
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    const pageRange = sheet.getRange(2, COL_PAGE, lastRow - 1, 1);
    const formulas = pageRange.getFormulas();
    const titles = pageRange.getValues();
    for (let i = 0; i < formulas.length; i++) {
      const url = extractHyperlinkUrl_(formulas[i][0]) || (String(titles[i][0]).startsWith('http') ? titles[i][0] : '');
      if (!url) continue;
      const key = normalizeUrl_(url);
      (existingRows[key] = existingRows[key] || []).push(i + 2);
    }
  }

  const updates = [];
  const inserts = [];
  const seenNew = {};
  pages.forEach(function (page) {
    const url = page.url || '';
    if (!url) return;
    const key = normalizeUrl_(url);
    const rows = existingRows[key];
    if (rows) {
      if (!insertOnly) {
        rows.forEach(function (row) {
          updates.push({ row: row, assignedTo: page.assignedTo || '', status: page.status || 'Not Started', notes: page.notes || '' });
        });
      }
    } else if (!seenNew[key]) {
      seenNew[key] = true;
      inserts.push({ siteName: page.siteName || '', title: page.title || url, url: url, assignedTo: page.assignedTo || '', status: page.status || 'Not Started', notes: page.notes || '' });
    }
  });

  const now = new Date();
  if (updates.length) ensureTimestampHeaders_(sheet);
  updates.forEach(function (u) {
    sheet.getRange(u.row, COL_ASSIGNED, 1, 3).setValues([[u.assignedTo, u.status, u.notes]]);
    sheet.getRange(u.row, COL_UPDATED_AT).setValue(now);
  });

  if (inserts.length) {
    ensureTimestampHeaders_(sheet);
    const start = sheet.getLastRow() + 1;
    const rowsA = inserts.map(function (ins) { return [ins.siteName]; });
    const rowsB = inserts.map(function (ins) {
      return [ins.url.startsWith('http')
        ? '=HYPERLINK("' + ins.url.replace(/"/g, '%22') + '", "' + String(ins.title).replace(/"/g, '""') + '")'
        : ins.title];
    });
    const rowsCG = inserts.map(function (ins) {
      return [ins.assignedTo, ins.status, ins.notes, now, ins.status === 'Completed' ? now : ''];
    });
    sheet.getRange(start, COL_SITE, inserts.length, 1).setValues(rowsA);
    sheet.getRange(start, COL_PAGE, inserts.length, 1).setFormulas(rowsB);
    sheet.getRange(start, COL_ASSIGNED, inserts.length, 5).setValues(rowsCG);
  }

  applyConditionalFormatting(sheet);

  return createJsonResponse({ success: true, updated: updates.length, inserted: inserts.length, total: pages.length, insertOnly: !!insertOnly });
}

// ============================================
// UPDATE SINGLE PAGE STATUS
// - Updates every row with this URL (duplicates stay consistent)
// - `fields` (optional): which of assignedTo/status/notes to write. Missing = all three (old behavior).
// - Creates a new row if the page isn't in the sheet (old behavior)
// ============================================

function updateSinglePage(data) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(STATUS_SHEET_NAME);
  if (!sheet) sheet = createStatusSheet(ss);

  const pageUrl = data.pageUrl || '';
  const target = normalizeUrl_(pageUrl);
  const fields = Array.isArray(data.fields)
    ? data.fields.filter(function (f) { return UPDATABLE_FIELDS.indexOf(f) !== -1; })
    : UPDATABLE_FIELDS.slice();
  const isDryRun = Array.isArray(data.fields) && fields.length === 0;

  const newValues = {
    assignedTo: data.assignedTo || '',
    status: data.status || 'Not Started',
    notes: data.notes || ''
  };

  // Find ALL rows for this URL
  const lastRow = sheet.getLastRow();
  const foundRows = [];
  let current = null; // values of the first matching row (cols 1-7)
  if (lastRow > 1 && target) {
    const pageRange = sheet.getRange(2, COL_PAGE, lastRow - 1, 1);
    const formulas = pageRange.getFormulas();
    const titles = pageRange.getValues();
    for (let i = 0; i < formulas.length; i++) {
      const url = extractHyperlinkUrl_(formulas[i][0]);
      if ((url && normalizeUrl_(url) === target) || normalizeUrl_(titles[i][0]) === target) {
        foundRows.push(i + 2);
      }
    }
    if (foundRows.length) {
      current = sheet.getRange(foundRows[0], 1, 1, STATUS_COLUMNS).getValues()[0];
    }
  }

  if (isDryRun) {
    return createJsonResponse({ success: true, dryRun: true, pageUrl: pageUrl, rows: foundRows });
  }

  const now = new Date();

  if (foundRows.length) {
    ensureTimestampHeaders_(sheet);
    const previousStatus = current ? String(current[COL_STATUS - 1] || 'Not Started') : 'Not Started';
    const statusChanging = fields.indexOf('status') !== -1 && newValues.status !== previousStatus;

    foundRows.forEach(function (row) {
      const rowValues = sheet.getRange(row, COL_ASSIGNED, 1, 3).getValues()[0]; // assignedTo, status, notes
      if (fields.indexOf('assignedTo') !== -1) rowValues[0] = newValues.assignedTo;
      if (fields.indexOf('status') !== -1) rowValues[1] = newValues.status;
      if (fields.indexOf('notes') !== -1) rowValues[2] = newValues.notes;

      const range = sheet.getRange(row, COL_ASSIGNED, 1, 3);
      range.clearDataValidations();
      range.setValues([rowValues]);
      sheet.getRange(row, COL_UPDATED_AT).setValue(now);
      if (statusChanging) {
        sheet.getRange(row, COL_COMPLETED_AT).setValue(newValues.status === 'Completed' ? now : '');
      }
    });

    return createJsonResponse({
      success: true, pageUrl: pageUrl, status: newValues.status, row: foundRows[0],
      rows: foundRows, fields: fields, updatedAt: now.toISOString()
    });
  }

  // CREATE NEW ROW for this page
  ensureTimestampHeaders_(sheet);
  const newRow = sheet.getLastRow() + 1;
  sheet.getRange(newRow, COL_SITE).setValue(data.siteName || '');
  if (pageUrl && pageUrl.startsWith('http')) {
    const title = data.title || pageUrl.replace(/https?:\/\/[^\/]+/, '').replace(/\/$/, '') || '/';
    sheet.getRange(newRow, COL_PAGE).setFormula('=HYPERLINK("' + pageUrl + '", "' + String(title).replace(/"/g, '""') + '")');
  } else {
    sheet.getRange(newRow, COL_PAGE).setValue(pageUrl);
  }
  sheet.getRange(newRow, COL_ASSIGNED, 1, 3).setValues([[newValues.assignedTo, newValues.status, newValues.notes]]);
  sheet.getRange(newRow, COL_UPDATED_AT, 1, 2).setValues([[now, newValues.status === 'Completed' ? now : '']]);

  return createJsonResponse({
    success: true, pageUrl: pageUrl, status: newValues.status, row: newRow, rows: [newRow],
    created: true, updatedAt: now.toISOString()
  });
}

// ============================================
// TEAM MEMBERS (case-insensitive)
// ============================================

function getTeamMembers(ss) {
  const teamSheet = ss.getSheetByName(TEAM_SHEET_NAME);
  if (!teamSheet) return ['Noah', 'Abhi', 'Ayush'];

  const lastRow = teamSheet.getLastRow();
  if (lastRow <= 1) return ['Noah', 'Abhi', 'Ayush'];

  const seen = {};
  const result = [];
  teamSheet.getRange(2, 1, lastRow - 1, 1).getValues().forEach(function (row) {
    const name = String(row[0] || '').trim();
    if (name && !seen[name.toLowerCase()]) {
      seen[name.toLowerCase()] = true;
      result.push(name);
    }
  });
  return result;
}

function addTeamMember(name) {
  name = String(name || '').trim();
  if (!name) return createJsonResponse({ success: false, error: 'No name provided' });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let teamSheet = ss.getSheetByName(TEAM_SHEET_NAME);
  if (!teamSheet) {
    teamSheet = ss.insertSheet(TEAM_SHEET_NAME);
    teamSheet.getRange(1, 1, 1, 2).setValues([['Name', 'Role']]);
    teamSheet.getRange(1, 1, 1, 2).setFontWeight('bold').setBackground('#4285f4').setFontColor('white');
  }

  const lastRow = teamSheet.getLastRow();
  if (lastRow > 1) {
    const exists = teamSheet.getRange(2, 1, lastRow - 1, 1).getValues()
      .some(function (row) { return String(row[0] || '').trim().toLowerCase() === name.toLowerCase(); });
    if (exists) return createJsonResponse({ success: true, name: name, existed: true });
  }

  teamSheet.getRange(lastRow + 1, 1, 1, 2).setValues([[name, 'Team Member']]);
  return createJsonResponse({ success: true, name: name });
}

function removeTeamMember(name) {
  name = String(name || '').trim();
  if (!name) return createJsonResponse({ success: false, error: 'No name provided' });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const teamSheet = ss.getSheetByName(TEAM_SHEET_NAME);
  if (!teamSheet) return createJsonResponse({ success: true, name: name, removed: 0 });

  const lastRow = teamSheet.getLastRow();
  if (lastRow <= 1) return createJsonResponse({ success: true, name: name, removed: 0 });

  const values = teamSheet.getRange(2, 1, lastRow - 1, 1).getValues();
  let removed = 0;
  // Delete bottom-up so row numbers don't shift
  for (let i = values.length - 1; i >= 0; i--) {
    if (String(values[i][0] || '').trim().toLowerCase() === name.toLowerCase()) {
      teamSheet.deleteRow(i + 2);
      removed++;
    }
  }
  return createJsonResponse({ success: true, name: name, removed: removed });
}

// ============================================
// SITE PRIORITIES
// ============================================

function getSitePriorities(ss) {
  const sitesSheet = ss.getSheetByName(SITES_SHEET_NAME);
  if (!sitesSheet) return {};

  const priorities = {};
  const lastRow = sitesSheet.getLastRow();
  if (lastRow > 1) {
    const values = sitesSheet.getRange(2, 1, lastRow - 1, 3).getValues();
    for (let i = 0; i < values.length; i++) {
      const siteId = values[i][0] || '';
      const priority = values[i][2];
      if (siteId) {
        priorities[siteId] = { priority: priority ? parseInt(priority) : null };
      }
    }
  }
  return priorities;
}

function updateSitePriority(data) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sitesSheet = ss.getSheetByName(SITES_SHEET_NAME);
  if (!sitesSheet) sitesSheet = createSitesSheet(ss);

  const siteId = data.siteId;
  const priority = data.priority;
  if (!siteId) return createJsonResponse({ success: false, error: 'No siteId provided' });

  const lastRow = sitesSheet.getLastRow();
  let foundRow = -1;
  if (lastRow > 1) {
    const values = sitesSheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < values.length; i++) {
      if (values[i][0] === siteId) { foundRow = i + 2; break; }
    }
  }

  if (foundRow > 0) {
    sitesSheet.getRange(foundRow, 3).setValue(priority || '');
    sitesSheet.getRange(foundRow, 4).setValue(new Date());
    return createJsonResponse({ success: true, siteId: siteId, priority: priority, row: foundRow });
  }

  const newRow = lastRow + 1;
  sitesSheet.getRange(newRow, 1, 1, 4).setValues([[siteId, '', priority || '', new Date()]]);
  return createJsonResponse({ success: true, siteId: siteId, priority: priority, row: newRow, created: true });
}

// ============================================
// HELPER FUNCTIONS
// ============================================

function createStatusSheet(ss) {
  const sheet = ss.insertSheet(STATUS_SHEET_NAME);
  sheet.getRange(1, 1, 1, STATUS_COLUMNS).setValues([['Site Name', 'Page', 'Assigned To', 'Status', 'Notes', 'Updated At', 'Completed At']]);
  sheet.getRange(1, 1, 1, STATUS_COLUMNS)
    .setFontWeight('bold').setBackground('#4285f4').setFontColor('white').setHorizontalAlignment('center');
  sheet.setColumnWidth(1, 250);
  sheet.setColumnWidth(2, 300);
  sheet.setColumnWidth(3, 120);
  sheet.setColumnWidth(4, 120);
  sheet.setColumnWidth(5, 250);
  sheet.setColumnWidth(6, 160);
  sheet.setColumnWidth(7, 160);
  sheet.setFrozenRows(1);
  return sheet;
}

function createSitesSheet(ss) {
  const sheet = ss.insertSheet(SITES_SHEET_NAME);
  sheet.getRange(1, 1, 1, 4).setValues([['Site ID/Name', 'Site URL', 'Priority', 'Last Updated']]);
  sheet.getRange(1, 1, 1, 4)
    .setFontWeight('bold').setBackground('#34a853').setFontColor('white').setHorizontalAlignment('center');
  sheet.setColumnWidth(1, 250);
  sheet.setColumnWidth(2, 300);
  sheet.setColumnWidth(3, 100);
  sheet.setColumnWidth(4, 150);
  sheet.setFrozenRows(1);
  return sheet;
}

// ============================================
// CONDITIONAL FORMATTING
// ============================================

function applyConditionalFormatting(sheet) {
  const lastRow = Math.max(sheet.getLastRow(), 2);
  const statusRange = sheet.getRange(2, COL_STATUS, lastRow - 1, 1);

  const rules = sheet.getConditionalFormatRules();
  const newRules = rules.filter(function (rule) {
    return !rule.getRanges().some(function (r) { return r.getColumn() === COL_STATUS; });
  });

  const make = function (text, bg, fg) {
    return SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(text).setBackground(bg).setFontColor(fg).setRanges([statusRange]).build();
  };
  newRules.push(
    make('Completed', '#d4edda', '#155724'),
    make('Working on it', '#cce5ff', '#004085'),
    make('Facing Issues', '#fff3cd', '#856404'),
    make('Not Started', '#f8f9fa', '#6c757d'),
    make('Archive It', '#e8eaf6', '#3949ab'),
    make('Archived', '#ffebee', '#c62828')
  );
  sheet.setConditionalFormatRules(newRules);
}

function createJsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

// ============================================
// TEST FUNCTIONS (run from the editor)
// ============================================

function testGetAllData() {
  Logger.log(getAllData().getContent().substring(0, 2000));
}

function testSitePriorities() {
  Logger.log(JSON.stringify(getSitePriorities(SpreadsheetApp.getActiveSpreadsheet()), null, 2));
}

// ============================================
// CLEANUP: Remove duplicate rows (keeps the one with real status)
// Run this ONCE from the Apps Script editor (Run > cleanupDuplicates)
// Matching now ignores trailing slash / case. Make a copy of the sheet first.
// ============================================

function cleanupDuplicates() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(STATUS_SHEET_NAME);
  if (!sheet) return;

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return;

    const formulas = sheet.getRange(2, COL_PAGE, lastRow - 1, 1).getFormulas();
    const values = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
    const urlMap = {};
    const rowsToDelete = [];

    for (let i = 0; i < values.length; i++) {
      let url = extractHyperlinkUrl_(formulas[i][0]) || values[i][1] || '';
      url = normalizeUrl_(url);
      if (!url) continue;

      const status = values[i][3] || 'Not Started';
      const row = i + 2;

      if (urlMap[url]) {
        if (status === 'Not Started' && urlMap[url].status !== 'Not Started') {
          rowsToDelete.push(row);
        } else if (status !== 'Not Started' && urlMap[url].status === 'Not Started') {
          rowsToDelete.push(urlMap[url].row);
          urlMap[url] = { row: row, status: status };
        } else {
          rowsToDelete.push(row);
        }
      } else {
        urlMap[url] = { row: row, status: status };
      }
    }

    rowsToDelete.sort(function (a, b) { return b - a; });
    Logger.log('Deleting ' + rowsToDelete.length + ' duplicate rows...');
    for (let j = 0; j < rowsToDelete.length; j++) sheet.deleteRow(rowsToDelete[j]);
    Logger.log('Done! Removed ' + rowsToDelete.length + ' duplicates.');
  } finally {
    lock.releaseLock();
  }
}
