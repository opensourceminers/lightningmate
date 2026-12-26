/**
 * What a Magma offer asks: the market's price line, where on it this node's
 * offer stands, and the search for the price it earns the most at. Pure — the
 * sales come from magmaHistory.ts, the search's memory from the autopilot.
 *
 * Measured on 2026-12-26, on 180 days of Amboss's completed orders and on this
 * app's first live seller:
 *
 *  - The market has one price for every channel size: a rate plus a base fee.
 *    Over 30 days that was 3,000 ppm + 568 sat, and in every size band from
 *    1M to 50M the median sale was within 5 % of that line (only 3 of the 251
 *    were smaller than 1M). The engine used
 *    to take the median of the sales inside the offer's own size window and
 *    split it with the median base of the LISTED offers — a price that is right
 *    at one size only. The listed base jumped between 284 and 3,692 sat with a
 *    handful of listings, the window moved with the mempool and with every
 *    order's reservation, and the live offer was rewritten nearly 60 times in
 *    33 days, between half and one and a half times the market. This line
 *    would have taken 5 writes in 150 days.
 *  - Price decides whether an offer sells. While the live offer asked 10 % over
 *    the line or more (14 days), 71 purchases it could have served went to
 *    other sellers. Its sales since December came at 47–72 % of the line, two
 *    of them 21 and 16 minutes after its price had dropped. (The code said the
 *    opposite: "Amboss picks the seller, being cheaper wins nothing".)
 *  - How far under the market is far enough can't be read off anywhere: it
 *    depends on the seller's score and on how much it lists. So the offer
 *    starts just under the market and learns it, from what came to it and what
 *    went elsewhere at each price it had (nextSearch) — a step at a time and
 *    within bounds, never the open-ended one that once walked an offer to zero.
 */

/** A price for every channel size: rate × size + base. */
export interface PriceLine {
  ratePpm: number;
  baseSat: number;
}

/** One completed lease: its size and what its seller got for it, in ppm of
 *  the size (Amboss's own fee, which the buyer pays on top, taken off). */
export interface LeaseSale {
  sizeSat: number;
  netPpm: number;
}

/** The line's price at a size, as ppm of that size. */
export const linePpmAt = (line: PriceLine, sizeSat: number): number => line.ratePpm + (sizeSat > 0 ? (line.baseSat / sizeSat) * 1_000_000 : 0);

/** The value at a share of a sorted list. */
export const quantile = (sorted: number[], q: number): number =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))] : 0;

const lowerMedian = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[(s.length - 1) >> 1] : 0;
};

/** Fewer sales than this say what a lease costs, not how its price splits into
 *  a rate and a base: the line is then a rate alone. */
export const LINE_SAMPLE = 40;
/** No base fee above this is read from the sales (the market's is ~570 sat). */
const MAX_BASE_SAT = 5_000;

/**
 * The line that lies closest to what sellers got: the rate and base with the
 * least total distance to the sales (least absolute deviations — one sale at
 * ten times the price moves it no more than one just above it). For a base
 * given, the best rate is the median of what is left; the total distance is
 * convex in the base, so a search over whole sats finds the best one.
 */
export function fitPriceLine(sales: LeaseSale[]): PriceLine | null {
  if (!sales.length) return null;
  if (sales.length < LINE_SAMPLE) return { ratePpm: Math.max(0, Math.round(lowerMedian(sales.map((s) => s.netPpm)))), baseSat: 0 };
  const tried = new Map<number, { rate: number; distance: number }>();
  const at = (base: number) => {
    let x = tried.get(base);
    if (!x) {
      const rest = sales.map((s) => s.netPpm - (base / s.sizeSat) * 1_000_000);
      const rate = Math.max(0, lowerMedian(rest));
      x = { rate, distance: rest.reduce((sum, r) => sum + Math.abs(r - rate), 0) };
      tried.set(base, x);
    }
    return x;
  };
  let lo = 0;
  let hi = MAX_BASE_SAT;
  // (Ties go down: sales that can't tell a base from the rate — all of one
  // size — give none.)
  const TIE = 1e-6;
  while (hi - lo > 2) {
    const third = Math.floor((hi - lo) / 3);
    if (at(lo + third).distance <= at(hi - third).distance + TIE) hi -= third;
    else lo += third;
  }
  let best = lo;
  for (let b = lo + 1; b <= hi; b++) if (at(b).distance < at(best).distance - TIE) best = b;
  return { ratePpm: Math.round(at(best).rate), baseSat: best };
}

