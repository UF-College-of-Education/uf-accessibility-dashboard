"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { Globe, Palette, TrendingUp } from "lucide-react";

interface StatCardProps {
  label: string;
  value: number;
  total: number;
  icon: React.ReactNode;
  gradient: string;
  glowClass: string;
  delay: number;
}

/**
 * Counts from the previously shown value to `target` (up or down, including
 * to 0). Jumps straight to the value when the user prefers reduced motion.
 */
function AnimatedNumber({ target, duration = 1200 }: { target: number; duration?: number }) {
  const [current, setCurrent] = useState(0);
  const shownRef = useRef(0);

  useEffect(() => {
    const from = shownRef.current;
    if (from === target) return;

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const startTime = performance.now();
    let raf = 0;

    const tick = (now: number) => {
      const t = reduceMotion || duration <= 0 ? 1 : Math.min((now - startTime) / duration, 1);
      const next = t >= 1 ? target : Math.round(from + (target - from) * t);
      shownRef.current = next;
      setCurrent(next);
      if (t < 1) raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, duration]);

  return <>{current}</>;
}

function StatCard({ label, value, total, icon, gradient, glowClass, delay }: StatCardProps) {
  const labelId = useId();
  const pct = total > 0 ? Math.min((value / total) * 100, 100) : 0;
  const pctText = `${pct.toFixed(1)}%`;

  return (
    <div
      className={`animate-fade-in-up relative overflow-hidden rounded-xl border border-white/[0.06] ${glowClass} transition-all duration-500 hover:scale-[1.02] hover:border-white/[0.12]`}
      style={{ animationDelay: `${delay}ms` }}
    >
      {/* Gradient background */}
      <div className={`absolute inset-0 opacity-[0.08] ${gradient}`} aria-hidden="true" />
      <div className="absolute inset-0 animate-shimmer" aria-hidden="true" />

      <div className="relative p-5">
        <div className="flex items-start justify-between mb-5">
          <div
            className={`flex items-center justify-center w-11 h-11 rounded-xl ${gradient} shadow-lg`}
            aria-hidden="true"
          >
            {icon}
          </div>
          <div className="text-right">
            {/* Animated digits are hidden from assistive tech; the sr-only text has the settled value. */}
            <span aria-hidden="true">
              <span className="text-3xl font-bold tracking-tight text-foreground font-mono">
                <AnimatedNumber target={value} />
              </span>
              <span className="text-base text-muted-foreground font-mono">/{total}</span>
            </span>
            <span className="sr-only">
              {value} of {total}
            </span>
          </div>
        </div>

        <p id={labelId} className="text-sm font-medium text-muted-foreground mb-4">
          {label}
        </p>

        {/* Progress bar */}
        <div
          role="progressbar"
          aria-labelledby={labelId}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Number(pct.toFixed(1))}
          aria-valuetext={`${value} of ${total} (${pctText})`}
          className="relative w-full h-2 rounded-full bg-white/[0.06] overflow-hidden"
        >
          <div
            className={`h-full rounded-full ${gradient} transition-all duration-1000 ease-out ${pct > 0 && pct < 100 ? "animate-progress-stripe" : ""}`}
            style={{ width: `${pct}%`, transitionDelay: `${delay + 300}ms` }}
          />
        </div>

        <div className="flex items-center justify-between mt-2.5">
          <p className="text-xs text-muted-foreground font-mono">{pctText} complete</p>
          {pct > 0 && (
            <div className="flex items-center gap-1 text-emerald-400 text-xs">
              <TrendingUp className="w-3 h-3" aria-hidden="true" />
              <span className="font-medium">Active</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface StatCardsProps {
  completedSites: number;
  totalSites: number;
  completedPages: number;
  totalPages: number;
  diviCompletedSites: number;
  diviTotalSites: number;
  diviCompletedPages: number;
  diviTotalPages: number;
}

type CardConfig = Omit<StatCardProps, "delay"> & { key: string };

export default function StatCards({
  completedSites,
  totalSites,
  completedPages,
  totalPages,
  diviCompletedSites,
  diviTotalSites,
  diviCompletedPages,
  diviTotalPages,
}: StatCardsProps) {
  // Enfold cards were removed: every former Enfold site has migrated to Divi.
  // Cards come in Sites/Pages pairs, in this order.
  const cards: CardConfig[] = [
    {
      key: "all-sites",
      label: "All Sites Completed",
      value: completedSites,
      total: totalSites,
      icon: <Globe className="w-5 h-5 text-white" />,
      gradient: "bg-gradient-to-br from-blue-500 to-cyan-500",
      glowClass: "glow-blue",
    },
    {
      key: "all-pages",
      label: "All Pages Completed",
      value: completedPages,
      total: totalPages,
      icon: <Globe className="w-5 h-5 text-white" />,
      gradient: "bg-gradient-to-br from-blue-600 to-cyan-600",
      glowClass: "glow-blue",
    },
    {
      key: "divi-sites",
      label: "Divi Sites Completed",
      value: diviCompletedSites,
      total: diviTotalSites,
      icon: <Palette className="w-5 h-5 text-white" />,
      gradient: "bg-gradient-to-br from-emerald-500 to-teal-500",
      glowClass: "glow-emerald",
    },
    {
      key: "divi-pages",
      label: "Divi Pages Completed",
      value: diviCompletedPages,
      total: diviTotalPages,
      icon: <Palette className="w-5 h-5 text-white" />,
      gradient: "bg-gradient-to-br from-emerald-600 to-teal-600",
      glowClass: "glow-emerald",
    },
  ];

  return (
    <section aria-label="Completion summary" className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {cards.map(({ key, ...card }, i) => (
          <StatCard key={key} {...card} delay={200 + i * 50} />
        ))}
      </div>
    </section>
  );
}
