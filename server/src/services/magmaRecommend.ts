import { getChainBalance, type AuthenticatedLnd } from "lightning";
import { getChannelsView } from "./channels.js";
import { CLOSE_TX_VBYTES, OPEN_TX_VBYTES, nodeCapitalYield, onchainCosts } from "./nodeEconomics.js";
import { getFlowSummary } from "./forwards.js";
import { getOwnPubkey } from "./node.js";
import { computeNodeNeed, type NodeNeed } from "./suggestRecommend.js";
import { saleFeeConfig } from "./serviceFee.js";
import { getMarket, type MagmaOffer } from "./amboss.js";
import { getMyOffers, getMyOrders, waitingOnYou, type MyOffer, type MyOrder } from "./magmaApi.js";
import { standardChannelId } from "./leases.js";
import { errorText as errorMessage } from "./errorText.js";
import {
  ambossFeeOf,
  clearingAt,
  demandFor,
  magmaHistoryAgeHours,
  marketActivity,
  marketPrice,
  medianOrderSize,
  popularLeaseBlocks,
  purchasesSeen,
  refreshMagmaHistory,
  salesBehind,
  standardLeaseBlocks,
  keptLeaseBlocks,
  COMMON_LEASE_BLOCKS,
  DEFAULT_LEASE_BLOCKS,
  type ClearingStats,
  type MarketSale,
  type MarketPrice,
  type OwnOrder,
  type OwnSale,
} from "./magmaHistory.js";
import {
  CHEAPER_TOLERANCE,
  DEARER_TOLERANCE,
  linePpmAt,
  modeLevels,
  nextSearch,
  priceGap,
  priceLevels,
  searchFrom,
  seenAtLevel,
  SEARCH_FLOOR,
  whyNoLower,
  type PriceSearch,
  type PriceSpan,
  type PricingMode,
  type SearchLook,
} from "./magmaPricing.js";
import { cachedPublicBook } from "./magmaEligibility.js";
import type { OfferFeeCaps } from "./leaseCaps.js";

/**
 * Magma v2 — a profit-aware recommendation layer on top of the existing Magma
 * marketplace code. It does NOT execute anything: no updateOffer, no auto open/
 * close. It answers the questions that actually make (or lose) money when you
 * lease out liquidity:
 *
 *   Should I sell liquidity at all, given my node's need?
 *   At what price — competitive for my size band AND seller score?
 *   Does the lease yield actually beat what that capital earns me routing?
 *   Is my live offer underpriced (leaving money on the table) or so dear it
 *   won't fill? Should an exhausted offer relist at today's price, not yesterday's?
 *
 * 100% local + Amboss: my offers/orders, my seller score, my LND balances and
 * forwards, the live order book — and, since the Magma rework, Amboss's real
 * completed-order history (services/magmaHistory.ts). Prices are set against
 * what leases ACTUALLY SOLD for, not against what other sellers are asking.
 * Amboss picks the seller of a purchase, and price is part of the pick: an
 * offer above the market's price sells next to nothing (measured on the first
 * live seller, magmaPricing.ts) — so an offer starts just under it and looks
 * for the price it sells at. No ML, no execution.
 */

export interface MagmaV2Config {
  blocksPerYear: number;
  serviceFeeRate: number;
  defaultOpenCostSat: number;
  defaultCloseCostSat: number;
  includeCloseCost: boolean;
  /** Approx on-chain tx size to cost the open/close from the live fee rate. */
  openTxVbytes: number;
  closeTxVbytes: number;
  /** Lease must out-yield routing by at least this ratio to be worth selling. */
  minLeaseVsRoutingRatio: number;
  defaultRoutingOpportunityPpmPerYear: number;
  minNetLeaseProfitSat: number;
  minSellSizeSat: number;
  maxSellSizeSat: number;
  onchainReserveSat: number;
  defaultMinBlockLength: number;
  sellPricingMode: PricingMode;
  /** The autopilot sets the price of this node's offers (selling and
   *  auto-price on) — all but the operator's (operatorOfferIds): it looks for
   *  the price each one sells at (magmaPricing nextSearch). */
  autoPrice: boolean;
  /** Where each offer's search stands, and what it learns from: when each
   *  offer was for sale and at which price (the autopilot keeps both) — and
   *  the longest time between two looks that such a record bridges. */
  priceSearch: Record<string, PriceSearch>;
  priceLog: Record<string, PriceSpan[]>;
  lookGapMs: number;
  minFeeRatePpm: number;
  maxFeeRatePpm: number;
  minRepriceDeltaPpm: number;
  relativeRepriceThreshold: number;
  buyDesiredSizeSat: number;
  /** The routing-fee promise this node's offers carry (D7, leaseCaps.ts) —
   *  part of every recommended offer. Null: none (the engine alone). */
  offerFeeCaps: OfferFeeCaps | null;
  /** Auto-size is on (and selling): the autopilot gives every offer whose
   *  terms aren't the operator's its size window (autoSizedWindow) and, where
   *  its lease is one no order uses, the standard one. Every offer — managed
   *  or not — is priced for the lease it keeps (keptLeaseBlocks). */
  autoSizeLease: boolean;
  /** Auto-relist is on. Off: what a sale took is not listed again, and
   *  auto-size widens no window past what is still listed (autoSizedWindow). */
  autoRelist: boolean;
  /** Offers whose terms the operator took over (OfferControl.manual): the
   *  autopilot leaves their lease alone, whatever auto-size says. */
  operatorOfferIds: string[];
  /** Offers whose size floor stays up for now (autoSizedWindow's holdFloor): the
   *  engine prices the window the upkeep will really write. */
  heldFloorOfferIds: string[];
  /** Orders are pending: the upkeep moves no offer's window (nor is it priced
   *  for one it won't get), and no search takes a step. */
  windowsHeld: boolean;
  /** What the order lane can sell in one channel right now
   *  (Autopilot.sellCapital: the wallet after the reserve and the coins
   *  promised to orders, within what the deploy cap has left). Null: not
   *  known — the wallet after the reserve stands in. */
  sellableNowSat: number | null;
  /** What it could sell in all, in as many channels as buyers want (the
   *  same figure without the largest channel's limit). Null: not known. */
  listableNowSat: number | null;
  /** Does the order lane open this paid order's channel itself
   *  (MagmaDesk.opensItself)? Such an order isn't waiting on you. */
  laneOpens: (orderId: string) => boolean;
  /** The on-chain fee rate (sat/vB) LND last gave an estimate for (the
   *  autopilot keeps it with the order lane's floor, saleFeeFloor). Used
   *  while LND gives none: the lane goes on with its last known floor, and
   *  the engine must cost a channel at the same rate. Null: never known. */
  lastKnownFeePerVbyte: number | null;
}

export const MAGMA_V2_DEFAULTS: MagmaV2Config = {
  blocksPerYear: 52_560,
  serviceFeeRate: 0.01, // fallback; overridden by the live LM_SELL_FEE_BPS config
  defaultOpenCostSat: 1_000,
  defaultCloseCostSat: 500,
  includeCloseCost: true,
  openTxVbytes: 175,
  closeTxVbytes: 150,
  minLeaseVsRoutingRatio: 1.2,
  defaultRoutingOpportunityPpmPerYear: 10_000,
  minNetLeaseProfitSat: 500,
  minSellSizeSat: 1_000_000,
  maxSellSizeSat: 10_000_000,
  onchainReserveSat: 250_000,
  defaultMinBlockLength: DEFAULT_LEASE_BLOCKS,
  sellPricingMode: "balanced",
  autoPrice: false,
  priceSearch: {},
  priceLog: {},
  lookGapMs: 6 * 3_600_000,
  minFeeRatePpm: 1,
  maxFeeRatePpm: 50_000,
  minRepriceDeltaPpm: 25,
  relativeRepriceThreshold: 0.1,
  // (No seller-score premium or discount. What a node's score is worth on the
  // market can't be read off; the search finds the price it sells at.)
  buyDesiredSizeSat: 2_000_000,
  offerFeeCaps: null,
  autoSizeLease: false,
  autoRelist: true,
  operatorOfferIds: [],
  heldFloorOfferIds: [],
  windowsHeld: false,
  sellableNowSat: null,
  listableNowSat: null,
  laneOpens: () => false,
  lastKnownFeePerVbyte: null,
};

/**
 * How many listed offers a price may be read from when there is no sale
 * history (segmentFor): with fewer, the market's price is not known.
 */
export const MIN_LISTED_SAMPLE = 5;
/**
 * The smallest channel worth offering, however cheap the chain is: 2 of 1,261
 * orders of half a year were smaller. (Below it the window's minimum only
 * followed every small move of the mempool.)
 */
export const SMALLEST_ORDER_SAT = 250_000;

/**
 * How far one step moves an offer's price when it is read from LISTED offers
 * (no sale history): a quarter of the price it has. Asks are prices nobody
 * has to pay, and anyone can list one.
 */
export const LISTED_MOVE_CAP = 0.25;
/**
 * How long the autopilot waits between two such steps. The cap alone bounded
 * one run, not the move: a run every 30 minutes took an offer from 2,966 to
 * 9,400 ppm in six runs on listings alone (review of P2 of the 2026-11
 * programme, R2-4). A quarter every six hours is ×2.4 a day at most.
 */
export const LISTED_MOVE_HOLD_MS = 6 * 3_600_000;

/**
 * What a price that the profit floor sets is written with: the floor plus
 * 5 %. The floor moves with the mempool; written exactly at it, every uptick
 * of the fee estimate was one more write to Amboss (review 2026-11-10,
 * OFFER-11: 6 writes in 12 runs while the estimate went from 10.0 to 10.5
 * sat/vB). With the margin an offer is rewritten upward once the floor has
 * passed its price, and downward as any price is: past the reprice threshold.
 */
export const PROFIT_FLOOR_MARGIN = 1.05;

export type MagmaSellOfferState =
  | "well_priced"
  | "underpriced"
  | "overpriced"
  | "below_profit_floor"
  | "do_not_list_unprofitable"
  | "do_not_list_uncompetitive"
  /** No sale history and too few comparable listed offers: what the market
   *  pays isn't known. The price stays (raised only when under the floor). */
  | "market_unknown"
  /** Sold out: less than its smallest order is left to buy. */
  | "exhausted"
  | "inactive";

export type MagmaBuyState =
  | "best_value"
  | "cheap_but_low_score"
  | "reliable_but_expensive"
  | "good_fit"
  | "size_mismatch";

