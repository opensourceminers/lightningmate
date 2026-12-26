/**
 * The price of an offer the autopilot manages (2026-12-26): the market's own
 * rate and base fee, 2 % under it, right at every channel size — and from
 * there a bounded search for the price its coins earn the most at, learned
 * from what came to it and what went elsewhere at each price it had
 * (magmaPricing.ts).
 *
 * Until 0.10.1 the engine priced the offer for ONE size, the middle of its
 * window, with Amboss's own fee in the price and the median base of the listed
 * offers: the live offer stood at 1,600 ppm + 3,692 sat, was rewritten nearly
 * 60 times in 33 days, and while it asked more than the market it sold
 * nothing. Nothing ever took the price down for that: only sales moved it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizePriceLog, sanitizePriceSearch } from "../src/services/autopilot.js";
import { __setHistoryForTests } from "../src/services/magmaHistory.js";
import { linePpmAt, type PriceSearch, type PriceSpan } from "../src/services/magmaPricing.js";
import { lndEstimatesFee, sellerSetup } from "./helpers/autopilot.js";
import { installFetchMock } from "./helpers/fetchMock.js";
import { FakeMagma } from "./helpers/magma.js";
import { FakeMarket, marketHistory, soldLeases } from "./helpers/market.js";
import { AMBOSS_API } from "./helpers/amboss.js";
import { startApi } from "./helpers/apiHarness.js";
import { FakeLnd } from "./helpers/fakeLnd.js";
import { quiet } from "./helpers/lifecycle.js";
import { lspNode } from "./helpers/lsps.js";
import type { AfterHook } from "./helpers/tmp.js";

const HOUR = 3_600_000;
const BUYER = "02" + "b1".repeat(32);
const MARKET = { ratePpm: 3000, baseSat: 568 };
/** 2 % under it: where "balanced" starts. */
const START = { ratePpm: 2940, baseSat: 557 };
/** One step of the search further down (93 %). */
const STEP_1 = { ratePpm: 2790, baseSat: 528 };
/** What an offer lists: 250k to 2M per channel. */
const LISTED = { minSats: 250_000, maxSats: 2_000_000, totalSats: 4_000_000, minBlockLength: 4320, feeRateCap: "2200", baseFeeCap: "1" };
const priced = (p: { ratePpm: number; baseSat: number }) => ({ feeRatePpm: p.ratePpm, baseFeeSats: p.baseSat });

/** A node that sells at 1 sat/vB; other sellers' leases went for 3,000 ppm + 568 sat, one every three hours. */
function selling(t: AfterHook, config: Record<string, unknown> = {}) {
  const s = sellerSetup(t, { chainBalance: 20_000_000, config: { sellAutoReprice: true, sellPricingMode: "balanced", ...config } });
  lndEstimatesFee(s.node);
  marketHistory(t, soldLeases(170, MARKET, { everyHours: 3 }));
  return s;
}
type S = ReturnType<typeof selling>;
interface Kept {
  offerSearch?: Record<string, PriceSearch>;
  offerPriceLog?: Record<string, PriceSpan[]>;
}
const kept = (ap: S["autopilot"]): Kept => (ap as unknown as { state: Kept }).state;
const search = (ap: S["autopilot"], id: string): PriceSearch | undefined => kept(ap).offerSearch?.[id];
/** What a buyer pays an offer at this price for a channel (Amboss rounds the variable part). */
const pays = (p: { ratePpm: number; baseSat: number }, sizeSats: number) => String(p.baseSat + Math.round((p.ratePpm * sizeSats) / 1e6));
const spans = (ap: S["autopilot"], id: string): PriceSpan[] => kept(ap).offerPriceLog?.[id] ?? [];
/** The offer has been for sale at its price for `hours` — since the search's last step. */
function forSaleFor(ap: S["autopilot"], id: string, hours: number): void {
  const last = spans(ap, id).at(-1);
  assert.ok(last && !last.ended, `it is on record as for sale: ${JSON.stringify(spans(ap, id))}`);
  last.from = new Date(Date.now() - hours * HOUR).toISOString();
  const moved = search(ap, id)?.moved;
  if (moved) moved.at = last.from;
}
/** What Amboss answers while its list of this node's orders can't be read. */
async function withoutOrders<T>(s: S, look: () => Promise<T>): Promise<T> {
  s.magma.onRead = (op) => void (s.magma.readBehaviour = op === "Sales" ? "throw" : "ok");
  try {
    return await look();
  } finally {
    s.magma.onRead = null;
    s.magma.readBehaviour = "ok";
  }
}
const recOf = async (s: S, id: string) => (await s.autopilot.magmaReport()).sell.recommendations.find((r) => r.offerId === id)!;
const price = (o: { feeRatePpm: number; baseFeeSats: number }) => [o.feeRatePpm, o.baseFeeSats];
const reason = (s: S, id: string) => String(s.autopilot.offerSyncStatus().offers.find((x) => x.offerId === id)?.lastWrite?.reason);

