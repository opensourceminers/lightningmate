import { JsonStore } from "../store.js";
import { marketOrderHistory, type RawMarketOrder } from "./amboss.js";
import {
  fitPriceLine,
  linePpmAt,
  LINE_SAMPLE,
  quantile,
  quartilesAroundLine,
  spanAt,
  type Demand,
  type LeaseSale,
  type PriceLine,
  type PriceSpan,
  type Purchase,
} from "./magmaPricing.js";

/**
 * Magma market HISTORY — what actually sold, at what price.
 *
 * The old code said "market is a live snapshot — no historical fill-rate
 * available" and worked around it by diffing the order book every autopilot tick
 * (services/marketTelemetry.ts). That was wrong twice over: an offer's
 * `total_size` is the seller's LISTED capacity, which moves with their wallet
 * and their top-ups, not with sales. Diffing it recorded ~57 "sales" a day when
 * the whole market does about 7,5 — and that fiction was then fed back into
 * pricing.
 *
 * Amboss does publish the real thing:
 *
 *   getMarketMetrics { order_details(from: "YYYY-MM-DD") {
 *     date size block_duration lnr lny status } }
 *
 * One row per completed order: how big, how long, and the rate the buyer paid.
 * That is the clearing price, and it is the only honest thing to price against.
 * Listed asks are what sellers wish for; this is what buyers agreed to.
 *
 * `lnr` is an ANNUALISED rate (0.0442 = 4,42%/yr). The fee actually paid for a
 * lease of `size` over `blocks` is therefore:
 *
 *   fee_sat = size * lnr * blocks / BLOCKS_PER_YEAR
 *   lease_ppm = lnr * blocks / BLOCKS_PER_YEAR * 1e6
 *
 * That is what the BUYER paid: Amboss's own fee is in it (AMBOSS_FEE_TIERS).
 * Checked to the sat on this app's first live seller's five sales (2026-12-26).
 * Until then the price of an offer was set from the buyers' figure — 750 to
 * 1,500 ppm of 3,000 too dear.
 */

export const BLOCKS_PER_YEAR = 52_560;

export interface MarketOrder {
  /** Epoch ms. */
  at: number;
  sizeSat: number;
  blocks: number;
  /** Annualised rate the buyer paid, e.g. 0.0442. */
  apr: number;
  /** What the buyer paid for the whole lease, in ppm of channel size —
   *  Amboss's own fee in it. */
  leasePpm: number;
  status: string;
}

/** One of this node's own sales, as its order has it. */
export interface OwnSale {
  /** When the order came in (epoch ms) — the `date` of its row, to the ms. */
  at: number;
  sizeSat: number;
}

/** An order this node got, whatever became of it. */
export interface OwnOrder extends OwnSale {
  /** What it pays for the lease (sat); null: not known. */
  feeSat: number | null;
}

/**
 * What the market pays for a lease: a rate and a base fee that hold for every
 * channel size (magmaPricing.ts), as the seller gets them — Amboss's own fee
 * not in them.
 */
export interface MarketPrice extends PriceLine {
  /** The quartiles of the sales around that price (1 = at it): a quarter sold
   *  for less than `low` × it, a quarter for more than `high` × it. */
  low: number;
  high: number;
  /** The sales it is read from, and how far back they go. */
  count: number;
  windowDays: number;
  ordersPerMonth: number;
  /** Their sizes: the median, and the 10th and 90th percentile. */
  medianSizeSat: number;
  smallSat: number;
  largeSat: number;
  /** The lease the price is for. */
  blocks: number;
  /** Whose price it is: leases of this length; leases of this length for the
   *  level, the standard lease's sales for the split into rate and base (too
   *  few for both); the standard lease's, as they are (hardly any of this
   *  length sold); or, with too few of the standard one either, every sale. */
  basis: "lease" | "lease_level" | "standard_lease" | "every_lease";
}

/** A market price at one channel size, as the pages show it. */
export interface ClearingStats {
  /** The sales it comes from, and how wide a window they came from. */
  count: number;
  windowDays: number;
  ordersPerMonth: number;
  /** What sellers got for the whole lease, in ppm of a channel of the size
   *  asked for (Amboss's own fee not in it): the low quartile, the market's
   *  price, the high quartile. */
  p25Ppm: number;
  medianPpm: number;
  p75Ppm: number;
  /** The market's price a year, for comparing against routing yield. */
  medianApr: number;
  medianSizeSat: number;
  /** The lease the price is for. */
  blocks: number;
  /** The price itself, as an offer states it. */
  ratePpm: number;
  baseSat: number;
  basis: MarketPrice["basis"];
}

