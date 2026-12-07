"use client";

import { useState, useEffect, useMemo, memo } from "react";
import {
  ChevronDown,
  CheckCircle2,
  Circle,
  Clock,
  AlertTriangle,
  MessageSquare,
  Eye,
  ExternalLink,
  Zap,
  Ban,
} from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  TooltipProvider,
} from "@/components/ui/tooltip";
import { STATUS_OPTIONS, type SiteData, type TeamMember, type PageStatusType, type ScanResultData } from '@/app/components/GoogleSheetsService';
import type { SiteimproveData } from '@/app/components/SiteimproveService';
import {
  LighthousePageBadges,
  getLighthousePage,
  needsRecheck,
  RECHECK_THRESHOLD,
  type LighthousePageData,
} from '@/components/dashboard/lighthouse-issues';
interface LocalStatus { status: PageStatusType; assignedTo: string; notes: string; updatedDate: string; }

interface SiteCardProps {
  site: SiteData;
  pageStatuses: Record<string, LocalStatus>;
  sitePriority: 1 | 2 | 3 | 4 | null;
  teamMembers: TeamMember[];
  onUpdateStatus: (pageUrl: string, status: PageStatusType) => void;
  onUpdateAssignment: (pageUrl: string, assignedTo: string) => void;
  onUpdatePriority: (siteId: string, priority: 1 | 2 | 3 | 4 | null) => void;
  onOpenNotes: (pageUrl: string, pageTitle: string) => void;
  onOpenReport: (pageUrl: string, pageTitle: string) => void;
  getScanData: (pageUrl: string) => ScanResultData | null;
  siteimproveData?: SiteimproveData | null;
  lighthouseScore?: number | null;
  lighthousePages?: Record<string, LighthousePageData>;
  siteTheme?: string | null;
}

const PRIORITY_CONFIG = {
  1: {
    label: "P1",
    full: "Critical",
    dotClass: "bg-red-500 shadow-red-500/50 shadow-sm",
    badgeClass: "bg-red-500/10 text-red-400 border-red-500/20",
    glowClass: "border-l-red-500",
  },
  2: {
    label: "P2",
    full: "High",
    dotClass: "bg-amber-500 shadow-amber-500/50 shadow-sm",
    badgeClass: "bg-amber-500/10 text-amber-400 border-amber-500/20",
    glowClass: "border-l-amber-500",
  },
  3: {
    label: "P3",
    full: "Medium",
    dotClass: "bg-blue-500 shadow-blue-500/50 shadow-sm",
    badgeClass: "bg-blue-500/10 text-blue-400 border-blue-500/20",
    glowClass: "border-l-blue-500",
  },
  4: {
    label: "P4",
    full: "Low",
    dotClass: "bg-slate-500",
    badgeClass: "bg-white/[0.04] text-muted-foreground border-white/[0.1]",
    glowClass: "border-l-slate-500",
  },
} as const;

function getStatusIcon(status: PageStatusType) {
  switch (status) {
    case "completed":
      return <CheckCircle2 className="w-4 h-4 text-emerald-400" />;
    case "working":
      return <Clock className="w-4 h-4 text-blue-400 animate-pulse" />;
    case "issues":
      return <AlertTriangle className="w-4 h-4 text-amber-400" />;
    case "archive-pending":
      return <Circle className="w-4 h-4 text-indigo-400" style={{ fill: "currentColor" }} />;
    case "archived":
      return <Circle className="w-4 h-4 text-rose-400" style={{ fill: "currentColor" }} />;
    case "404":
      return <Ban className="w-4 h-4 text-gray-400" />;
    default:
      return <Circle className="w-4 h-4 text-white/20" />;
  }
}

function getStatusBgColor(status: PageStatusType) {
  switch (status) {
    case "completed":
      return "bg-emerald-500/5 hover:bg-emerald-500/10";
    case "working":
      return "bg-blue-500/5 hover:bg-blue-500/10";
    case "issues":
      return "bg-amber-500/5 hover:bg-amber-500/10";
    case "archive-pending":
      return "bg-indigo-500/5 hover:bg-indigo-500/10";
    case "archived":
      return "bg-rose-500/5 hover:bg-rose-500/10";
    case "404":
      return "bg-gray-500/5 hover:bg-gray-500/10 opacity-60";
    default:
      return "hover:bg-white/[0.04]";
  }
}

const PAGES_PER_BATCH = 20;