test("an offer gets the market's rate and base, 2 % under it: right at every size it takes, whatever its window — before, at one size", async (t) => {
  quiet(t);
  const s = selling(t);
  // As the live offer stood on 2026-12-24: about the market's price for 2M, a third too dear for 1M.
  const offer = s.magma.addOffer({ ...LISTED, feeRatePpm: 1600, baseFeeSats: 3692 });
  const wide = s.magma.addOffer({ ...LISTED, maxSats: 10_000_000, totalSats: 10_000_000, feeRatePpm: 1600, baseFeeSats: 3692 });
  await s.autopilot.runOnce();
  assert.deepEqual([price(offer), price(wide)], [[2940, 557], [2940, 557]], "one price for both windows");
  for (const size of [250_000, 1_000_000, 2_000_000, 10_000_000]) {
    const share = linePpmAt({ ratePpm: offer.feeRatePpm, baseSat: offer.baseFeeSats }, size) / linePpmAt(MARKET, size);
    assert.ok(Math.abs(share - 0.98) < 0.001, `${size}: ${share}`);
  }
  assert.equal(reason(s, offer.id), "price moved with the market's, 1,600 ppm + 3,692 sat → 2,940 ppm + 557 sat (98% of the market's price)");
  const r = await recOf(s, offer.id);
  assert.deepEqual([r.state, r.marketShare], ["well_priced", 0.98]);
  assert.ok(
    r.reasons.includes("the market pays about 3000 ppm + 568 sat for a 30-day lease — what other sellers got for 170 30-day leases sold in 30 days, Amboss's own fee not in it"),
    r.reasons.join(" | "),
  );
  assert.ok(r.reasons.includes("priced at 98% of the market's price"));
  for (let i = 0; i < 3; i++) await s.autopilot.runOnce();
  assert.equal(s.magma.count("UpdateOffer"), 2, "one write each, then none");
});

test("a market that moves a little rewrites nothing; 1.5 % too dear or 3 % too cheap is written, once", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  const at = async (share: number) => {
    __setHistoryForTests(soldLeases(170, { ratePpm: 3000 * share, baseSat: 568 * share }, { everyHours: 3 }));
    const before = s.magma.count("UpdateOffer");
    await s.autopilot.runOnce();
    await s.autopilot.runOnce();
    return [s.magma.count("UpdateOffer") - before, offer.feeRatePpm];
  };
  const moved = /^price moved with the market's, /;
  assert.deepEqual(await at(0.99), [0, 2940]);
  assert.deepEqual(await at(1.025), [0, 2940]);
  assert.deepEqual(await at(0.975), [1, 2867], "too dear sells nothing: followed soon");
  assert.deepEqual(await at(1), [0, 2867], "a little too cheap costs that little");
  assert.deepEqual(await at(1.05), [1, 3087]);
  assert.match(reason(s, offer.id), moved);
});