/** Lease durations the market actually uses; anything else barely trades. */
export const COMMON_LEASE_BLOCKS = [4320, 8640, 12960, 25920];
/** 30 days. What ~3 of 4 orders ask for, and our sane default. */
export const DEFAULT_LEASE_BLOCKS = 4320;

/**
 * Guards against junk rows. A handful of historical orders carry an lnr of
 * several hundred percent (fat-fingered offers, or tiny sizes where a flat base
 * fee dominates). Percentiles already resist those, but letting them into the
 * pool skews the mean size and the ladder counts, so they are dropped outright.
 */
const MAX_SANE_APR = 1.0; // 100%/yr
const MIN_SANE_SIZE = 20_000;

/**
 * Amboss's own fee on an order: ppm of its size, by its size. The buyer pays
 * it on top of the seller's price.
 */
export const AMBOSS_FEE_TIERS: readonly { upToSat: number; ppm: number }[] = [
  { upToSat: 1_000_000, ppm: 1_500 },
  { upToSat: 5_000_000, ppm: 1_000 },
  { upToSat: 50_000_000, ppm: 750 },
  { upToSat: Number.POSITIVE_INFINITY, ppm: 500 },
];
/** This many live offers of a tier's sizes say what Amboss charges there. */
const FEE_TIER_SAMPLE = 3;

/**
 * Amboss's fee by order size. From the live offers where they are at hand
 * (each carries the fee Amboss charges for its size), so that a change of
 * Amboss's fees doesn't put every price off by it; else as last seen.
 */
export function ambossFeeOf(live: { totalSats: number; ambossFee: number }[] = []): (sizeSat: number) => number {
  let from = 0;
  const tiers = AMBOSS_FEE_TIERS.map((t) => {
    const fees = live
      // (0: the offer names no fee — Amboss's is never nothing.)
      .filter((o) => o.totalSats > from && o.totalSats <= t.upToSat && o.ambossFee > 0)
      .map((o) => o.ambossFee)
      .sort((a, b) => a - b);
    from = t.upToSat;
    return { upToSat: t.upToSat, ppm: fees.length >= FEE_TIER_SAMPLE ? quantile(fees, 0.5) : t.ppm };
  });
  return (sizeSat) => (tiers.find((t) => sizeSat <= t.upToSat) ?? tiers[tiers.length - 1]).ppm;
}

/**
 * The statuses of a lease that was paid for and whose channel was opened:
 * running, run to its end, ended early, or no longer watched by Amboss. They
 * are the only ones Amboss's order history returned on the day this was
 * checked (2,854 rows of a year: FINISHED 1,894, FINISHED_EARLY 657, ACTIVE
 * 271, NOT_MONITORED 32 — each group's median rate within a point of the
 * others'). A row with any other status is not a sale and is left out, so that
 * a rejected or unpaid order — a price nobody paid — can never enter the
 * clearing price, should Amboss start to return such rows (review 2026-11-10,
 * OFFER-12: the status was stored and never looked at). A row that names no
 * status is kept: the field going missing must not empty the history.
 */
export const SOLD_LEASE_STATUSES: ReadonlySet<string> = new Set(["ACTIVE", "FINISHED", "FINISHED_EARLY", "NOT_MONITORED"]);
/** (In any case: a status Amboss spelt otherwise one day dropped a sale
 *  from the clearing price without a word — review of P2, n4.) */
const isSale = (status: string | null | undefined): boolean => !status || SOLD_LEASE_STATUSES.has(status.toUpperCase());

/**
 * The fewest sales a market price is read from. Below it, it would be the
 * price of a handful of orders (review 2026-11-10, OFFER-3: ONE sale in an
 * offer's size band, 200 days old, set its whole price).
 */
export const MIN_CLEARING_SAMPLE = 12;

interface HistoryState {
  fetchedAt: number;
  from: string;
  orders: MarketOrder[];
}

const DAY = 86_400_000;
/** The history barely moves within a day; refetch every 6h at most. */
const TTL_MS = 6 * 3_600_000;
/** How much history we keep. A year is plenty and still only ~400 kB raw. */
const FETCH_DAYS = 365;

let store: JsonStore<HistoryState> | null = null;
let state: HistoryState | null = null;
let inFlight: Promise<void> | null = null;