export interface PricePoint {
  feeRatePpm: number;
  baseFeeSat: number;
  effectiveFeePpm: number;
  leaseApy: number;
}

export interface MagmaSellRecommendation {
  offerId: string | null;
  mode: "create" | "update" | "hold";
  state: MagmaSellOfferState;
  shouldReprice: boolean;
  repriceDirection: "up" | "down" | "none";
  /** How far the price may be from the recommendation, on the side it is on,
   *  before it is rewritten: the offer isn't touched for every small move of
   *  the market (ppm, at the representative size). */
  repriceThresholdPpm: number;
  /** What the recommendation asks, as a share of what the market pays (1 = as
   *  much). Null: no sale history to say what that is. */
  marketShare: number | null;
  /** The search for the price this offer sells at, as it stands after this
   *  look — the autopilot keeps it. Absent: its price isn't the autopilot's,
   *  or nothing says what the market pays. */
  search?: PriceSearch;
  /** What came of the price it has since the search's last step: purchases it
   *  could have served, and how many came to it — and why it goes no lower
   *  from here: a step more would be under the profit floor, or this is as low
   *  as any search goes. (Null: it may go lower; or, in "premium", it holds.) */
  seen?: { purchases: number; came: number; lowest: ReturnType<typeof whyNoLower> };
  current: { feeRatePpm: number; baseFeeSat: number; effectiveFeePpm: number } | null;
  /** The terms the offer should carry: the price, the lease that price is for
   *  (the one the offer carries after the next write: the standard 4320 —
   *  a minimum, so it serves longer leases too — or a longer one buyers use,
   *  kept on purpose), and the routing-fee promise (D7). Every price here
   *  (`pricing` too) is for `minBlockLength`. */
  recommended: PricePoint & {
    minBlockLength: number;
    sizeSat: number;
    feeRateCapPpm: number | null;
    baseFeeCapSats: number | null;
  };
  market: {
    sizeBand: string;
    segmentCount: number;
    fallbackLevel: "size_band" | "all_offers";
    p10: number;
    p25: number;
    median: number;
    p75: number;
    mySellerScore: number | null;
    segmentMedianScore: number;
    myRank: number | null;
  };
  economics: {
    sizeSat: number;
    leaseYears: number;
    leaseFeeSat: number;
    serviceFeeSat: number;
    openCostSat: number;
    closeCostSat: number;
    netLeaseProfitSat: number;
    leasePpmPerYear: number;
    leaseApy: number;
    routingOpportunityPpmPerYear: number | null;
    adjustedRoutingPpmPerYear: number;
    profitFloorEffectivePpm: number;
    beatsRouting: boolean;
  };
  /** Concrete price points for the UI buttons — for `recommended.minBlockLength`. */
  pricing: { fast: PricePoint; balanced: PricePoint; premium: PricePoint; profitFloor: PricePoint };
  /** What leases like this offer's sold for, at its representative size
   *  (Amboss's own fee not in it). Null: no sale history. */
  clearing: ClearingStats | null;
  reasons: string[];
  warnings: string[];
}

export interface MagmaBuyRecommendation {
  offerId: string;
  sellerPubkey: string;
  state: MagmaBuyState;
  valueScore: number;
  effectiveCostPpm: number;
  sellerScore: number;
  minSizeSat: number;
  maxSizeSat: number;
  availableSat: number;
  reasons: string[];
}

export interface MagmaSellAnalytics {
  mySellerScore: number | null;
  offersActive: number;
  offersInactive: number;
  offersExhausted: number;
  totalListedSat: number;
  availableSat: number;
  deployedSat: number;
  filledOrders30d: number;
  filledOrdersAllTime: number;
  grossEarningsSat: number;
  serviceFeesSat: number;
  onchainCostsSat: number;
  netProfitSat: number;
  avgLeaseFeePpm: number | null;
  fillRate: number | null;
  closableSoon: number;
}

export interface MagmaV2Report {
  /** When the reads behind it came in (ISO). Pages share one read — the
   *  server keeps it a minute (magmaReportShared), each view a minute more —
   *  so "as of" is this, never when a view got its copy (review of P7: up
   *  to ~2 min off). */
  generatedAt: string;
  nodeNeed: NodeNeed;
  nodeNeedReason: string;
  hasRoutingData: boolean;
  satsPerUsd: number | null;
  /** Reads that failed (Amboss: your offers or orders; LND: forwards) — said
   *  first among sell.warnings too. The figures they feed are partial. */
  readProblems: string[];
  sell: {
    state:
      | "good_to_sell"
      | "sell_only_above_profit_floor"
      | "market_too_cheap"
      /** No sale history and too few comparable listed offers: nothing says
       *  what the market pays, so nothing is listed automatically. */
      | "market_unknown"
      | "insufficient_capital";
    deployableCapitalSat: number;
    recommendedSellSizeSat: number | null;
    routingOpportunityPpmPerYear: number | null;
    adjustedRoutingPpmPerYear: number;
    recommendedMinLeasePpmPerYear: number;
    pricingMode: PricingMode;
    /** The lease an offer should promise: the standard one buyers ask for
     *  most (min_block_length is a minimum, so it serves longer ones too). */
    standardLeaseBlocks: number;
    /** The median size of real orders (90 days) — a fact, not a target. */
    medianOrderSat: number | null;
    /** A sane size window for an offer: from the smallest channel that pays
     *  for itself at the market price, up to what can be funded. (Window
     *  hygiene only: size is not what gets a small seller matched.) */
    recommendedMinSizeSat: number;
    recommendedMaxSizeSat: number;
    /** Smallest channel that still pays for its own open+close at market price. */
    minViableSizeSat: number;
    /** Inputs to that floor, so a caller pricing at a DIFFERENT price (the
     *  operator's own, with auto-pricing off) can recompute it honestly. */
    minNetLeaseProfitSat: number;
    serviceFeeRate: number;
    /** Biggest order the caps + on-chain balance actually allow right now. */
    effectiveMaxOrderSat: number;
    /** That ceiling is set by the coins on chain, not by the caps. */
    capitalLimited: boolean;
    /** Earnings per month from this node's OWN fills of the last 30 days. */
    projectedMonthlySat: number;
    onchainOpenCostSat: number;
    onchainCloseCostSat: number;
    onchainFeePerVbyte: number | null;
    /** LND gives no fee estimate right now, and gave one before: a channel is
     *  costed at that last known rate (`lastKnownFeePerVbyte`), as the order
     *  lane's floor is; no price is moved and no offer created until the
     *  estimate is back. (None right now and none known from before:
     *  `onchainFeePerVbyte` is null and this is false — a channel is costed
     *  at built-in defaults, and the autopilot creates no offer.) */
    feeEstimateMissing: boolean;
    lastKnownFeePerVbyte: number | null;
    /** The order lane's accept floor at that rate (saleAcceptFloorSats): an
     *  order paying less is turned down as below cost. */
    acceptFloorSat: number;
    pendingSellerOrders: number;
    /** Of those, the paid ones waiting for the operator to open their
     *  channel (the lane doesn't open them): their Open click, not a decision. */
    pendingSellerOpens: number;
    /** What 30-day leases sold for, at your offer's representative size. */
    clearing: ClearingStats | null;
    /** The sales that price is read from, newest first. */
    recentSales: MarketSale[];
    /** Market-wide activity, so "nothing sells" can be told from "we don't sell". */
    marketActivity: { orders: number; perDay: number; windowDays: number } | null;
    /** Hours since we last refreshed the Amboss sale history. */
    historyAgeHours: number | null;
    /** Lease length buyers most often ask for. */
    popularLeaseBlocks: number;
    reasons: string[];
    warnings: string[];
    recommendations: MagmaSellRecommendation[];
  };
  buy: {
    state: "recommended" | "optional" | "not_needed" | "no_good_offers";
    recommendedBuySizeSat: number | null;
    bestOfferId: string | null;
    reasons: string[];
    warnings: string[];
    ranked: MagmaBuyRecommendation[];
  };
  analytics: MagmaSellAnalytics;
}

// ── math helpers ──────────────────────────────────────────────────────────────
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const effectiveAt = (feeRatePpm: number, baseFeeSat: number, sizeSat: number) =>
  feeRatePpm + (sizeSat > 0 ? (baseFeeSat / sizeSat) * 1_000_000 : 0);
function pct(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
}
const median = (arr: number[]) => pct([...arr].sort((a, b) => a - b), 0.5);