test("the search: once five purchases it could have served went elsewhere the price goes down a step — written once, with the reason, and kept over a restart", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  assert.deepEqual([search(s.autopilot, offer.id)?.level, search(s.autopilot, offer.id)?.moved, spans(s.autopilot, offer.id).length], [0.98, undefined, 1], "for sale at its price: on record from the first run on");
  // One lease every three hours, four in nine of the offer's sizes.
  forSaleFor(s.autopilot, offer.id, 24);
  await s.autopilot.runOnce();
  assert.equal(s.magma.count("UpdateOffer"), 0, "a day, four of them: not yet");
  forSaleFor(s.autopilot, offer.id, 40);
  // A page shows the step that is due. It takes none.
  const r = await recOf(s, offer.id);
  assert.deepEqual([r.search?.level, r.repriceDirection, r.recommended.feeRatePpm], [0.93, "down", 2790]);
  assert.equal(search(s.autopilot, offer.id)?.level, 0.98, "a look at the page moves nothing");
  await s.autopilot.runOnce();
  assert.deepEqual(price(offer), [STEP_1.ratePpm, STEP_1.baseSat]);
  assert.match(
    reason(s, offer.id),
    /^price a step down, 2,940 ppm \+ 557 sat → 2,790 ppm \+ 528 sat \(93% of the market's price\): none of 8 purchases it could have served at 98% of the market's price came to it$/,
  );
  assert.deepEqual(spans(s.autopilot, offer.id).map((x) => Math.round(x.share * 100)), [98, 93], "on record at its new price from the write on");
  await s.autopilot.runOnce();
  assert.equal(s.magma.count("UpdateOffer"), 1, "one step, then five more purchases");
  // A restart: the step stands, and what it learned.
  const again = s.restart();
  await again.runOnce();
  assert.equal(s.magma.count("UpdateOffer"), 1);
  assert.equal(search(again, offer.id)?.level, 0.93);
  const seen = (await again.magmaReport()).sell.recommendations[0]!;
  assert.ok(
    seen.reasons.some((x) => /^priced at 93% of the market's price — last step down: none of 8 purchases it could have served/.test(x)),
    seen.reasons.join(" | "),
  );
  assert.deepEqual(seen.seen, { purchases: 0, came: 0, lowest: null });
});

test("the search ends at 60 % of the market's price — there it says so — and a step short of the profit floor", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, totalSats: 16_000_000, ...priced(START) });
  await s.autopilot.runOnce();
  const seen: number[] = [];
  forSaleFor(s.autopilot, offer.id, 45);
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, offer.id, 71);
  await s.autopilot.runOnce();
  assert.equal(offer.feeRatePpm, 2790, "two steps down are three days apart");
  for (let i = 0; i < 9; i++) {
    forSaleFor(s.autopilot, offer.id, 73);
    await s.autopilot.runOnce();
    seen.push(offer.feeRatePpm);
  }
  assert.deepEqual(seen, [2640, 2490, 2340, 2190, 2040, 1890, 1800, 1800, 1800]);
  assert.equal(search(s.autopilot, offer.id)?.level, 0.6);
  forSaleFor(s.autopilot, offer.id, 73);
  const lowest = (await recOf(s, offer.id)).seen!;
  assert.deepEqual([lowest.came, lowest.lowest, lowest.purchases >= 5], [0, "search_floor", true]);

  // 4 sat/vB: the smallest order the offer takes would still pay, but the lease's floor is just under the market's price.
  const f = selling(t);
  const dear = f.magma.addOffer({ ...LISTED, ...priced(START) });
  lndEstimatesFee(f.node, 4);
  await f.autopilot.runOnce();
  const floor = (await recOf(f, dear.id)).economics.profitFloorEffectivePpm;
  for (let i = 0; i < 6; i++) {
    forSaleFor(f.autopilot, dear.id, 73);
    await f.autopilot.runOnce();
  }
  const r = await recOf(f, dear.id);
  assert.ok(r.current!.effectiveFeePpm >= floor, `${r.current!.effectiveFeePpm} against a floor of ${floor}`);
  assert.ok(search(f.autopilot, dear.id)!.level > 0.7, JSON.stringify(search(f.autopilot, dear.id)));
  assert.deepEqual([r.shouldReprice, r.seen?.lowest], [false, "profit_floor"], "no step it would only remember");
});

test("an order that came is one that came, whatever became of it: an offer whose orders had to be turned down doesn't get cheaper", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, offer.id, 45);
  // Every buyer of its sizes came to it. It could serve none (coins, peers): before, the search saw "none came to it".
  ["SELLER_REJECTED", "BUYER_REJECTED", "CHANNEL_OPENING_FAILED", "SELLER_REJECTED", "SELLER_REJECTED", "SELLER_REJECTED"].forEach((status, i) =>
    s.magma.addSale({ buyerPubkey: "02" + (16 + i).toString(16).repeat(32), sizeSats: 2_000_000, feeSeller: pays(START, 2_000_000), status, createdAt: new Date(Date.now() - (2 + i * 6) * HOUR).toISOString() }),
  );
  await s.autopilot.runOnce();
  assert.deepEqual([search(s.autopilot, offer.id)?.level, price(offer)], [0.98, [2940, 557]]);
  const { purchases, came } = (await recOf(s, offer.id)).seen!;
  assert.ok(came === 6 && purchases >= 10, `${came} of ${purchases}`);
});

