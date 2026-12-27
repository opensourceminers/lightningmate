import { useEffect, useState } from "react";
import { api } from "../api";
import { sats, satsCompact, timeAgo } from "../format";
import { EMPTY_REPORT_VIEW, reportErrorText, reportLoaded, reportRefreshFailed, sharedMagmaReport, type ReportView } from "../magmaReport";
import { useVisibleInterval } from "../usePolledData";
import type { MyOrder } from "../types";
import { orderStatusLabel } from "../magmaView";
import { ConnectAmbossButton } from "./SettingsLink";

const REFRESH_MS = 5 * 60_000;

/** Selling at a glance: the offer's price against the market's, what is
 *  listed, what it brought and the newest order. All of it is under
 *  Market → Sell. */
export function SellingTile({ onOpen }: { onOpen?: () => void }) {
  const [connected, setConnected] = useState<boolean | null>(null);
  const [view, setView] = useState<ReportView>(EMPTY_REPORT_VIEW);
  const [last, setLast] = useState<MyOrder | null>(null);
  const load = () =>
    api
      .ambossStatus()
      .then(async (s) => {
        setConnected(s.connected);
        if (!s.connected) return;
        void api.ambossMyOrders().then((o) => setLast(o.orders[0] ?? null), () => undefined);
        setView(reportLoaded(await sharedMagmaReport(REFRESH_MS / 2)));
      })
      .catch((e) => setView((v) => reportRefreshFailed(v, e)));
  useEffect(() => void load(), []);
  useVisibleInterval(() => void load(), REFRESH_MS);

  const rec = view.report;
  const r0 = rec?.sell.recommendations.find((r) => r.current) ?? rec?.sell.recommendations[0] ?? null;
  const yours = r0?.current?.effectiveFeePpm ?? null;
  const market = r0?.clearing?.medianPpm ?? null;
  const a = rec?.analytics;
  const listed = a ? a.offersActive > 0 : false;
  const error = reportErrorText(view);

  return (
    <section
      className="panel mini clickable sell-tile"
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onOpen?.()}
      title="Open Market → Sell"
    >
      <div className="panel-head">
        <h2>Selling</h2>
        {rec ? <span className={`offer-state ${listed ? "on" : "off"}`}>{listed ? "offer active" : "no active offer"}</span> : null}
        <span className="tile-go" aria-hidden>↗</span>
      </div>
      {connected === false ? (
        <div className="tile-none">
          <p className="muted">Sell channels on Magma: a lease usually brings more than routing. It needs your Amboss key.</p>
          {/* (Its own way: not the tile's click to Market → Sell.) */}
          <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
            <ConnectAmbossButton small />
          </span>
        </div>
      ) : !rec ? (
        <div className="tile-none">
          <p className="muted">{error ?? "Reading the market…"}</p>
        </div>
      ) : (
        <>
          <div className="tile-hero">
            <b>{yours !== null ? sats(yours) : "—"}</b> <span className="offer-unit">ppm</span>
            <span className="tile-hero-sub">
              {yours === null
                ? market !== null
                  ? `leases sell for ${sats(market)} ppm`
                  : "no price yet"
                : market !== null && market > 0
                  ? `${Math.round((yours / market) * 100)}% of what leases sell for (${sats(market)})`
                  : "the market’s price is unknown"}
            </span>
          </div>
          <dl className="tile-facts">
            <div>
              <dt>Listed</dt>
              <dd>{satsCompact(a?.availableSat ?? 0)} sat</dd>
            </div>
            <div>
              <dt>Sold in 30 days</dt>
              <dd>
                {a?.filledOrders30d ?? 0} <span className="muted">· {a?.filledOrdersAllTime ?? 0} in all</span>
              </dd>
            </div>
            <div>
              <dt>Earned after costs</dt>
              <dd>{sats(a?.netProfitSat ?? 0)} sat</dd>
            </div>
            {r0 ? (
              <div>
                <dt>One sale nets</dt>
                <dd>{sats(r0.economics.netLeaseProfitSat)} sat</dd>
              </div>
            ) : null}
            <div>
              <dt>Seller score</dt>
              <dd>{a?.mySellerScore != null ? a.mySellerScore.toFixed(1) : "—"}</dd>
            </div>
            {last ? (
              <div>
                <dt>Last order</dt>
                <dd title={orderStatusLabel(last.status, last.side, last.opensItself)}>
                  {satsCompact(last.sizeSats)} sat <span className="muted">· {timeAgo(last.createdAt)}</span>
                </dd>
              </div>
            ) : null}
          </dl>
          {error ? <p className="muted small">{error}</p> : null}
        </>
      )}
    </section>
  );
}
