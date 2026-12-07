"use client";

import { useRef, useState } from "react";
import { AlertTriangle, ListChecks } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { PageStatusType } from "@/app/components/GoogleSheetsService";

/** One page's entry from public/lighthouse-scores.json. Entries from older scans lack the optional fields. */
export interface LighthousePageData {
  score: number | null;
  /** HTTP status when the page itself failed to load (404). */
  status?: number;
  /** Failing Lighthouse accessibility audit id -> number of affected elements. `{}` means nothing failed. */
  issues?: Record<string, number>;
  /** Score from the previous scan, used to flag regressions. */
  prevScore?: number;
  /** Lighthouse ran but couldn't score the page. */
  error?: boolean;
  /** ISO timestamp of the scan. */
  lastRun?: string;
}

/** A page marked "completed" that scores below this is flagged for a re-check. */
export const RECHECK_THRESHOLD = 90;

let lighthouseScoresRequest: Promise<unknown> | null = null;

/**
 * Fetch public/lighthouse-scores.json (over 1 MB) once and share the parsed result between the
 * dashboard and the data-freshness row. `cache: "no-cache"` still revalidates with the server, so a
 * new deploy is picked up, but an unchanged file comes back as a cheap 304.
 */
export function loadLighthouseScores(): Promise<unknown> {
  if (!lighthouseScoresRequest) {
    lighthouseScoresRequest = fetch("/lighthouse-scores.json", { cache: "no-cache" })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<unknown>;
      })
      .catch((err: unknown) => {
        lighthouseScoresRequest = null; // let a later caller retry
        throw err;
      });
  }
  return lighthouseScoresRequest;
}

export function getLighthousePage(
  pages: Record<string, LighthousePageData> | undefined,
  url: string
): LighthousePageData | null {
  if (!pages) return null;
  return pages[url] ?? pages[url.replace(/\/$/, "")] ?? null;
}

/** True when the team marked the page done but Lighthouse still scores it below RECHECK_THRESHOLD. */
export function needsRecheck(status: PageStatusType | undefined, lh: LighthousePageData | null): boolean {
  return status === "completed" && typeof lh?.score === "number" && lh.score < RECHECK_THRESHOLD;
}

const AUDIT_LABELS: Record<string, string> = {
  "color-contrast": "Low color contrast",
  "image-alt": "Images missing alt text",
  "link-name": "Links without discernible text",
  "button-name": "Buttons without accessible name",
  label: "Form fields missing labels",
  "heading-order": "Headings skip levels",
  "document-title": "Missing page title",
  "html-has-lang": "Missing page language",
  "html-lang-valid": "Invalid page language",
  "valid-lang": "Invalid language code on an element",
  list: "Lists contain items that aren't list items",
  listitem: "List items outside a list",
  "definition-list": "Definition lists contain invalid items",
  dlitem: "Definition items outside a definition list",
  "frame-title": "Frames missing a title",
  "duplicate-id-aria": "Duplicate IDs used by ARIA",
  "select-name": "Dropdowns missing labels",
  "input-image-alt": "Image buttons missing alt text",
  "input-button-name": "Input buttons without accessible name",
  "object-alt": "Embedded objects missing alt text",
  "image-redundant-alt": "Alt text repeats nearby text",
  "td-headers-attr": "Table cells point to wrong headers",
  "th-has-data-cells": "Table headers with no data cells",
  "landmark-one-main": "Page has no main landmark",
  region: "Content outside page landmarks",
  bypass: "No way to skip repeated content",
  "target-size": "Touch targets too small or too close",
  "skip-link": "Skip link target is missing",
  "identical-links-same-purpose": "Same link text goes to different places",
  "link-in-text-block": "Links only distinguishable by color",
  "meta-viewport": "Zooming is disabled",
  "meta-refresh": "Page refreshes or redirects automatically",
  tabindex: "Positive tabindex changes focus order",
  "nested-interactive": "Interactive controls nested inside each other",
  "form-field-multiple-labels": "Form fields with multiple labels",
  "video-caption": "Videos missing captions",
};

export function getAuditLabel(id: string): string {
  if (AUDIT_LABELS[id]) return AUDIT_LABELS[id];
  if (id.startsWith("aria-")) return `ARIA attribute problem: ${id}`;
  return id;
}

function formatScanDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  // Eastern time, like the data-freshness row and team progress.
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });
}

const CHIP = "inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 rounded-full border";