/** What sellers got relative to the line: the quartiles (1 = on the line). */
export function quartilesAroundLine(line: PriceLine, sales: LeaseSale[]): { low: number; high: number } {
  const ratios = sales
    .map((s) => ({ at: linePpmAt(line, s.sizeSat), net: s.netPpm }))
    .filter((x) => x.at > 0)
    .map((x) => x.net / x.at)
    .sort((a, b) => a - b);
  if (!ratios.length) return { low: 1, high: 1 };
  return { low: Math.min(1, quantile(ratios, 0.25)), high: Math.max(1, quantile(ratios, 0.75)) };
}

// ── where on the line an offer stands ────────────────────────────────────────

export type PricingMode = "fast" | "balanced" | "premium" | "auto";

/**
 * Where "balanced" — and "auto" — starts: 2 % under the market. A quarter of
 * all sales are made at exactly the market's price, most of them by sellers
 * with a higher score and far more listed; at the same price they come first.
 * Of 147 purchases of 250k to 10M in 30 days, 94 had an order that paid more
 * than 98 % of the line, only 63 one that paid more than all of it.
 */
export const JUST_UNDER_MARKET = 0.98;
/** "Fast" starts at the low quartile, and at least this far under the market. */
const FAST_AT_MOST = 0.95;
/** One step of the search, as a share of the market's price. */
export const SEARCH_STEP = 0.05;
/** No search goes below this share of the market's price (nor below the
 *  offer's profit floor). */
export const SEARCH_FLOOR = 0.6;
/** A step down needs this many purchases that went to other sellers at the
 *  price it has: a quiet market says nothing about the price. */
export const SEARCH_PURCHASES = 5;
/** And two steps down are at least this far apart: a few days in which nobody
 *  could order — the node not reachable, its score down — look just like a
 *  price that is too high, and would sell everything at two thirds of the
 *  market's price within a week. */
export const SEARCH_DOWN_GAP_MS = 72 * 3_600_000;
/** A price has to promise this much more than the one it has. */
const WORTH_A_STEP = 1.02;

/** Each mode's own level, as a share of the market's price. */
export function modeLevels(market: { low: number; high: number }): { fast: number; balanced: number; premium: number } {
  return {
    fast: Math.min(FAST_AT_MOST, Math.max(SEARCH_FLOOR, market.low)),
    balanced: JUST_UNDER_MARKET,
    premium: Math.max(1, market.high),
  };
}

const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;

/** The prices a mode may ask, dearest first, as shares of the market's: from
 *  its own level (`start`) down to the floor — the last step may be a shorter
 *  one, but not under half a step: that is no other price — and, "auto" only,
 *  up as far as the premium one. "Premium" holds its price. */
export function priceLevels(mode: PricingMode, market: { low: number; high: number }): { levels: number[]; start: number } {
  const l = modeLevels(market);
  if (mode === "premium") return { levels: [round4(l.premium)], start: round4(l.premium) };
  const start = round4(mode === "fast" ? l.fast : l.balanced);
  const levels = [start];
  const half = SEARCH_STEP / 2;
  for (let low = start; low - half > SEARCH_FLOOR; levels.push(low)) low = round4(Math.max(SEARCH_FLOOR, low - SEARCH_STEP));
  const above = (level: number) => round4(level / (1 - SEARCH_STEP));
  if (mode === "auto") for (let top = above(start); top <= l.premium; top = above(top)) levels.unshift(top);
  return { levels, start };
}

// ── what an offer has seen ───────────────────────────────────────────────────