test("listed at noon, sold out by half past: the order counts at the price it was sold at, and what is listed next asks a step more — before, the clock started a run late and never saw it", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, totalSats: 2_000_000, ...priced(START) });
  // What it saw before: at 98 and 93 % one buyer in three came, at 78 % nearly each one of the few there were.
  const old = (daysAgo: number, share: number): PriceSpan => ({
    from: new Date(Date.now() - daysAgo * 24 * HOUR).toISOString(),
    to: new Date(Date.now() - (daysAgo - 4) * 24 * HOUR).toISOString(),
    ...priced({ ratePpm: 3000 * share, baseSat: Math.round(568 * share) }),
    share,
    minSat: 250_000,
    maxSat: 2_000_000,
    ended: true,
  });
  await s.autopilot.runOnce();
  kept(s.autopilot).offerPriceLog![offer.id] = [old(16, 0.98), old(12, 0.93)];
  for (const d of [15.2, 14.3, 13.4, 12.6, 11.2, 10.3, 9.4, 8.6]) {
    const at = d > 12 ? 0.98 : 0.93;
    s.magma.addSale({ buyerPubkey: BUYER, sizeSats: 2_000_000, feeSeller: pays({ ratePpm: 3000 * at, baseSat: Math.round(568 * at) }, 2_000_000), status: "CHANNEL_MONITORING_FINISHED", createdAt: new Date(Date.now() - d * 24 * HOUR).toISOString() });
  }
  kept(s.autopilot).offerSearch![offer.id] = { level: 0.78, moved: { at: new Date(Date.now() - 24 * HOUR).toISOString(), dir: "down", why: "x" } };
  await s.autopilot.runOnce();
  assert.deepEqual(price(offer), [2340, 443], "this run lists it at 78 %");
  const listed = spans(s.autopilot, offer.id).at(-1)!;
  assert.deepEqual([listed.share, listed.ended], [0.78, undefined], "on record from its write on");
  // Twenty minutes later one order for all of it, before the next run.
  const at = Date.parse(listed.to) + 20 * 60_000;
  t.mock.method(Date, "now", () => at + 10 * 60_000);
  s.magma.addSale({ buyerPubkey: BUYER, sizeSats: 2_000_000, feeSeller: pays({ ratePpm: 2340, baseSat: 443 }, 2_000_000), status: "VALID_CHANNEL_OPENING", channelId: "900000x1x0", createdAt: new Date(at).toISOString() });
  offer.lockedSats = 2_000_000;
  await s.autopilot.runOnce();
  assert.equal(spans(s.autopilot, offer.id).at(-1)!.ended, true, "sold out");
  // Its coins are back (or more came in): listed again, a step up.
  offer.totalSats = 4_000_000;
  await s.autopilot.runOnce();
  const e = search(s.autopilot, offer.id)!;
  assert.deepEqual([e.level, e.moved?.dir, e.moved?.why], [0.83, "up", "1 of 1 purchase it could have served at 78% of the market's price came to it"]);
  assert.deepEqual(price(offer), [2490, 471]);
  assert.match(reason(s, offer.id), /^price a step up, 2,340 ppm \+ 443 sat → 2,490 ppm \+ 471 sat \(83% of the market's price\): 1 of 1 purchase /);
});

test("the orders couldn't be read: no step is taken — a look that counts none would read them as none came", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, offer.id, 45);
  const r = await withoutOrders(s, () => recOf(s, offer.id));
  assert.deepEqual([r.search?.level, r.recommended.feeRatePpm], [0.98, 2940]);
  assert.equal((await recOf(s, offer.id)).search?.level, 0.93, "due as soon as they are read");
});

