/**
 * The market's price for a lease and the search for the price an offer sells
 * at (magmaPricing.ts, magmaHistory.ts marketPrice) — the rules themselves.
 *
 * Measured on 2026-12-26: the market has ONE price for every channel size, a
 * rate plus a base fee (3,000 ppm + 568 sat over 30 days, 250 sales). The
 * engine used to read the buyers' figure — Amboss's own fee, 750 to 1,500 ppm,
 * in it — for the offer's own size window, and split it with the median base
 * of the listed offers: right at one size at best, rewritten nearly 60 times
 * in 33 days between half and one and a half times the market.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHEAPER_TOLERANCE,
  DEARER_TOLERANCE,
  fitPriceLine,
  JUST_UNDER_MARKET,
  LINE_SAMPLE,
  lookedAt,
  modeLevels,
  nextSearch,
  priceGap,
  priceLevels,
  quartilesAroundLine,
  searchFrom,
  searchToKeep,
  SEARCH_FLOOR,
  SEARCH_PURCHASES,
  seenAtLevel,
  spanAt,
  whyNoLower,
  worthOf,
  type PriceSearch,
  type PriceSpan,
  type Purchase,
  type SearchLook,
} from "../src/services/magmaPricing.js";
import {
  __setHistoryForTests,
  ambossFeeOf,
  clearingAt,
  demandFor,
  marketPrice,
  medianOrderSize,
  MIN_CLEARING_SAMPLE,
  purchasesSeen,
  type MarketOrder,
  type OwnOrder,
} from "../src/services/magmaHistory.js";
import { marketHistory, salesOnLine, soldLeases } from "./helpers/market.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const onLine = (n: number, ratePpm: number, baseSat: number, off?: (i: number) => number) => salesOnLine(n, { ratePpm, baseSat }, off);

// ── the line ─────────────────────────────────────────────────────────────────

test("the line is the rate and the base the leases sold at — whatever their sizes, with half of them a little off it and a few far off", () => {
  assert.deepEqual(fitPriceLine(onLine(90, 3000, 568)), { ratePpm: 3000, baseSat: 568 });
  // As on the live market: a third exactly on it, the rest 2 to 6 % either side.
  const scattered = fitPriceLine(onLine(180, 3000, 568, (i) => [1, 0.96, 1.05, 1, 1.02, 0.94, 1][i % 7]))!;
  assert.ok(Math.abs(scattered.ratePpm - 3000) <= 30 && Math.abs(scattered.baseSat - 568) <= 60, JSON.stringify(scattered));
  // One sale in ten at a multiple of the price, or at next to nothing, moves nothing.
  const wild = fitPriceLine(onLine(180, 3000, 568, (i) => (i % 20 === 3 ? 12 : i % 20 === 11 ? 0.05 : 1)))!;
  assert.deepEqual(wild, { ratePpm: 3000, baseSat: 568 });
});

test("sales that can't tell a base from the rate give a rate alone: too few of them, or all of one size", () => {
  assert.equal(fitPriceLine([]), null);
  const few = fitPriceLine(onLine(LINE_SAMPLE - 1, 3000, 568))!;
  assert.equal(few.baseSat, 0);
  assert.ok(few.ratePpm > 3000 && few.ratePpm < 3600, `${few.ratePpm}: the median of what they paid in all`);
  const oneSize = Array.from({ length: 60 }, () => ({ sizeSat: 1_000_000, netPpm: 3568 }));
  assert.deepEqual(fitPriceLine(oneSize), { ratePpm: 3568, baseSat: 0 });
});

test("the quartiles are what a quarter sold under and over, as a share of the line — never above it below, nor below it above", () => {
  const line = { ratePpm: 3000, baseSat: 568 };
  const q = quartilesAroundLine(line, onLine(100, 3000, 568, (i) => (i < 30 ? 0.9 : i < 60 ? 1 : 1.1)));
  assert.ok(Math.abs(q.low - 0.9) < 1e-9 && Math.abs(q.high - 1.1) < 1e-9, JSON.stringify(q));
  assert.deepEqual(quartilesAroundLine(line, onLine(10, 3000, 568, () => 1.2)), { low: 1, high: 1.2 });
  assert.deepEqual(quartilesAroundLine(line, []), { low: 1, high: 1 });
});

// ── the modes ────────────────────────────────────────────────────────────────

const LIVE = { low: 0.954, high: 1.036 };

test("where each mode starts and the prices it may ask: balanced 2 % under the market, fast at the low quartile and at least 5 % under, premium at the high one — down to 60 % of the market, up only in auto, premium not at all", () => {
  assert.deepEqual(modeLevels(LIVE), { fast: 0.95, balanced: JUST_UNDER_MARKET, premium: 1.036 });
  assert.equal(modeLevels({ low: 0.81, high: 1.1 }).fast, 0.81);
  assert.equal(modeLevels({ low: 0.4, high: 1.1 }).fast, SEARCH_FLOOR, "a market with many cheap sales doesn't start an offer at them");
  assert.deepEqual(priceLevels("balanced", LIVE), { levels: [0.98, 0.93, 0.88, 0.83, 0.78, 0.73, 0.68, 0.63, 0.6], start: 0.98 });
  assert.deepEqual(priceLevels("fast", LIVE), { levels: [0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.65, 0.6], start: 0.95 });
  assert.deepEqual(priceLevels("premium", LIVE), { levels: [1.036], start: 1.036 });
  assert.deepEqual(priceLevels("auto", { low: 0.95, high: 1.09 }).levels.slice(0, 4), [1.0859, 1.0316, 0.98, 0.93]);
  assert.deepEqual(priceLevels("auto", LIVE).levels.slice(0, 3), [1.0316, 0.98, 0.93]);
  assert.deepEqual(priceLevels("auto", { low: 0.95, high: 1.02 }).levels[0], 0.98, "no whole step to there");
  assert.deepEqual(priceLevels("fast", { low: 0.61, high: 1 }).levels, [0.61]);
  // Every step is written, whichever way and wherever within the tolerances the offer's price stood.
  for (const mode of ["balanced", "fast", "auto"] as const) {
    for (const market of [LIVE, { low: 0.88, high: 1.4 }, { low: 0.7, high: 1.0 }, { low: 0.624, high: 1.1 }]) {
      const { levels } = priceLevels(mode, market);
      levels.slice(1).forEach((low, i) => {
        const high = levels[i]!;
        assert.ok((high * (1 - CHEAPER_TOLERANCE)) / low - 1 > DEARER_TOLERANCE, `${mode} ${high} → ${low}`);
        assert.ok(1 - (low * (1 + DEARER_TOLERANCE)) / high > CHEAPER_TOLERANCE, `${mode} ${low} → ${high}`);
      });
    }
  }
});

test("a search goes on from the level nearest to where it was when the mode — or the market's quartile — changes; a new one starts at the mode's own", () => {
  const moved = { at: "2026-12-20T10:00:00.000Z", dir: "down" as const, why: "x" };
  assert.deepEqual(searchFrom(undefined, "balanced", LIVE), { level: 0.98 });
  assert.deepEqual(searchFrom({ level: 0.83, moved }, "balanced", LIVE), { level: 0.83, moved });
  assert.equal(searchFrom({ level: 0.83 }, "fast", LIVE).level, 0.85);
  assert.equal(searchFrom({ level: 0.6 }, "premium", LIVE).level, 1.036, "premium holds its price");
  assert.equal(searchFrom({ level: 1.03 }, "balanced", LIVE).level, 0.98, "from auto to balanced: no longer above the start");
  assert.equal(searchFrom({ level: NaN }, "balanced", LIVE).level, 0.98);
  assert.deepEqual(searchFrom({ level: 0.83, moved, bulk: { stockSat: 2e7, level: 0.88 } }, "premium", LIVE), { level: 1.036 }, "no step led to premium's price");
});

test("a level that was learned stays learned while the mode, or the market's quartile, has none there — until a step is taken elsewhere", () => {
  const moved = { at: "2026-12-20T10:00:00.000Z", dir: "down" as const, why: "x" };
  const at78: PriceSearch = { level: 0.78, moved };
  assert.equal(searchToKeep(at78, searchFrom(at78, "premium", LIVE), "premium"), at78, "a week at premium's price: back at 78 % after it");
  assert.equal(searchToKeep(undefined, { level: 1.036 }, "premium"), undefined);
  assert.equal(searchToKeep(at78, searchFrom(at78, "fast", LIVE), "fast")?.level, 0.78);
  // "Auto" had gone above the market; for a day the dearest quarter sold for 2 % over it, and there is no such level.
  const at103: PriceSearch = { level: 1.0316, moved: { ...moved, dir: "up" } };
  const flat = searchFrom(at103, "auto", { low: 0.9, high: 1.02 });
  assert.equal(flat.level, 0.98);
  const kept = searchToKeep(at103, flat, "auto");
  assert.equal(searchFrom(kept, "auto", LIVE).level, 1.0316);
  const stepped: PriceSearch = { level: 0.93, moved: { ...moved, at: "2026-12-21T10:00:00.000Z" } };
  assert.equal(searchToKeep(at103, stepped, "auto"), stepped);
  assert.deepEqual(searchToKeep(undefined, { level: 0.98 }, "balanced"), { level: 0.98 });
});

// ── the record of an offer's prices ──────────────────────────────────────────

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const OFFER = { feeRatePpm: 2940, baseFeeSats: 557, minSat: 250_000, maxSat: 5_000_000 };
/** One look every half hour: what the record holds after them. */
const looks = (all: ({ share?: number; offer?: typeof OFFER | null; afterMs?: number } | null)[]): PriceSpan[] => {
  let atMs = NOW;
  return all.reduce<PriceSpan[]>((spans, l) => {
    atMs += l?.afterMs ?? HOUR / 2;
    return lookedAt(spans, { atMs, gapMs: 6 * HOUR, offer: l === null || l.offer === null ? null : (l.offer ?? OFFER), share: l?.share ?? 0.98 });
  }, []);
};
const lengths = (spans: PriceSpan[]) => spans.map((s) => (Date.parse(s.to) - Date.parse(s.from)) / HOUR);