/** A stretch of time an offer was for sale at one price, as the autopilot
 *  records it. */
export interface PriceSpan {
  from: string;
  /** The last look that found it so. */
  to: string;
  feeRatePpm: number;
  baseFeeSats: number;
  /** That price as a share of the market's then. */
  share: number;
  /** The sizes an order could have. */
  minSat: number;
  maxSat: number;
  /** It was found not for sale any more: the next stretch is a new one. */
  ended?: true;
}

/** An offer that is for sale, as a look finds it. */
export type OnSale = Pick<PriceSpan, "feeRatePpm" | "baseFeeSats" | "minSat" | "maxSat">;

/** One purchase an offer could have served: when, what the offer asked then
 *  (a share of the market's price), and whether it came to it. */
export interface Purchase {
  at: number;
  share: number;
  came: boolean;
}

/** What the market asks for of an offer's sizes and lease: purchases a day,
 *  and the size of their channels. */
export interface Demand {
  perDay: number;
  sizeSat: number;
}

/** What an offer asks for a lease of this size, as a share of the market's price. */
export const shareOfMarket = (price: PriceLine, market: PriceLine, sizeSat: number): number => linePpmAt(price, sizeSat) / linePpmAt(market, sizeSat);

/** What was seen longer ago than this says nothing any more; and no offer's
 *  record is longer than this many stretches. */
const SEEN_FOR_MS = 180 * 86_400_000;
const SPANS_KEPT = 200;

/**
 * The record of when an offer was for sale and at which price, after one more
 * look: the last stretch goes on while the offer stands as it did, and a new
 * one begins with every other price or size — or when the market has moved
 * away from the price. `offer` null: it isn't for sale. More than `gapMs`
 * since the last look: what was in between isn't known, and is left out.
 */
export function lookedAt(spans: PriceSpan[], now: { atMs: number; gapMs: number; offer: OnSale | null; share: number | null }): PriceSpan[] {
  const at = new Date(now.atMs).toISOString();
  const last = spans.length ? spans[spans.length - 1] : null;
  const sinceMs = last ? now.atMs - Date.parse(last.to) : -1;
  const goesOn = last !== null && !last.ended && sinceMs >= 0 && sinceMs <= now.gapMs;
  const samePrice = goesOn && !!now.offer && last.feeRatePpm === now.offer.feeRatePpm && last.baseFeeSats === now.offer.baseFeeSats;
  const kept = spans.filter((s) => now.atMs - Date.parse(s.to) <= SEEN_FOR_MS).slice(-SPANS_KEPT);
  if (goesOn) {
    // (Another price now: since when isn't known. The stretch ends where it was last seen.)
    if (samePrice) kept[kept.length - 1] = { ...last, to: at };
    else if (!now.offer) kept[kept.length - 1] = { ...last, ended: true };
  }
  if (!now.offer || now.share === null || !(now.share > 0)) return kept;
  const near = (a: number, b: number) => Math.abs(a - b) <= b * 0.1;
  if (samePrice && near(last.minSat, now.offer.minSat) && near(last.maxSat, now.offer.maxSat) && Math.abs(last.share - now.share) < SEARCH_STEP / 2) return kept;
  return [...kept, { from: at, to: at, ...now.offer, share: round4(now.share) }];
}

/**
 * The stretch an order came in: the last one begun before it, if the offer was
 * seen for sale up to it — or, sold out by that very order, up to `gapMs`
 * before it.
 */
export function spanAt(spans: PriceSpan[], atMs: number, gapMs: number): PriceSpan | null {
  for (let i = spans.length - 1; i >= 0; i--) {
    if (Date.parse(spans[i].from) > atMs) continue;
    return atMs - Date.parse(spans[i].to) <= gapMs ? spans[i] : null;
  }
  return null;
}

/** What was seen counts half after this long. */
const SEEN_HALF_LIFE_MS = 60 * 86_400_000;