test("a small rest is searched as one: with auto-relist the stock is what the wallet lets it list — and what a rest went down to is no price once the coins are back", async (t) => {
  quiet(t);
  const s = selling(t, { sellAutoSize: true, sellAutoRelist: true, sellMaxDeploySats: 16_000_000, sellMaxChannelSats: 2_000_000 });
  const offer = s.magma.addOffer({ ...LISTED, totalSats: 16_000_000, ...priced(START) });
  await s.autopilot.runOnce();
  const all = search(s.autopilot, offer.id)!.bulk!;
  assert.ok(all.stockSat > 14_000_000 && all.stockSat <= 16_000_000 && all.level === 0.98, JSON.stringify(all));
  s.node.chainBalance = 3_000_000;
  await s.autopilot.runOnce(); // (the offer is cut to what the wallet has)
  await s.autopilot.runOnce();
  assert.equal(search(s.autopilot, offer.id)!.bulk!.left, true, JSON.stringify(search(s.autopilot, offer.id)));
  kept(s.autopilot).offerSearch![offer.id]!.level = 0.83;
  await s.autopilot.runOnce();
  assert.equal(offer.feeRatePpm, 2490);
  s.node.chainBalance = 20_000_000;
  await s.autopilot.runOnce();
  await s.autopilot.runOnce();
  assert.deepEqual([search(s.autopilot, offer.id)!.level, offer.feeRatePpm], [0.98, 2940]);
  assert.match(reason(s, offer.id), /there is much to sell again: back to the price it had with that/);
});

test("an offer off the market, or free, is not on record as for sale", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  offer.status = "DISABLED";
  await s.autopilot.runOnce();
  assert.deepEqual(spans(s.autopilot, offer.id).map((x) => x.ended), [true]);
  const off = s.magma.addOffer({ ...LISTED, ...priced(START), status: "DISABLED" });
  await s.autopilot.runOnce();
  assert.deepEqual(spans(s.autopilot, off.id), []);

  const free = selling(t, { sellAutoReprice: false, sellAutoSize: true });
  const gift = free.magma.addOffer({ ...LISTED, feeRatePpm: 0, baseFeeSats: 0, status: "DISABLED" });
  await free.autopilot.runOnce();
  assert.deepEqual(spans(free.autopilot, gift.id), []);
});

test("Amboss answers once with no offer at all: what the search has learned stays — before, it began again at 98 %", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, offer.id, 45);
  await s.autopilot.runOnce();
  assert.equal(search(s.autopilot, offer.id)?.level, 0.93);
  s.magma.offers.delete(offer.id);
  await s.autopilot.runOnce();
  s.magma.offers.set(offer.id, offer);
  await s.autopilot.runOnce();
  assert.deepEqual([search(s.autopilot, offer.id)?.level, offer.feeRatePpm, spans(s.autopilot, offer.id).length >= 2], [0.93, 2790, true]);
});

test("terms taken over for a while, or premium: the search is there again after it, and its price's reason isn't an old step", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  const other = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, offer.id, 45);
  await s.autopilot.runOnce();
  assert.equal(offer.feeRatePpm, 2790);
  s.autopilot.pauseOfferAutomation(offer.id, "you edited this offer");
  await s.autopilot.runOnce();
  assert.deepEqual([search(s.autopilot, offer.id)?.level, search(s.autopilot, other.id)?.level], [0.93, 0.98], "kept, while only the other is priced");
  s.autopilot.resumeOfferAutomation(offer.id);
  s.autopilot.setConfig({ sellPricingMode: "premium" } as never);
  await s.autopilot.runOnce();
  assert.equal(offer.feeRatePpm, 3000);
  assert.match(reason(s, offer.id), /^price moved with the market's, /);
  assert.equal((await recOf(s, offer.id)).search?.moved, undefined, "no step led to premium's price");
  s.autopilot.setConfig({ sellPricingMode: "balanced" } as never);
  await s.autopilot.runOnce();
  assert.deepEqual([search(s.autopilot, offer.id)?.level, offer.feeRatePpm], [0.93, 2790]);
});

test("no step while an order waits for its answer or its channel: what is for sale isn't settled", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, offer.id, 60);
  s.magma.addSale({ buyerPubkey: BUYER, sizeSats: 2_000_000, timeout: new Date(Date.now() + HOUR).toISOString() });
  await s.autopilot.pollSellOrders();
  await s.autopilot.runOnce();
  assert.equal(search(s.autopilot, offer.id)?.level, 0.98);
  assert.deepEqual(price(offer), [2940, 557]);
});

