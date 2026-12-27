import { api } from "../api";
import type { ActivityItem, ChannelView, DashboardData, DecisionArea, NodeSummary, PriceInfo } from "../types";
import { sats, satsCompact, timeAgo } from "../format";
import { usePolledData } from "../usePolledData";
import { STATE_CHIP, autopilotTileFoot, shortStatus } from "../autopilotView";
import { openNode } from "../nodeNav";
import { todoItems } from "../todoView";
import { Fold } from "./Fold";
import { SetupWizard } from "./SetupWizard";
import { SummaryBar } from "./SummaryBar";
import { HealthScore } from "./HealthScore";
import { PnlOverview } from "./PnlOverview";
import { LiquidityMap } from "./LiquidityMap";
import { SellingTile } from "./SellingTile";
import { TopChannelsTile } from "./TopChannelsTile";
import { activitySub, activityTitle, foldActivity } from "../analyticsView";
import { SuggestedPeersTile } from "./SuggestedPeersTile";

function signed(value: number): string {
  return `${value < 0 ? "−" : "+"}${sats(Math.abs(value))}`;
}

/** Rows the activity feed shows. */
const ACTIVITY_ROWS = 7;

/** "Routed · A → B": what it was quieter than between whom. */
function ActivityName({ text }: { text: string }) {
  const cut = text.indexOf(" · ");
  if (cut < 0) return <>{text}</>;
  return (
    <>
      <span className="feed-kind">{text.slice(0, cut)}</span> {text.slice(cut + 3)}
    </>
  );
}

