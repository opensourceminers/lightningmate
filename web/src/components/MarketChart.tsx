import { useEffect, useRef, useState } from "react";
import type { MarketSale } from "../types";
import { satsCompact } from "../format";
import { againstYou, saleShare, type AskedPrice } from "../marketChart";

const H = 190;
const PAD = { top: 10, right: 78, bottom: 22, left: 44 };
const DAY = 86_400_000;

/**
 * What other sellers' leases sold for, against this offer's price for a
 * channel of the same size: above the line they were dearer, below it cheaper.
 * (Their plain ppm can't be compared: a base fee weighs more on a small one.)
 */
export function MarketChart({ sales, you, days }: { sales: MarketSale[]; you: AskedPrice; days: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const o = new ResizeObserver(([e]) => setWidth(Math.max(260, Math.round(e.contentRect.width))));
    o.observe(el);
    return () => o.disconnect();
  }, []);

  const { dearer, cheaper } = againstYou(sales, you);
  const [lo, hi] = [0.5, 1.5];
  const now = Date.now();
  const x = (t: number) => PAD.left + (1 - (now - t) / (days * DAY)) * (width - PAD.left - PAD.right);
  const y = (share: number) => PAD.top + ((hi - Math.min(hi, Math.max(lo, share))) / (hi - lo)) * (H - PAD.top - PAD.bottom);
  const dots = sales.map((s) => ({ s, share: saleShare(s, you), cx: x(s.at) })).map((d) => ({ ...d, cy: y(d.share) }));
  const near = (ev: { clientX: number; clientY: number }) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    let best = -1;
    let dist = 28 ** 2;
    dots.forEach((d, i) => {
      const m = (d.cx - (ev.clientX - r.left)) ** 2 + (d.cy - (ev.clientY - (r.bottom - H))) ** 2;
      if (m < dist) [best, dist] = [i, m];
    });
    setAt(best < 0 ? null : best);
  };
  const hit = at === null ? null : dots[at];
  const dayLabel = (n: number) => new Date(now - n * DAY).toLocaleDateString("en-US", { month: "short", day: "numeric" });

  return (
    <div>
      <p className="mc-line">
        <b>
          {dearer} of {sales.length}
        </b>{" "}
        leases sold in the last {days} days were dearer than yours, {cheaper} cheaper.
      </p>
      <div className="mc-legend">
        <span>
          <i style={{ background: "var(--theirs)" }} />
          sold dearer than your price
        </span>
        <span>
          <i style={{ background: "#6b7280" }} />
          sold cheaper
        </span>
      </div>
      <div className="mc" ref={box} onPointerMove={near} onPointerDown={near} onPointerLeave={() => setAt(null)}>
        <svg viewBox={`0 0 ${width} ${H}`} height={H} role="img" aria-label={`${dearer} of ${sales.length} leases sold dearer than your price, ${cheaper} cheaper`}>
          {[1.5, 1.25, 0.75, 0.5].map((v) => (
            <g key={v}>
              <line x1={PAD.left} x2={width - PAD.right} y1={y(v)} y2={y(v)} stroke="var(--line-soft)" />
              <text x={PAD.left - 8} y={y(v) + 4} textAnchor="end">
                {v > 1 ? "+" : "−"}
                {Math.round(Math.abs(v - 1) * 100)}%
              </text>
            </g>
          ))}
          <text x={PAD.left} y={H - 4}>
            {dayLabel(days)}
          </text>
          <text x={(PAD.left + width - PAD.right) / 2} y={H - 4} textAnchor="middle">
            {dayLabel(days / 2)}
          </text>
          <text x={width - PAD.right} y={H - 4} textAnchor="end">
            today
          </text>
          {dots.map((d, i) => (
            <circle key={i} cx={d.cx} cy={d.cy} r={i === at ? 6 : 4.5} fill={d.share >= 1 ? "var(--theirs)" : "#6b7280"} stroke="var(--panel)" strokeWidth="1.5" />
          ))}
          <line x1={PAD.left} x2={width - PAD.right} y1={y(1)} y2={y(1)} stroke="var(--accent)" strokeWidth="2" />
          <text className="mc-you" x={width - PAD.right + 8} y={y(1) + 4}>
            your price
          </text>
        </svg>
        {hit ? (
          <div className="mc-tip" style={{ left: Math.min(width - 100, Math.max(90, hit.cx)), top: hit.cy + (box.current ? box.current.clientHeight - H : 0) }}>
            {satsCompact(hit.s.sizeSat)} channel at {hit.s.ppm.toLocaleString("en-US")} ppm
            <span className="muted">
              {Math.abs(hit.share - 1) < 0.005 ? "at your price" : `${Math.round(Math.abs(hit.share - 1) * 100)}% ${hit.share > 1 ? "dearer" : "cheaper"} than yours`} ·{" "}
              {new Date(hit.s.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