test("this node's own sales don't move the market's price: an offer that sells cheap is priced against the others' sales", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  // Its own 60 sales at half the price are in Amboss's history as well.
  const mine = Array.from({ length: 60 }, (_, i) => ({ at: Date.now() - (i + 1) * 11 * HOUR, sizeSat: 2_000_000, blocks: 4320, apr: 0, leasePpm: 1500, status: "FINISHED" }));
  for (const o of mine) s.magma.addSale({ buyerPubkey: BUYER, sizeSats: o.sizeSat, status: "CHANNEL_MONITORING_FINISHED", createdAt: new Date(o.at).toISOString() });
  __setHistoryForTests([...soldLeases(110, MARKET, { everyHours: 6 }), ...mine]);
  await s.autopilot.runOnce();
  assert.deepEqual(price(offer), [2940, 557]);
  assert.equal((await recOf(s, offer.id)).clearing?.count, 110);
});

test("an offer whose terms are the operator's, and every offer with auto-price off, keeps its price and is not searched for — the recommendation carries the market's price, and what the offer sees at its own is on record", async (t) => {
  quiet(t);
  for (const variant of ["terms taken over", "auto-price off"] as const) {
    const s = selling(t, variant === "auto-price off" ? { sellAutoReprice: false } : {});
    const offer = s.magma.addOffer({ ...LISTED, feeRatePpm: 4100, baseFeeSats: 0 });
    if (variant === "terms taken over") s.autopilot.pauseOfferAutomation(offer.id, "you edited this offer");
    for (let i = 0; i < 3; i++) await s.autopilot.runOnce();
    const r = await recOf(s, offer.id);
    assert.deepEqual([s.magma.count("UpdateOffer"), price(offer)], [0, [4100, 0]], variant);
    assert.deepEqual([r.search, r.seen, search(s.autopilot, offer.id)], [undefined, undefined, undefined], variant);
    // (With neither pricing nor sizing on, the run doesn't ask what the market pays.)
    assert.deepEqual(spans(s.autopilot, offer.id).map((x) => [x.feeRatePpm, Math.round(x.share * 100)]), variant === "auto-price off" ? [] : [[4100, 125]], variant);
    assert.deepEqual([r.recommended.feeRatePpm, r.recommended.baseFeeSat], [2940, 557], variant);
    const p = r.pricing;
    // Every sale was on the line: "low" is 5 % under it, "high" on it, and the lowest where a search would end.
    assert.deepEqual([p.fast, p.balanced, p.premium, p.profitFloor].map((x) => [x.feeRatePpm, x.baseFeeSat]), [[2850, 540], [2940, 557], [3000, 568], [1800, 341]], variant);
  }
});

test("each offer has a search of its own, and one that is gone takes it with it", async (t) => {
  quiet(t);
  const s = selling(t);
  const a = s.magma.addOffer({ ...LISTED, ...priced(START) });
  const b = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, a.id, 40);
  await s.autopilot.runOnce();
  assert.deepEqual([a.feeRatePpm, b.feeRatePpm], [2790, 2940]);
  s.magma.offers.delete(a.id);
  await s.autopilot.runOnce();
  assert.deepEqual([search(s.autopilot, a.id), spans(s.autopilot, a.id).length, search(s.autopilot, b.id)?.level], [undefined, 0, 0.98]);
});

test("LND gives no fee estimate: no price moves and no step is taken — both once it is back", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  const estimate = (known: boolean) => {
    if (known) lndEstimatesFee(s.node);
    else s.node.override("wallet.estimateFee", (_a, cb) => (cb as (e: unknown) => void)([503, "UnexpectedEstimateFeeError"]));
    (s.autopilot as unknown as { saleFloor: unknown }).saleFloor = null;
  };
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, offer.id, 40);
  estimate(false);
  await s.autopilot.runOnce();
  assert.deepEqual([price(offer), search(s.autopilot, offer.id)?.level], [[2940, 557], 0.98]);
  offer.feeRatePpm = 5000;
  await s.autopilot.runOnce();
  const r = await recOf(s, offer.id);
  assert.equal(r.shouldReprice, false);
  assert.ok(r.reasons.some((x) => x.startsWith("LND gives no on-chain fee estimate right now — the price stays until it is back")), r.reasons.join(" | "));
  assert.equal(offer.feeRatePpm, 5000);
  estimate(true);
  await s.autopilot.runOnce();
  assert.deepEqual(price(offer), [STEP_1.ratePpm, STEP_1.baseSat], "the step that was due");
});