test("the record of an offer's prices: a stretch goes on while the offer stands as it did, and a new one begins with another price, other sizes, or a market that moved away", () => {
  assert.deepEqual(lengths(looks([{}, {}, {}, {}])), [1.5]);
  const cheaper = { ...OFFER, feeRatePpm: 2790, baseFeeSats: 528 };
  const stepped = looks([{}, {}, { offer: cheaper, share: 0.93 }, { offer: cheaper, share: 0.93 }]);
  assert.deepEqual([lengths(stepped), stepped.map((s) => s.share)], [[0.5, 0.5], [0.98, 0.93]], "since when it asked less isn't known: the first stretch ends where it was last seen");
  assert.deepEqual(lengths(looks([{}, { offer: { ...OFFER, maxSat: 5_400_000 } }, {}])), [1], "a little more to sell is the same offer");
  assert.deepEqual(lengths(looks([{}, {}, { offer: { ...OFFER, maxSat: 1_000_000 } }])), [1, 0], "what it could serve until this look is known");
  const drifted = looks([{}, { share: 0.965 }, { share: 0.95 }, { share: 0.94 }]);
  assert.deepEqual(drifted.map((s) => s.share), [0.98, 0.95]);
});

test("not for sale, or not looked at for hours: that time is in no stretch", () => {
  const off = looks([{}, {}, null, null, {}, {}]);
  assert.deepEqual([lengths(off), off.map((s) => !!s.ended)], [[0.5, 0.5], [true, false]]);
  assert.deepEqual(lengths(looks([{}, {}, { afterMs: 7 * HOUR }, {}])), [0.5, 0.5], "selling was off, or the app: nobody saw");
  assert.deepEqual(lengths(looks([{}, {}, { afterMs: 5 * HOUR }])), [5.5]);
  assert.deepEqual(looks([{ offer: null }]), []);
  // What the market pays isn't known: a stretch goes on, none begins.
  assert.deepEqual(lookedAt([], { atMs: NOW, gapMs: HOUR, offer: OFFER, share: null }), []);
  // The machine's clock was set back: a new one.
  assert.equal(lookedAt(looks([{}, {}]), { atMs: NOW - DAY, gapMs: HOUR, offer: OFFER, share: 0.98 }).length, 2);
  // Half a year back, 200 stretches at most.
  const old: PriceSpan = { from: iso(NOW - 190 * DAY), to: iso(NOW - 181 * DAY), ...OFFER, share: 1 };
  assert.equal(lookedAt([old], { atMs: NOW, gapMs: HOUR, offer: OFFER, share: 0.98 }).length, 1);
  assert.equal(lookedAt(Array.from({ length: 500 }, () => ({ ...old, to: iso(NOW - DAY) })), { atMs: NOW, gapMs: HOUR, offer: null, share: null }).length, 200);
});