function SiteCard({
  site,
  pageStatuses,
  sitePriority,
  teamMembers,
  onUpdateStatus,
  onUpdateAssignment,
  onUpdatePriority,
  onOpenNotes,
  onOpenReport,
  getScanData,
  siteimproveData,
  lighthouseScore,
  lighthousePages,
  siteTheme,
}: SiteCardProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  // Window-style pagination: only show PAGES_PER_BATCH pages at a time
  const [pageOffset, setPageOffset] = useState(0);
  // Progressive rendering: show a small batch first, then fill in
  const INITIAL_RENDER_COUNT = 10;
  const [renderReady, setRenderReady] = useState(false);

  useEffect(() => {
    if (isExpanded) {
      setRenderReady(false);
      const id = requestAnimationFrame(() => {
        setRenderReady(true);
      });
      return () => cancelAnimationFrame(id);
    } else {
      setRenderReady(false);
    }
  }, [isExpanded, pageOffset]);

  const nonFourOhFourPages = site.pages.filter(
    (p) => pageStatuses[p.url]?.status !== "404"
  );

  // Page order: live pages with the most accessibility issues first (Lighthouse
  // elements affected + Siteimprove issues), then lower Lighthouse scores, then
  // the original order; 404 pages always go last.
  const orderedPages = useMemo(() => {
    return site.pages
      .map((page, index) => {
        const lh = getLighthousePage(lighthousePages, page.url);
        const lhIssues = lh?.issues ? Object.values(lh.issues).reduce((sum, n) => sum + n, 0) : 0;
        const si = siteimproveData?.pages?.[page.url] || siteimproveData?.pages?.[page.url.replace(/\/$/, "")];
        return {
          page,
          index,
          is404: pageStatuses[page.url]?.status === "404",
          issues: lhIssues + (si?.issues || 0),
          score: lh && !lh.error && typeof lh.score === "number" ? lh.score : 101,
        };
      })
      .sort((a, b) =>
        Number(a.is404) - Number(b.is404) ||
        b.issues - a.issues ||
        a.score - b.score ||
        a.index - b.index
      )
      .map((entry) => entry.page);
  }, [site.pages, pageStatuses, lighthousePages, siteimproveData]);
  const completedInSite = nonFourOhFourPages.filter(
    (p) => pageStatuses[p.url]?.status === "completed"
  ).length;
  const fourOhFourInSite = site.pages.length - nonFourOhFourPages.length;
  const progress = nonFourOhFourPages.length > 0 ? (completedInSite / nonFourOhFourPages.length) * 100 : 0;
  const priorityConfig = sitePriority ? PRIORITY_CONFIG[sitePriority] : null;

  // Count statuses
  const statusCounts = {
    completed: site.pages.filter((p) => pageStatuses[p.url]?.status === "completed").length,
    working: site.pages.filter((p) => pageStatuses[p.url]?.status === "working").length,
    issues: site.pages.filter((p) => pageStatuses[p.url]?.status === "issues").length,
    notFound: fourOhFourInSite,
  };

  // Pages marked completed whose Lighthouse score is still below the threshold
  const recheckCount = useMemo(
    () =>
      site.pages.reduce(
        (n, p) => (needsRecheck(pageStatuses[p.url]?.status, getLighthousePage(lighthousePages, p.url)) ? n + 1 : n),
        0
      ),
    [site.pages, pageStatuses, lighthousePages]
  );

  return (
    <TooltipProvider>
      <div
        className={`rounded-xl border overflow-hidden transition-all duration-300 ${
          isExpanded
            ? "border-blue-500/20 glow-blue bg-white/[0.02]"
            : "border-white/[0.06] hover:border-white/[0.12] glass glass-hover"
        } ${priorityConfig ? `border-l-2 ${priorityConfig.glowClass}` : ""}`}
      >
        {/* Site Header */}
        <button
          type="button"
          className="w-full p-4 flex items-center gap-4 text-left transition-colors group"
          onClick={() => setIsExpanded(!isExpanded)}
          aria-expanded={isExpanded}
        >
          {/* Priority dot */}
          <div className="flex-shrink-0">
            <div className={`w-2.5 h-2.5 rounded-full ${priorityConfig?.dotClass ?? "bg-white/20"}`} />
          </div>

          {/* Info */}
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-0.5">
              <h3 className="font-semibold text-sm text-foreground truncate group-hover:text-blue-400 transition-colors">
                {site.title}
              </h3>
              {priorityConfig && (
                <span className={`text-[10px] py-0.5 px-2 rounded-full font-medium border ${priorityConfig.badgeClass}`}>
                  {priorityConfig.label} {priorityConfig.full}
                </span>
              )}
              {siteTheme === 'divi' && (
                <span className="text-[10px] py-0.5 px-2 rounded-full font-medium border text-emerald-400 bg-emerald-500/10 border-emerald-500/20">
                  Divi
                </span>
              )}
              {siteTheme === 'enfold' && (
                <span className="text-[10px] py-0.5 px-2 rounded-full font-medium border text-red-400 bg-red-500/10 border-red-500/20">
                  Enfold
                </span>
              )}
              {lighthouseScore != null && (
                <span className={`text-[10px] py-0.5 px-2 rounded-full font-mono font-medium border ${
                  lighthouseScore >= 90 ? "text-emerald-400 bg-emerald-500/10 border-emerald-500/20"
                    : lighthouseScore >= 50 ? "text-amber-400 bg-amber-500/10 border-amber-500/20"
                    : "text-red-400 bg-red-500/10 border-red-500/20"
                }`}>
                  A11y: {lighthouseScore}
                </span>
              )}
              {recheckCount > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] py-0.5 px-2 rounded-full font-semibold border whitespace-nowrap text-orange-200 bg-orange-500/20 border-orange-400/50">
                  <AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />
                  {recheckCount} to re-check
                  <span className="sr-only">
                    {" "}(marked completed, but Lighthouse score below {RECHECK_THRESHOLD})
                  </span>
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground truncate font-mono">{site.baseUrl}</p>
          </div>

          {/* Status mini-pills + Progress */}
          <div className="flex items-center gap-4 flex-shrink-0">
            {/* Mini status counts */}
            <div className="hidden lg:flex items-center gap-1.5">
              {statusCounts.completed > 0 && (
                <span className="text-[10px] font-mono font-medium px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400">
                  {statusCounts.completed} done
                </span>
              )}
              {statusCounts.working > 0 && (
                <span className="text-[10px] font-mono font-medium px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-400">
                  {statusCounts.working} active
                </span>
              )}
              {statusCounts.issues > 0 && (
                <span className="text-[10px] font-mono font-medium px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-400">
                  {statusCounts.issues} issues
                </span>
              )}
              {statusCounts.notFound > 0 && (
                <span className="text-[10px] font-mono font-medium px-1.5 py-0.5 rounded bg-gray-500/10 text-gray-400">
                  {statusCounts.notFound} 404
                </span>
              )}
            </div>

            {/* Progress bar */}
            <div className="hidden sm:flex items-center gap-3 min-w-[160px]">
              <div className="flex-1 h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-700 ease-out ${
                    progress === 100
                      ? "bg-gradient-to-r from-emerald-500 to-teal-400"
                      : progress > 50
                        ? "bg-gradient-to-r from-blue-500 to-cyan-400"
                        : "bg-gradient-to-r from-blue-600 to-blue-500"
                  }`}
                  style={{ width: `${progress}%` }}
                />
              </div>
              <span className="text-xs text-muted-foreground font-mono w-12 text-right">
                {completedInSite}/{nonFourOhFourPages.length}
              </span>
            </div>

            {/* Priority selector */}
            <select style={{backgroundColor:'#1e293b',color:'#e2e8f0'}}
              value={sitePriority ?? ""}
              onChange={(e) => {
                const v = e.target.value;
                onUpdatePriority(site.id, v === "" ? null : (parseInt(v) as 1 | 2 | 3 | 4));
              }}
              onClick={(e) => e.stopPropagation()}
              className="hidden md:block text-xs rounded-lg px-2.5 py-1.5 bg-white/[0.04] text-foreground cursor-pointer hover:bg-white/[0.08] w-28 font-medium border border-white/[0.1] outline-none focus:ring-1 focus:ring-blue-500/40 transition-all"
              aria-label="Set priority"
            >
              <option style={{backgroundColor:'#1e293b',color:'#e2e8f0'}} value="">No Priority</option>
              <option style={{backgroundColor:'#1e293b',color:'#e2e8f0'}} value="1">P1 - Critical</option>
              <option style={{backgroundColor:'#1e293b',color:'#e2e8f0'}} value="2">P2 - High</option>
              <option style={{backgroundColor:'#1e293b',color:'#e2e8f0'}} value="3">P3 - Medium</option>
              <option style={{backgroundColor:'#1e293b',color:'#e2e8f0'}} value="4">P4 - Low</option>
            </select>

            <ChevronDown
              className={`w-5 h-5 text-muted-foreground transition-transform duration-300 ${
                isExpanded ? "rotate-180 text-blue-400" : ""
              }`}
            />
          </div>
        </button>

        {/* Expanded Content */}
        {isExpanded && (
          <div className="border-t border-white/[0.06]">
            {/* Mobile progress */}
            <div className="sm:hidden p-4 pb-2">
              <div className="flex items-center gap-3">
                <div className="flex-1 h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${
                      progress === 100
                        ? "bg-gradient-to-r from-emerald-500 to-teal-400"
                        : "bg-gradient-to-r from-blue-500 to-cyan-400"
                    }`}
                    style={{ width: `${progress}%` }}
                  />
                </div>
                <span className="text-xs text-muted-foreground font-mono">
                  {completedInSite}/{nonFourOhFourPages.length}
                </span>
              </div>
            </div>

            <div className="p-3">
              <div className="space-y-0.5">
                {orderedPages.slice(pageOffset, renderReady ? pageOffset + PAGES_PER_BATCH : pageOffset + INITIAL_RENDER_COUNT).map((page) => {
                  const status = pageStatuses[page.url] || {
                    status: "not-started" as PageStatusType,
                    assignedTo: "",
                    notes: "",
                    updatedDate: "",
                  };
                  const hasNotes = !!status.notes;
                  const scanData = getScanData(page.url);

                  // Siteimprove issue lookup
                  const siPage = siteimproveData?.pages?.[page.url]
                    || siteimproveData?.pages?.[page.url.replace(/\/$/, '')]
                    || null;

                  // Lighthouse per-page score
                  const lhData = getLighthousePage(lighthousePages, page.url);

                  return (
                    <div
                      key={page.url}
                      className={`flex items-center gap-3 p-2.5 rounded-lg transition-colors duration-150 group ${getStatusBgColor(status.status)}`}
                    >
                      {/* Status icon */}
                      <div className="flex-shrink-0">{getStatusIcon(status.status)}</div>

                      {/* Page info */}
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-foreground truncate">{page.title}</p>
                        <p className="text-[11px] text-muted-foreground truncate font-mono">{page.url}</p>
                        <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                          {status.assignedTo && (
                            <span className="inline-flex items-center gap-1 text-[10px] text-blue-400 bg-blue-500/10 px-1.5 py-0.5 rounded-full">
                              <Zap className="w-2.5 h-2.5" />
                              {status.assignedTo}
                            </span>
                          )}
                          {siPage && (
                            <>
                              <span className={`inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 rounded-full border ${
                                siPage.aIssues > 0
                                  ? "text-red-400 bg-red-500/10 border-red-500/20"
                                  : "text-emerald-400 bg-emerald-500/10 border-emerald-500/20"
                              }`}>
                                A: {siPage.aIssues}
                              </span>
                              <span className={`inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 rounded-full border ${
                                siPage.aaIssues > 0
                                  ? "text-amber-400 bg-amber-500/10 border-amber-500/20"
                                  : "text-emerald-400 bg-emerald-500/10 border-emerald-500/20"
                              }`}>
                                AA: {siPage.aaIssues}
                              </span>
                              <span className={`inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 rounded-full border ${
                                siPage.ariaIssues > 0
                                  ? "text-purple-400 bg-purple-500/10 border-purple-500/20"
                                  : "text-emerald-400 bg-emerald-500/10 border-emerald-500/20"
                              }`}>
                                ARIA: {siPage.ariaIssues}
                              </span>
                            </>
                          )}
                          <LighthousePageBadges data={lhData} pageStatus={status.status} />
                          {siteTheme === 'enfold' && (
                            <span className="inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 rounded-full border text-red-400 bg-red-500/10 border-red-500/20">
                              Enfold
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="flex items-center gap-1 flex-shrink-0 opacity-60 group-hover:opacity-100 transition-opacity">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              onClick={() => onOpenNotes(page.url, page.title)}
                              className={`p-1.5 rounded-lg hover:bg-white/[0.08] transition-colors ${
                                hasNotes ? "text-blue-400" : "text-muted-foreground"
                              }`}
                              aria-label={hasNotes ? "View notes" : "Add notes"}
                            >
                              <MessageSquare className="w-3.5 h-3.5" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent>{hasNotes ? "View Notes" : "Add Notes"}</TooltipContent>
                        </Tooltip>

                        {scanData && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                onClick={() => onOpenReport(page.url, page.title)}
                                className="p-1.5 rounded-lg hover:bg-white/[0.08] transition-colors text-muted-foreground hover:text-emerald-400"
                                aria-label="View report"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                            </TooltipTrigger>
                            <TooltipContent>View Report</TooltipContent>
                          </Tooltip>
                        )}

                        <a
                          href={page.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-1.5 rounded-lg hover:bg-white/[0.08] transition-colors text-muted-foreground hover:text-blue-400"
                          onClick={(e) => e.stopPropagation()}
                          aria-label="Open page"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>

                        <select style={{backgroundColor:'#1e293b',color:'#e2e8f0'}}
                          value={status.assignedTo}
                          onChange={(e) => onUpdateAssignment(page.url, e.target.value)}
                          onClick={(e) => e.stopPropagation()}
                          className="text-[11px] rounded-md px-1.5 py-1 bg-white/[0.04] text-foreground cursor-pointer hover:bg-white/[0.08] w-20 font-medium border border-white/[0.08] outline-none focus:ring-1 focus:ring-blue-500/30"
                          aria-label="Assign to"
                        >
                          <option style={{backgroundColor:'#1e293b',color:'#e2e8f0'}} value="">Assign</option>
                          {teamMembers.map((m) => (
                            <option style={{backgroundColor:'#1e293b',color:'#e2e8f0'}} key={m.name} value={m.name}>
                              {m.name}
                            </option>
                          ))}
                        </select>

                        <select style={{backgroundColor:'#1e293b',color:'#e2e8f0'}}
                          value={status.status}
                          onChange={(e) => onUpdateStatus(page.url, e.target.value as PageStatusType)}
                          onClick={(e) => e.stopPropagation()}
                          className="text-[11px] rounded-md px-1.5 py-1 bg-white/[0.04] text-foreground cursor-pointer hover:bg-white/[0.08] w-24 font-medium border border-white/[0.08] outline-none focus:ring-1 focus:ring-blue-500/30"
                          aria-label="Set status"
                        >
                          {STATUS_OPTIONS.map((opt) => (
                            <option style={{backgroundColor:'#1e293b',color:'#e2e8f0'}} key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Previous / Next page navigation — only 20 pages in DOM at a time */}
              {site.pages.length > PAGES_PER_BATCH && (
                <div className="flex items-center justify-center gap-3 mt-3 pt-3 border-t border-white/[0.06]">
                  {pageOffset > 0 && (
                    <button
                      type="button"
                      onClick={() => setPageOffset((prev) => Math.max(prev - PAGES_PER_BATCH, 0))}
                      className="px-4 py-1.5 text-xs font-medium text-muted-foreground bg-white/[0.04] border border-white/[0.08] rounded-lg hover:bg-white/[0.08] transition-colors"
                    >
                      ← Previous {PAGES_PER_BATCH}
                    </button>
                  )}
                  {pageOffset + PAGES_PER_BATCH < site.pages.length && (
                    <button
                      type="button"
                      onClick={() => setPageOffset((prev) => Math.min(prev + PAGES_PER_BATCH, site.pages.length - 1))}
                      className="px-4 py-1.5 text-xs font-medium text-blue-400 bg-blue-500/10 border border-blue-500/20 rounded-lg hover:bg-blue-500/20 transition-colors"
                    >
                      Next {Math.min(PAGES_PER_BATCH, site.pages.length - pageOffset - PAGES_PER_BATCH)} →
                    </button>
                  )}
                  <span className="text-[10px] text-muted-foreground font-mono">
                    Showing {pageOffset + 1}–{Math.min(pageOffset + PAGES_PER_BATCH, site.pages.length)} of {site.pages.length} pages{fourOhFourInSite > 0 ? ` (${fourOhFourInSite} are 404, listed last)` : ''} · most issues first
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}

function arePropsEqual(prev: SiteCardProps, next: SiteCardProps) {
  // Quick reference checks for stable props
  if (
    prev.site !== next.site ||
    prev.sitePriority !== next.sitePriority ||
    prev.teamMembers !== next.teamMembers ||
    prev.onUpdateStatus !== next.onUpdateStatus ||
    prev.onUpdateAssignment !== next.onUpdateAssignment ||
    prev.onUpdatePriority !== next.onUpdatePriority ||
    prev.onOpenNotes !== next.onOpenNotes ||
    prev.onOpenReport !== next.onOpenReport ||
    prev.getScanData !== next.getScanData ||
    prev.siteimproveData !== next.siteimproveData ||
    prev.lighthouseScore !== next.lighthouseScore ||
    prev.lighthousePages !== next.lighthousePages ||
    prev.siteTheme !== next.siteTheme
  ) return false;

  // Only compare statuses for THIS site's pages (not all 3000+)
  for (const page of prev.site.pages) {
    if (prev.pageStatuses[page.url] !== next.pageStatuses[page.url]) return false;
  }
  return true;
}

export default memo(SiteCard, arePropsEqual);