// One decimal unless the number is genuinely round, so a 1,0M–1,25M window can
// never print as the meaningless "1M–1M".
const sizeLabel = (n: number): string => {
  const m = n / 1e6;
  return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(m < 10 ? 2 : 1).replace(/0+$/, "").replace(/\.$/, "")}M`;
};
const sizeBandLabel = (min: number, max: number) => `${sizeLabel(min)}–${sizeLabel(max)}`;

const COMMON_LEASES = new Set(COMMON_LEASE_BLOCKS);

/**
 * How much a routing channel is worth here, relative to the node's measured
 * yield — the bar a lease must clear. A node short of OUTBOUND (≤ 30 % local)
 * gains exactly what a routing open adds: routing is worth more, and the
 * same coins tied up in a buyer's channel must earn more to beat it. A node
 * short of INBOUND (≥ 70 % local) gains little from more outbound: routing is
 * worth less. Leasing itself is never blocked by the node's balance — it
 * spends on-chain coins and changes neither side of the node's own channels
 * (computeNodeNeed; before, the need was inverted and blocked selling).
 */
const NEED_MULTIPLIER: Record<NodeNeed, number> = {
  need_revenue: 1.25,
  need_routing_diversity: 1.1,
  need_inbound: 0.8,
  need_outbound: 1.2,
  balanced: 1,
};

/** The smallest lease fee a sale pays for itself with: opening and closing the
 *  channel plus the minimum profit, after the service fee. The size floor at a
 *  given price and the order lane's accept floor both come from it. */
export function saleCostFloorSats(c: {
  onchainOpenCostSat: number;
  onchainCloseCostSat: number;
  minNetLeaseProfitSat: number;
  serviceFeeRate: number;
}): number {
  return Math.ceil((c.onchainOpenCostSat + c.onchainCloseCostSat + c.minNetLeaseProfitSat) / Math.max(0.01, 1 - c.serviceFeeRate));
}

/** The order lane's accept floor at an on-chain fee rate: opening and closing
 *  the channel (OPEN_TX_VBYTES + CLOSE_TX_VBYTES) after the service fee, no
 *  profit minimum. A rate that isn't known counts as 1 sat/vB. The lane
 *  (autopilot.ts saleFeeFloorSats) and the base-fee check below use this one. */
export function saleAcceptFloorSats(feePerVbyte: number | null, serviceFeeRate: number): number {
  const perVbyte = feePerVbyte !== null && Number.isFinite(feePerVbyte) && feePerVbyte > 0 ? feePerVbyte : 1;
  return saleCostFloorSats({
    onchainOpenCostSat: Math.ceil(perVbyte * OPEN_TX_VBYTES),
    onchainCloseCostSat: Math.ceil(perVbyte * CLOSE_TX_VBYTES),
    minNetLeaseProfitSat: 0,
    serviceFeeRate,
  });
}

/** What an order of `sizeSat` pays at a price: rate × size + base (sat). The
 *  order lane compares this with its accept floor; the upkeep and the base
 *  fee's check below use the same sum. */
export function orderFeeSat(feeRatePpm: number, baseFeeSats: number, sizeSat: number): number {
  return (feeRatePpm * sizeSat) / 1_000_000 + baseFeeSats;
}

/** The smallest order (rounded up to 10k sat) whose fee at a price covers
 *  `floorSat` — the order lane's accept floor (saleAcceptFloorSats): every
 *  smaller one it turns down as below cost. 0 when the base alone covers it;
 *  Infinity when nothing does (no rate, a base under the floor). */
export function minSizeCoveringSat(feeRatePpm: number, baseFeeSats: number, floorSat: number): number {
  if (!(floorSat > 0) || baseFeeSats >= floorSat) return 0;
  if (!(feeRatePpm > 0)) return Number.POSITIVE_INFINITY;
  return Math.ceil(((floorSat - baseFeeSats) * 1_000_000) / feeRatePpm / 10_000) * 10_000;
}

/**
 * What the smallest order of an offer the autopilot sizes has to pay: the
 * order lane's accept floor (opening and closing its channel at today's fee
 * rate) with room over it, and at least the minimum profit on top.
 *
 * Review 2026-11-10, OFFER-10 and OFFER-4: the minimum was set where the
 * smallest order just paid the accept floor. A fee estimate a few sat/vB
 * higher between the upkeep's write and an order — and the lane turned the
 * offer's own smallest order down (at 10 sat/vB: listed from 950k, floor
 * 3,250 sat; at 14 sat/vB the floor is 4,550 and that order pays 3,806),
 * which costs seller score; and where it was taken, it netted a few sat
 * (13 sat for 1.62M locked 30 days). Written with COVER_WRITE_MARGIN over
 * the floor; a minimum that still pays COVER_KEEP_MARGIN over it stays, so
 * the fee estimate's small moves rewrite nothing. The other way the same: a
 * minimum the reshape would lower stays until its smallest order pays more
 * than COVER_RELAX_MARGIN over the floor — an estimate creeping down a few
 * percent a run rewrote the minimum run after run otherwise.
 */
export const COVER_WRITE_MARGIN = 1.25;
export const COVER_KEEP_MARGIN = 1.12;
export const COVER_RELAX_MARGIN = 1.4;
export function smallestOrderPaysSat(
  acceptFloorSat: number,
  margin: number,
  serviceFeeRate: number,
  minProfitSat: number = MAGMA_V2_DEFAULTS.minNetLeaseProfitSat,
): number {
  return Math.max(Math.ceil(acceptFloorSat * margin), acceptFloorSat + Math.ceil(minProfitSat / Math.max(0.01, 1 - serviceFeeRate)));
}

/**
 * The smallest order an offer the autopilot sizes takes at a price, so that
 * it pays `smallestOrderPaysSat` — or as near to it as the capital funds:
 * with the write margin, else the keep margin, else the bare accept floor
 * (the first that `fundable` says an order of can be funded). Null: not even
 * the bare floor — every order would be turned down.
 */
export function coveringMinSizeSat(
  price: { feeRatePpm: number; baseFeeSats: number },
  acceptFloorSat: number,
  serviceFeeRate: number,
  fundable: (sizeSat: number) => boolean,
): { sizeSat: number; paysSat: number; keepSizeSat: number; writeSizeSat: number; bareSizeSat: number; level: "margin" | "floor" } | null {
  const writeSat = smallestOrderPaysSat(acceptFloorSat, COVER_WRITE_MARGIN, serviceFeeRate);
  const keepSat = smallestOrderPaysSat(acceptFloorSat, COVER_KEEP_MARGIN, serviceFeeRate);
  const size = (sat: number) => minSizeCoveringSat(price.feeRatePpm, price.baseFeeSats, sat);
  const sizes = { writeSizeSat: size(writeSat), keepSizeSat: size(keepSat), bareSizeSat: size(acceptFloorSat) };
  const ok = (x: number) => Number.isFinite(x) && fundable(x);
  if (ok(sizes.writeSizeSat)) return { sizeSat: sizes.writeSizeSat, paysSat: writeSat, level: "margin", ...sizes };
  if (ok(sizes.keepSizeSat)) return { sizeSat: sizes.keepSizeSat, paysSat: keepSat, level: "margin", ...sizes };
  if (ok(sizes.bareSizeSat)) return { sizeSat: sizes.bareSizeSat, paysSat: acceptFloorSat, level: "floor", ...sizes };
  return null;
}

/**
 * Whether the minimum an offer HAS stands where auto-size would take it
 * lower: while its smallest order pays the keep margin over the lane's
 * floor, and no more than the relax margin (`relaxSizeSat`: the size that
 * pays that at the offer's price). Above that the minimum has more room than
 * it needs and comes down to the write margin's size; under the keep margin,
 * or where the capital funds no margin at all, it is set afresh.
 */
export function standingMinimumStays(
  standingSat: number,
  want: Pick<NonNullable<ReturnType<typeof coveringMinSizeSat>>, "level" | "keepSizeSat" | "writeSizeSat">,
  relaxSizeSat: number,
): boolean {
  return want.level === "margin" && standingSat >= want.keepSizeSat && standingSat <= Math.max(relaxSizeSat, want.writeSizeSat);
}

/**
 * The window auto-size gives an offer (the autopilot's reshape): its floor
 * moves to the smallest channel that pays for itself (`wantMin`) when that
 * is well above or below the offer's (±20 %), its max widens to what can be
 * funded (`wantMax`) when that is well above it (20 %). Null: the offer's
 * own window stands. The engine prices an auto-sized offer for this window
 * — the one it is written with — and the upkeep writes it (final review
 * 2026-10-25: priced for the old 250k–2M while the min went to 1.6M, the
 * offer went out at ~2.2× the market and came back down a run later).
 *
 * With auto-relist off (`listedCapSat`: what the offer still lists) the
 * window never widens past that — what a sale took is not listed again, and
 * a window above the listing sells nothing bigger — and stays as it is when
 * less than the smallest channel worth selling is left (review 2026-11-10,
 * OFFER-2: the reshape raised the listing to the window's new max, so 1M
 * left of a 3M offer was 2M for sale again as soon as a fee move changed
 * the window).
 */
export function autoSizedWindow(
  off: { minSizeSats: number; maxSizeSats: number },
  wantMin: number,
  wantMax: number,
  /** The floor was raised a moment ago: it doesn't come down yet (the upkeep's
   *  OFFER_FLOOR_HOLD_MS; the engine asks the same, or it prices another window). */
  holdFloor = false,
  listedCapSat: number | null = null,
): { minSizeSats: number; maxSizeSats: number } | null {
  if (listedCapSat !== null) {
    if (listedCapSat < wantMin) return null;
    wantMax = Math.min(wantMax, listedCapSat);
  }
  if (!(wantMin > 0) || wantMax < wantMin) return null;
  const widens = wantMax > off.maxSizeSats * 1.2;
  const lowersFloor = !holdFloor && wantMin < off.minSizeSats * 0.8;
  const raisesFloor = wantMin > off.minSizeSats * 1.2;
  if (!widens && !lowersFloor && !raisesFloor) return null;
  return {
    minSizeSats: raisesFloor ? wantMin : holdFloor ? off.minSizeSats : Math.min(wantMin, off.minSizeSats),
    maxSizeSats: Math.max(wantMax, off.maxSizeSats),
  };
}

export async function getMagmaRecommendations(
  lnd: AuthenticatedLnd,
  apiKey: string,
  overrides: Partial<MagmaV2Config> = {},
): Promise<MagmaV2Report> {
  const cfg = { ...MAGMA_V2_DEFAULTS, ...overrides };
  // Keep the lease economics honest: use whatever service fee is actually charged
  // (LM_SELL_FEE_BPS), so the APY / profit-floor math never drifts from reality.
  if (overrides.serviceFeeRate === undefined) cfg.serviceFeeRate = saleFeeConfig().bps / 10_000;

  // Real Magma sale history, cached for hours and refreshed in the same round
  // trip as everything else. It never throws: no history just means we price
  // against listed asks and say so.
  // Only this node's offers and sales (one Amboss account can sell for several nodes).
  const ownKey = await getOwnPubkey(lnd);
  // A read that fails is said (readProblems, first among the warnings), never
  // turned into plausible data (review a8: an Amboss error read as "no offers,
  // no orders" — the page then recommended creating a second offer — and an
  // LND error as 0 sat on chain: "not enough idle capital"). Without a key
  // there is nothing of yours to read: no problem. LND's on-chain balance is
  // what every capital figure stands on: without it there is no report.
  const readProblems: string[] = [];
  let ordersRead = !!apiKey;
  const failedRead = <T>(what: string, fallback: T) => (err: unknown): T => {
    readProblems.push(`${what} (${errorMessage(err)})`);
    return fallback;
  };
  const [market, myOffers, myOrdersView, channels, chain, flow, oc] = await Promise.all([
    getMarket(),
    getMyOffers(apiKey, ownKey).catch(
      apiKey ? failedRead("your offers couldn't be read from Amboss — the page can't tell whether you have one", [] as MyOffer[]) : () => [] as MyOffer[],
    ),
    getMyOrders(apiKey, ownKey).catch((err: unknown) => {
      const none = { orders: [] as MyOrder[], pendingSeller: 0 };
      ordersRead = false;
      return apiKey ? failedRead("your orders couldn't be read from Amboss — pending orders and your sales aren't counted", none)(err) : none;
    }),
    getChannelsView(lnd),
    getChainBalance({ lnd }).catch((err: unknown) => {
      throw new Error(`LND's on-chain balance couldn't be read (${errorMessage(err)}) — the capital this node could sell is unknown`);
    }),
    getFlowSummary(lnd, 30).catch(failedRead("LND's forwards couldn't be read — the routing benchmark is the default one", null)),
    onchainCosts(lnd, cfg.openTxVbytes, cfg.closeTxVbytes),
    refreshMagmaHistory(),
  ]);
  // When the reads came in: what a view's "as of" means (generatedAt).
  const readAt = new Date().toISOString();

  const offers = market.offers;
  const myOrders = myOrdersView.orders.filter((o) => o.side === "SELL");

  // Live on-chain cost: a fee spike can make opening a channel cost more than the
  // lease earns, so the profit floor must react to it (shared node-economics model).
  const onchainFeePerVbyte = oc.feePerVbyte;
  cfg.defaultOpenCostSat = oc.openCostSat;
  cfg.defaultCloseCostSat = oc.closeCostSat;
  // No estimate from LND right now, and one was known before: the order lane
  // goes on with the floor of that rate (autopilot.ts saleFeeFloor), so a
  // channel is costed at it here too. Before, the engine fell back to its
  // defaults — about 1 sat/vB — and priced and sized an offer for a mempool
  // the lane did not believe in (review 2026-11-10, OFFER-13). While it
  // lasts no price is moved (buildSell) and no offer is created (the
  // autopilot's create path). A node whose LND never gave an estimate — a
  // first start, or an install from before the rate was kept — has nothing
  // to hold on to: it keeps the defaults, as before, and says so; the
  // autopilot creates no offer on them (review of this package, R2-6: it
  // listed one at 4,200 ppm + 284 sat from 1M, costed at about 1 sat/vB).
  const lastKnownFeePerVbyte =
    cfg.lastKnownFeePerVbyte !== null && Number.isFinite(cfg.lastKnownFeePerVbyte) && cfg.lastKnownFeePerVbyte > 0 ? cfg.lastKnownFeePerVbyte : null;
  const feeEstimateMissing = onchainFeePerVbyte === null && lastKnownFeePerVbyte !== null;
  if (feeEstimateMissing && lastKnownFeePerVbyte !== null) {
    cfg.defaultOpenCostSat = Math.ceil(lastKnownFeePerVbyte * cfg.openTxVbytes);
    cfg.defaultCloseCostSat = Math.ceil(lastKnownFeePerVbyte * cfg.closeTxVbytes);
  }
  // The order lane's accept floor at today's fee rate.
  const acceptFloorSat = saleAcceptFloorSats(onchainFeePerVbyte ?? lastKnownFeePerVbyte, cfg.serviceFeeRate);

  // ── Routing opportunity cost — yield ON CAPITAL (shared node-economics model).
  const fees30 = flow?.totalFeesEarnedSats ?? 0;
  const cy = nodeCapitalYield(channels, fees30, 30);
  const routingOpportunityPpmPerYear = cy.routingYieldPpmPerYear;
  const hasRoutingData = routingOpportunityPpmPerYear != null;
  const baseRouting = routingOpportunityPpmPerYear ?? cfg.defaultRoutingOpportunityPpmPerYear;

  const { nodeNeed, reason: nodeNeedReason, localPct } = computeNodeNeed(channels, fees30, 30);
  const adjustedRouting = Math.round(baseRouting * NEED_MULTIPLIER[nodeNeed]);
  const recommendedMinLeasePpmPerYear = Math.round(adjustedRouting * cfg.minLeaseVsRoutingRatio);

  const mySellerScore = offers.find((o) => o.sellerPubkey === ownKey)?.sellerScore ?? null;
  const deployableCapitalSat = Math.max(0, chain.chain_balance - cfg.onchainReserveSat);

  // ── What the market pays ──────────────────────────────────────────────────
  // From the leases other sellers sold: this node's own sales are not the
  // market's price, and Amboss's own fee is not the seller's.
  const ownOrder = (o: MyOrder): OwnOrder => ({ at: Date.parse(o.createdAt), sizeSat: o.sizeSats, feeSat: o.feePartsSats || o.feeSats || null });
  const own: OwnSale[] = myOrders.filter((o) => o.sold).map(ownOrder);
  const ambossFeePpm = ambossFeeOf(cachedPublicBook(ownKey)?.book.offers);
  const standardMarket = marketPrice({ blocks: cfg.defaultMinBlockLength, own, ambossFeePpm });

  // ── economics for a given price ──
  const economics = (sizeSat: number, minBlockLength: number, effectiveFeePpm: number) => {
    const leaseYears = minBlockLength / cfg.blocksPerYear;
    const leaseFeeSat = (effectiveFeePpm / 1_000_000) * sizeSat;
    const serviceFeeSat = leaseFeeSat * cfg.serviceFeeRate;
    const openCostSat = cfg.defaultOpenCostSat;
    const closeCostSat = cfg.includeCloseCost ? cfg.defaultCloseCostSat : 0;
    const netLeaseProfitSat = leaseFeeSat - serviceFeeSat - openCostSat - closeCostSat;
    const leasePpm = (netLeaseProfitSat / sizeSat) * 1_000_000;
    const leasePpmPerYear = leaseYears > 0 ? leasePpm / leaseYears : leasePpm;
    return {
      sizeSat,
      leaseYears: Math.round(leaseYears * 100) / 100,
      leaseFeeSat: Math.round(leaseFeeSat),
      serviceFeeSat: Math.round(serviceFeeSat),
      openCostSat,
      closeCostSat,
      netLeaseProfitSat: Math.round(netLeaseProfitSat),
      leasePpmPerYear: Math.round(leasePpmPerYear),
      leaseApy: Math.round((leasePpmPerYear / 10_000) * 100) / 100,
    };
  };

  // Smallest channel whose lease fee, at the price the market pays, still
  // covers opening and closing it plus the minimum profit. It moves with the
  // mempool, which is exactly why it cannot be the hardcoded 1M it used to be:
  // at 1 sat/vB it is the smallest one worth offering, at 50 sat/vB several
  // million.
  const sellWindow = (() => {
    const cost = saleCostFloorSats({
      onchainOpenCostSat: cfg.defaultOpenCostSat,
      onchainCloseCostSat: cfg.includeCloseCost ? cfg.defaultCloseCostSat : 0,
      minNetLeaseProfitSat: cfg.minNetLeaseProfitSat,
      serviceFeeRate: cfg.serviceFeeRate,
    });
    const paysFrom = standardMarket ? minSizeCoveringSat(standardMarket.ratePpm, standardMarket.baseSat, cost) : Number.POSITIVE_INFINITY;
    const minViable = Number.isFinite(paysFrom) ? Math.max(SMALLEST_ORDER_SAT, Math.ceil(paysFrom / 50_000) * 50_000) : cfg.minSellSizeSat;
    // The ceiling is whatever capital allows: every sat of headroom buys reach.
    // (Not more than can be sold now: on a big wallet with the cap nearly used,
    // an offer was priced for a window its upkeep would never write.)
    const ceiling = clamp(Math.min(deployableCapitalSat, cfg.sellableNowSat ?? Number.POSITIVE_INFINITY), 0, cfg.maxSellSizeSat);
    const max = Math.max(minViable, Math.floor(ceiling / 50_000) * 50_000);
    return { min: Math.min(minViable, max), max, minViable };
  })();

  // Minimum effective ppm that clears both the routing bar and a min net profit.
  const profitFloorEffectivePpm = (sizeSat: number, minBlockLength: number) => {
    const leaseYears = minBlockLength / cfg.blocksPerYear;
    const openCostSat = cfg.defaultOpenCostSat;
    const closeCostSat = cfg.includeCloseCost ? cfg.defaultCloseCostSat : 0;
    const costPpm = ((openCostSat + closeCostSat) / sizeSat) * 1_000_000;
    const floorRouting = (recommendedMinLeasePpmPerYear * leaseYears + costPpm) / (1 - cfg.serviceFeeRate);
    const floorMinProfit =
      ((cfg.minNetLeaseProfitSat + openCostSat + closeCostSat) / (sizeSat * (1 - cfg.serviceFeeRate))) * 1_000_000;
    return Math.max(floorRouting, floorMinProfit, cfg.minFeeRatePpm);
  };

  // Comparable-offer segment + percentiles (effective ppm at our representative
  // size): the offers with the lease of the one being priced, where there are
  // enough of them. (Not scaled from one lease to another: buyers pay about
  // the same for a lease whatever its length, magmaHistory marketPrice.)
  //
  // Which listings count (review 2026-11-10, OFFER-7): priced ones, with a
  // lease the market trades (COMMON_LEASES), of a seller Amboss gives a score
  // — one that has delivered orders. A listing with a 1-block lease counted
  // as 4,320 times its price for a 30-day offer (three of them wrote an offer
  // to the 50,000 ppm limit), and five listings at 1 ppm of sellers without a
  // score cut one to its bare floor: anyone can list anything. With fewer
  // than MIN_LISTED_SAMPLE such listings the sample is not `trusted`: no
  // price and no verdict on the market is read from it.
  const comparable = offers.filter((o) => (o.feeRatePpm > 0 || o.baseFeeSats > 0) && COMMON_LEASES.has(o.minBlockLength) && o.sellerScore > 0);
  const segmentFor = (repSize: number, myMin: number, myMax: number, leaseBlocks: number) => {
    const overlaps = (o: MagmaOffer) => o.maxSizeSats >= myMin && o.minSizeSats <= myMax;
    const sameLease = comparable.filter((o) => o.minBlockLength === leaseBlocks);
    const ofLease = sameLease.length >= MIN_LISTED_SAMPLE ? sameLease : comparable;
    let pool = ofLease.filter(overlaps);
    let fallbackLevel: "size_band" | "all_offers" = "size_band";
    if (pool.length < MIN_LISTED_SAMPLE) {
      pool = ofLease;
      fallbackLevel = "all_offers";
    }
    const askAt = (o: MagmaOffer) => effectiveAt(o.feeRatePpm, o.baseFeeSats, repSize);
    const effs = pool.map(askAt).sort((a, b) => a - b);
    const scores = pool.map((o) => o.sellerScore);
    const competitorEffs = pool
      .filter((o) => o.sellerPubkey !== ownKey)
      .map(askAt)
      .sort((a, b) => a - b);
    return {
      count: pool.length,
      trusted: pool.length >= MIN_LISTED_SAMPLE,
      fallbackLevel,
      p10: Math.round(pct(effs, 0.1)),
      p25: Math.round(pct(effs, 0.25)),
      median: Math.round(pct(effs, 0.5)),
      p75: Math.round(pct(effs, 0.75)),
      minCompetitor: competitorEffs.length ? Math.round(competitorEffs[0]) : 0,
      segmentMedianScore: median(scores),
      baseMed: Math.round(median(pool.map((o) => o.baseFeeSats))),
      effs,
    };
  };
  // The lease every offer should promise (D7), and the routing-fee promise.
  const standardLease = standardLeaseBlocks();
  // The lease most sales carried lately: information — no offer is moved to it.
  const popularLease = popularLeaseBlocks();
  const caps = cfg.offerFeeCaps;
  /** Auto-size manages this offer: its window (and an odd lease) is the
   *  autopilot's to write. */
  const autoLease = (offer: MyOffer): boolean => cfg.autoSizeLease && !cfg.operatorOfferIds.includes(offer.id);
  /** The lease an offer is priced for: the one it carries after the next
   *  write. A new offer gets the standard; every other one keeps a lease
   *  buyers use, at least as long as the standard (keptLeaseBlocks — the
   *  autopilot's auto-size and the Sell tab's price buttons keep the same
   *  one): the minimum lease is the operator's choice (review 2026-11-10,
   *  OFFER-5; before, auto-size gave every offer it managed the lease most
   *  sales carried, and an offer was priced for that). */
  const pricingLease = (offer: MyOffer | null): number => (offer ? keptLeaseBlocks(offer.minBlockLength, standardLease) : standardLease);
  const leaseDays = (blocks: number) => Math.round(blocks / 144);

  // Turn a target effective ppm into a concrete fee_rate + base price point.
  //
  // The base fee has to give way when it does not fit. Amboss charges base +
  // rate, so the base alone already costs (base / size) ppm. If that exceeds the
  // target, subtracting it leaves a negative fee_rate, which used to clamp to
  // minFeeRatePpm — and the REALIZED price then silently became the base fee
  // instead of the target. That is exactly how the live offer ended up pinned at
  // 1 ppm + 852 sat base, roughly a fifth of the clearing price, while the engine
  // believed it had priced to its floor. Shrink the base instead of lying.
  const pricePointFrom = (
    effTarget: number,
    repSize: number,
    preferredBaseSat: number,
    minBlockLength: number,
  ): PricePoint => {
    const basePpm = (b: number) => (repSize > 0 ? (b / repSize) * 1_000_000 : 0);
    let baseFeeSat = Math.max(0, Math.round(preferredBaseSat));
    const headroom = effTarget - cfg.minFeeRatePpm;
    if (basePpm(baseFeeSat) > headroom) {
      baseFeeSat = Math.max(0, Math.floor((headroom * repSize) / 1_000_000));
    }
    const feeRatePpm = clamp(
      Math.round(effTarget - basePpm(baseFeeSat)),
      cfg.minFeeRatePpm,
      cfg.maxFeeRatePpm,
    );
    const effectiveFeePpm = Math.round(effectiveAt(feeRatePpm, baseFeeSat, repSize));
    const econ = economics(repSize, minBlockLength, effectiveFeePpm);
    return { feeRatePpm, baseFeeSat, effectiveFeePpm, leaseApy: econ.leaseApy };
  };

  // ── Build a sell recommendation for an existing offer (or a hypothetical create) ──
  const buildSell = (offer: MyOffer | null): MagmaSellRecommendation => {
    // An offer auto-size manages is priced for the window it is about to get
    // (autoSizedWindow — the upkeep's reshape writes the same), not for the
    // one it has: the representative size, and with it the profit floor,
    // moves with it.
    // (A floor held while LND's estimate is missing too, as the upkeep holds
    // it: priced for the window it will really write — review of P2, n5.)
    const sized =
      offer && autoLease(offer) && !cfg.windowsHeld
        ? autoSizedWindow(offer, sellWindow.min, sellWindow.max, cfg.heldFloorOfferIds.includes(offer.id) || feeEstimateMissing, cfg.autoRelist ? null : offer.availableSats)
        : null;
    const minSize = sized?.minSizeSats ?? offer?.minSizeSats ?? sellWindow.min;
    const maxSize = sized?.maxSizeSats ?? offer?.maxSizeSats ?? sellWindow.max;
    // Priced for the lease the offer carries after the next write: at what
    // leases of that length sell for, over that length's profit floor — a
    // 90-day lease ties the capital up three times as long as a 30-day one, so
    // its floor is about three times as high (its price is not, marketPrice).
    const minBlock = pricingLease(offer);
    const repSize = Math.round(Math.sqrt(Math.max(minSize, 1) * Math.max(maxSize, minSize)));
    const seg = segmentFor(repSize, minSize, maxSize, minBlock);
    // Rounded up: a price exactly at the floor is at it, never "below" or
    // "doesn't beat routing" by a rounding (review 2026-10-25).
    const floorEff = Math.ceil(profitFloorEffectivePpm(repSize, minBlock));

    // ── What the market pays, and what this offer asks ─────────────────────────
    // The price of the leases other sellers sold (marketPrice): a rate and a
    // base fee that hold for every channel size — the offer is written with
    // both, so its price is right at each size it takes, whatever its window.
    // Without any sale history the listed offers stand in, but only as a
    // sample to be trusted (segmentFor); with neither, what the market pays
    // is not known (`ladder` null) and the offer's price stays.
    const market = marketPrice({ blocks: minBlock, own, ambossFeePpm });
    const clearing = market ? clearingAt(market, repSize) : null;
    const ladder = clearing
      ? { low: clearing.p25Ppm, mid: clearing.medianPpm, high: clearing.p75Ppm }
      : seg.trusted
        ? { low: seg.p25, mid: seg.median, high: seg.p75 }
        : null;
    const pricingMode = cfg.sellPricingMode;

    const current = offer
      ? {
          feeRatePpm: offer.feeRatePpm,
          baseFeeSat: offer.baseFeeSats,
          effectiveFeePpm: Math.round(effectiveAt(offer.feeRatePpm, offer.baseFeeSats, repSize)),
        }
      : null;

    // The profit floor as a price is written with its margin (PROFIT_FLOOR_MARGIN).
    const floorWritten = Math.ceil(floorEff * PROFIT_FLOOR_MARGIN);
    /** A price, and what it stands on: its share of the market's (null: read
     *  from listed offers), and whether the profit floor sets it. */
    type Priced = PricePoint & { share: number | null; atFloor: boolean };
    const atShare = (m: MarketPrice, want: number): Priced => {
      const share = Math.max(want, floorWritten / linePpmAt(m, repSize));
      const feeRatePpm = clamp(Math.round(m.ratePpm * share), cfg.minFeeRatePpm, cfg.maxFeeRatePpm);
      const baseFeeSat = Math.round(m.baseSat * share);
      const effectiveFeePpm = Math.round(effectiveAt(feeRatePpm, baseFeeSat, repSize));
      return { feeRatePpm, baseFeeSat, effectiveFeePpm, leaseApy: economics(repSize, minBlock, effectiveFeePpm).leaseApy, share, atFloor: share > want };
    };
    // From listed offers: an offer keeps its base fee, a new one gets their
    // median (a handful of listings moves no base), the rate makes up the rest.
    const listedBase = offer ? offer.baseFeeSats : seg.trusted ? seg.baseMed : 1000;
    const atEffective = (want: number): Priced => ({
      ...pricePointFrom(Math.max(floorWritten, want), repSize, listedBase, minBlock),
      share: null,
      atFloor: floorWritten >= want,
    });
    let listedTarget = !ladder ? (current?.effectiveFeePpm ?? 0) : pricingMode === "fast" ? ladder.low : pricingMode === "premium" ? ladder.high : ladder.mid;
    // Read from listed offers, one step moves the price a quarter at most
    // (LISTED_MOVE_CAP): the next step goes on from there — the autopilot
    // takes one every LISTED_MOVE_HOLD_MS.
    let moveCapped = false;
    if (!market && ladder && current) {
      const capped = Math.round(clamp(listedTarget, current.effectiveFeePpm * (1 - LISTED_MOVE_CAP), current.effectiveFeePpm * (1 + LISTED_MOVE_CAP)));
      moveCapped = capped !== listedTarget;
      listedTarget = capped;
    }
    /** The price at a share of the market's. */
    const priceAt = (level: number): Priced => (market ? atShare(market, level) : atEffective(listedTarget));

    /**
     * Which way the offer's price has to go — null: near enough to stay. The
     * market's price is held to closely, at the sizes orders have: too dear
     * by a little sells nothing (DEARER_TOLERANCE, CHEAPER_TOLERANCE). A
     * price set by the profit floor, which moves with the mempool, or read
     * from listed offers, is not rewritten for every small move of either.
     */
    const sizes = market ? [market.smallSat, repSize, market.largeSat].map((x) => clamp(x, minSize, maxSize)) : [];
    const coarseThreshold = (p: Priced) => Math.max(cfg.minRepriceDeltaPpm, p.effectiveFeePpm * cfg.relativeRepriceThreshold);
    const moveTo = (p: Priced): "up" | "down" | null => {
      if (!current) return null;
      if (p.share !== null && !p.atFloor) {
        const gap = priceGap({ ratePpm: current.feeRatePpm, baseSat: current.baseFeeSat }, { ratePpm: p.feeRatePpm, baseSat: p.baseFeeSat }, sizes);
        return gap.dearer > DEARER_TOLERANCE ? "down" : gap.cheaper > CHEAPER_TOLERANCE ? "up" : null;
      }
      const delta = p.effectiveFeePpm - current.effectiveFeePpm;
      return delta > coarseThreshold(p) ? "up" : delta < -coarseThreshold(p) ? "down" : null;
    };

    // ── The search for the price it sells at ──────────────────────────────────
    // For an offer the autopilot prices, where its search stands is the price.
    // The search takes its step here (nextSearch) — from what the offer has
    // seen (purchasesSeen) and the sales this report has read anyway — and the
    // autopilot keeps the result (`search`). No step while an order is being
    // served, the orders couldn't be read, or LND gives no fee estimate (no
    // price moves then).
    const kept = offer ? cfg.priceSearch[offer.id] : undefined;
    let search = offer && market && cfg.autoPrice && !cfg.operatorOfferIds.includes(offer.id) ? searchFrom(kept, pricingMode, market) : undefined;
    let seen: MagmaSellRecommendation["seen"];
    let stepped: "up" | "down" | null = null;
    if (offer && market && search) {
      const purchases = purchasesSeen(offer.id, { log: cfg.priceLog, gapMs: cfg.lookGapMs, orders: myOrders.map(ownOrder), own, blocks: minBlock, ambossFeePpm });
      const floorShare = floorWritten / linePpmAt(market, repSize);
      // A node's one offer lists again what its wallet gets back.
      const stockSat = myOffers.length === 1 && cfg.autoRelist ? (cfg.listableNowSat ?? offer.availableSats) : offer.availableSats;
      const look: SearchLook = {
        nowMs: Date.now(),
        mode: pricingMode,
        market,
        floorShare,
        stockSat,
        minSat: minSize,
        demand: demandFor({ minSat: minSize, maxSat: Math.min(maxSize, stockSat), blocks: minBlock }, ambossFeePpm),
        purchases,
        // (And a day until its channel is closed and the coins are back.)
        leaseDays: leaseDays(minBlock) + 1,
      };
      if (ordersRead && !feeEstimateMissing && !cfg.windowsHeld) {
        const next = nextSearch(kept, look);
        if (next.moved !== search.moved) stepped = next.moved?.dir ?? null;
        search = next;
      }
      seen = { ...seenAtLevel(search, purchases, look.nowMs), lowest: whyNoLower(search, look) };
    }
    const recommended = priceAt(search?.level ?? (market ? priceLevels(pricingMode, market).start : 0));
    const recEcon = economics(repSize, minBlock, recommended.effectiveFeePpm);
    const beatsRouting = recEcon.leasePpmPerYear >= recommendedMinLeasePpmPerYear;

    // The buttons' prices: each mode's own, none under the floor with its
    // margin; with no market known, the price the offer has. "Lowest" is as
    // far as the search would ever go.
    const point = ({ feeRatePpm, baseFeeSat, effectiveFeePpm, leaseApy }: Priced): PricePoint => ({ feeRatePpm, baseFeeSat, effectiveFeePpm, leaseApy });
    const levels = market ? modeLevels(market) : null;
    const unknownAt = current?.effectiveFeePpm ?? 0;
    const pricing =
      market && levels
        ? {
            fast: point(atShare(market, levels.fast)),
            balanced: point(atShare(market, levels.balanced)),
            premium: point(atShare(market, levels.premium)),
            profitFloor: point(atShare(market, SEARCH_FLOOR)),
          }
        : {
            fast: point(atEffective(ladder?.low ?? unknownAt)),
            balanced: point(atEffective(ladder?.mid ?? unknownAt)),
            premium: point(atEffective(ladder?.high ?? unknownAt)),
            profitFloor: point(atEffective(0)),
          };

    // Where would my current price rank among comparable offers?
    const myRank = current ? seg.effs.filter((e) => e < current.effectiveFeePpm).length + 1 : null;

    const reasons: string[] = [];
    const warnings: string[] = [];
    const share = (x: number) => `${Math.round(x * 100)}%`;
    const days = leaseDays(minBlock);
    if (market) {
      const whose =
        market.basis === "every_lease"
          ? `${market.count} leases of every length`
          : market.basis === "standard_lease"
            ? `${market.count} ${leaseDays(DEFAULT_LEASE_BLOCKS)}-day leases`
            : `${market.count} ${days}-day leases`;
      reasons.push(
        `the market pays about ${market.ratePpm} ppm + ${market.baseSat} sat for a ${days}-day lease — what other sellers got for ${whose} sold in ${market.windowDays} days, Amboss's own fee not in it`,
      );
      if (recommended.atFloor)
        reasons.push(`your profit floor (${floorEff} ppm effective) sets the price, not the market: ${share(recommended.share ?? 1)} of what the market pays`);
      else if (search?.moved) reasons.push(`priced at ${share(recommended.share ?? 1)} of the market's price — last step ${search.moved.dir}: ${search.moved.why}`);
      else reasons.push(`priced at ${share(recommended.share ?? 1)} of the market's price`);
      if (market.basis === "standard_lease")
        warnings.push(`hardly any ${days}-day lease was sold in a year — priced as a ${leaseDays(DEFAULT_LEASE_BLOCKS)}-day one, which is what buyers paid for longer leases too`);
      else if (market.windowDays > 30) warnings.push(`few ${market.basis === "every_lease" ? "" : `${days}-day `}leases sold lately — the market's price comes from the last ${market.windowDays} days`);
      // What the coins earn while they are bound: buyers pay about the same
      // for a longer lease (E4: the length stays the operator's choice).
      if (standardMarket && minBlock > standardLease && offer) {
        const perDay = linePpmAt(market, repSize) / minBlock / (linePpmAt(standardMarket, repSize) / standardLease);
        if (perDay < 0.9)
          warnings.push(
            `a ${days}-day lease sells for about ${Math.round(linePpmAt(market, repSize))} ppm, a ${leaseDays(standardLease)}-day one for ${Math.round(linePpmAt(standardMarket, repSize))} — for each day your coins are bound, the longer one brings ${share(1 - perDay)} less`,
          );
      }
    } else if (ladder) {
      reasons.push(`priced against ${seg.count} listed offers in your ${sizeBandLabel(minSize, maxSize)} band`);
      warnings.push(
        "no Amboss sale history available — falling back to LISTED prices, which are what sellers ask, not what buyers paid",
      );
      if (moveCapped)
        reasons.push(
          `read from listed offers, the price moves ${Math.round(LISTED_MOVE_CAP * 100)}% at a time at most — the rest follows in further steps, one every ${Math.round(LISTED_MOVE_HOLD_MS / 3_600_000)} hours`,
        );
    } else {
      reasons.push(
        `what the market pays isn't known: no Amboss sale history, and ${seg.count === 0 ? "no" : `only ${seg.count}`} comparable listed offer${seg.count === 1 ? "" : "s"} (${MIN_LISTED_SAMPLE} are needed) — ${
          offer ? "the price stays" : "the price shown is your profit floor, not a market price"
        }`,
      );
    }
    if (offer && minBlock !== offer.minBlockLength) {
      reasons.push(
        `priced for a ${minBlock}-block (${leaseDays(minBlock)}-day) lease — the one ${
          autoLease(offer) ? "auto-size gives this offer with its next write" : "a price button or 'Apply recommended' gives it"
        } (it promises ${offer.minBlockLength} blocks now)`,
      );
    }
    // A lease no order uses is a defect of the offer; a common longer one is
    // the operator's choice (E4) — said only where most sales ran shorter,
    // with the measured length (before: "most buyers ask for" the standard,
    // whatever was sold; review 2026-11-10, OFFER-5).
    if (offer && (offer.minBlockLength < standardLease || !COMMON_LEASES.has(offer.minBlockLength))) {
      warnings.push(
        `your offer promises a ${offer.minBlockLength}-block lease — a length almost no order uses; the standard is ${standardLease} blocks (min_block_length is a minimum, so ${standardLease} serves longer leases too)`,
      );
    } else if (offer && offer.minBlockLength > popularLease) {
      warnings.push(
        `your offer takes leases from ${offer.minBlockLength} blocks (${leaseDays(offer.minBlockLength)} days) up; most leases sold lately ran ${popularLease} blocks (${leaseDays(popularLease)} days), and an order for a shorter lease can't take this offer — the minimum lease is your choice`,
      );
    }
    if (offer && caps && (offer.feeRateCapPpm === null || offer.feeRateCapPpm <= 0)) {
      warnings.push(
        `your offer promises buyers no routing-fee cap — nearly every offer that sells does; the standard promise is ${caps.feeRateCapPpm} ppm + ${caps.baseFeeCapSats} sat base, kept by the fee autopilot for the lease`,
      );
    }
    if (seg.fallbackLevel === "all_offers" && !clearing && ladder)
      warnings.push("few offers in your exact size band — compared against the whole market");
    if (mySellerScore == null) warnings.push("your seller score isn't visible yet (it appears once this node lists an offer)");
    // Per sale: what one lease at this price nets a year on its capital
    // (after on-chain costs and the service fee) — whether a sale comes at
    // all is the eligibility check's question, not this one's.
    reasons.push(
      beatsRouting
        ? `per sale, a lease at this price nets ~${recommended.leaseApy}%/yr (after on-chain costs and the service fee) — above your routing benchmark of ${(adjustedRouting / 10000).toFixed(2)}%/yr`
        : `per sale, a lease at this price nets ~${recommended.leaseApy}%/yr (after on-chain costs and the service fee) — below your routing benchmark: routing this capital may earn more`,
    );
    if (!hasRoutingData && flow !== null) warnings.push("no routing history yet — using a default routing benchmark; treat the %/yr comparison loosely");
    warnings.push("on-chain open/close cost is estimated; high mempool fees can erase lease profit");

    // State machine.
    let state: MagmaSellOfferState;
    let mode: "create" | "update" | "hold" = offer ? "update" : "create";
    let shouldReprice = false;
    let repriceDirection: "up" | "down" | "none" = "none";
    const move = moveTo(recommended);
    const repriceThreshold =
      recommended.share === null || recommended.atFloor
        ? coarseThreshold(recommended)
        : recommended.effectiveFeePpm * (current && current.effectiveFeePpm > recommended.effectiveFeePpm ? DEARER_TOLERANCE : CHEAPER_TOLERANCE);

    if (offer && offer.status !== "ENABLED") {
      state = "inactive";
      mode = "hold";
    } else if (current && current.effectiveFeePpm < floorEff) {
      // A listed offer under its profit floor is raised first — whatever the
      // market or the routing comparison says (review 2026-10-25: checked
      // after "uncompetitive" and "unprofitable", neither of which reprices,
      // an offer at 4,445 ppm against a 10,277 ppm floor stayed there).
      state = "below_profit_floor";
      shouldReprice = true;
      repriceDirection = "up";
      reasons.push(`current price is below your profit floor (${floorEff} ppm effective) — raise it`);
    } else if (!ladder) {
      // Nothing says what the market pays: no verdict on it, and no move.
      // (Before, an empty book read as a market at 0 ppm: "the price that
      // pays for this lease is above what comparable offers ask" — review
      // 2026-11-10, OFFER-1.)
      state = "market_unknown";
      mode = offer ? "hold" : "create";
    } else if (floorEff > ladder.high) {
      // The price that pays for the lease is above what three in four leases
      // like it sold for — judged on completed sales wherever there are any,
      // as the price itself is (OFFER-1: it was judged on the listed asks
      // alone, and a dozen cheap listings that never sell froze the price of
      // an offer that sold 10 % under what buyers pay). The listed asks decide
      // only without sale history.
      state = "do_not_list_uncompetitive";
      reasons.push(
        clearing
          ? `the price that pays for this lease (${floorEff} ppm effective) is above what comparable leases sold for (${clearing.p75Ppm} ppm or less for three in four) — not listed automatically`
          : `the price that pays for this lease (${floorEff} ppm effective) is above what comparable offers ask — not listed automatically`,
      );
      // A listed offer stays the operator's to keep; its price follows the
      // floor down as any price follows its target (never up from here: under
      // the floor it is raised above).
      if (current && move === "down") {
        shouldReprice = true;
        repriceDirection = "down";
        reasons.push(`its price (${current.effectiveFeePpm} ppm effective) is well above the floor it needs now — lowered to ${recommended.effectiveFeePpm}`);
      }
    } else if (!beatsRouting && pricingMode !== "premium") {
      state = "do_not_list_unprofitable";
      reasons.push("even the recommended price barely beats routing — better to keep this capital routing");
    } else if (current) {
      if (move === "up") {
        state = "underpriced";
        shouldReprice = true;
        repriceDirection = "up";
        reasons.push(
          stepped === "up"
            ? `a step up: ${search?.moved?.why} — from ${current.effectiveFeePpm} to ${recommended.effectiveFeePpm} ppm effective`
            : `cheaper than it should be — ${current.effectiveFeePpm} ppm effective, raised to ${recommended.effectiveFeePpm}`,
        );
      } else if (move === "down") {
        state = "overpriced";
        shouldReprice = true;
        repriceDirection = "down";
        reasons.push(
          stepped === "down"
            ? `a step down: ${search?.moved?.why} — from ${current.effectiveFeePpm} to ${recommended.effectiveFeePpm} ppm effective`
            : `dearer than it should be — ${current.effectiveFeePpm} ppm effective, lowered to ${recommended.effectiveFeePpm}`,
        );
      } else if (offer && offer.availableSats < offer.minSizeSats) {
        // Sold out: less than its smallest order is left. (It used to be
        // "exhausted" as soon as less than its LARGEST order was left — an
        // offer still taking orders — and such an offer was only ever
        // repriced upward, on any difference: 46 % above the clearing price
        // it stayed there. Review 2026-11-10, OFFER-6: priced like any
        // listed offer, both ways, past the threshold.)
        state = "exhausted";
        mode = "hold";
        reasons.push(`sold out — less than its smallest order (${offer.minSizeSats} sat) is left to buy; relisted, it sells at this price`);
      } else {
        state = "well_priced";
        mode = "hold";
      }
    } else {
      state = "well_priced";
    }

    // No fee estimate: what a channel costs today isn't known, so no price is
    // moved — the one it has was right at the last known rate, and the cost
    // above is that rate's (OFFER-13).
    if (feeEstimateMissing && shouldReprice) {
      shouldReprice = false;
      repriceDirection = "none";
      mode = "hold";
      reasons.push(
        `LND gives no on-chain fee estimate right now — the price stays until it is back (a channel is costed at the last known ${lastKnownFeePerVbyte} sat/vB)`,
      );
    }
    return {
      offerId: offer?.id ?? null,
      mode,
      state,
      shouldReprice,
      repriceDirection,
      repriceThresholdPpm: Math.round(repriceThreshold),
      marketShare: recommended.share === null ? null : Math.round(recommended.share * 1000) / 1000,
      ...(search ? { search } : {}),
      ...(seen ? { seen } : {}),
      current,
      recommended: {
        ...point(recommended),
        minBlockLength: minBlock,
        sizeSat: repSize,
        feeRateCapPpm: caps?.feeRateCapPpm ?? null,
        baseFeeCapSats: caps?.baseFeeCapSats ?? null,
      },
      market: {
        sizeBand: sizeBandLabel(minSize, maxSize),
        segmentCount: seg.count,
        fallbackLevel: seg.fallbackLevel,
        p10: seg.p10,
        p25: seg.p25,
        median: seg.median,
        p75: seg.p75,
        mySellerScore,
        segmentMedianScore: Math.round(seg.segmentMedianScore * 10) / 10,
        myRank,
      },
      economics: {
        ...recEcon,
        routingOpportunityPpmPerYear,
        adjustedRoutingPpmPerYear: adjustedRouting,
        profitFloorEffectivePpm: floorEff,
        beatsRouting,
      },
      pricing,
      clearing,
      reasons,
      warnings,
    };
  };

  const recommendations = myOffers.length
    ? myOffers.map((o) => buildSell(o))
    : deployableCapitalSat >= cfg.minSellSizeSat
      ? [buildSell(null)]
      : [];

  // Report and price card must describe the SAME size, or the page contradicts
  // itself: the banner would quote one price for the market and the card another.
  const bandMin = myOffers[0]?.minSizeSats ?? sellWindow.min;
  const bandMax = myOffers[0]?.maxSizeSats ?? sellWindow.max;
  const pageSize = recommendations[0]?.recommended.sizeSat ?? Math.round(Math.sqrt(Math.max(bandMin, 1) * Math.max(bandMax, bandMin)));
  const reportClearing = standardMarket ? clearingAt(standardMarket, pageSize) : null;

  // ── Sell summary ──
  const recommendedSellSizeSat =
    deployableCapitalSat >= cfg.minSellSizeSat
      ? clamp(deployableCapitalSat, cfg.minSellSizeSat, cfg.maxSellSizeSat)
      : null;
  const sellReasons: string[] = [];
  const sellWarnings: string[] = [];
  let sellState: MagmaV2Report["sell"]["state"];
  if (deployableCapitalSat < cfg.minSellSizeSat) {
    sellState = "insufficient_capital";
    sellReasons.push(`only ${Math.round(deployableCapitalSat / 1000)}k deployable on-chain after reserve — below the ${cfg.minSellSizeSat / 1e6}M minimum`);
  } else {
    const refSize = recommendedSellSizeSat ?? cfg.minSellSizeSat;
    const floorEff = profitFloorEffectivePpm(refSize, cfg.defaultMinBlockLength);
    const seg = segmentFor(refSize, refSize, refSize, cfg.defaultMinBlockLength);
    // The market: what leases of that size sold for, else a trusted sample of
    // listed offers, else unknown — the same rule as each offer's own verdict
    // (buildSell; review 2026-11-10, OFFER-1: judged on the listed asks alone,
    // an empty book or a dozen cheap listings read as "the market is cheaper
    // than your profitable price" while the same report said what leases
    // clear at, and nothing was listed).
    const sold = standardMarket ? clearingAt(standardMarket, refSize) : null;
    const marketNow = sold
      ? { median: sold.medianPpm, p75: sold.p75Ppm }
      : seg.trusted
        ? { median: seg.median, p75: seg.p75 }
        : null;
    if (!marketNow) {
      sellState = "market_unknown";
      sellReasons.push(
        `what the market pays isn't known: no Amboss sale history, and ${seg.count === 0 ? "no" : `only ${seg.count}`} comparable listed offer${seg.count === 1 ? "" : "s"} (${MIN_LISTED_SAMPLE} are needed) — no offer is created and no price follows the market until it is`,
      );
    } else if (floorEff > marketNow.p75) {
      sellState = "market_too_cheap";
      sellReasons.push("the market is currently cheaper than your profitable price — wait or keep routing");
    } else if (floorEff > marketNow.median) {
      sellState = "sell_only_above_profit_floor";
      sellReasons.push("only list above your profit floor — the market median is below what makes leasing worthwhile");
    } else {
      sellState = "good_to_sell";
      // Use the SAME number the price card + slider show (the actual per-offer or
      // create recommendation), not a separate refSize-segment median — so the
      // banner never contradicts the card.
      const recEff = recommendations[0]?.recommended.effectiveFeePpm ?? marketNow.median;
      const recLease = recommendations[0]?.recommended.minBlockLength ?? standardLease;
      // Per sale only: one lease at this price beats routing the capital.
      // Whether orders come is the eligibility check's answer (shown above it
      // on Market → Sell) — this line never says "list" by itself.
      sellReasons.push(`per sale, a ${leaseDays(recLease)}-day lease at around ${recEff} ppm effective beats routing this capital`);
    }
  }

  // Short of outbound: a routing channel adds what the node lacks, so the
  // lease must beat routing valued higher (NEED_MULTIPLIER) — said, not
  // hidden. (Leasing is never blocked by the node's balance: it spends
  // on-chain coins, not the node's own inbound or outbound.)
  if (nodeNeed === "need_outbound") {
    sellReasons.push(
      `your node is short of outbound (only ${localPct}% of its liquidity is local) — a routing channel adds exactly that, so a lease must beat routing valued ${NEED_MULTIPLIER.need_outbound}×`,
    );
  }

  // ── Buy v2 — true-cost ranking ──
  const desired = cfg.buyDesiredSizeSat;
  const buyEffs = offers.map((o) => effectiveAt(o.feeRatePpm, o.baseFeeSats, desired));
  const minEff = Math.min(...(buyEffs.length ? buyEffs : [0]));
  const maxEff = Math.max(...(buyEffs.length ? buyEffs : [1]));
  const maxScore = Math.max(1, ...offers.map((o) => o.sellerScore));
  const ranked: MagmaBuyRecommendation[] = offers
    .map((o) => {
      const effectiveCostPpm = Math.round(effectiveAt(o.feeRatePpm, o.baseFeeSats, desired));
      const inverseCost = maxEff > minEff ? 1 - (effectiveCostPpm - minEff) / (maxEff - minEff) : 1;
      const reliability = o.sellerScore / maxScore;
      const fits = desired >= o.minSizeSats && desired <= o.maxSizeSats;
      const sizeFit = fits ? 1 : 0.2;
      const valueScore = Math.round((0.55 * inverseCost + 0.3 * reliability + 0.15 * sizeFit) * 100);
      let state: MagmaBuyState;
      if (!fits) state = "size_mismatch";
      else if (inverseCost >= 0.7 && reliability < 0.6) state = "cheap_but_low_score";
      else if (reliability >= 0.8 && inverseCost < 0.4) state = "reliable_but_expensive";
      else state = "good_fit";
      return {
        offerId: o.id,
        sellerPubkey: o.sellerPubkey,
        state,
        valueScore,
        effectiveCostPpm,
        sellerScore: o.sellerScore,
        minSizeSat: o.minSizeSats,
        maxSizeSat: o.maxSizeSats,
        availableSat: o.availableSats,
        reasons: [
          `${effectiveCostPpm} ppm effective at ${(desired / 1e6).toFixed(1)}M`,
          fits ? `fits your ${(desired / 1e6).toFixed(1)}M target` : "size doesn't fit your target",
        ],
      };
    })
    .sort((a, b) => b.valueScore - a.valueScore);
  const fitting = ranked.filter((r) => r.state !== "size_mismatch");
  if (fitting[0]) fitting[0].state = "best_value";

  const buyReasons: string[] = [];
  const buyWarnings: string[] = [];
  let buyState: MagmaV2Report["buy"]["state"];
  if (!fitting.length) {
    buyState = "no_good_offers";
    buyWarnings.push(`no offers fit your ${(desired / 1e6).toFixed(1)}M target right now`);
  } else if (nodeNeed === "need_inbound") {
    // Outbound-heavy: inbound is what it lacks, and a purchase adds exactly that.
    buyState = "recommended";
    buyReasons.push(`your node is short of inbound (${localPct}% of its liquidity is local) — buying inbound adds exactly that`);
  } else if (nodeNeed === "need_outbound") {
    // Inbound-rich: more inbound won't help — before, this node was told to buy it.
    buyState = "not_needed";
    buyReasons.push(
      `your node already has plenty of inbound (only ${localPct}% of its liquidity is local) — buying more won't help; it lacks outbound, which opening channels adds`,
    );
  } else {
    buyState = "optional";
    buyReasons.push("inbound isn't your bottleneck right now — buy only for a specific route");
  }

  // ── Analytics ──
  const now = Date.now();
  const within30 = (at: string) => now - new Date(at).getTime() <= 30 * 86_400_000;
  // Sold = the channel was funded and Amboss has it (the Magma API carries no
  // funding txid in its order list; the status says it).
  const filled = myOrders.filter((o) => o.sold);
  const filled30 = filled.filter((o) => within30(o.createdAt));
  const grossEarningsSat = filled.reduce((s, o) => s + o.feeSats, 0);
  const serviceFeesSat = Math.round(grossEarningsSat * cfg.serviceFeeRate);
  const onchainCostsSat = filled.length * (cfg.defaultOpenCostSat + (cfg.includeCloseCost ? cfg.defaultCloseCostSat : 0));
  const leasePpms = filled.filter((o) => o.sizeSats > 0).map((o) => (o.feeSats / o.sizeSats) * 1_000_000);
  // Listed liquidity a new buyer can still order is total − locked (Amboss).
  // Sold out: less than its smallest order is left (as each offer's own state).
  const offersActive = myOffers.filter((o) => o.status === "ENABLED" && o.availableSats >= o.minSizeSats).length;
  const offersExhausted = myOffers.filter((o) => o.status === "ENABLED" && o.availableSats < o.minSizeSats).length;
  const offersInactive = myOffers.filter((o) => o.status !== "ENABLED").length;
  const analytics: MagmaSellAnalytics = {
    mySellerScore,
    offersActive,
    offersInactive,
    offersExhausted,
    totalListedSat: myOffers.reduce((s, o) => s + o.totalSizeSats, 0),
    availableSat: myOffers.filter((o) => o.status === "ENABLED").reduce((s, o) => s + o.availableSats, 0),
    deployedSat: myOrders.filter((o) => o.leaseActive).reduce((s, o) => s + o.sizeSats, 0),
    filledOrders30d: filled30.length,
    filledOrdersAllTime: filled.length,
    grossEarningsSat,
    serviceFeesSat,
    onchainCostsSat,
    netProfitSat: grossEarningsSat - serviceFeesSat - onchainCostsSat,
    avgLeaseFeePpm: leasePpms.length ? Math.round(median(leasePpms)) : null,
    fillRate: myOrders.length ? Math.round((filled.length / myOrders.length) * 100) / 100 : null,
    // The Magma API's list says only when a lease is over (0 blocks left).
    // Leases ending within two days whose channel is still open (review
    // 2026-10-25: every lease that ever ended counted, its channel closed
    // long ago or not).
    closableSoon: myOrders.filter((o) => {
      if (o.blocksUntilClosable === null || o.blocksUntilClosable > 288) return false;
      const id = standardChannelId(o.channelId);
      return id !== null && channels.some((c) => c.id === id);
    }).length,
  };

  // ── On-chain cost surfaced + spike warning (#4) ──
  const onchainOpenCostSat = cfg.defaultOpenCostSat;
  const onchainCloseCostSat = cfg.includeCloseCost ? cfg.defaultCloseCostSat : 0;
  if (feeEstimateMissing)
    sellWarnings.push(
      `LND gives no on-chain fee estimate right now — a channel is costed at the last known rate (${lastKnownFeePerVbyte} sat/vB, ~${onchainOpenCostSat + onchainCloseCostSat} sat to open+close); no price is moved and no offer created until the estimate is back`,
    );
  if (onchainFeePerVbyte != null && onchainOpenCostSat + onchainCloseCostSat > 2500)
    sellWarnings.push(
      `on-chain fees are elevated (~${onchainOpenCostSat + onchainCloseCostSat} sat to open+close) — the profit floor is raised so you won't lease at a loss`,
    );

  // ── Seller-score / pending-order risk (#5) ──
  // What each kind waits on you for (review 2026-10-25: an order awaiting
  // approval was told to "open the channel", and a paid order the lane opens
  // itself counted as waiting on you).
  const awaitingDecision = myOrders.filter((o) => o.status === "WAITING_FOR_SELLER_APPROVAL").length;
  const awaitingOpen = waitingOnYou(myOrders, cfg.laneOpens) - awaitingDecision;
  const pendingSeller = awaitingDecision + awaitingOpen;
  const one = (n: number, it: string, them: string) => (n === 1 ? it : them);
  if (awaitingDecision > 0)
    sellWarnings.push(
      `${awaitingDecision} order${one(awaitingDecision, "", "s")} waiting for your decision — accept or reject ${one(awaitingDecision, "it", "them")} on Market → Orders in time, or your seller score drops`,
    );
  if (awaitingOpen > 0)
    sellWarnings.push(
      `${awaitingOpen} paid order${one(awaitingOpen, "", "s")} waiting for you to open ${one(awaitingOpen, "its channel", "their channels")} — open ${one(awaitingOpen, "it", "them")} in time, or your seller score drops`,
    );

  // The median real order: a fact about the market, shown as one — not a
  // target that would make a small seller's offer fill.
  const medianOrderSat = medianOrderSize();

  // ── Size window ───────────────────────────────────────────────────────────
  // The floor is economic, not arbitrary. Below this size the lease fee at the
  // market price no longer covers opening and closing the channel plus the
  // minimum profit, so taking the order would lose money — and it moves with the
  // mempool, which is why it cannot be the hardcoded 1M it used to be.
  // What can actually be served today, and whether the binding limit is the
  // user's cap or simply the coins on chain. Those need different answers: one is
  // a setting, the other is a funding problem, and conflating them is how an
  // offer stays idle while the operator tunes the wrong knob.
  // The order lane's own figure where it is known (review 2026-10-25: the
  // wallet after the reserve alone — the deploy cap already used and the
  // coins promised to accepted orders still counted as fundable, and the lane
  // turned down orders of the size the page said could be funded).
  const effectiveMaxOrderSat = Math.min(cfg.maxSellSizeSat, Math.max(0, deployableCapitalSat), Math.max(0, cfg.sellableNowSat ?? Number.POSITIVE_INFINITY));
  const capitalLimited = effectiveMaxOrderSat < cfg.maxSellSizeSat;
  if (capitalLimited)
    sellWarnings.push(
      `your cap allows ${sizeLabel(cfg.maxSellSizeSat)} orders but only ${sizeLabel(effectiveMaxOrderSat)} can be sold now (the wallet after the reserve and the coins promised to orders, within what the deploy cap has left) — orders above that are turned down`,
    );

  const recommendedMaxSizeSat = sellWindow.max;
  const recommendedMinSizeSat = sellWindow.min;
  const minViableSizeSat = sellWindow.minViable;

  // (An odd lease — 4032 blocks was our old default, the market trades 4320 /
  // 8640 / 12960 / 25920 — is flagged on each offer's own recommendation, the
  // card Market → Sell shows for it. It was flagged here too, for the first
  // offer: the page showed the same warning twice — review of P1b.)

  if (reportClearing && marketActivity()) {
    const act = marketActivity()!;
    sellReasons.push(
      `the market is trading ${act.perDay} orders a day; a ${sizeLabel(pageSize)} lease of ${leaseDays(standardLease)} days sells for about ${reportClearing.medianPpm} ppm`,
    );
  }

  // ── Projected monthly earnings from your own fill history (#7) ──
  const avgFeePerFill = filled.length ? grossEarningsSat / filled.length : 0;
  const projectedMonthlySat = Math.round(filled30.length * avgFeePerFill);

  return {
    generatedAt: readAt,
    nodeNeed,
    nodeNeedReason,
    hasRoutingData,
    satsPerUsd: market.satsPerUsd,
    sell: {
      state: sellState,
      deployableCapitalSat,
      recommendedSellSizeSat,
      routingOpportunityPpmPerYear,
      adjustedRoutingPpmPerYear: adjustedRouting,
      recommendedMinLeasePpmPerYear,
      pricingMode: cfg.sellPricingMode,
      standardLeaseBlocks: standardLease,
      medianOrderSat,
      recommendedMinSizeSat,
      recommendedMaxSizeSat,
      minViableSizeSat,
      minNetLeaseProfitSat: cfg.minNetLeaseProfitSat,
      serviceFeeRate: cfg.serviceFeeRate,
      effectiveMaxOrderSat,
      capitalLimited,
      projectedMonthlySat,
      onchainOpenCostSat,
      onchainCloseCostSat,
      onchainFeePerVbyte,
      feeEstimateMissing,
      lastKnownFeePerVbyte,
      acceptFloorSat,
      pendingSellerOrders: pendingSeller,
      pendingSellerOpens: awaitingOpen,
      clearing: reportClearing,
      recentSales: standardMarket ? salesBehind(standardMarket, { own, ambossFeePpm }) : [],
      marketActivity: marketActivity(),
      historyAgeHours: magmaHistoryAgeHours(),
      popularLeaseBlocks: popularLease,
      reasons: sellReasons,
      // What couldn't be read comes first: every figure below stands on it.
      warnings: [...readProblems, ...sellWarnings],
      recommendations,
    },
    buy: {
      state: buyState,
      recommendedBuySizeSat: buyState === "recommended" ? desired : null,
      bestOfferId: fitting[0]?.offerId ?? null,
      reasons: buyReasons,
      warnings: buyWarnings,
      ranked: ranked.slice(0, 50),
    },
    analytics,
    readProblems,
  };
}