test("the stretch an order came in: the last one begun before it — also when it sold the offer out between two looks", () => {
  const spans = looks([{}, {}, null, null, { offer: { ...OFFER, feeRatePpm: 2790 }, share: 0.93 }]);
  const at = (hours: number) => spanAt(spans, NOW + hours * HOUR, HOUR)?.share ?? null;
  assert.deepEqual([at(0.2), at(0.7), at(1.4), at(2.1), at(2.6), at(4)], [null, 0.98, 0.98, null, 0.93, null]);
});

// ── the search ───────────────────────────────────────────────────────────────

/** `n` purchases the offer could have served, one every six hours, the last six hours ago. */
const purchases = (n: number, share: number, came = 0, lastAgoMs = 6 * HOUR): Purchase[] =>
  Array.from({ length: n }, (_, i) => ({ at: NOW - lastAgoMs - (n - 1 - i) * 6 * HOUR, share, came: i >= n - came }));
/** One look at an offer with 10M for sale, four purchases a day, in balanced. */
const lookAt = (seen: Purchase[], o: Partial<SearchLook> = {}): SearchLook => ({
  nowMs: NOW,
  mode: "balanced",
  market: LIVE,
  floorShare: 0.3,
  stockSat: 10_000_000,
  minSat: 250_000,
  demand: { perDay: 4, sizeSat: 2_500_000 },
  leaseDays: 31,
  purchases: seen,
  ...o,
});
/** (Without its note of the most it had to sell, which has a test of its own.) */
const look = (prev: PriceSearch | undefined, seen: Purchase[], o: Partial<SearchLook> = {}): PriceSearch => {
  const { bulk: _, ...s } = nextSearch(prev, lookAt(seen, o));
  return s;
};
/** A search that went down to 93 % so long ago. */
const since = (ago: number): PriceSearch => ({ level: 0.93, moved: { at: iso(NOW - ago), dir: "down", why: "x" } });

test("a step down: five purchases it could have served at its price went to other sellers — not four, and not those of another price", () => {
  const s = look(undefined, purchases(SEARCH_PURCHASES, 0.98));
  assert.deepEqual([s.level, s.moved?.dir, s.moved?.at], [0.93, "down", iso(NOW)]);
  assert.equal(s.moved?.why, "none of 5 purchases it could have served at 98% of the market's price came to it");
  assert.deepEqual(look(undefined, purchases(4, 0.98)), { level: 0.98 });
  assert.deepEqual(look(undefined, purchases(30, 1.3)), { level: 0.98 }, "while it asked more than the market: what they would have done at 98 % isn't known");
  // Within the tolerances its price may be 3 % off: that is its price.
  assert.equal(look(undefined, purchases(5, 0.951)).level, 0.93);
  // Each step takes five more, at the new price.
  const at93: PriceSearch = { level: 0.93, moved: { at: iso(NOW - DAY), dir: "down", why: "x" } };
  assert.equal(look(at93, [...purchases(20, 0.98, 0, 30 * HOUR), ...purchases(4, 0.93, 0, HOUR)]).level, 0.93);
  assert.equal(look(since(3 * DAY), [...purchases(20, 0.98, 0, 4 * DAY), ...purchases(5, 0.93, 0, HOUR)]).level, 0.88);
});