/** Idempotent; called once at startup. */
export function initMagmaHistory(dataDir: string): void {
  if (store) return;
  store = new JsonStore<HistoryState>(dataDir, "magma-history.json");
  state = store.read({ fetchedAt: 0, from: "", orders: [] });
  // A history stored before only sales were kept (isSale).
  state.orders = state.orders.filter((o) => isSale(o.status));
}

function mapOrder(r: RawMarketOrder): MarketOrder | null {
  const at = new Date(r.date).getTime();
  const sizeSat = Number(r.size);
  const blocks = Number(r.block_duration);
  const apr = Number(r.lnr);
  if (!Number.isFinite(at) || !Number.isFinite(sizeSat) || !Number.isFinite(blocks)) return null;
  if (!Number.isFinite(apr) || apr <= 0 || apr > MAX_SANE_APR) return null;
  if (sizeSat < MIN_SANE_SIZE || blocks <= 0) return null;
  if (!isSale(r.status)) return null;
  return {
    at,
    sizeSat,
    blocks,
    apr,
    leasePpm: Math.round((apr * blocks * 1_000_000) / BLOCKS_PER_YEAR),
    status: r.status ?? "",
  };
}

/**
 * Refresh the cached history if it is stale. Never throws: if Amboss is down we
 * keep serving whatever we last stored, and the caller falls back to listed
 * prices when there is nothing at all.
 */