test("a mode's own level: fast 5 % under the market, premium at what the dearest quarter sold for — which never goes down; a switch of the mode is written in the next run", async (t) => {
  quiet(t);
  const s = selling(t);
  // A quarter of the sales 6 % over the line.
  __setHistoryForTests(soldLeases(170, MARKET, { everyHours: 3 }).map((o, i) => ({ ...o, leasePpm: o.leasePpm * (i % 10 < 3 ? 1.06 : 1) })));
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  await s.autopilot.runOnce();
  const mode = async (sellPricingMode: string) => {
    s.autopilot.setConfig({ sellPricingMode } as never);
    await s.autopilot.runOnce();
    return offer.feeRatePpm;
  };
  assert.equal(await mode("fast"), 2850);
  assert.equal(await mode("premium"), 3180);
  await s.autopilot.runOnce();
  forSaleFor(s.autopilot, offer.id, 200);
  await s.autopilot.runOnce();
  assert.equal(offer.feeRatePpm, 3180);
  assert.equal(await mode("balanced"), 2940);
});

test("no sale history: priced from listed offers, an offer keeps its own base fee and a new one gets their median — one too big for the price is cut to fit", async (t) => {
  quiet(t);
  const s = selling(t);
  __setHistoryForTests([]);
  for (let i = 0; i < 8; i++) s.market.addOffer({ totalSats: 2_000_000, minSats: 250_000, maxSats: 2_000_000, feeRatePpm: 3000, baseFeeSats: 600, sellerScore: 50 });
  assert.deepEqual((await s.autopilot.magmaReport()).sell.recommendations.map((r) => [r.offerId, r.recommended.baseFeeSat, r.marketShare]), [[null, 600, null]]);
  const own = s.magma.addOffer({ ...LISTED, feeRatePpm: 2600, baseFeeSats: 0 });
  const big = s.magma.addOffer({ ...LISTED, feeRatePpm: 1, baseFeeSats: 5000 });
  assert.equal((await recOf(s, own.id)).recommended.baseFeeSat, 0);
  const r = await recOf(s, big.id);
  assert.ok(r.recommended.baseFeeSat < 5000 && r.recommended.feeRatePpm >= 1, JSON.stringify(r.recommended));
  assert.deepEqual([(await recOf(s, own.id)).search, r.search], [undefined, undefined], "nothing to search under");
});

test("a damaged state file, and what an older version kept to price by: read without a throw, and gone", async (t) => {
  quiet(t);
  const s = selling(t);
  const offer = s.magma.addOffer({ ...LISTED, ...priced(START) });
  const file = join(s.dir, "autopilot.json");
  const state = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const at = new Date().toISOString();
  state.offerSearch = {
    a: null,
    b: { level: "1" },
    c: 5,
    d: { level: -1 },
    // (What a build of this package kept for a day.)
    e: { down: 3, since: at },
    [offer.id]: { level: 0.931, moved: { at, dir: "sideways", why: "?" } },
    kept: { level: 0.83, moved: { at, dir: "up", why: "it sold" }, more: 1, bulk: { stockSat: 2e7, level: 0.88, left: true, more: 1 } },
    f: { level: 0.83, bulk: { stockSat: "much", level: 0.88 } },
    g: { level: 0.83, bulk: 7 },
  };
  const whole = { from: at, to: at, feeRatePpm: 2940, baseFeeSats: 557, share: 0.98, minSat: 250_000, maxSat: 2_000_000 };
  state.offerPriceLog = {
    a: null,
    b: "x",
    kept: [null, 5, { ...whole, more: 1 }, { ...whole, share: 0 }, { ...whole, from: "not a time" }, { ...whole, maxSat: "all" }, { ...whole, ended: true }, { ...whole, ended: "yes" }],
  };
  Object.assign(state, { sellAdaptiveLevel: 0.65, lastSellFilledCount: 3, offerBaseMoves: { a: 1 }, offerBaseMovedAt: null, adaptiveRatchetMigrated: true });
  writeFileSync(file, JSON.stringify(state));
  const ap = s.restart();
  const inMemory = (ap as unknown as { state: Record<string, unknown> }).state;
  assert.deepEqual(inMemory.offerSearch, {
    [offer.id]: { level: 0.931 },
    kept: { level: 0.83, moved: { at, dir: "up", why: "it sold" }, bulk: { stockSat: 2e7, level: 0.88, left: true } },
    f: { level: 0.83 },
    g: { level: 0.83 },
  });
  assert.deepEqual(inMemory.offerPriceLog, { kept: [whole, { ...whole, ended: true }, whole] });
  for (const gone of ["sellAdaptiveLevel", "lastSellFilledCount", "offerBaseMoves", "offerBaseMovedAt", "adaptiveRatchetMigrated"]) assert.ok(!(gone in inMemory), gone);
  const run = await ap.runOnce();
  assert.deepEqual(run.sells.filter((x) => x.action === "error"), []);
  assert.deepEqual(price(offer), [STEP_1.ratePpm, STEP_1.baseSat], "the step that was kept");
  for (const damaged of [[1, 2], "x", undefined]) assert.deepEqual([sanitizePriceSearch(damaged), sanitizePriceLog(damaged)], [{}, {}]);
});

