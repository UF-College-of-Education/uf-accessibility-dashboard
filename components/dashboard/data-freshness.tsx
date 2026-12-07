"use client";

import { useEffect, useState } from "react";
import { Clock } from "lucide-react";
import { loadLighthouseScores } from "@/components/dashboard/lighthouse-issues";

/**
 * Compact "how old is this data?" row. Self-contained: fetches the static JSON
 * files the dashboard is built from and shows when each was last refreshed,
 * in America/New_York time, with the relative age on hover and for screen
 * readers.
 *
 * Fetches use plain URLs (no cache-busting query) so the browser can reuse
 * cached copies; lighthouse-scores.json (over 1 MB) goes through the shared
 * loadLighthouseScores() so it is downloaded only once.
 */

const TZ = "America/New_York";
const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_AFTER_DAYS = 7;

type Stamp = { date: Date; dateOnly: boolean };
type LighthouseRange = { newest: Date; oldest: Date; count: number };
/** undefined = still loading, null = unknown (missing field or fetch error). */
type Loadable<T> = T | null | undefined;

const dayFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" });
const dayYearFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  month: "short",
  day: "numeric",
  year: "numeric",
});
const dateTimeFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const ymdFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function field(data: unknown, key: string): unknown {
  return isRecord(data) ? data[key] : undefined;
}

/** "YYYY-MM-DD" is a calendar date (no time); anything else is parsed as an ISO timestamp. */
function parseStamp(value: unknown): Stamp | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (m) {
    // Noon UTC lands on the same calendar day in New York, so formatting in TZ keeps the date.
    return { date: new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)), dateOnly: true };
  }
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : { date: new Date(t), dateOnly: false };
}

function parseLighthouse(data: unknown): LighthouseRange | null {
  const pages = field(data, "pages");
  if (!isRecord(pages)) return null;
  let newest = -Infinity;
  let oldest = Infinity;
  let count = 0;
  for (const entry of Object.values(pages)) {
    const lastRun = field(entry, "lastRun");
    if (typeof lastRun !== "string") continue;
    const t = Date.parse(lastRun);
    if (Number.isNaN(t)) continue;
    count++;
    if (t > newest) newest = t;
    if (t < oldest) oldest = t;
  }
  return count > 0 ? { newest: new Date(newest), oldest: new Date(oldest), count } : null;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** Day index of the New York calendar date containing `date`. */
function nyDayNumber(date: Date): number {
  const parts = ymdFmt.formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day")) / DAY_MS;
}

function nyYear(date: Date): number {
  return Number(ymdFmt.formatToParts(date).find((p) => p.type === "year")?.value);
}

function ageInDays(stamp: Stamp, now: number): number {
  return stamp.dateOnly
    ? nyDayNumber(new Date(now)) - nyDayNumber(stamp.date)
    : (now - stamp.date.getTime()) / DAY_MS;
}

function relativeAge(stamp: Stamp, now: number): string {
  if (stamp.dateOnly) {
    const days = ageInDays(stamp, now);
    if (Math.abs(days) < 30) return rtf.format(-days || 0, "day"); // "today", "yesterday", "3 days ago"
  }
  const diffSec = stamp.dateOnly
    ? -ageInDays(stamp, now) * 86400
    : Math.round((stamp.date.getTime() - now) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 60) return "just now";
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), "hour");
  if (abs < 30 * 86400) return rtf.format(Math.round(diffSec / 86400), "day");
  if (abs < 365 * 86400) return rtf.format(Math.round(diffSec / (30 * 86400)), "month");
  return rtf.format(Math.round(diffSec / (365 * 86400)), "year");
}

/** "Dec 7", or "Dec 7, 2025" when not in the current year. */
function shortDate(dates: Date[], now: number): Intl.DateTimeFormat {
  const thisYear = nyYear(new Date(now));
  return dates.some((d) => nyYear(d) !== thisYear) ? dayYearFmt : dayFmt;
}