export async function refreshMagmaHistory(force = false): Promise<void> {
  if (!store || !state) return;
  if (!force && Date.now() - state.fetchedAt < TTL_MS && state.orders.length) return;
  if (inFlight) return inFlight;
  const from = new Date(Date.now() - FETCH_DAYS * DAY).toISOString().slice(0, 10);
  inFlight = (async () => {
    try {
      const raw = await marketOrderHistory(from);
      const orders = raw.map(mapOrder).filter((o): o is MarketOrder => o !== null);
      // Only replace a populated cache with something that actually parsed.
      if (orders.length || !state!.orders.length) {
        state!.orders = orders.sort((a, b) => a.at - b.at);
        state!.from = from;
      }
      state!.fetchedAt = Date.now();
      store!.write(state!);
    } catch {
      // Keep the last good history; the age is surfaced to the caller.
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** True once we have any real history to price against. */
export function hasMagmaHistory(): boolean {
  return !!state?.orders.length;
}

export function magmaHistoryAgeHours(): number | null {
  if (!state?.fetchedAt) return null;
  return Math.round((Date.now() - state.fetchedAt) / 3_600_000);
}

function inWindow(days: number): MarketOrder[] {
  if (!state) return [];
  const cutoff = Date.now() - days * DAY;
  return state.orders.filter((o) => o.at >= cutoff);
}

export interface MarketQuery {
  /** The lease being priced, in blocks (default: the standard one). */
  blocks?: number;
  /** This node's own sales: not the market's, and left out — or an offer that
   *  sells cheap would talk its own market price down. */
  own?: OwnSale[];
  /** Amboss's fee by order size (ambossFeeOf). */
  ambossFeePpm?: (sizeSat: number) => number;
}

interface Sale extends LeaseSale {
  at: number;
  blocks: number;
}

/** A row is this node's own sale: the same order, by its size and time. */
const isOwn = (o: { at: number; sizeSat: number }, own: OwnSale[]): boolean =>
  own.some((x) => x.sizeSat === o.sizeSat && Math.abs(x.at - o.at) < 60_000);

/** The other sellers' sales, each at what its seller got. */
function otherSales(q: MarketQuery): Sale[] {
  const fee = q.ambossFeePpm ?? ambossFeeOf();
  const own = q.own ?? [];
  return (
    (state?.orders ?? [])
      .filter((o) => !isOwn(o, own))
      .map((o) => ({ at: o.at, blocks: o.blocks, sizeSat: o.sizeSat, netPpm: o.leasePpm - fee(o.sizeSat) }))
      // Nothing left for the seller: a node selling to itself, not a price.
      .filter((s) => s.netPpm > 0)
  );
}

/** Leases of one length: within a tenth of it (4,032 blocks count as 4,320). */
const ofLease = (blocks: number) => (o: { blocks: number }) => Math.abs(o.blocks - blocks) <= blocks * 0.1;

/** The sales of the shortest window (30, 90, 365 days) that has `least` of
 *  them: a quiet fortnight must not make a confident wrong number. */
function recent(list: Sale[], least: number): { sales: Sale[]; days: number } | null {
  for (const days of [30, 90, 365]) {
    const cutoff = Date.now() - days * DAY;
    const sales = list.filter((s) => s.at >= cutoff);
    if (sales.length >= least) return { sales, days };
  }
  return null;
}

function priceOf(pool: { sales: Sale[]; days: number }, line: PriceLine, blocks: number, basis: MarketPrice["basis"]): MarketPrice {
  const sizes = pool.sales.map((s) => s.sizeSat).sort((a, b) => a - b);
  return {
    ...line,
    ...quartilesAroundLine(line, pool.sales),
    count: pool.sales.length,
    windowDays: pool.days,
    ordersPerMonth: Math.round((pool.sales.length / pool.days) * 30 * 10) / 10,
    medianSizeSat: quantile(sizes, 0.5),
    smallSat: quantile(sizes, 0.1),
    largeSat: quantile(sizes, 0.9),
    blocks,
    basis,
  };
}

/**
 * What the market pays for a lease of `blocks` (see MarketPrice).
 *
 * Read from the sales of leases of that length. Not from the rate a year of
 * every lease, as before: buyers pay about the same for a lease whatever its
 * length (medians of 90 days: 3,153 ppm for 30 days, 2,007 for 90, 2,828 for
 * 180) — at the same rate a year, a 90-day offer was priced at three times
 * what 90-day leases sell for.
 *
 * Null: no history, or fewer than MIN_CLEARING_SAMPLE sales in a year in the
 * whole market — the caller falls back to the listed offers, or holds.
 */
export function marketPrice(q: MarketQuery = {}): MarketPrice | null {
  const blocks = q.blocks ?? DEFAULT_LEASE_BLOCKS;
  const all = otherSales(q);
  const same = all.filter(ofLease(blocks));

  const enough = recent(same, LINE_SAMPLE);
  if (enough) return priceOf(enough, fitPriceLine(enough.sales) as PriceLine, blocks, "lease");

  const some = recent(same, MIN_CLEARING_SAMPLE);
  const standard = blocks === DEFAULT_LEASE_BLOCKS ? null : marketPrice({ ...q, blocks: DEFAULT_LEASE_BLOCKS });
  if (standard) {
    if (!some) return { ...standard, blocks, basis: "standard_lease" };
    const levels = some.sales.map((s) => s.netPpm / linePpmAt(standard, s.sizeSat)).sort((a, b) => a - b);
    const level = quantile(levels, 0.5);
    return priceOf(some, { ratePpm: Math.round(standard.ratePpm * level), baseSat: Math.round(standard.baseSat * level) }, blocks, "lease_level");
  }
  if (some) return priceOf(some, fitPriceLine(some.sales) as PriceLine, blocks, "lease");
  const every = recent(all, MIN_CLEARING_SAMPLE);
  return every ? priceOf(every, fitPriceLine(every.sales) as PriceLine, blocks, "every_lease") : null;
}

/** One sale on the market's chart: when, the channel's size, and what its
 *  seller got (ppm of the size, Amboss's own fee not in it). */
export interface MarketSale {
  at: number;
  sizeSat: number;
  ppm: number;
}

/** The other sellers' sales a market price is read from, newest first: leases
 *  of its length within its window. */
export function salesBehind(market: MarketPrice, q: MarketQuery = {}): MarketSale[] {
  const since = Date.now() - market.windowDays * DAY;
  return otherSales(q)
    .filter(ofLease(market.blocks))
    .filter((s) => s.at >= since)
    .sort((a, b) => b.at - a.at)
    .slice(0, 300)
    .map((s) => ({ at: s.at, sizeSat: s.sizeSat, ppm: Math.round(s.netPpm) }));
}

/** A market price at one channel size. */
export function clearingAt(market: MarketPrice, sizeSat: number): ClearingStats {
  const at = linePpmAt(market, sizeSat);
  return {
    count: market.count,
    windowDays: market.windowDays,
    ordersPerMonth: market.ordersPerMonth,
    p25Ppm: Math.round(at * market.low),
    medianPpm: Math.round(at),
    p75Ppm: Math.round(at * market.high),
    medianApr: ((at / 1_000_000) * BLOCKS_PER_YEAR) / market.blocks,
    medianSizeSat: market.medianSizeSat,
    blocks: market.blocks,
    ratePpm: market.ratePpm,
    baseSat: market.baseSat,
    basis: market.basis,
  };
}

/** Orders this close together are one purchase: a buyer taking several
 *  channels at once decided once. */
const ONE_PURCHASE_MS = 20 * 60_000;
/** Purchases are counted over this many days for how many there are a day. */
const DEMAND_DAYS = 30;

/** What buyers want of an offer's sizes and lease (its own sales are such
 *  purchases too). */
export function demandFor(offer: { minSat: number; maxSat: number; blocks: number }, ambossFeePpm?: MarketQuery["ambossFeePpm"]): Demand {
  const since = Date.now() - DEMAND_DAYS * DAY;
  const sales = otherSales({ ambossFeePpm, own: [] })
    .filter(ofLease(offer.blocks))
    .filter((s) => s.at >= since && s.sizeSat >= offer.minSat && s.sizeSat <= offer.maxSat)
    .sort((a, b) => a.at - b.at);
  const purchases = sales.filter((s, i) => i === 0 || s.at - sales[i - 1].at > ONE_PURCHASE_MS).length;
  return { perDay: purchases / DEMAND_DAYS, sizeSat: sales.length ? sales.reduce((sum, s) => sum + s.sizeSat, 0) / sales.length : 0 };
}

/**
 * The purchases an offer could have served while it was for sale — as its
 * record has it (magmaPricing lookedAt) — and whether they came to it. As far
 * as the history goes: it is read every six hours; its own orders are known at
 * once.
 *
 * Every order of this node counts as one that came, whatever became of it: a
 * buyer chose this offer at this price (review of the package: an order turned
 * down for want of coins counted as "none came to it", and the price went
 * down). An order doesn't name its offer: with several, it is the one's that
 * asked what the order pays and takes its size, else one that asked it, else
 * of those that take it. One that pays another price than the record has (it
 * was changed between two looks) came at the price it pays.
 */
export function purchasesSeen(
  offerId: string,
  now: {
    log: Record<string, PriceSpan[]>;
    /** How long before an order its offer may have been seen last (spanAt). */
    gapMs: number;
    orders: OwnOrder[];
    /** This node's own sales, which are in the history too. */
    own: OwnSale[];
    blocks: number;
    ambossFeePpm?: MarketQuery["ambossFeePpm"];
  },
): Purchase[] {
  const spans = now.log[offerId] ?? [];
  const askedSat = (s: PriceSpan, sizeSat: number) => s.baseFeeSats + (s.feeRatePpm * sizeSat) / 1_000_000;
  const asked = (o: OwnOrder, s: PriceSpan) => o.feeSat !== null && Math.abs(askedSat(s, o.sizeSat) - o.feeSat) <= 2;
  const fits = (sizeSat: number, s: PriceSpan) => sizeSat >= s.minSat && sizeSat <= s.maxSat;
  const match = (o: OwnOrder, s: PriceSpan | null) => (s ? (asked(o, s) ? 2 : 0) + (fits(o.sizeSat, s) ? 1 : 0) : 0);
  const came = now.orders.flatMap((o): Purchase[] => {
    const span = spanAt(spans, o.at, now.gapMs);
    const mine = match(o, span);
    if (!span || mine === 0 || Object.values(now.log).some((l) => match(o, spanAt(l, o.at, now.gapMs)) > mine)) return [];
    const paid = o.feeSat === null || asked(o, span) ? 1 : o.feeSat / askedSat(span, o.sizeSat);
    return Number.isFinite(paid) ? [{ at: o.at, share: span.share * paid, came: true }] : [];
  });
  const went = otherSales({ ambossFeePpm: now.ambossFeePpm, own: now.own })
    .filter(ofLease(now.blocks))
    .flatMap((o): Purchase[] => {
      const span = spanAt(spans, o.at, 0);
      return span && fits(o.sizeSat, span) ? [{ at: o.at, share: span.share, came: false }] : [];
    });
  const out: Purchase[] = [];
  let lastAt = -Infinity;
  for (const p of [...came, ...went].sort((a, b) => a.at - b.at)) {
    const same = p.at - lastAt <= ONE_PURCHASE_MS;
    lastAt = p.at;
    if (!same) out.push(p);
    // One of its channels from this offer: the purchase came to it.
    else if (p.came && !out[out.length - 1].came) out[out.length - 1] = p;
  }
  return out;
}

/** The median size of the orders of the last 90 days (null: none known). */
export function medianOrderSize(): number | null {
  const sizes = inWindow(90)
    .map((o) => o.sizeSat)
    .sort((a, b) => a - b);
  return sizes.length ? quantile(sizes, 0.5) : null;
}

/** The lease length buyers actually ask for most often, for our min_block_length. */
export function popularLeaseBlocks(days = 90): number {
  const pool = inWindow(days);
  if (!pool.length) return DEFAULT_LEASE_BLOCKS;
  const counts = new Map<number, number>();
  for (const o of pool) counts.set(o.blocks, (counts.get(o.blocks) ?? 0) + 1);
  let best = DEFAULT_LEASE_BLOCKS;
  let bestN = -1;
  for (const [blocks, n] of counts) {
    if (n > bestN) {
      bestN = n;
      best = blocks;
    }
  }
  return best;
}

/**
 * The lease a new offer promises, and the one an offer with a lease no order
 * uses is given: 30 days (4,320 blocks), fixed. min_block_length is a MINIMUM
 * the seller commits to, so 4,320 serves the longer leases too — every sale
 * of the last 90 days in the live history (638 of 30 days, 78 of 90, 25 of
 * 180, 23 of 60) fits it.
 *
 * It used to follow the lease most sales carried (popularLeaseBlocks): had
 * 60-day leases led for a quarter, auto-size would have rewritten every
 * managed offer's MINIMUM to 8,640 blocks and shut out each 30-day buyer —
 * the most frequent lease is not the best minimum (review 2026-11-10,
 * OFFER-5; othervice's decision E4: the minimum lease is the operator's, the
 * market's most frequent lease is shown as information only). An offer whose
 * operator chose a longer common lease keeps it (keptLeaseBlocks).
 */
export function standardLeaseBlocks(): number {
  return DEFAULT_LEASE_BLOCKS;
}

/**
 * The lease an offer keeps — when the autopilot's auto-size writes its terms,
 * when it is priced as it stands, and when a price button on Market → Sell
 * rewrites its terms: one buyers order, at least as long as the standard — a
 * longer minimum chosen on purpose (60, 90, 180 days) still serves its
 * buyers, and is the operator's choice (E4). Anything else — the old
 * 4,032-block default, a shorter or an odd one — becomes the standard. The
 * Sell tab's leaseToKeep (web/src/magmaView.ts) is the same rule.
 */
export function keptLeaseBlocks(blocks: number, standard: number = standardLeaseBlocks()): number {
  return COMMON_LEASE_BLOCKS.includes(blocks) && blocks >= standard ? blocks : standard;
}

/** How much longer than an offer's own lease the lease its price was worked
 *  out for may be (priceFitsLease). */
const MAX_LEASE_OVERCHARGE = 1.25;

/**
 * May a price worked out for a `priceLease`-block lease go onto an offer that
 * keeps `offerLease` blocks? Yes for the same lease. Yes for a slightly longer
 * one — the old 4,032-block offer priced for the standard 4,320: that price
 * clears the shorter lease's profit floor too, dearer by the length ratio (7%
 * here, at most a quarter). Never for a SHORTER lease: it would sell the
 * longer one at the shorter one's price, below its profit floor — a 90-day
 * offer at the 30-day price. Nor for a much longer one (a 4,320-block offer
 * at a 60-day price: twice what its lease is worth).
 */
export function priceFitsLease(priceLease: number, offerLease: number): boolean {
  return priceLease >= offerLease && priceLease <= offerLease * MAX_LEASE_OVERCHARGE;
}

/** Market-wide activity, for the "is anything selling at all" line in the UI. */
export function marketActivity(days = 90): { orders: number; perDay: number; windowDays: number } | null {
  if (!state?.orders.length) return null;
  const pool = inWindow(days);
  return {
    orders: pool.length,
    perDay: Math.round((pool.length / days) * 10) / 10,
    windowDays: days,
  };
}

/** Test seam: load a known history instead of hitting the network. Each order's
 *  `leasePpm` is what its SELLER got; Amboss's fee goes on top, as in the
 *  history Amboss returns. */
export function __setHistoryForTests(orders: MarketOrder[]): void {
  const fee = ambossFeeOf();
  const paid = orders.map((o) => {
    const leasePpm = o.leasePpm + fee(o.sizeSat);
    return { ...o, leasePpm, apr: (leasePpm * BLOCKS_PER_YEAR) / (o.blocks * 1_000_000) };
  });
  state = { fetchedAt: Date.now(), from: "test", orders: paid.sort((a, b) => a.at - b.at) };
}