test("a channel sold over LSP mode costs what the market pays for its size, for as long as it is leased — whatever this node's Magma offer promises and asks", async (t) => {
  quiet(t);
  for (const [variant, minBlockLength] of [["its Magma offer's search went down to 73 %", 4_320], ["its Magma offer is for 90 days, which sell for less than three times what 30 do", 12_960]] as const) {
    const s = selling(t);
    __setHistoryForTests([...soldLeases(170, MARKET, { everyHours: 3 }), ...soldLeases(60, { ratePpm: 2500, baseSat: 495 }, { everyHours: 11, blocks: 12_960 })]);
    const offer = s.magma.addOffer({ ...LISTED, minBlockLength, ...priced(START) });
    await s.autopilot.runOnce();
    if (minBlockLength === 4_320) {
      kept(s.autopilot).offerSearch![offer.id] = { level: 0.73 };
      await s.autopilot.runOnce();
      assert.deepEqual(price(offer), [2190, 415]);
    }
    const lsp = lspNode(t);
    lndEstimatesFee(lsp.node);
    const desk = lsp.svc as unknown as { refreshPricing(): Promise<unknown>; quote(sizeSat: number, blocks: number): Promise<{ effectivePpm: number }>; pricingCache?: unknown };
    const ask = async (sizeSat: number, blocks: number) => (await desk.quote(sizeSat, blocks)).effectivePpm;
    lsp.seams.marketReport = () => s.autopilot.magmaReport();
    await desk.refreshPricing();
    // 98 % of 3,000 ppm + 568 sat, at this size.
    assert.deepEqual([await ask(1_000_000, 4_320), await ask(5_000_000, 4_320)], [3_497, 3_051], variant);
    assert.equal(await ask(1_000_000, 12_960), 10_490, "three times as long, three times the price");
    // Amboss can't be asked: the sales on disk still say what the market pays.
    lsp.seams.marketReport = () => Promise.reject(new Error("Amboss unreachable"));
    desk.pricingCache = undefined;
    await desk.refreshPricing();
    assert.equal(await ask(1_000_000, 4_320), 3_497, variant);
  }
});

test("a base of 0 is a price the Sell form and its route take — and 0 ppm + 0 sat is not", async (t) => {
  quiet(t);
  const http = installFetchMock(t);
  http.onGraphql(AMBOSS_API, "getMarketMetrics", () => ({ data: { getMarketMetrics: { order_details: [] } } }));
  const magma = new FakeMagma(http, t);
  new FakeMarket(http, t);
  const api = await startApi(t, { node: new FakeLnd({ chainBalance: 8_000_000 }) });
  magma.sellerPubkey = api.node.publicKey;
  api.amboss.setKey("test-key");
  const terms = { totalSizeSats: 2_000_000, minSizeSats: 1_000_000, maxSizeSats: 2_000_000, feeRatePpm: 3000, baseFeeSats: 0, minBlockLength: 4320 };
  const created = await api.request("POST", "/amboss/offer", terms);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const offer = [...magma.offers.values()][0]!;
  assert.deepEqual([offer.feeRatePpm, offer.baseFeeSats], [3000, 0]);
  const free = await api.request("POST", "/amboss/offer/update", { ...terms, id: offer.id, feeRatePpm: 0 });
  assert.deepEqual([free.status, free.body.error], [400, "bad_fee"]);
  assert.match(free.body.message, /at 0 ppm \+ 0 sat buyers would get a channel for free/);
  assert.equal(offer.feeRatePpm, 3000, "nothing sent");
});