/**
 * What the engine thinks possible before it has seen anything: of the
 * purchases an offer could serve at the market's price, one in 1,000 to two in
 * three come to it, and each 5 % off the price brings none, or up to three
 * and a half times as many. Every pair is one curve, all equally likely; what
 * the offer sees makes some of them more likely than others (worthOf).
 */
const COME_AT_MARKET = [0.001, 0.0025, 0.005, 0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64];
const STEEPNESS = [0, 3, 6, 10, 15, 25];
/** No price brings every purchase. */
const COME_AT_MOST = 0.8;
/** An offer at more than twice the market's price is read as one at twice: how
 *  much dearer it was says nothing about the prices the search picks from (one
 *  parked at 30 times left no curve with a chance at all). */
const DEAREST_SEEN = 2;
const chance = (atMarket: number, steep: number, share: number): number => Math.min(COME_AT_MOST, atMarket * Math.exp(-steep * (share - 1)));

/**
 * What the coins on offer are expected to earn at each price, per day they are
 * bound: the price, over the lease and the wait for a buyer before it. How
 * long that wait is follows from how many purchases there are and what share
 * of them comes at that price — read from what the offer has seen at the
 * prices it had. (Only how the prices compare matters, not the unit.)
 */
export function worthOf(
  shares: number[],
  now: { nowMs: number; purchases: Purchase[]; demand: Demand; stockSat: number; leaseDays: number },
): number[] {
  const seen = new Map<number, { came: number; lost: number }>();
  for (const p of now.purchases) {
    const share = Math.min(DEAREST_SEEN, Math.round(p.share * 100) / 100);
    const s = seen.get(share) ?? { came: 0, lost: 0 };
    s[p.came ? "came" : "lost"] += Math.pow(0.5, Math.max(0, now.nowMs - p.at) / SEEN_HALF_LIFE_MS);
    seen.set(share, s);
  }
  const curves = COME_AT_MARKET.flatMap((atMarket) =>
    STEEPNESS.map((steep) => {
      let log = 0;
      for (const [share, s] of seen) {
        const c = chance(atMarket, steep, share);
        log += s.came * Math.log(c) + s.lost * Math.log(1 - c);
      }
      return { atMarket, steep, log };
    }),
  );
  const likeliest = Math.max(...curves.map((c) => c.log));
  // Its channels go one after the other: on average half of them wait longer.
  const channels = Math.max(1, now.stockSat / Math.max(1, now.demand.sizeSat));
  return shares.map((share) =>
    curves.reduce((sum, c) => {
      const waitDays = (channels + 1) / 2 / (now.demand.perDay * chance(c.atMarket, c.steep, share));
      return sum + (Math.exp(c.log - likeliest) * share) / (now.leaseDays + waitDays);
    }, 0),
  );
}

/** One offer's search, as the autopilot keeps it. */
export interface PriceSearch {
  /** What it asks, as a share of the market's price. */
  level: number;
  /** The last step, and why. */
  moved?: { at: string; dir: "down" | "up"; why: string };
  /** The most it has had to sell, and where the search last stood with at
   *  least half of that. `left`: since then it had less than a quarter. */
  bulk?: { stockSat: number; level: number; left?: true };
}

/** When the search took its last step (one dated later than now — the clock
 *  was wrong — says nothing). */
const steppedAt = (s: PriceSearch, nowMs: number): number => {
  const at = s.moved ? Date.parse(s.moved.at) : NaN;
  return at <= nowMs ? at : -Infinity;
};

/** What came of an offer's price since the search's last step: the purchases
 *  it could have served at it, and how many of them came. (At another price —
 *  the one before the step, which Amboss kept because the write didn't land,
 *  or one set by hand — they say nothing about this one.) */
export function seenAtLevel(s: PriceSearch, purchases: Purchase[], nowMs: number): { purchases: number; came: number } {
  const sinceMs = steppedAt(s, nowMs);
  const seen = purchases.filter((p) => p.at >= sinceMs && Math.abs(p.share - s.level) < SEARCH_STEP * 0.7);
  return { purchases: seen.length, came: seen.filter((p) => p.came).length };
}