test("two steps down are three days apart, however many purchases went elsewhere: a few days in which nobody could order look just like a price that is too high", () => {
  const lost = [...purchases(20, 0.98, 0, 4 * DAY), ...purchases(12, 0.93, 0, HOUR)];
  assert.equal(look(since(71 * HOUR), lost).level, 0.93);
  assert.equal(look(since(72 * HOUR), lost).level, 0.88);
  // After a step up it needs no wait: only the five purchases.
  assert.equal(look({ level: 0.93, moved: { at: iso(NOW - 36 * HOUR), dir: "up", why: "x" } }, lost).level, 0.88);
  // Five days without any order, four purchases a day: two steps, not seven.
  let s: PriceSearch | undefined;
  const seen: Purchase[] = [];
  for (let h = 0; h < 5 * 24; h += 6) {
    const nowMs = NOW + h * HOUR;
    s = look(s, seen, { nowMs, stockSat: 20_000_000 });
    seen.push({ at: nowMs + HOUR, share: s.level, came: false });
  }
  assert.equal(s?.level, 0.88);
});

test("what a small rest went down to is no price for all the coins: back where the search stood with them, once they are there again", () => {
  const moved = { at: iso(NOW - 9 * DAY), dir: "down" as const, why: "x" };
  const rest = (o: Partial<SearchLook>, prev: PriceSearch) => nextSearch(prev, lookAt([], o));
  // 20M at 93 %, sold down to 1.5M; the rest has gone down to 78 % since.
  const full = rest({ stockSat: 20_000_000 }, { level: 0.93, moved });
  assert.deepEqual(full.bulk, { stockSat: 20_000_000, level: 0.93 });
  const left = rest({ stockSat: 1_500_000 }, full);
  assert.deepEqual(left.bulk, { stockSat: 20_000_000, level: 0.93, left: true });
  const down: PriceSearch = { ...left, level: 0.78 };
  assert.deepEqual([rest({ stockSat: 8_000_000 }, down).level, rest({ stockSat: 8_000_000 }, down).bulk], [0.78, left.bulk], "not half of it yet");
  assert.deepEqual(rest({ stockSat: 0 }, down), down, "sold out: nothing to say");
  const back = rest({ stockSat: 12_000_000 }, down);
  assert.deepEqual([back.level, back.moved?.dir, back.bulk], [0.93, "up", { stockSat: 20_000_000, level: 0.93 }]);
  assert.match(back.moved!.why, /^there is much to sell again: back to the price it had with that, not the one a small rest was offered at \(78% of the market's price\)$/);
  // Never less than a quarter: what it learned, it learned with the coins it has.
  assert.equal(rest({ stockSat: 12_000_000 }, { ...down, bulk: { stockSat: 20_000_000, level: 0.93 } }).level, 0.78);
  // The rest sold dearer than the bulk: orders came at that price, it stays.
  assert.equal(rest({ stockSat: 20_000_000 }, { ...left, level: 0.98 }).level, 0.98);
  // Only ever had a rest, and then more than four times as much: back to the start.
  const first = rest({ stockSat: 20_000_000 }, { level: 0.83, moved, bulk: { stockSat: 1_500_000, level: 0.83 } });
  assert.deepEqual([first.level, first.bulk], [0.98, { stockSat: 20_000_000, level: 0.98 }]);
  assert.match(first.moved!.why, /^there is much more to sell than before: back to where the search starts/);
  assert.equal(rest({ stockSat: 5_000_000 }, { level: 0.83, moved, bulk: { stockSat: 1_500_000, level: 0.83 } }).level, 0.83);
});

test("an offer once parked at thirty or a billion times the market says nothing about the prices the search picks from — before, no curve had a chance left and the search stood still", () => {
  for (const share of [30.5, 1e9]) {
    const s = look(undefined, [...purchases(22, 0.98), ...purchases(6, share, 0, 3 * DAY)]);
    assert.equal(s.level, 0.93, `${share}`);
    const sold = look({ level: 0.93, moved: { at: iso(NOW - 9 * DAY), dir: "down", why: "x" } }, [...purchases(10, 0.93, 9), ...purchases(6, share, 1, 12 * DAY)]);
    assert.ok(Number.isFinite(sold.level), `${share}: ${JSON.stringify(sold)}`);
  }
});

test("why the search goes no lower: at its end, a step short of the profit floor, or as no lower price is expected to earn more — and nothing while it may", () => {
  const why = (level: number, seen: Purchase[], o: Partial<SearchLook> = {}) => whyNoLower({ level }, lookAt(seen, o));
  assert.equal(why(0.6, []), "search_floor");
  assert.equal(why(0.93, [], { floorShare: 0.9 }), "profit_floor");
  assert.equal(why(0.98, purchases(9, 0.98), { stockSat: 20_000_000 }), null);
  assert.equal(why(0.98, purchases(9, 0.98, 6), { stockSat: 2_500_000 }), "earns_no_more");
  assert.equal(why(0.98, [], { demand: { perDay: 0, sizeSat: 0 } }), null, "nobody buys: nothing to say about prices");
  assert.equal(why(1.036, purchases(9, 1.036), { mode: "premium" }), null);
  // Months without one order: it ends a step above the lowest price, and says so (before, it said nothing there).
  let s: PriceSearch | undefined;
  const seen: Purchase[] = [];
  for (let i = 0; i < 4 * 120; i++) {
    const nowMs = NOW + i * 6 * HOUR;
    s = look(s, seen, { nowMs });
    seen.push({ at: nowMs + HOUR, share: s.level, came: false });
  }
  assert.equal(s!.level, 0.63);
  assert.equal(whyNoLower(s!, lookAt(seen, { nowMs: NOW + 120 * DAY })), "earns_no_more");
});

test("some came: the price stays where that sells the stock in time, and goes down where much would lie for months", () => {
  const some = purchases(12, 0.98, 4);
  assert.equal(look(undefined, some, { stockSat: 5_000_000 }).level, 0.98, "a third of the buyers: 5M are gone in days");
  const few = [...purchases(30, 0.98, 1), ...purchases(10, 0.83, 6, 20 * DAY)];
  const s = look(undefined, few, { stockSat: 60_000_000 });
  assert.equal(s.level, 0.93);
  assert.match(s.moved!.why, /^only 1 of 30 purchases it could have served at 98% of the market's price came to it$/);
});

test("a step up: an order came at the price it has, and a dearer one is worth more by all it has seen — never on hope alone", () => {
  // At 73 % nearly every purchase comes, at 98 and 93 % one in three did.
  const seen = [...purchases(15, 0.98, 5, 20 * DAY), ...purchases(15, 0.93, 5, 10 * DAY), ...purchases(8, 0.73, 6, HOUR)];
  const at73: PriceSearch = { level: 0.73, moved: { at: iso(NOW - 3 * DAY), dir: "down", why: "x" } };
  const s = look(at73, seen, { stockSat: 3_000_000 });
  assert.deepEqual([s.level, s.moved?.dir, s.moved?.why], [0.78, "up", "6 of 8 purchases it could have served at 73% of the market's price came to it"]);
  // The same, but nothing came since its last step.
  const quiet = [...purchases(15, 0.98, 5, 20 * DAY), ...purchases(15, 0.93, 5, 10 * DAY), ...purchases(4, 0.73, 0, HOUR)];
  assert.equal(look(at73, quiet, { stockSat: 3_000_000 }).level, 0.73);
  // At its start "balanced" goes no higher, "auto" does.
  const all = purchases(10, 0.98, 9);
  assert.equal(look(undefined, all).level, 0.98);
  assert.equal(look(undefined, all, { mode: "auto" }).level, 1.0316);
  assert.equal(look(undefined, all, { mode: "premium" }).level, 1.036);
  assert.equal(look(undefined, purchases(40, 1.036), { mode: "premium" }).level, 1.036, "premium holds its price");
});

test("never a step under the profit floor, nor while that sets the price; and with nothing to sell, or no buyers, there is nothing to find", () => {
  const lost = purchases(9, 0.93, 0);
  const at93: PriceSearch = { level: 0.93, moved: { at: iso(NOW - 9 * DAY), dir: "down", why: "x" } };
  assert.equal(look(at93, lost, { floorShare: 0.88 }).level, 0.88);
  assert.deepEqual(look(at93, lost, { floorShare: 0.89 }), at93, "a step it would only remember");
  assert.deepEqual(look(at93, lost, { floorShare: 0.95 }), at93, "the floor sets the price: the search rests");
  assert.deepEqual(look(at93, lost, { stockSat: 0 }), at93);
  assert.deepEqual(look(at93, lost, { stockSat: 200_000 }), at93, "less than its smallest order");
  assert.deepEqual(look(at93, lost, { demand: { perDay: 0, sizeSat: 0 } }), at93);
  assert.equal(look({ level: 0.6, moved: at93.moved }, purchases(40, 0.6)).level, 0.6, "the lowest price there is");
});

test("much to sell is worth a lower price than little: a buyer now rather than in a month", () => {
  const levels = priceLevels("balanced", LIVE).levels;
  // One in ten at 98 %, one in five at 88 %, two in five at 78 %.
  const seen = [...purchases(30, 0.98, 3, 20 * DAY), ...purchases(30, 0.88, 6, 10 * DAY), ...purchases(30, 0.78, 12)];
  const best = (stockSat: number) => {
    const worth = worthOf(levels, { nowMs: NOW, purchases: seen, demand: { perDay: 4, sizeSat: 2_500_000 }, stockSat, leaseDays: 31 });
    return levels[worth.indexOf(Math.max(...worth))]!;
  };
  assert.ok(best(1_000_000) > best(20_000_000) && best(20_000_000) >= best(100_000_000), `${best(1_000_000)}, ${best(20_000_000)}, ${best(100_000_000)}`);
  // What was seen long ago weighs less than what was seen now.
  const turned = (oldAgo: number) => worthOf([0.98, 0.78], { nowMs: NOW, purchases: [...purchases(20, 0.98, 10, oldAgo), ...purchases(20, 0.98, 0)], demand: { perDay: 4, sizeSat: 2_500_000 }, stockSat: 20_000_000, leaseDays: 31 });
  const preference = (w: number[]) => w[1]! / w[0]!;
  assert.ok(preference(turned(170 * DAY)) > preference(turned(20 * DAY)));
});

test("the search settles where the offer earns the most: from 98 % of the market down to the price a buyer takes, and it stays about there", () => {
  // Four purchases a day of 2M each; this node's offer is taken at 85 % of the market's price or less. Its coins come back after a month.
  let s: PriceSearch | undefined;
  const seen: Purchase[] = [];
  const levels: number[] = [];
  const back: number[] = [];
  let stock = 20_000_000;
  let sales = 0;
  for (let i = 0; i < 4 * 90; i++) {
    const nowMs = NOW + i * 6 * HOUR;
    while (back.length && back[0]! <= nowMs) (stock += 2_000_000), back.shift();
    s = look(s, seen, { nowMs, stockSat: stock, demand: { perDay: 4, sizeSat: 2_000_000 } });
    levels.push(s.level);
    if (stock < 2_000_000) continue;
    const came = s.level <= 0.85;
    seen.push({ at: nowMs + HOUR, share: s.level, came });
    if (came) (stock -= 2_000_000), (sales += 1), back.push(nowMs + 31 * DAY);
  }
  const settled = levels.slice(4 * 10);
  assert.ok(settled.every((l) => l >= 0.78 && l <= 0.88), `the step that sells, the one above it, the one below: ${[...new Set(settled)].join(", ")}`);
  assert.ok(sales >= 28, `${sales} sales of 30 the coins allow`);
});

test("what came of a price since the search's last step, as the page says it", () => {
  const s: PriceSearch = { level: 0.83, moved: { at: iso(NOW - 2 * DAY), dir: "down", why: "x" } };
  assert.deepEqual(seenAtLevel(s, [...purchases(9, 0.83, 9, 3 * DAY), ...purchases(3, 0.88, 0), ...purchases(5, 0.84, 2)], NOW), { purchases: 5, came: 2 });
  assert.deepEqual(seenAtLevel({ level: 0.98 }, purchases(7, 0.98, 1), NOW), { purchases: 7, came: 1 });
  // A step dated later than now (the clock was wrong for a run) says nothing: the search doesn't wait for that day.
  const ahead: PriceSearch = { level: 0.93, moved: { at: "2099-01-01T00:00:00.000Z", dir: "down", why: "x" } };
  assert.deepEqual(seenAtLevel(ahead, purchases(7, 0.93, 1), NOW), { purchases: 7, came: 1 });
  assert.equal(look(ahead, purchases(9, 0.93)).level, 0.88);
});

// ── when a price is rewritten ────────────────────────────────────────────────

test("a price is measured against the one it should have at the sizes orders have: the same line is no gap, another split of it is one where it matters", () => {
  const want = { ratePpm: 2940, baseSat: 557 };
  assert.deepEqual(priceGap(want, want, [250_000, 1e6, 2e6]), { dearer: 0, cheaper: 0 });
  const dear = priceGap({ ratePpm: 3030, baseSat: 557 }, want, [1e6, 2e6]);
  assert.ok(dear.dearer > DEARER_TOLERANCE && dear.cheaper === 0, JSON.stringify(dear));
  // The live offer of 2026-12-26: right at 2M, a third too dear at 500k.
  const split = priceGap({ ratePpm: 1600, baseSat: 3237 }, want, [500_000, 2e6, 10e6]);
  assert.ok(split.dearer > 0.9 && split.cheaper > 0.3, JSON.stringify(split));
});

// ── the market's price, from Amboss's orders ─────────────────────────────────

const order = (daysAgo: number, sizeSat: number, netPpm: number, blocks = 4320): MarketOrder => ({
  at: Date.now() - daysAgo * DAY,
  sizeSat,
  blocks,
  apr: 0,
  leasePpm: netPpm,
  status: "FINISHED",
});
/** `n` leases on a line, one every `every` days. */
const leases = (n: number, ratePpm: number, baseSat: number, blocks = 4320, every = 0.4) => soldLeases(n, { ratePpm, baseSat }, { blocks, everyHours: every * 24 });

test("Amboss's fee is by order size, and from the live offers where three of a size carry it", () => {
  const known = ambossFeeOf();
  assert.deepEqual([500_000, 1_000_000, 1_000_001, 5_000_000, 5_000_001, 50_000_000, 50_000_001].map(known), [1500, 1500, 1000, 1000, 750, 750, 500]);
  const changed = ambossFeeOf([
    ...[1e6, 1e6, 8e5].map((totalSats) => ({ totalSats, ambossFee: 1200 })),
    ...[3e6, 5e6].map((totalSats) => ({ totalSats, ambossFee: 10 })),
  ]);
  assert.deepEqual([500_000, 2_000_000, 9_000_000].map(changed), [1200, 1000, 750], "two offers don't say what Amboss charges");
  // Offers whose fee Amboss didn't name read as 0: nobody charges nothing.
  assert.equal(ambossFeeOf([1e6, 1e6, 1e6].map((totalSats) => ({ totalSats, ambossFee: 0 })))(1e6), 1500);
});

test("the market's price is the sellers': Amboss's own fee, which the buyer pays on top, is not in it", (t) => {
  // (The test history adds Amboss's fee to each order, as Amboss's own rows have it.)
  marketHistory(t, leases(70, 3000, 568));
  const m = marketPrice()!;
  assert.deepEqual([m.ratePpm, m.baseSat, m.blocks, m.basis, m.windowDays, m.count], [3000, 568, 4320, "lease", 30, 70]);
  assert.equal(clearingAt(m, 2_000_000).medianPpm, 3284);
  assert.ok(Math.abs(clearingAt(m, 2_000_000).medianApr - 0.03996) < 1e-4);
  // Read as it was until 0.10.1, with Amboss's fee in it: a third too dear.
  const gross = marketPrice({ ambossFeePpm: () => 0 })!;
  assert.ok(clearingAt(gross, 2_000_000).medianPpm >= 3284 + 900, `${clearingAt(gross, 2_000_000).medianPpm}`);
  assert.equal(medianOrderSize(), 2_500_000);
});

test("this node's own sales are not the market's price: an offer that sells cheap doesn't talk it down", (t) => {
  const others = leases(45, 3000, 568);
  const mine = Array.from({ length: 60 }, (_, i) => order(0.05 + i * 0.3, 2_000_000, 1500));
  marketHistory(t, [...others, ...mine]);
  const own = mine.map((o) => ({ at: o.at, sizeSat: o.sizeSat }));
  assert.ok(clearingAt(marketPrice()!, 2_000_000).medianPpm < 3000, "with them the market looks cheaper");
  const m = marketPrice({ own })!;
  assert.deepEqual([m.ratePpm, m.baseSat, m.count], [3000, 568, 45]);
});

// ── what became of the purchases an offer could have served ──────────────────

const hoursAgo = (h: number) => Date.now() - h * HOUR;
const row = (h: number, sizeSat: number, blocks = 4320, netPpm = 3000): MarketOrder => ({ ...order(0, sizeSat, netPpm, blocks), at: hoursAgo(h) });
/** An offer on sale from `fromH` to `toH` hours ago, for 250k to 5M. */
const span = (fromH: number, toH: number, share: number, o: Partial<PriceSpan> = {}): PriceSpan => ({
  from: iso(hoursAgo(fromH)),
  to: iso(hoursAgo(toH)),
  feeRatePpm: Math.round(3000 * share),
  baseFeeSats: Math.round(568 * share),
  share,
  minSat: 250_000,
  maxSat: 5_000_000,
  ...o,
});
const pays = (s: PriceSpan, sizeSat: number) => s.baseFeeSats + Math.floor((s.feeRatePpm * sizeSat) / 1e6);
const sawOf = (log: Record<string, PriceSpan[]>, orders: OwnOrder[] = [], id = "a", blocks = 4320) =>
  purchasesSeen(id, { log, gapMs: 6 * HOUR, orders, own: orders, blocks }).map((p) => [Math.round((Date.now() - p.at) / HOUR), p.share, p.came]);

test("a purchase an offer could have served: of its sizes and its lease, while it was for sale, counted once however many channels it took — a node's deal with itself is none", (t) => {
  marketHistory(t, [
    row(1, 1e6),
    row(1.05, 1e6),
    row(1.1, 2e6), // one buyer, three channels
    row(5, 1e6),
    row(9, 20e6), // more than it takes
    row(10, 100_000), // less than it takes
    row(12, 1e6, 12960), // another lease
    row(14, 1e6, 4320, 0), // Amboss's fee and nothing else
    row(20, 1e6), // while it asked more
    row(30, 1e6), // while it was off the market
  ]);
  const log = { a: [span(40, 35, 1.2), span(25, 15, 0.98), span(15, 0.5, 0.93)] };
  assert.deepEqual(sawOf(log), [[20, 0.98, false], [5, 0.93, false], [1, 0.93, false]]);
  assert.deepEqual(sawOf(log, [], "a", 12960), [[12, 0.93, false]]);
  assert.deepEqual(sawOf({}), [], "no record, nothing seen");
});

test("an order of this node came, whatever became of it: turned down, unpaid or failed says nothing against the price — and a purchase with one of its channels here came too", (t) => {
  marketHistory(t, [row(3, 1e6), row(8, 2e6), row(8.1, 3e6)]);
  const s = span(20, 0.5, 0.93);
  const orders: OwnOrder[] = [
    { at: hoursAgo(12), sizeSat: 5_000_000, feeSat: pays(s, 5_000_000) }, // turned down
    { at: hoursAgo(8.05), sizeSat: 4_000_000, feeSat: null }, // one of three channels bought at once
    { at: hoursAgo(1), sizeSat: 9_000_000, feeSat: pays(s, 9_000_000) }, // more than the last look had for sale, at its price
    { at: hoursAgo(30), sizeSat: 1_000_000, feeSat: null }, // before the offer
  ];
  assert.deepEqual(sawOf({ a: [s] }, orders), [[12, 0.93, true], [8, 0.93, true], [3, 0.93, false], [1, 0.93, true]]);
});

test("sold out between two looks: the order counts at the price it was sold at — hours after the last look it doesn't", (t) => {
  marketHistory(t, []);
  const s = span(30, 10, 0.78, { ended: true });
  assert.deepEqual(sawOf({ a: [s] }, [{ at: hoursAgo(9.8), sizeSat: 5_000_000, feeSat: null }]), [[10, 0.78, true]]);
  assert.deepEqual(sawOf({ a: [s] }, [{ at: hoursAgo(3), sizeSat: 5_000_000, feeSat: null }]), []);
});

test("with several offers an order is the one's that asked what it pays — and, none known to, of those that could serve it", (t) => {
  marketHistory(t, []);
  const a = span(20, 0.5, 0.98);
  const b = span(20, 0.5, 0.83, { minSat: 2_000_000 });
  const saw = (o: OwnOrder) => [sawOf({ a: [a], b: [b] }, [o], "a").length, sawOf({ a: [a], b: [b] }, [o], "b").length];
  assert.deepEqual(saw({ at: hoursAgo(5), sizeSat: 3_000_000, feeSat: pays(b, 3_000_000) }), [0, 1]);
  assert.deepEqual(saw({ at: hoursAgo(5), sizeSat: 3_000_000, feeSat: pays(a, 3_000_000) }), [1, 0]);
  assert.deepEqual(saw({ at: hoursAgo(5), sizeSat: 3_000_000, feeSat: null }), [1, 1]);
  assert.deepEqual(saw({ at: hoursAgo(5), sizeSat: 1_000_000, feeSat: 7 }), [1, 0]);
  // Every offer starts at the same price: the sizes tell them apart.
  const small = span(20, 0.5, 0.98, { maxSat: 1_000_000 });
  const large = span(20, 0.5, 0.98, { minSat: 3_000_000 });
  const log = { a: [small], b: [large] };
  const order = (sizeSat: number): OwnOrder[] => [{ at: hoursAgo(5), sizeSat, feeSat: pays(small, sizeSat) }];
  assert.deepEqual([sawOf(log, order(5_000_000), "a").length, sawOf(log, order(5_000_000), "b").length], [0, 1]);
  assert.deepEqual([sawOf(log, order(500_000), "a").length, sawOf(log, order(500_000), "b").length], [1, 0]);
});

test("an order that pays another price than the record has came at the price it pays: the offer was changed between two looks", (t) => {
  marketHistory(t, []);
  const s = span(20, 0.5, 0.98);
  const [seen] = sawOf({ a: [s] }, [{ at: hoursAgo(5), sizeSat: 2_000_000, feeSat: Math.round(pays(s, 2_000_000) * 0.4) }]);
  assert.deepEqual([seen![0], Math.round(Number(seen![1]) * 100), seen![2]], [5, 39, true]);
});

test("the demand for an offer's sizes and lease: purchases a day over 30 days, and the size of their channels", (t) => {
  marketHistory(t, [...Array.from({ length: 60 }, (_, i) => row(2 + i * 11, i % 2 ? 1e6 : 3e6)), row(2.1, 2e6), row(5, 30e6), row(7, 1e6, 12960), row(900, 1e6)]);
  const d = demandFor({ minSat: 250_000, maxSat: 5_000_000, blocks: 4320 });
  assert.equal(d.perDay, 2);
  assert.ok(Math.abs(d.sizeSat - 2e6) < 1, `${d.sizeSat}`);
  assert.deepEqual(demandFor({ minSat: 250_000, maxSat: 5_000_000, blocks: 25920 }), { perDay: 0, sizeSat: 0 });
});

test("a price is for the lease it is for: 90 days sell for about what 30 do, not three times as much", (t) => {
  marketHistory(t, [...leases(70, 3000, 568), ...leases(50, 2500, 500, 12960)]);
  const long = marketPrice({ blocks: 12960 })!;
  assert.deepEqual([long.ratePpm, long.baseSat, long.basis, long.blocks], [2500, 500, "lease", 12960]);
  assert.ok(Math.abs(clearingAt(long, 2e6).medianApr / clearingAt(marketPrice()!, 2e6).medianApr - 2750 / 3284 / 3) < 0.01, "a third of it a year");
});

test("too few leases of a length for a line of their own: their level on the standard lease's — and with hardly any, the standard lease's price", (t) => {
  marketHistory(t, [...leases(70, 3000, 568), ...leases(20, 2400, 454, 25920, 5), ...leases(3, 9000, 0, 8640)]);
  const level = marketPrice({ blocks: 25920 })!;
  assert.equal(level.basis, "lease_level");
  assert.ok(Math.abs(level.ratePpm - 2400) <= 3 && Math.abs(level.baseSat - 454) <= 1, JSON.stringify(level));
  const none = marketPrice({ blocks: 8640 })!;
  assert.deepEqual([none.basis, none.ratePpm, none.baseSat, none.blocks], ["standard_lease", 3000, 568, 8640]);
});

test("a quiet market is read from a longer window, and one with hardly a sale not at all", (t) => {
  // 30 in the last 30 days, 60 in 90.
  marketHistory(t, leases(60, 3000, 568, 4320, 1));
  const m = marketPrice()!;
  assert.deepEqual([m.windowDays, m.count, m.baseSat], [90, 60, 568]);
  __setHistoryForTests(leases(MIN_CLEARING_SAMPLE, 3000, 0, 4320, 20));
  assert.deepEqual([marketPrice()!.windowDays, marketPrice()!.baseSat], [365, 0]);
  __setHistoryForTests(leases(MIN_CLEARING_SAMPLE - 1, 3000, 0));
  assert.equal(marketPrice(), null);
  // Not enough of the standard lease either, but of all lengths together.
  __setHistoryForTests([...leases(8, 3000, 0), ...leases(8, 3000, 0, 12960)]);
  assert.equal(marketPrice()!.basis, "every_lease");
  // A node selling to itself pays Amboss's fee and nothing else: no price.
  __setHistoryForTests([...leases(40, 3000, 568), ...Array.from({ length: 60 }, (_, i) => order(i * 0.3, 1e6, 0))]);
  assert.deepEqual([marketPrice()!.ratePpm, marketPrice()!.count], [3000, 40]);
});
