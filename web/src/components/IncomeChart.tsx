import { useEffect, useRef, useState } from "react";
import type { PnlSummary } from "../types";
import { sats } from "../format";
import { niceTop, runningTotals } from "../incomeChart";

type Span = PnlSummary["income"][number];

const MIN_H = 176;
const PAD = { top: 12, right: 2, bottom: 22, left: 50 };
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/**
 * How the window's income came together: routing and leases sold, added up
 * over time. (A bar a day can't show both: one lease is worth weeks of
 * routing and flattens every other day. The single days are in the tip, and
 * the routing ones under Analytics.) Costs are not in it: they stand below.
 */
export function IncomeChart({ spans }: { spans: Span[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 760, h: MIN_H });
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const o = new ResizeObserver(([e]) => setSize({ w: Math.max(240, Math.round(e.contentRect.width)), h: Math.max(MIN_H, Math.floor(e.contentRect.height)) }));
    o.observe(el);
    return () => o.disconnect();
  }, []);

  const { routing, all } = runningTotals(spans);
  const total = all[all.length - 1] ?? 0;
  if (total === 0) return <p className="muted income-none">No income in this window yet.</p>;

  const { w, h } = size;
  const top = niceTop(total);
  const plotW = w - PAD.left - PAD.right;
  const base = h - PAD.bottom;
  const plotH = base - PAD.top;
  const n = spans.length;
  const x = (i: number) => PAD.left + (i / n) * plotW;
  const y = (v: number) => base - (v / top) * plotH;
  const line = (v: number[]) => v.map((t, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(t).toFixed(1)}`).join("");
  const back = (v: number[]) => [...v.keys()].reverse().map((i) => `L${x(i).toFixed(1)} ${y(v[i]).toFixed(1)}`).join("");
  const zero = all.map(() => 0);
  const leases = total > routing[n];
  const pick = (ev: { clientX: number }) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const i = Math.floor(((ev.clientX - r.left - PAD.left) / plotW) * n);
    setAt(i >= 0 && i < n ? i : null);
  };
  const hit = at === null ? null : spans[at];

  return (
    <div className="mc income" ref={box} onPointerMove={pick} onPointerDown={pick} onPointerLeave={() => setAt(null)}>
      <svg viewBox={`0 0 ${w} ${h}`} height={h} role="img" aria-label={`Income added up over the window: ${sats(routing[n])} sat from routing${leases ? `, ${sats(total - routing[n])} sat from leases sold` : ""}`}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={PAD.left} x2={w - PAD.right} y1={y(top * f)} y2={y(top * f)} stroke={f === 0 ? "var(--line)" : "var(--line-soft)"} />
            <text x={PAD.left - 10} y={y(top * f) + 4} textAnchor="end">
              {sats(top * f)}
            </text>
          </g>
        ))}
        <path d={`${line(routing)}${back(zero)}Z`} fill="var(--income)" fillOpacity="0.2" />
        {leases ? <path d={`${line(all)}${back(routing)}Z`} fill="var(--lease)" fillOpacity="0.22" /> : null}
        {/* (Routing on top: before the first lease both are one line, and that is routing's.) */}
        {leases ? <path d={line(all)} fill="none" stroke="var(--lease)" strokeWidth="2" strokeLinejoin="round" /> : null}
        <path d={line(routing)} fill="none" stroke="var(--income)" strokeWidth="2" strokeLinejoin="round" />
        {hit && at !== null ? (
          <g>
            <line x1={x(at + 1)} x2={x(at + 1)} y1={PAD.top} y2={base} stroke="var(--faint)" />
            <circle cx={x(at + 1)} cy={y(routing[at + 1])} r="4" fill="var(--income)" stroke="var(--panel)" strokeWidth="2" />
            {leases ? <circle cx={x(at + 1)} cy={y(all[at + 1])} r="4" fill="var(--lease)" stroke="var(--panel)" strokeWidth="2" /> : null}
          </g>
        ) : null}
        <text x={PAD.left} y={h - 4}>
          {day(spans[0].from)}
        </text>
        <text x={PAD.left + plotW / 2} y={h - 4} textAnchor="middle">
          {day(spans[Math.floor(n / 2)].from)}
        </text>
        <text x={w - PAD.right} y={h - 4} textAnchor="end">
          today
        </text>
      </svg>
      {hit && at !== null ? (
        <div className="mc-tip" style={{ left: Math.min(w - 110, Math.max(110, x(at + 1))), top: y(all[at + 1]) }}>
          {sats(all[at + 1])} sat by {day(hit.to)}
          <span className="muted">
            +{sats(hit.routingSats)} from {hit.forwards} forwards{hit.leaseSats > 0 ? ` · +${sats(hit.leaseSats)} from leases` : ""} since {day(hit.from)}
          </span>
        </div>
      ) : null}
    </div>
  );
}
