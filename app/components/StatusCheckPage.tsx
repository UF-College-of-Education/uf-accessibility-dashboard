// app/components/StatusCheckPage.tsx
'use client';

import { useState, useEffect, useMemo, useCallback } from 'react';
import { Shield, Activity, Search, ExternalLink } from 'lucide-react';
import { TooltipProvider } from '@/components/ui/tooltip';
import StatCards from '@/components/dashboard/stat-cards';
import TeamMembers from '@/components/dashboard/team-members';
import SyncHeader from '@/components/dashboard/sync-header';
import SiteCard from '@/components/dashboard/site-card';
import NotesDialog from '@/components/dashboard/notes-dialog';
import ReportDialog from '@/components/dashboard/report-dialog';
import StatusLegend from '@/components/dashboard/status-legend';
import TeamProgress from '@/components/dashboard/team-progress';
import DataFreshness from '@/components/dashboard/data-freshness';
import { loadLighthouseScores, type LighthousePageData } from '@/components/dashboard/lighthouse-issues';
import InteractiveBackground from '@/components/interactive-background';
import {
  PageStatusType,
  STATUS_OPTIONS,
  ScanResultData,
  SiteData,
  TeamMember,
  getTeamMembersLocal,
  saveTeamMembersLocal,
  getAllPageStatusesLocal,
  savePageStatusLocal,
  getLatestScanForPageLocal,
  exportAllPagesToSheet,
  isGoogleSheetsConfigured,
  getLastSyncTime,
  setLastSyncTime,
  addTeamMember as addTeamMemberService,
  removeTeamMember as removeTeamMemberService,
  fetchAllDataFromSheet,
  mergeSheetDataIntoLocal,
  getAllSitePrioritiesLocal,
  saveSitePriorityLocal,
  getSitePriority,
  sortSitesByPriority,
  mergeSitePrioritiesIntoLocal,
} from './GoogleSheetsService';
import {
  syncAllSiteimproveData,
  getSiteimproveDataLocal,
  loadSiteimproveSnapshot,
  pickFresherSiteimproveData,
  describeSiteimproveData,
  type SiteimproveData,
} from './SiteimproveService';

// A static Siteimprove snapshot younger than this is shown without a live sync on load.
const SITEIMPROVE_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface Props {
  sites: SiteData[];
}

interface LocalStatus {
  status: PageStatusType;
  assignedTo: string;
  notes: string;
  updatedDate: string;
}