/** The search as it stands under a mode: on the mode's level nearest to where
 *  it was — a new offer's, on the mode's own. ("Premium" searches nothing: no
 *  step led to its price.) */
export function searchFrom(prev: PriceSearch | undefined, mode: PricingMode, market: { low: number; high: number }): PriceSearch {
  const { levels, start } = priceLevels(mode, market);
  if (mode === "premium") return { level: start };
  const from = prev && Number.isFinite(prev.level) ? prev.level : start;
  return { level: nearest(levels, from), ...(prev?.moved ? { moved: prev.moved } : {}), ...(prev?.bulk ? { bulk: prev.bulk } : {}) };
}
const nearest = (levels: number[], to: number): number => levels.reduce((best, l) => (Math.abs(l - to) < Math.abs(best - to) ? l : best));

/** What is kept of a search after a look at it. Where it took no step, the
 *  level it had stays as it was learned, also while the mode — or the market's
 *  quartile — has none there: it is back once they have. "Premium" keeps what
 *  the others learned. */
export function searchToKeep(prev: PriceSearch | undefined, looked: PriceSearch, mode: PricingMode): PriceSearch | undefined {
  if (mode === "premium") return prev;
  return prev && prev.moved?.at === looked.moved?.at ? { ...looked, level: prev.level } : looked;
}

/** What a look at the search goes by. */
export interface SearchLook {
  nowMs: number;
  mode: PricingMode;
  /** The quartiles around the market's price. */
  market: { low: number; high: number };
  /** The least the offer may ask (its profit floor), as a share of it. */
  floorShare: number;
  /** What it has to sell (sat), and its smallest order. */
  stockSat: number;
  minSat: number;
  demand: Demand;
  /** What it has seen (magmaHistory purchasesSeen). */
  purchases: Purchase[];
  leaseDays: number;
}

/** The prices the search may pick from, where it stands among them (`at`), and
 *  the one worth a step (`best`; `at`: none is). Null: nothing to find — the
 *  floor sets the price, there is nothing to sell, or nobody buys. */
function outlook(s: PriceSearch, now: SearchLook): { levels: number[]; at: number; best: number } | null {
  const levels = priceLevels(now.mode, now.market).levels.filter((l) => l >= now.floorShare);
  const at = levels.indexOf(s.level);
  if (at < 0 || now.stockSat < Math.max(1, now.minSat) || !(now.demand.perDay > 0)) return null;
  const worth = worthOf(levels, now);
  const best = worth.indexOf(Math.max(...worth));
  return { levels, at, best: best >= 0 && worth[best] > worth[at] * WORTH_A_STEP ? best : at };
}

/** Why the search goes no lower than where it stands: at its end, a step short
 *  of the profit floor, or no lower price is expected to earn enough more.
 *  Null: it may. */
export function whyNoLower(s: PriceSearch, now: SearchLook): "search_floor" | "profit_floor" | "earns_no_more" | null {
  if (now.mode === "premium") return null;
  const lower = priceLevels(now.mode, now.market).levels.find((l) => l < s.level);
  if (lower === undefined) return "search_floor";
  if (lower < now.floorShare) return "profit_floor";
  const o = outlook(s, now);
  return o && o.best <= o.at ? "earns_no_more" : null;
}

/**
 * The search's next state, looked at once a run: the price at which the coins
 * on offer are expected to earn the most (worthOf), one step at a time —
 *
 *  - down only after SEARCH_PURCHASES purchases it could have served went to
 *    other sellers at the price it has, and SEARCH_DOWN_GAP_MS after the last
 *    step down;
 *  - up only after an order came at it — or back up when a small rest is
 *    followed by at least four times as much: the price the rest went down to,
 *    because few buyers want so little, is no price for all the coins (tried:
 *    15 days with 1.5M, then 20M, earned 15 % less than one that never
 *    searched);
 *  - never under the profit floor, and not while that sets the price.
 *
 * It starts at the mode's own level. How well a price sells depends on the
 * seller's score, on how much it lists and on what others list, and can't be
 * read off anywhere; so the offer learns it. Tried on 145 days of real
 * purchases against fourteen kinds of buyers (2026-12-26), from ones who don't
 * look at the price to ones who only take the cheapest: with 3M to 40M to sell
 * it earned 91 to 93 % of what the best fixed price would have, known
 * beforehand. Fixed steps — down after a day and a half unsold, up when it
 * sold out within two — earned 85 to 89 %, and in the worst case 40 instead of
 * 66: they went down on five purchases that said next to nothing, and hardly
 * ever up again.
 */