function RecentActivity({ items }: { items: ActivityItem[] }) {
  const rows = foldActivity(items, ACTIVITY_ROWS);
  return (
    <section className="panel mini ov-activity">
      <div className="panel-head"><h2>Recent activity</h2></div>
      {rows.length === 0 ? (
        <p className="muted empty">Nothing yet — forwards and payments will show here.</p>
      ) : (
        <div className="feed">
          {rows.map((a, i) => (
            <div className="feed-row" key={`${a.at}-${i}`}>
              <span className={`feed-dot k-${a.kind}`} />
              <div className="feed-main">
                <span className="feed-title">
                  <ActivityName text={activityTitle(a)} />
                  {a.count > 1 ? <span className="feed-count"> ×{a.count}</span> : null}
                </span>
                <span className="feed-sub">{activitySub(a, satsCompact)}</span>
              </div>
              <span className={`feed-amt ${a.amountSats >= 0 ? "pos" : "neg"}`}>{signed(a.amountSats)}</span>
              <span className="feed-time">{timeAgo(a.at)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * What needs you today, each line leading to where it is dealt with. With
 * nothing to do it says so: the page's first question has an answer either way.
 */
function WhatNeedsYou({
  d,
  channels,
  onNavigate,
}: {
  d: DashboardData;
  channels?: ChannelView[] | null;
  onNavigate?: (tab: string, sub?: string) => void;
}) {
  // A warning stands above the page (AlertsBar): no all-clear beneath it.
  // The notes are lines of this list.
  const alerts = usePolledData(api.alerts, 60_000).data ?? [];
  const { todo } = todoItems(d, channels, Date.now(), alerts);
  return (
    <section className="panel todo">
      {todo.length === 0 ? (
        <p className="todo-none">
          <span className="todo-ok" aria-hidden>
            ✓
          </span>{" "}
          {alerts.length > 0 ? "Nothing else needs you right now." : "Nothing needs you right now."}
        </p>
      ) : (
        <>
          <h2>What needs you</h2>
          <ul className="todo-list">
            {todo.map((it) => (
              <li key={it.key}>
                <button
                  type="button"
                  className={`todo-item ${it.warn ? "warn" : ""}`}
                  onClick={() => {
                    if (it.node) openNode(it.node);
                    else if (it.tab) onNavigate?.(it.tab, it.sub);
                  }}
                >
                  <span>
                    {it.text}
                    {it.more ? <small>{it.more}</small> : null}
                  </span>
                  {it.node || it.tab ? (
                    <span className="go" aria-hidden>
                      ↗
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** What the Overview says when its data couldn't be loaded — with what it
 *  still shows, and from when. */
export function dashStaleText(error: string, updatedAt: number | null): string {
  return updatedAt
    ? `Couldn't refresh the overview (${error}) — the figures below are from ${new Date(updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`
    : `Couldn't load the overview's figures (${error}).`;
}

/** What the last run did, for the tile that is called Autopilot already.
 *  (A run that failed is a line of the list above it instead.) */
export function lastRunNews(d: DashboardData): string | null {
  const news = todoItems(d, null).footnote?.replace(/^Autopilot /, "") ?? null;
  return news && news.charAt(0).toUpperCase() + news.slice(1);
}

/** The areas by the names the Autopilot tab gives them. */
const TILE_LABEL: Partial<Record<DecisionArea, string>> = { fees: "Fees", rebalance: "Rebalancing", channels: "New channels", magma: "Selling" };

/** The Autopilot tile: each area on or off and, compactly, what it last
 *  decided (D16) — "waiting", "deferred", "blocked" in words, not only a
 *  badge; the full reason is one click away on the Autopilot tab. */
function AutopilotStatus({ a, lastRun, onOpen }: { a: DashboardData["autopilot"]; lastRun: string | null; onOpen?: () => void }) {
  const rows: [DecisionArea, boolean][] = [
    ["fees", a.fees],
    ["rebalance", a.rebalance],
    ["channels", a.channel],
    ["magma", a.sell],
  ];
  return (
    <section
      className="panel mini clickable"
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onOpen?.()}
      title="Open Autopilot"
    >
      <div className="panel-head"><h2>Autopilot</h2><span className="tile-go" aria-hidden>↗</span></div>
      <div className="ap-rows">
        {rows.map(([area, on]) => {
          // What it decided — for an area that is on (an area that is off
          // just says OFF).
          const s = on ? a.status?.[area] : undefined;
          const chip = s && s.state !== "off" ? STATE_CHIP[s.state] : null;
          return (
            <div className="ap-row" key={area}>
              <span>{TILE_LABEL[area]}</span>
              <span className="ap-row-state">
                {chip ? <span className={`ap-state t-${chip.tone}`}>{chip.label}</span> : <span className={`ap-badge ${on ? "on" : "off"}`}>{on ? "on" : "off"}</span>}
              </span>
              {s && s.state !== "off" && s.state !== "idle" && s.state !== "not_run" ? <span className="ap-row-why">{shortStatus(s.text)}</span> : null}
            </div>
          );
        })}
      </div>
      <div className="ap-foot">{lastRun ?? autopilotTileFoot(a)}</div>
    </section>
  );
}

export function Overview({
  node,
  channels,
  price,
  onNavigate,
}: {
  node: NodeSummary;
  channels?: ChannelView[] | null;
  price?: PriceInfo | null;
  onNavigate?: (tab: string, sub?: string) => void;
}) {
  // Every minute while the page is visible. A failed load is said — the
  // KPIs, digest and activity no longer vanish without a word.
  const polled = usePolledData(api.dashboard, 60_000);
  const dash = polled.data;

  return (
    <div className="overview">
      <SetupWizard onChanged={polled.refresh} />
      <SummaryBar node={node} price={price} />
      {polled.error ? (
        <p className="banner error">
          {dashStaleText(polled.error, polled.updatedAt)}{" "}
          <button className="linklike" onClick={polled.refresh}>
            Try again
          </button>
        </p>
      ) : null}
      {/* What it earns, large; beside it what needs someone and what runs by
          itself. Then the business in three tiles, selling first. */}
      <div className="ov-main">
        <PnlOverview price={price} d={dash} />
        <div className="ov-side">
          {dash ? <WhatNeedsYou d={dash} channels={channels} onNavigate={onNavigate} /> : null}
          {dash ? <AutopilotStatus a={dash.autopilot} lastRun={lastRunNews(dash)} onOpen={() => onNavigate?.("autopilot")} /> : null}
        </div>
      </div>
      <div className="ov-tiles">
        <SellingTile onOpen={() => onNavigate?.("market", "sell")} />
        <TopChannelsTile onOpen={() => onNavigate?.("analytics", "pnl")} />
        <HealthScore />
      </div>
      {dash ? (
        <div className="ov-main">
          <RecentActivity items={dash.activity} />
          <SuggestedPeersTile onOpen={() => onNavigate?.("channels", "open")} />
        </div>
      ) : null}
      {channels ? (
        <Fold id="ov-map" title="Liquidity map">
          <LiquidityMap channels={channels} />
        </Fold>
      ) : null}
    </div>
  );
}