function fullDate(stamp: Stamp): string {
  return stamp.dateOnly ? dayYearFmt.format(stamp.date) : dateTimeFmt.format(stamp.date);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface Item {
  key: string;
  label: string;
  display: string;
  /** Hover text. */
  title: string;
  /** Extra screen-reader text (the relative age), since `title` isn't reliably announced. */
  srDetail?: string;
  stale: boolean;
}

function stampItem(key: string, label: string, file: string, value: Loadable<Stamp>, now: number | null): Item {
  if (value === undefined || now === null) {
    return { key, label, display: "loading…", title: `Loading ${file}`, stale: false };
  }
  if (value === null) {
    return { key, label, display: "unknown", title: `Could not read a timestamp from ${file}`, stale: false };
  }
  const rel = relativeAge(value, now);
  return {
    key,
    label,
    display: shortDate([value.date], now).format(value.date),
    title: `${fullDate(value)} (${rel}) — from ${file}`,
    srDetail: rel,
    stale: ageInDays(value, now) > STALE_AFTER_DAYS,
  };
}

function lighthouseItem(value: Loadable<LighthouseRange>, now: number | null): Item {
  const key = "lighthouse";
  const label = "Lighthouse";
  const file = "lighthouse-scores.json";
  if (value === undefined || now === null) {
    return { key, label, display: "loading…", title: `Loading ${file}`, stale: false };
  }
  if (value === null) {
    return { key, label, display: "unknown", title: `Could not read run times from ${file}`, stale: false };
  }
  const newest: Stamp = { date: value.newest, dateOnly: false };
  const oldest: Stamp = { date: value.oldest, dateOnly: false };
  const fmt = shortDate([value.oldest, value.newest], now);
  const sameDay = nyDayNumber(value.oldest) === nyDayNumber(value.newest);
  const newestRel = relativeAge(newest, now);
  const oldestRel = relativeAge(oldest, now);
  return {
    key,
    label,
    display: sameDay ? fmt.format(value.newest) : fmt.formatRange(value.oldest, value.newest),
    title:
      `Lighthouse runs across ${value.count} pages. ` +
      `Newest: ${fullDate(newest)} (${newestRel}). Oldest: ${fullDate(oldest)} (${oldestRel}).`,
    srDetail: sameDay ? newestRel : `newest ${newestRel}, oldest ${oldestRel}`,
    stale: ageInDays(newest, now) > STALE_AFTER_DAYS,
  };
}

async function loadJson(url: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export default function DataFreshness({ className = "" }: { className?: string }) {
  const [pages, setPages] = useState<Loadable<Stamp>>(undefined);
  const [notFound, setNotFound] = useState<Loadable<Stamp>>(undefined);
  const [themes, setThemes] = useState<Loadable<Stamp>>(undefined);
  const [lighthouse, setLighthouse] = useState<Loadable<LighthouseRange>>(undefined);
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    function track<T>(
      url: string,
      parse: (data: unknown) => T | null,
      set: (value: T | null) => void,
      load: () => Promise<unknown> = () => loadJson(url, signal)
    ) {
      load()
        .then((data) => parse(data))
        .catch((err: unknown) => {
          if (!signal.aborted) console.warn(`[DataFreshness] Could not read ${url}:`, err);
          return null;
        })
        .then((value) => {
          if (signal.aborted) return;
          setNow(Date.now());
          set(value);
        });
    }

    track("/sites-data1.json", (d) => parseStamp(field(d, "lastUpdated")), setPages);
    track("/404-pages.json", (d) => parseStamp(field(d, "lastChecked")), setNotFound);
    track("/theme-data.json", (d) => parseStamp(field(d, "lastChecked")), setThemes);
    track("/lighthouse-scores.json", parseLighthouse, setLighthouse, loadLighthouseScores);

    // Keep the relative ages ("2 hours ago") current while the page stays open.
    const tick = setInterval(() => setNow(Date.now()), 60_000);

    return () => {
      controller.abort();
      clearInterval(tick);
    };
  }, []);

  const items: Item[] = [
    stampItem("pages", "Pages updated", "sites-data1.json", pages, now),
    stampItem("404", "404 check", "404-pages.json", notFound, now),
    stampItem("themes", "Themes", "theme-data.json", themes, now),
    lighthouseItem(lighthouse, now),
  ];

  return (
    <div
      className={`flex w-fit max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-white/[0.06] bg-white/[0.03] px-3 py-2 text-xs text-muted-foreground ${className}`}
    >
      <Clock className="h-3.5 w-3.5 shrink-0 text-blue-400" aria-hidden="true" />
      <span className="font-medium text-foreground/80" aria-hidden="true">
        Data:
      </span>
      <ul
        aria-label="Data last refreshed (Eastern time)"
        className="flex flex-wrap items-center gap-x-2 gap-y-1"
      >
        {items.map((item, i) => (
          <li key={item.key} className="flex items-center gap-x-2" title={item.title}>
            {i > 0 && (
              <span className="text-white/25" aria-hidden="true">
                ·
              </span>
            )}
            <span>
              {item.label}{" "}
              <span className={`font-medium ${item.stale ? "text-amber-400" : "text-foreground/90"}`}>
                {item.display}
              </span>
              {item.srDetail && <span className="sr-only"> ({item.srDetail})</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