export function nextSearch(prev: PriceSearch | undefined, now: SearchLook): PriceSearch {
  const from = searchFrom(prev, now.mode, now.market);
  if (now.mode === "premium" || !(now.stockSat > 0)) return from;
  const stockSat = Math.max(from.bulk?.stockSat ?? 0, now.stockSat);
  if (now.stockSat < stockSat / 2) {
    const left = from.bulk?.left || now.stockSat < stockSat / 4;
    return step({ ...from, bulk: { stockSat, level: from.bulk?.level ?? from.level, ...(left ? { left: true as const } : {}) } }, now);
  }
  // (Never had a quarter of this before: all it learned, it learned with a rest.)
  const { levels, start } = priceLevels(now.mode, now.market);
  const more = from.bulk !== undefined && from.bulk.stockSat < now.stockSat / 4;
  const had = more ? start : from.bulk?.left ? nearest(levels, from.bulk.level) : 0;
  const why = `there is much ${more ? "more to sell than before: back to where the search starts" : "to sell again: back to the price it had with that"}, not the one a small rest was offered at (${Math.round(from.level * 100)}% of the market's price)`;
  const s = had > from.level ? { level: had, moved: { at: new Date(now.nowMs).toISOString(), dir: "up" as const, why } } : step(from, now);
  return { ...s, bulk: { stockSat, level: s.level } };
}

/** One step of the search, if one is due. */
function step(s: PriceSearch, now: SearchLook): PriceSearch {
  const o = outlook(s, now);
  if (!o || o.best === o.at) return s;
  const { purchases, came } = seenAtLevel(s, now.purchases, now.nowMs);
  const down = o.best > o.at;
  if (down ? purchases - came < SEARCH_PURCHASES : came === 0) return s;
  if (down && s.moved?.dir === "down" && now.nowMs - steppedAt(s, now.nowMs) < SEARCH_DOWN_GAP_MS) return s;
  const of = `of ${purchases} purchase${purchases === 1 ? "" : "s"} it could have served at ${Math.round(s.level * 100)}% of the market's price came to it`;
  return {
    ...s,
    level: o.levels[o.at + (down ? 1 : -1)],
    moved: { at: new Date(now.nowMs).toISOString(), dir: down ? "down" : "up", why: came === 0 ? `none ${of}` : `${down ? "only " : ""}${came} ${of}` },
  };
}

// ── when a price is rewritten ────────────────────────────────────────────────

/** A price is rewritten once it is this much dearer than it should be … */
export const DEARER_TOLERANCE = 0.015;
/** … or this much cheaper: too dear sells nothing, a little too cheap costs
 *  that little. (A step of the search is wider than both together: it is
 *  always written, whatever the market did meanwhile.) */
export const CHEAPER_TOLERANCE = 0.03;

/** How far one price is from another where orders are: the largest difference
 *  up and down over the sizes given (0.02 = 2 % dearer, or cheaper). */
export function priceGap(current: PriceLine, wanted: PriceLine, sizesSat: number[]): { dearer: number; cheaper: number } {
  let dearer = 0;
  let cheaper = 0;
  for (const size of sizesSat) {
    const want = linePpmAt(wanted, size);
    if (!(want > 0)) continue;
    const gap = linePpmAt(current, size) / want - 1;
    dearer = Math.max(dearer, gap);
    cheaper = Math.max(cheaper, -gap);
  }
  return { dearer, cheaper };
}