/**
 * Compact "N rules" button listing the failing Lighthouse audits. The list opens on hover and on
 * keyboard focus (Radix Tooltip), and a click/tap/Enter toggles it so touch users can open it too.
 */
export function LighthouseIssues({ issues, lastRun }: { issues: Record<string, number>; lastRun?: string }) {
  const [open, setOpen] = useState(false);
  // Radix closes the tooltip on pointerdown, before onClick runs; remember the state at press time.
  const wasOpenOnPress = useRef(false);

  const entries = Object.entries(issues).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return null;

  const count = entries.length;
  const scanDate = formatScanDate(lastRun);

  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          onPointerDown={() => {
            wasOpenOnPress.current = open;
          }}
          onClick={(e) => {
            // Stop Radix's own close-on-click so the click can toggle instead.
            e.preventDefault();
            // detail === 0: keyboard activation (Enter/Space), which has no pointerdown.
            setOpen(e.detail === 0 ? !open : !wasOpenOnPress.current);
          }}
          className={`${CHIP} text-sky-300 bg-sky-500/10 border-sky-500/30 hover:bg-sky-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 transition-colors`}
        >
          <ListChecks className="w-2.5 h-2.5" aria-hidden="true" />
          {count} {count === 1 ? "rule" : "rules"}
          <span className="sr-only"> failing in Lighthouse</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" align="start" collisionPadding={8} className="max-w-xs">
        <p className="text-xs font-semibold">Failing Lighthouse rules</p>
        {scanDate && <p className="text-[11px] text-slate-300">Scanned {scanDate}</p>}
        <ul className="mt-1.5 space-y-1">
          {entries.map(([id, n]) => {
            const label = getAuditLabel(id);
            return (
              <li key={id} className="flex items-start justify-between gap-3 text-xs">
                <span className="min-w-0">
                  {label}
                  {label !== id && (
                    <span className="block font-mono text-[10px] text-slate-400">{id}</span>
                  )}
                </span>
                {n > 0 && (
                  <span className="font-mono text-slate-300 whitespace-nowrap">
                    {n} {n === 1 ? "element" : "elements"}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

/** All per-page Lighthouse chips: re-check flag, score, regression and failing rules. */
export function LighthousePageBadges({
  data,
  pageStatus,
}: {
  data: LighthousePageData | null;
  pageStatus: PageStatusType;
}) {
  if (!data) return null;
  const { score, status, issues, prevScore, error, lastRun } = data;

  if (status === 404) {
    return (
      <span className={`${CHIP} text-gray-400 bg-gray-500/10 border-gray-500/20`}>
        <span aria-hidden="true">404</span>
        <span className="sr-only">Lighthouse: page not found (404)</span>
      </span>
    );
  }

  if (score == null) {
    if (!error) return null;
    return (
      <span className={`${CHIP} text-slate-300 bg-white/[0.04] border-white/[0.12]`}>
        <span aria-hidden="true" title="Lighthouse couldn't score this page">LH: —</span>
        <span className="sr-only">Lighthouse couldn&apos;t score this page</span>
      </span>
    );
  }

  const recheck = needsRecheck(pageStatus, data);
  const dropped = typeof prevScore === "number" && score < prevScore;

  return (
    <>
      {recheck && (
        <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-full border text-orange-200 bg-orange-500/20 border-orange-400/50">
          <AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />
          Re-check: score {score}
          <span className="sr-only">
            {" "}(marked completed, but the Lighthouse score is below {RECHECK_THRESHOLD})
          </span>
        </span>
      )}
      <span
        className={`${CHIP} ${
          score >= 90
            ? "text-emerald-400 bg-emerald-500/10 border-emerald-500/20"
            : score >= 50
            ? "text-amber-400 bg-amber-500/10 border-amber-500/20"
            : "text-red-400 bg-red-500/10 border-red-500/20"
        }`}
      >
        <span aria-hidden="true">LH: {score}</span>
        <span className="sr-only">Lighthouse score {score}</span>
      </span>
      {dropped && (
        <span className={`${CHIP} text-amber-300 bg-amber-500/10 border-amber-500/30`}>
          <span aria-hidden="true">↓ from {prevScore}</span>
          <span className="sr-only">Lighthouse score dropped from {prevScore}</span>
        </span>
      )}
      {issues && <LighthouseIssues issues={issues} lastRun={lastRun} />}
    </>
  );
}