export default function StatusCheckPage({ sites }: Props) {
  // ============================================
  // STATE — ALL YOUR ORIGINAL STATE PRESERVED
  // ============================================
  const [pageStatuses, setPageStatuses] = useState<Record<string, LocalStatus>>({});
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [sitePriorities, setSitePriorities] = useState<Record<string, 1 | 2 | 3 | 4 | null>>({});
  const [loading, setLoading] = useState(true);
  const [lastSyncTime, setLastSyncTimeState] = useState<string>('');
  const [exporting, setExporting] = useState(false);
  const [exportSuccess, setExportSuccess] = useState(false);
  const [cloudStatus, setCloudStatus] = useState<'loading' | 'connected' | 'offline'>('loading');
  const [searchQuery, setSearchQuery] = useState('');
  const [visibleSiteCount, setVisibleSiteCount] = useState(15);
  const SITES_PER_BATCH = 15;
  const [themeFilter, setThemeFilter] = useState<'all' | 'divi'>('all');

  // Siteimprove state
  const [siteimproveStatus, setSiteimproveStatus] = useState<'idle' | 'syncing' | 'done' | 'error'>('idle');
  const [siteimproveMessage, setSiteimproveMessage] = useState('');
  const [siteimproveData, setSiteimproveData] = useState<SiteimproveData | null>(null);

  // Lighthouse scores (site-level averages + per-page scores)
  const [lighthouseScores, setLighthouseScores] = useState<Record<string, { score: number | null }>>({});
  const [lighthousePageScores, setLighthousePageScores] = useState<Record<string, LighthousePageData>>({});

  // Theme data (Divi / Enfold)
  const [themeData, setThemeData] = useState<Record<string, string | null>>({});

  // Dialog state (V0 style)
  const [notesDialog, setNotesDialog] = useState({
    isOpen: false,
    pageUrl: '',
    pageTitle: '',
    notes: '',
  });
  const [reportDialog, setReportDialog] = useState<{
    isOpen: boolean;
    pageTitle: string;
    scanData: ScanResultData | null;
  }>({
    isOpen: false,
    pageTitle: '',
    scanData: null,
  });

  // ============================================
  // LOAD DATA — YOUR ORIGINAL CLOUD SYNC LOGIC
  // ============================================
  useEffect(() => {
    loadDataFromCloud();
    // Siteimprove: show this browser's cached live sync right away, then the static
    // snapshot if it is newer. Only auto-sync live (every site, through the API) when
    // the snapshot is missing or more than a day old; the button always syncs live.
    const cached = getSiteimproveDataLocal();
    if (cached) {
      setSiteimproveData(cached);
    }
    loadSiteimproveSnapshot().then(snapshot => {
      if (snapshot) {
        setSiteimproveData(current => pickFresherSiteimproveData(current ?? cached, snapshot));
      }
      const snapshotAgeMs = snapshot ? Date.now() - Date.parse(snapshot.generatedAt) : Infinity;
      if (snapshotAgeMs > SITEIMPROVE_SNAPSHOT_MAX_AGE_MS) {
        handleSiteimproveSync(false); // uses this browser's cache if less than 1 hour old
      }
    });
    // Load Lighthouse scores (shared with DataFreshness so the 1 MB+ file is downloaded once)
    loadLighthouseScores()
      .then((data: any) => {
        // Support new format { sites: { [id]: { avgScore } }, pages: { [url]: { score } } }
        if (data.sites) {
          const mapped: Record<string, { score: number | null }> = {};
          for (const [id, info] of Object.entries(data.sites) as [string, any][]) {
            mapped[id] = { score: info.avgScore ?? null };
          }
          setLighthouseScores(mapped);
        } else {
          setLighthouseScores(data);
        }
        // Extract per-page scores (issues/prevScore/error only exist on entries from newer scans)
        if (data.pages) {
          const pageScores: Record<string, LighthousePageData> = {};
          for (const [url, info] of Object.entries(data.pages) as [string, Partial<LighthousePageData>][]) {
            // Scans from before `issues` was recorded wrote score 0 when Lighthouse couldn't score
            // the page; treat those as unscored rather than as a real 0 (and a false "Re-check").
            const legacyUnscored = info.score === 0 && !info.issues;
            pageScores[url] = {
              score: legacyUnscored ? null : info.score ?? null,
              status: info.status,
              issues: info.issues && typeof info.issues === 'object' ? info.issues : undefined,
              prevScore: typeof info.prevScore === 'number' ? info.prevScore : undefined,
              error: info.error === true || legacyUnscored ? true : undefined,
              lastRun: info.lastRun,
            };
          }
          setLighthousePageScores(pageScores);
        }
      })
      .catch(() => {});
    // Load theme data (Divi / Enfold)
    fetch('/theme-data.json?t=' + Date.now())
      .then(r => r.ok ? r.json() : {})
      .then((data: any) => {
        if (data.themes) {
          const mapped: Record<string, string | null> = {};
          for (const [id, info] of Object.entries(data.themes) as [string, any][]) {
            mapped[id] = info.theme ?? null;
          }
          setThemeData(mapped);
        }
      })
      .catch(() => {});
    // 404 pages are loaded inside loadDataFromCloud() to avoid race conditions
  }, []);

  async function apply404Statuses(statuses: Record<string, LocalStatus>): Promise<Record<string, LocalStatus>> {
    try {
      const res = await fetch('/404-pages.json?t=' + Date.now());
      if (!res.ok) return statuses;
      const data = await res.json();
      const fourOhFourUrls: string[] = data.urls || [];
      if (fourOhFourUrls.length === 0) return statuses;

      const updated = { ...statuses };
      for (const url of fourOhFourUrls) {
        // Never override a status the team set (e.g. Completed). Otherwise editing the
        // assignee/notes on that page would write "404 - Not Found" back to the sheet.
        const current = updated[url]?.status;
        if (current && current !== 'not-started') continue;
        updated[url] = {
          status: '404',
          assignedTo: updated[url]?.assignedTo || '',
          notes: updated[url]?.notes || '',
          updatedDate: new Date().toISOString(),
        };
      }
      return updated;
    } catch {
      return statuses;
    }
  }

  async function loadDataFromCloud() {
    setLoading(true);
    setCloudStatus('loading');

    try {
      const sheetData = await fetchAllDataFromSheet();
      // Statuses merged from the sheet. Used directly (not re-read from localStorage) so a
      // localStorage quota failure can't leave the page showing stale statuses.
      let sheetStatuses: Record<string, LocalStatus> | null = null;

      if (sheetData.success && Object.keys(sheetData.statuses).length > 0) {
        console.log('✅ Cloud data loaded');
        sheetStatuses = mergeSheetDataIntoLocal(sheetData.statuses);

        if (sheetData.sitePriorities) {
          mergeSitePrioritiesIntoLocal(sheetData.sitePriorities);
        }

        if (sheetData.teamMembers && sheetData.teamMembers.length > 0) {
          // The sheet's Team list is the source of truth, so a member removed in one
          // browser disappears everywhere. Dedupe case-insensitively ("surya" and
          // "Surya" show up once; first spelling wins).
          const byKey = new Map<string, string>();
          for (const raw of sheetData.teamMembers) {
            const name = (raw || '').trim();
            if (name && !byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
          }
          const mergedMembers = Array.from(byKey.values()).map(name => ({
            name,
            email: '',
            role: 'Team Member'
          }));
          saveTeamMembersLocal(mergedMembers);
        }

        setCloudStatus('connected');
        setLastSyncTime();
      } else {
        console.log('ℹ️ No cloud data, using local');
        setCloudStatus('offline');
      }

      const statuses = sheetStatuses ?? getAllPageStatusesLocal();
      const members = getTeamMembersLocal();
      const lastSync = getLastSyncTime();

      const priorities = getAllSitePrioritiesLocal();
      const prioritiesMap: Record<string, 1 | 2 | 3 | 4 | null> = {};
      Object.values(priorities).forEach(p => {
        prioritiesMap[p.siteId] = p.priority;
      });

      // Load 404 pages and merge into statuses before setting state
      const mergedStatuses = await apply404Statuses(statuses);
      setPageStatuses(mergedStatuses);
      setTeamMembers(members);
      setLastSyncTimeState(lastSync ? new Date(lastSync).toLocaleString() : 'Never');
      setSitePriorities(prioritiesMap);
    } catch (error) {
      console.error('Error loading data:', error);
      setCloudStatus('offline');

      const statuses = getAllPageStatusesLocal();
      const members = getTeamMembersLocal();
      const priorities = getAllSitePrioritiesLocal();
      const prioritiesMap: Record<string, 1 | 2 | 3 | 4 | null> = {};
      Object.values(priorities).forEach(p => {
        prioritiesMap[p.siteId] = p.priority;
      });

      const mergedStatuses = await apply404Statuses(statuses);
      setPageStatuses(mergedStatuses);
      setTeamMembers(members);
      setSitePriorities(prioritiesMap);
    } finally {
      setLoading(false);
    }
  }

  // ============================================
  // HANDLERS — YOUR ORIGINAL LOGIC PRESERVED
  // ============================================
  async function handleRefresh() {
    await loadDataFromCloud();
  }

  async function handleExport() {
    setExporting(true);
    setExportSuccess(false);

    try {
      const result = await exportAllPagesToSheet(sites);
      // Only pages with no row in the sheet are sent; existing rows are never written.
      const added = result.pagesExported ?? 0;
      const failed = result.pagesFailed ?? 0;
      const pagesLabel = (n: number) => `${n} missing page${n === 1 ? '' : 's'}`;
      if (result.success) {
        setExportSuccess(true);
        setLastSyncTimeState(new Date().toLocaleString());
        setCloudStatus('connected');
        setTimeout(() => setExportSuccess(false), 3000);
        alert(
          added > 0
            ? `✅ Added ${pagesLabel(added)} to the sheet (existing rows were not changed).`
            : '✅ Nothing was missing: every page with progress in this browser already has a row in the sheet. No rows were changed.'
        );
      } else if (added > 0 || failed > 0) {
        alert(
          `⚠️ Added ${added} of ${pagesLabel(added + failed)} to the sheet; ${failed} could not be confirmed. ` +
          'Existing rows were not changed. Try again later to add the rest.'
        );
      } else {
        alert(`❌ Could not add missing pages: ${result.error}`);
      }
    } catch (error) {
      alert(`❌ Could not add missing pages: ${error}`);
    } finally {
      setExporting(false);
    }
  }

  function updateStatus(pageUrl: string, newStatus: PageStatusType) {
    const currentStatus = pageStatuses[pageUrl] || {
      status: 'not-started',
      assignedTo: '',
      notes: '',
      updatedDate: ''
    };

    const updated: LocalStatus = {
      ...currentStatus,
      status: newStatus,
      assignedTo: newStatus === 'not-started' ? '' : currentStatus.assignedTo,
      updatedDate: new Date().toISOString(),
    };

    // Write only what changed, so this browser's (possibly stale) assignee/notes
    // can't overwrite a teammate's newer edit. Resetting to Not Started clears the assignee.
    savePageStatusLocal(pageUrl, {
      status: updated.status,
      assignedTo: updated.assignedTo,
      notes: updated.notes,
    }, { fields: newStatus === 'not-started' ? ['status', 'assignedTo'] : ['status'], ...pageInfo(pageUrl) });

    setPageStatuses(prev => ({ ...prev, [pageUrl]: updated }));
  }

  /** Site name and title, used only if the sheet has no row for the page yet. */
  function pageInfo(pageUrl: string): { siteName?: string; title?: string } {
    for (const site of sites) {
      const page = site.pages.find(p => p.url === pageUrl);
      if (page) return { siteName: site.title || site.id, title: page.title || pageUrl };
    }
    return {};
  }

  function updateAssignment(pageUrl: string, assignedTo: string) {
    const currentStatus = pageStatuses[pageUrl] || {
      status: 'not-started',
      assignedTo: '',
      notes: '',
      updatedDate: ''
    };

    const updated: LocalStatus = {
      ...currentStatus,
      assignedTo,
      updatedDate: new Date().toISOString(),
    };

    savePageStatusLocal(pageUrl, {
      status: updated.status,
      assignedTo: updated.assignedTo,
      notes: updated.notes,
    }, { fields: ['assignedTo'], ...pageInfo(pageUrl) });

    setPageStatuses(prev => ({ ...prev, [pageUrl]: updated }));
  }

  function updatePriority(siteId: string, priority: 1 | 2 | 3 | 4 | null) {
    saveSitePriorityLocal(siteId, priority);
    setSitePriorities(prev => ({ ...prev, [siteId]: priority }));
  }

  function handleAddTeamMember(name: string) {
    const updated = addTeamMemberService(name);
    setTeamMembers(updated);
  }

  function handleRemoveTeamMember(name: string) {
    const updated = removeTeamMemberService(name);
    setTeamMembers(updated);
  }

  function openNotes(pageUrl: string, pageTitle: string) {
    setNotesDialog({
      isOpen: true,
      pageUrl,
      pageTitle,
      notes: pageStatuses[pageUrl]?.notes || '',
    });
  }

  function saveNotes(pageUrl: string, notes: string) {
    const currentStatus = pageStatuses[pageUrl] || {
      status: 'not-started',
      assignedTo: '',
      notes: '',
      updatedDate: ''
    };

    const updated: LocalStatus = {
      ...currentStatus,
      notes,
      updatedDate: new Date().toISOString(),
    };

    savePageStatusLocal(pageUrl, {
      status: updated.status,
      assignedTo: updated.assignedTo,
      notes: updated.notes,
    }, { fields: ['notes'], ...pageInfo(pageUrl) });

    setPageStatuses(prev => ({ ...prev, [pageUrl]: updated }));
    setNotesDialog({ isOpen: false, pageUrl: '', pageTitle: '', notes: '' });
  }

  function openReport(pageUrl: string, pageTitle: string) {
    const scanData = getLatestScanForPageLocal(pageUrl);
    setReportDialog({
      isOpen: true,
      pageTitle,
      scanData,
    });
  }

  const getScanData = useCallback(
    (pageUrl: string): ScanResultData | null => {
      return getLatestScanForPageLocal(pageUrl);
    },
    []
  );

  // Siteimprove sync — fetches all sites, cached for 1 hour, no Google Sheets
  async function handleSiteimproveSync(force: boolean = true) {
    setSiteimproveStatus('syncing');
    setSiteimproveMessage('Checking Siteimprove data...');

    try {
      const result = await syncAllSiteimproveData(
        (msg) => setSiteimproveMessage(msg),
        force
      );
      setSiteimproveData(result);
      setSiteimproveStatus('done');
      setTimeout(() => setSiteimproveStatus('idle'), 5000);
    } catch (error) {
      console.error('Siteimprove sync error:', error);
      setSiteimproveStatus('error');
      setSiteimproveMessage(`Error: ${error}`);
      setTimeout(() => setSiteimproveStatus('idle'), 5000);
    }
  }

  // ============================================
  // COMPUTED VALUES
  // ============================================
  // 404 counts
  const fourOhFourPages = Object.values(pageStatuses).filter(s => s.status === '404').length;
  const fourOhFourSites = sites.filter(site =>
    site.pages.length > 0 && site.pages.every(p => pageStatuses[p.url]?.status === '404')
  ).length;

  // Exclude 404 pages from totals
  const totalPages = sites.reduce((sum, s) => sum + s.pages.filter(p => pageStatuses[p.url]?.status !== '404').length, 0);
  const totalSitesExcluding404 = sites.filter(site =>
    site.pages.some(p => pageStatuses[p.url]?.status !== '404')
  ).length;
  // Only count pages that are in the site list (sheet rows can include URLs no longer listed), same basis as totalPages
  const completedPages = sites.reduce((sum, s) => sum + s.pages.filter(p => pageStatuses[p.url]?.status === 'completed').length, 0);
  const completedSites = sites.filter(site => {
    const nonFourOhFourPages = site.pages.filter(p => pageStatuses[p.url]?.status !== '404');
    return nonFourOhFourPages.length > 0 && nonFourOhFourPages.every(p => pageStatuses[p.url]?.status === 'completed');
  }).length;
  // Divi sites/pages stats
  const diviSites = sites.filter(s => themeData[s.id] === 'divi');
  const diviTotalSites = diviSites.length;
  const diviCompletedSites = diviSites.filter(site => {
    const nonFourOhFourPages = site.pages.filter(p => pageStatuses[p.url]?.status !== '404');
    return nonFourOhFourPages.length > 0 && nonFourOhFourPages.every(p => pageStatuses[p.url]?.status === 'completed');
  }).length;
  const diviTotalPages = diviSites.reduce((sum, s) => sum + s.pages.filter(p => pageStatuses[p.url]?.status !== '404').length, 0);
  const diviCompletedPages = diviSites.reduce((sum, s) => sum + s.pages.filter(p => pageStatuses[p.url]?.status === 'completed').length, 0);

  // (Enfold stats removed: every former Enfold site has migrated to Divi.)

  // Sort + filter sites
  const sortedSites = useMemo(() => {
    let filtered = searchQuery
      ? sites.filter(
          s =>
            s.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
            s.baseUrl.toLowerCase().includes(searchQuery.toLowerCase())
        )
      : sites;

    // Apply theme filter
    if (themeFilter !== 'all') {
      filtered = filtered.filter(s => themeData[s.id] === themeFilter);
    }

    return [...filtered].sort((a, b) => {
      const pa = sitePriorities[a.id] ?? 99;
      const pb = sitePriorities[b.id] ?? 99;
      return pa - pb;
    });
  }, [sites, sitePriorities, searchQuery, themeFilter, themeData]);

  // ============================================
  // LOADING STATE
  // ============================================
  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center p-12">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-600" />
        <span className="mt-3 text-gray-600">Loading from Google Sheets...</span>
        <span className="text-sm text-gray-400 mt-1">Syncing latest data...</span>
      </div>
    );
  }

  // ============================================
  // RENDER — V0's NEW UI LAYOUT
  // ============================================
  return (
    <TooltipProvider>
      <InteractiveBackground />
      <div className="relative z-10 min-h-screen bg-transparent">
        {/* Top banner */}
        <header className="relative overflow-hidden border-b border-white/[0.06]">
          <div className="absolute inset-0 bg-gradient-to-br from-blue-600/10 via-transparent to-cyan-600/5" />
          <div className="absolute top-0 right-0 w-96 h-96 bg-blue-500/5 rounded-full blur-3xl -translate-y-1/2 translate-x-1/3" />
          <div className="absolute bottom-0 left-0 w-64 h-64 bg-cyan-500/5 rounded-full blur-3xl translate-y-1/2 -translate-x-1/3" />

          <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
            <div className="flex items-center gap-4 mb-2">
              <div className="flex items-center justify-center w-12 h-12 rounded-xl bg-gradient-to-br from-blue-500 to-cyan-500 shadow-lg shadow-blue-500/25 animate-float">
                <Shield className="w-6 h-6 text-white" />
              </div>
              <div>
                <p className="text-xs font-semibold text-blue-400 tracking-widest uppercase mb-0.5">
                  UF College of Education
                </p>
                <h1 className="text-2xl font-bold tracking-tight text-foreground text-balance">
                  Accessibility Audit Dashboard — Status Check
                </h1>
              </div>
              <div className="ml-auto hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-full bg-emerald-500/10 border border-emerald-500/20">
                <Activity className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-xs font-medium text-emerald-400">
                  {cloudStatus === 'connected' ? 'Live' : cloudStatus === 'loading' ? 'Syncing' : 'Offline'}
                </span>
              </div>
            </div>
            <p className="text-sm text-muted-foreground mt-1 ml-16 max-w-xl leading-relaxed">
              Track completion status for all sites and pages
            </p>
          </div>
        </header>

        {/* Main content */}
        <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
          {/* How fresh each data source is */}
          <DataFreshness />

          {/* Stat cards */}
          <StatCards
            completedSites={completedSites}
            totalSites={totalSitesExcluding404}
            completedPages={completedPages}
            totalPages={totalPages}
            diviCompletedSites={diviCompletedSites}
            diviTotalSites={diviTotalSites}
            diviCompletedPages={diviCompletedPages}
            diviTotalPages={diviTotalPages}
          />

          {/* Team members */}
          <TeamMembers
            members={teamMembers}
            onAdd={handleAddTeamMember}
            onRemove={handleRemoveTeamMember}
          />

          {/* Team Progress Dashboard */}
          <div className="space-y-2">
            <div className="flex justify-end">
              <a
                href="/team-progress"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 rounded-lg hover:bg-emerald-500/20 transition-colors"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open Full Progress View
              </a>
            </div>
            <TeamProgress
              pageStatuses={pageStatuses}
              teamMembers={teamMembers}
              sites={sites}
            />
          </div>

          {/* Sync + Search */}
          <SyncHeader
            cloudStatus={cloudStatus}
            lastSyncTime={lastSyncTime}
            exporting={exporting}
            exportSuccess={exportSuccess}
            loading={loading}
            searchQuery={searchQuery}
            onRefresh={handleRefresh}
            onExport={handleExport}
            onSearchChange={(q: string) => { setSearchQuery(q); setVisibleSiteCount(SITES_PER_BATCH); }}
            siteimproveStatus={siteimproveStatus}
            siteimproveMessage={siteimproveMessage}
            siteimproveTitle={describeSiteimproveData(siteimproveData)}
            onSiteimproveSync={handleSiteimproveSync}
          />

          {/* Sites list */}
          <div className="space-y-3">
            <div className="flex items-center justify-between mb-1 animate-fade-in-up" style={{ animationDelay: '600ms' }}>
              <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
                <span className="w-1.5 h-1.5 rounded-full bg-blue-500" />
                {themeFilter === 'divi' ? 'Divi Sites' : 'All Sites'}
                <span className="text-xs font-mono text-muted-foreground bg-white/[0.06] px-2 py-0.5 rounded-full">
                  {sortedSites.length}
                </span>
              </h2>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => { setThemeFilter('all'); setVisibleSiteCount(SITES_PER_BATCH); }}
                  className={`px-3 py-1 text-xs font-medium rounded-lg border transition-colors ${
                    themeFilter === 'all'
                      ? 'text-blue-400 bg-blue-500/15 border-blue-500/30'
                      : 'text-muted-foreground bg-white/[0.04] border-white/[0.08] hover:bg-white/[0.08]'
                  }`}
                >
                  All
                </button>
                <button
                  type="button"
                  onClick={() => { setThemeFilter('divi'); setVisibleSiteCount(SITES_PER_BATCH); }}
                  className={`px-3 py-1 text-xs font-medium rounded-lg border transition-colors ${
                    themeFilter === 'divi'
                      ? 'text-emerald-400 bg-emerald-500/15 border-emerald-500/30'
                      : 'text-muted-foreground bg-white/[0.04] border-white/[0.08] hover:bg-white/[0.08]'
                  }`}
                >
                  Divi
                </button>
              </div>
            </div>

            {sortedSites.length === 0 && (
              <div className="text-center py-16 text-muted-foreground rounded-xl border border-white/[0.06] glass">
                <Search className="w-8 h-8 mx-auto mb-3 opacity-30" />
                <p className="text-sm">No sites match your search.</p>
              </div>
            )}

            {sortedSites.slice(0, visibleSiteCount).map((site) => (
              <div
                key={site.id}
              >
                <SiteCard
                  site={site}
                  pageStatuses={pageStatuses}
                  sitePriority={sitePriorities[site.id] ?? null}
                  teamMembers={teamMembers}
                  onUpdateStatus={updateStatus}
                  onUpdateAssignment={updateAssignment}
                  onUpdatePriority={updatePriority}
                  onOpenNotes={openNotes}
                  onOpenReport={openReport}
                  getScanData={getScanData}
                  siteimproveData={siteimproveData}
                  lighthouseScore={lighthouseScores[site.id]?.score ?? null}
                  lighthousePages={lighthousePageScores}
                  siteTheme={themeData[site.id] ?? null}
                />
              </div>
            ))}

            {/* Site-level pagination */}
            {visibleSiteCount < sortedSites.length && (
              <div className="flex items-center justify-center gap-3 mt-4">
                <button
                  type="button"
                  onClick={() => setVisibleSiteCount((prev) => Math.min(prev + SITES_PER_BATCH, sortedSites.length))}
                  className="px-5 py-2 text-sm font-medium text-blue-400 bg-blue-500/10 border border-blue-500/20 rounded-xl hover:bg-blue-500/20 transition-colors"
                >
                  Load More Sites ({Math.min(SITES_PER_BATCH, sortedSites.length - visibleSiteCount)} of {sortedSites.length - visibleSiteCount} remaining)
                </button>
              </div>
            )}
          </div>

          {/* Status Legend */}
          <StatusLegend />
        </main>

        {/* Dialogs */}
        <NotesDialog
          isOpen={notesDialog.isOpen}
          pageUrl={notesDialog.pageUrl}
          pageTitle={notesDialog.pageTitle}
          initialNotes={notesDialog.notes}
          onClose={() => setNotesDialog({ isOpen: false, pageUrl: '', pageTitle: '', notes: '' })}
          onSave={saveNotes}
        />

        <ReportDialog
          isOpen={reportDialog.isOpen}
          pageTitle={reportDialog.pageTitle}
          scanData={reportDialog.scanData}
          onClose={() => setReportDialog({ isOpen: false, pageTitle: '', scanData: null })}
        />
      </div>
    </TooltipProvider>
  );
}