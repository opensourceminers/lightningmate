import { useEffect, useState } from "react";
import { api } from "../api";
import type { DashboardData, PnlSummary, PriceInfo } from "../types";
import { fiat, sats, satsCompact } from "../format";
import { useCountUp } from "../useCountUp";
import { noForwardsIn7d, pnlCostParts, pnlSpendLines, rollingForwardsLine } from "../analyticsView";
import { leaseBenchmarkLine } from "../magmaView";
import { pctFromPpm } from "../yieldView";
import { IncomeChart } from "./IncomeChart";
import { InfoTip } from "./InfoTip";
import { Skeleton } from "./Skeleton";

const WINDOWS: { label: string; days: number }[] = [
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
  { label: "1y", days: 365 },
  { label: "All", days: 36_500 },
];

const signed = (v: number): string => (v < 0 ? `−${sats(Math.abs(v))}` : `+${sats(v)}`);

/** What the node earns: the net, the income over time, and what it is made
 *  of — routing, leases sold, every cost, and the yield on the coins in it. */
export function PnlOverview({ price, d }: { price?: PriceInfo | null; d?: DashboardData | null }) {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<PnlSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .pnl(days)
      .then((p) => !cancelled && (setData(p), setError(null)))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [days]);

  const net = data?.netProfitSats ?? 0;
  const animatedNet = useCountUp(net);

  // Every cost the window had: opens, rebalancing (every tool's), closes
  // (worked out from the transactions — they read 0 for every node),
  // inbound bought on Magma and the service fee.
  const costParts = data ? pnlCostParts(data) : [];
  const paid = costParts.filter((c) => c.sats > 0);
  const totalCost = data?.totalCostSats ?? 0;
  const closes = costParts.find((c) => c.key === "close");
  const costNotes = data ? [...costParts.map((c) => `${c.label}: ${sats(c.sats)} sat${c.note ? ` (${c.note})` : ""}.`), ...pnlSpendLines(data).map((l) => `${l}.`), ...(data.notes ?? []).map((n) => `${n}.`)] : [];
  const winLabel = data ? (data.windowDays >= 36_500 ? "all time" : `${data.windowDays} days`) : "";
  const netFiat = data && price ? fiat(net, price.btcPrice, price.currency) : null;
  // What leasing on Magma would earn THIS node, live — or that it can't sell
  // there yet (D12). Never a constant.
  const bench = d ? leaseBenchmarkLine(d.leaseBenchmark) : null;
  // Routing alive? A collapse shows at once as 24h/7d going to zero.
  const quiet = d ? noForwardsIn7d(d) : false;

  return (
    <section className="panel pnl">
      <div className="panel-head">
        <h2>Earnings</h2>
        <div className="seg">
          {WINDOWS.map((w) => (
            <button key={w.days} className={`seg-btn ${days === w.days ? "active" : ""}`} onClick={() => setDays(w.days)}>
              {w.label}
            </button>
          ))}
        </div>
      </div>

      {error ? <p className="banner error">{error}</p> : null}

      {data ? (
        <>
          <div className="pnl-top">
            <div className={`pnl-net-value ${net >= 0 ? "pos" : "neg"}`}>
              {signed(Math.round(animatedNet))} <span className="pnl-unit">sat</span>
            </div>
            <span className="muted">
              net, {winLabel}
              {netFiat ? ` · ≈ ${netFiat}` : ""}
            </span>
          </div>

          <IncomeChart spans={data.income ?? []} />

          <div className="strip pnl-facts">
            <div>
              <span className="an-card-label">
                <i className="pnl-d rev" />
                Routing
              </span>
              <div className="an-card-val">
                {sats(data.routingRevenueSats)} <span className="offer-unit">sat</span>
              </div>
              <div className="an-card-sub">
                {data.forwardCount.toLocaleString("en-US")} forwards · {satsCompact(data.routedSats ?? 0)} sat
              </div>
              {d ? <div className={`an-card-sub ${quiet ? "kpi-alert" : ""}`}>{rollingForwardsLine(d)}</div> : null}
            </div>
            <div>
              <span className="an-card-label">
                <i className="pnl-d rev-magma" />
                Leases sold
              </span>
              <div className="an-card-val">
                {sats(data.magmaRevenueSats)} <span className="offer-unit">sat</span>
              </div>
              <div className="an-card-sub">
                {data.magmaSaleCount} {data.magmaSaleCount === 1 ? "channel" : "channels"}
              </div>
            </div>
            <div>
              <span className="an-card-label">
                Costs
                {costNotes.length ? (
                  <InfoTip label="What the costs are">
                    {costNotes.map((n) => (
                      <span className="info-line" key={n}>
                        {n}
                      </span>
                    ))}
                  </InfoTip>
                ) : null}
              </span>
              <div className="an-card-val">
                {totalCost > 0 ? `−${sats(totalCost)}` : "0"} <span className="offer-unit">sat</span>
              </div>
              <div className="an-card-sub">{paid.length ? paid.map((c) => `${c.label} ${sats(c.sats)}`).join(" · ") : "no opens or rebalancing"}</div>
              {data.channelCloseUnknownCount && closes?.note ? <div className="an-card-sub">{closes.note}</div> : null}
            </div>
            {d ? (
              <div title={`Fees of the last ${d.windowDays} days, for a year, before costs: ${d.yieldPpmYear.toLocaleString("en-US")} ppm`}>
                <span className="an-card-label">
                  Routing yield
                  {d.leaseBenchmark?.text ? <InfoTip text={d.leaseBenchmark.text} label="About this comparison" /> : null}
                </span>
                <div className="an-card-val">
                  {pctFromPpm(d.yieldPpmYear)} <span className="offer-unit">% a year</span>
                </div>
                <div className="an-card-sub">
                  on {satsCompact(d.ownCapitalSats)} sat in channels
                  {d.netYieldPpmYear !== undefined && d.rebalanceFeesSats ? ` · ${pctFromPpm(d.netYieldPpmYear)}% after rebalancing` : ""}
                </div>
                {d.leaseBenchmark?.status === "eligible" && d.leaseBenchmark.aprPct !== null ? (
                  <div className="an-card-sub">a Magma lease: ≈ {d.leaseBenchmark.aprPct}%</div>
                ) : bench ? (
                  <div className="an-card-sub">{bench}</div>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      ) : error ? null : (
        <>
          <Skeleton width={170} height={32} />
          <div style={{ height: 16 }} />
          <Skeleton height={150} radius={6} />
          <div style={{ height: 16 }} />
          <Skeleton height={70} radius={6} />
        </>
      )}
    </section>
  );
}
