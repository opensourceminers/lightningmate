/**
 * D8: can this node realistically SELL on Magma? Computed live from Amboss's
 * public book — comparable offers by Amboss fee tier (listed total) × seller
 * score (split at the tier's median), their fills per offer-month — never from
 * hard-coded thresholds. D10: the capital engine leaves sats for Magma only
 * when selling can take them and is expected to earn more than routing.
 *
 * Before: no such check existed. The Sell tab counted every order whose size
 * fit the window as "could be matched with you" (~38 a month) while offers
 * like this node's had sold 0 times in 225 offer-months; and the channel
 * autopilot deferred routing opens "for Magma" on a dispersion test of routing
 * yields that never looked at Magma.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { __resetEligibilityCache, assessEligibility, feeTiers, type BookOffer, type PublicBook } from "../src/services/magmaEligibility.js";
import { MAGMA_OWN_RECORD_DAYS, magmaFillsPerYear } from "../src/services/openPlan.js";
import { ambossFeePpmFor } from "../src/services/magmaBuy.js";
import { __setHistoryForTests } from "../src/services/magmaHistory.js";
import { lndEstimatesFee, sellerSetup, suggestion, type AutopilotSeams } from "./helpers/autopilot.js";
import { installFetchMock } from "./helpers/fetchMock.js";
import { FakeMarket, ambossFeeFor, marketHistory, soldLeases } from "./helpers/market.js";
import { AMBOSS_API } from "./helpers/amboss.js";
import { startApi } from "./helpers/apiHarness.js";
import { FakeLnd } from "./helpers/fakeLnd.js";
import { chanNumber } from "./helpers/feeNode.js";
import { quiet } from "./helpers/lifecycle.js";
import type { FakeMarket as Market } from "./helpers/market.js";

const NOW = Date.parse("2026-10-17T09:00:00Z");
const monthsAgo = (m: number) => new Date(NOW - m * 30 * 86_400_000).toISOString();
let n = 0;
const offer = (o: Partial<BookOffer> & { totalSats: number }): BookOffer => ({
  id: `o-${n++}`,
  sellerPubkey: "03" + (n % 256).toString(16).padStart(2, "0").repeat(32),
  filledOrders: 0,
  createdAt: monthsAgo(6),
  ambossFee: ambossFeeFor(o.totalSats),
  sellerScore: 0,
  ...o,
});
const book = (offers: BookOffer[], own: Partial<PublicBook["own"]> = {}): PublicBook => ({
  fetchedAt: new Date(NOW).toISOString(),
  offers,
  inboundSatsPerUsd: 415_774,
  own: { pubkey: "02" + "aa".repeat(32), sellerScore: 5.22, confirmedSells: 0, ...own },
});

/** A book shaped like the one measured on 2026-10-17: small, low-score offers never fill; big, high-score ones do. */
function measuredBook(): BookOffer[] {
  return [
    // 1.25–5M listings (Amboss fee 1000): low scores, no fills …
    ...Array.from({ length: 8 }, (_, i) => offer({ totalSats: 1_500_000 + i * 400_000, sellerScore: 1 + i, filledOrders: 0, createdAt: monthsAgo(7) })),
    // … and two high-score sellers that did sell.
    offer({ totalSats: 5_000_000, sellerScore: 82.2, filledOrders: 3, createdAt: monthsAgo(10) }),
    offer({ totalSats: 5_000_000, sellerScore: 55.7, filledOrders: 3, createdAt: monthsAgo(3) }),
    ...Array.from({ length: 4 }, (_, i) => offer({ totalSats: 4_000_000, sellerScore: 60 + i, filledOrders: 0, createdAt: monthsAgo(4) })),
    // Exactly 1M (Amboss fee 1500): none sold.
    ...Array.from({ length: 6 }, () => offer({ totalSats: 1_000_000, sellerScore: 2, filledOrders: 0 })),
    // 5–50M (750) and > 50M (500): the ones that sell.
    ...Array.from({ length: 6 }, (_, i) => offer({ totalSats: 20_000_000, sellerScore: 30 + i * 10, filledOrders: 5 + i })),
    ...Array.from({ length: 6 }, (_, i) => offer({ totalSats: 200_000_000, sellerScore: 70 + i * 4, filledOrders: 40 + i * 5, createdAt: monthsAgo(12) })),
  ];
}

test("the Amboss fee tiers are read off the live book — each reaching up to the largest total listed in it (≤1M → 1,500; above → 1,000)", () => {
  const tiers = feeTiers(measuredBook());
  assert.deepEqual(tiers.map((t) => t.ambossFee), [1500, 1000, 750, 500]);
  assert.equal(tiers[0].maxSat, 1_000_000);
  assert.deepEqual(tiers.map((t) => t.upTo), [1_000_000, 5_000_000, 20_000_000, null]);
  // Before: the boundary sat between 1M and the next tier's smallest listing
  // (~1.22M here), so a 1.1M order paid — and a 1.1M listing was compared
  // with — the 1,500 tier.
  assert.equal(ambossFeePpmFor(tiers, 1_000_000), 1500);
  assert.equal(ambossFeePpmFor(tiers, 1_100_000), 1000);
  const e = assessEligibility(book(measuredBook()), { listableSat: 1_100_000, maxChannelSat: 1_100_000 }, NOW);
  assert.equal(e.tier?.ambossFee, 1000);
  assert.equal(e.tier?.fromSat, 1_000_000);
});

test("a node like Chaos (≈1.25M listable, score 5.22, no sales) is told the truth: offers like it never sold — not realistic, with the live numbers", () => {
  const e = assessEligibility(book(measuredBook()), { listableSat: 1_250_000, maxChannelSat: 1_250_000 }, NOW);
  assert.equal(e.verdict, "not_realistic");
  assert.equal(e.indicative, true);
  assert.equal(e.tier?.ambossFee, 1000, "its listing falls in Amboss's 1,000 tier");
  assert.equal(e.scoreSplit?.side, "at_or_below");
  assert.equal(e.comparable?.sold, 0);
  assert.equal(e.comparable?.fills, 0);
  assert.ok((e.comparable?.offerMonths ?? 0) > 30);
  assert.ok(e.comparable?.upperBoundPerMonth !== null, "with no fill: an upper bound, not a fake rate");
  assert.equal(e.expectedSalesPerYear, 0);
  assert.match(e.reasons[0], /Offers like yours — Amboss fee tier 1,000 .*: \d+ live, 0 ever sold; 0 fills in [\d.]+ offer-months/);
  assert.match(e.reasons.join(" "), /same tier with higher seller scores: \d+ offers, 2 sold/);
  // liquidity.buy orders are sized in dollars: $5 ≈ 2.08M at the market rate.
  assert.equal(e.usdOrders?.minOrderSat, 2_078_870);
  assert.equal(e.usdOrders?.fits, false);
  assert.match(e.reasons.join(" "), /smallest \(\$5\) is about 2,078,870 sat of channel/);
});

test("dollar-sized buy orders must fit at the market rate AND at the node's own price: a 2.5M channel takes a $5 order at the market rate, not at a 66 ppm + 852 sat offer's", () => {
  const own = "02" + "aa".repeat(32);
  const offers = [...measuredBook(), offer({ sellerPubkey: own, totalSats: 2_500_000, sellerScore: 5.22, feeRatePpm: 66, baseFeeSats: 852 })];
  const priced = { ...book(offers), satsPerUsd: 415_774 / 339.36 };
  const e = assessEligibility(priced, { listableSat: 2_500_000, maxChannelSat: 2_500_000 }, NOW);
  assert.equal(e.usdOrders?.minOrderSat, 2_078_870);
  // $5 = 6,126 sat; 6,126 − 852 = 5,274 sat buys 5,274 / (1,066 / 1e6) ≈ 4.95M of channel.
  assert.ok(Math.abs((e.usdOrders?.atOwnPriceSat ?? 0) - 4_947_000) < 2_000, String(e.usdOrders?.atOwnPriceSat));
  assert.equal(e.usdOrders?.fits, false, "fits the market-rate size, not the own-price one");
  // No offer of its own in the book: the market rate alone decides.
  const unpriced = assessEligibility({ ...book(measuredBook()), satsPerUsd: 415_774 / 339.36 }, { listableSat: 2_500_000, maxChannelSat: 2_500_000 }, NOW);
  assert.deepEqual(unpriced.usdOrders, { minOrderSat: 2_078_870, atOwnPriceSat: null, fits: true });
});

test("deeper listings are judged against their own tier: 20M listable is 'realistic' where offers like it fill monthly, 'possible but slow' where they fill a few times a year", () => {
  const e = assessEligibility(book(measuredBook(), { sellerScore: 0 }), { listableSat: 20_000_000, maxChannelSat: 5_000_000 }, NOW);
  assert.equal(e.tier?.ambossFee, 750);
  assert.equal(e.verdict, "realistic", JSON.stringify(e.comparable));
  const slow = measuredBook().map((o) => (o.ambossFee === 750 ? { ...o, filledOrders: 1, createdAt: monthsAgo(3) } : o));
  assert.equal(assessEligibility(book(slow, { sellerScore: 0 }), { listableSat: 20_000_000, maxChannelSat: 5_000_000 }, NOW).verdict, "possible_but_slow");
});

test("the verdict follows the sales a year offers like this node's make: under one a year is 'not realistic' even where a few of them sold", () => {
  // Twelve 2–4M listings (Amboss fee 1000) listed a year; the low-score half
  // is this node's cell (its score: none yet).
  const cell = (sold: number, each: number) =>
    Array.from({ length: 12 }, (_, i) => offer({ totalSats: 2_000_000 + i * 150_000, sellerScore: i + 1, filledOrders: i < sold ? each : 0, createdAt: monthsAgo(12) }));
  const judge = (sold: number, each: number) =>
    assessEligibility(book(cell(sold, each), { sellerScore: null }), { listableSat: 2_500_000, maxChannelSat: 2_500_000 }, NOW);
  const rare = judge(3, 1); // 3 fills in ~72 offer-months: ~0.5 a year
  assert.equal(rare.comparable?.fills, 3);
  assert.ok(rare.expectedSalesPerYear! > 0 && rare.expectedSalesPerYear! < 1, String(rare.expectedSalesPerYear));
  assert.equal(rare.verdict, "not_realistic");
  const some = judge(6, 2); // 12 fills in ~72 offer-months: ~2 a year
  assert.ok(some.expectedSalesPerYear! > 1.5 && some.expectedSalesPerYear! < 12, String(some.expectedSalesPerYear));
  assert.equal(some.verdict, "possible_but_slow");
});

test("no public book, no verdict: 'unknown' — and a cell too small to say anything is compared with its whole tier", () => {
  assert.equal(assessEligibility(null, { listableSat: 1_000_000, maxChannelSat: 1_000_000 }, NOW).verdict, "unknown");
  const tiny = [offer({ totalSats: 3_000_000, sellerScore: 1 }), offer({ totalSats: 3_000_000, sellerScore: 90, filledOrders: 24 }), offer({ totalSats: 1_000_000 })];
  const e = assessEligibility(book(tiny), { listableSat: 2_000_000, maxChannelSat: 2_000_000 }, NOW);
  assert.equal(e.widened, true);
  assert.equal(e.comparable?.offers, 2);
});

test("this node's own offer is not counted among the offers it is compared with", () => {
  const own = "02" + "aa".repeat(32);
  const offers = [...measuredBook(), offer({ sellerPubkey: own, totalSats: 1_250_000, sellerScore: 5.22, filledOrders: 0 })];
  const a = assessEligibility(book(offers), { listableSat: 1_250_000, maxChannelSat: 1_250_000 }, NOW);
  const b = assessEligibility(book(measuredBook()), { listableSat: 1_250_000, maxChannelSat: 1_250_000 }, NOW);
  assert.equal(a.comparable?.offers, b.comparable?.offers);
});

function fillMarket(market: Market, fills: (score: number) => number): void {
  for (let i = 0; i < 8; i++) market.addOffer({ totalSats: 20_000_000, sellerScore: i * 5, filledOrders: fills(i * 5), monthsListed: 6 });
  for (let i = 0; i < 6; i++) market.addOffer({ totalSats: 1_000_000, sellerScore: 1, filledOrders: 0 });
}

test("GET /amboss/eligibility answers from the public book — with no Amboss key at all", async (t) => {
  quiet(t);
  const http = installFetchMock(t);
  http.onGraphql(AMBOSS_API, "getMarketMetrics", () => ({ data: { getMarketMetrics: { order_details: [] } } }));
  const market = new FakeMarket(http, t);
  fillMarket(market, () => 0);
  market.ownScore = 5.22;
  const api = await startApi(t, { node: new FakeLnd({ chainBalance: 1_400_000 }) });
  const res = await api.request("GET", "/amboss/eligibility");
  assert.equal(res.status, 200);
  assert.equal(res.body.verdict, "not_realistic");
  assert.equal(res.body.own.sellerScore, 5.22);
  assert.ok(res.body.own.listableSat > 1_000_000 && res.body.own.listableSat < 1_400_000, `listable ${res.body.own.listableSat}`);
});

// Review of P4: the own-score lookup's failure was swallowed — a node with a
// score read as one with none ("not set yet"), with nothing said. Through
// Tor (the default route since then) a refused exit is a real possibility.
test("an own-score lookup that fails is said — the node is compared as one with no score, and the reason says why", async (t) => {
  quiet(t);
  const http = installFetchMock(t);
  http.onGraphql(AMBOSS_API, "getMarketMetrics", () => ({ data: { getMarketMetrics: { order_details: [] } } }));
  const market = new FakeMarket(http, t);
  fillMarket(market, () => 0);
  market.ownScore = 40;
  market.ownLookup = "throw";
  const api = await startApi(t, { node: new FakeLnd({ chainBalance: 1_400_000 }) });
  const res = await api.request("GET", "/amboss/eligibility");
  assert.equal(res.status, 200);
  assert.equal(res.body.own.sellerScore, null);
  assert.ok(
    (res.body.reasons as string[]).some((r) => /^Your node's own seller score could not be read \(Amboss HTTP 502\) — it is compared as a seller with no score yet; up to /.test(r)),
    JSON.stringify(res.body.reasons),
  );
  assert.ok(!(res.body.reasons as string[]).some((r) => /seller score not set yet/.test(r)), "not passed off as 'no score yet'");
});

/** A selling node with one aged routing channel and an enabled offer on record. */
async function deferralSetup(t: Parameters<typeof sellerSetup>[0], fills: (score: number) => number) {
  const s = sellerSetup(t, { chainBalance: 20_000_000 });
  fillMarket(s.market, fills);
  // A month-old routing channel that earned nothing (no forwards).
  s.node.channels.push({ id: "850000x1x0", partnerPublicKey: "02" + "77".repeat(32), capacity: 2_000_000, localBalance: 1_000_000, transactionId: "77".repeat(32), transactionVout: 0 });
  s.node.override("default.forwardingHistory", (_a, cb) => cb(null, { forwarding_events: [], last_offset_index: "0" }));
  // Real sales cleared at 5% a year (buyer-paid) in this size band.
  __setHistoryForTests(
    Array.from({ length: 30 }, (_, i) => ({ at: Date.now() - i * 86_400_000, sizeSat: 3_000_000, blocks: 4320, apr: 0.05, leasePpm: 4110, status: "FINISHED" })),
  );
  t.after(() => __setHistoryForTests([]));
  s.magma.addOffer({ minSats: 1_000_000, maxSats: 5_000_000, totalSats: 5_000_000 });
  await s.autopilot.runOnce(); // offer upkeep: the enabled offer is on record
  (s.autopilot as unknown as AutopilotSeams).channelSuggestions = async () => ({ suggestions: [suggestion] });
  (s.autopilot as unknown as AutopilotSeams).openFeeRate = async () => 2; // LND's economy estimate (the fake has none)
  s.node.peers.push(suggestion.pubkey); // connected: the open itself is what is tested
  // (Auto-relist on: the offer takes whatever is listed for it.)
  s.autopilot.setConfig({ channelEnabled: true, channelSizeSats: 1_000_000, sellAutoRelist: true });
  return s;
}

test("D10: with selling on, a routing open goes ahead when offers like this node's don't sell — no more 'left for Magma' on a routing-yield dispersion test", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, () => 0);
  const run = await s.autopilot.runOnce();
  // Before: one channel → median < 1.2 × p25 → "deferred: leasing beats routing … left for Magma", every run.
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.equal(s.node.callsTo("default.openChannel").length, 1);
});

test("D10: an open is never held back for Magma where selling is not realistic — even when offers like this node's sold once or twice and routing has earned nothing yet", async (t) => {
  quiet(t);
  // Two fills in ~48 offer-months: about half a sale a year.
  const s = await deferralSetup(t, (score) => (score === 35 ? 2 : 0));
  const run = await s.autopilot.runOnce();
  const e = s.autopilot.lastEligibility;
  assert.equal(e?.verdict, "not_realistic");
  assert.ok((e?.comparable?.fills ?? 0) > 0, "offers like it did sell — rarely");
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.equal(s.node.callsTo("default.openChannel").length, 1);
});

test("D10: the open waits for Magma only where selling is realistic AND the expected lease income beats a new routing channel", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, (score) => (score <= 15 ? 12 : 30));
  const run = await s.autopilot.runOnce();
  // A deferral is the channel stage's decision, not a failed run (D15).
  // (The deploy cap here, 50M, leaves Magma room for every spendable coin.)
  assert.deepEqual(run.channels, []);
  assert.match(
    s.autopilot.getState().decisions.channels?.text ?? "",
    /^deferred: 19,9\d0,000 sat held for Magma — what your offer can list \(spendable, within your deploy cap\): selling there is expected to earn more on it \(~\d+ ppm\/yr: offers like yours fill ~[\d.]+ times a year\) than a routing channel \(~0 ppm\/yr: what a sat of month-old channels here earned, capacity-weighted\) — (nothing left|the [\d,]+ sat left) for a routing open \(19,9\d\d,\d{3} sat spendable; the smallest open is 1,000,000 sat\)$/,
  );
  // D15/D16: amber "deferred" on the Autopilot tab — never a red failure.
  assert.equal(s.autopilot.getState().status.channels.state, "deferred");
  assert.equal(s.node.callsTo("default.openChannel").length, 0);
});

// Each condition of the deferral on its own: with selling realistic and the
// expected lease income above routing (the test above defers), take one
// condition away and the open goes ahead.
const sellsWell = (score: number) => (score <= 15 ? 12 : 30);

// Review 2026-10-25: a deferral held back the whole wallet — 20M on chain
// against a 2M deploy cap left ~18M neither routed nor leased. Only what
// Magma can list is held; the rest opens routing channels.
test("D10: only what the offer can list is held for Magma — the deploy cap's headroom; the rest of the wallet opens routing channels, and the note says both", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  // (5M: the comparable sales cleared at 3M.)
  s.autopilot.setConfig({ sellMaxDeploySats: 5_000_000 });
  const run = await s.autopilot.runOnce();
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.equal(run.channels[0]?.sizeSats, 1_000_000);
  assert.equal(s.node.callsTo("default.openChannel").length, 1);
  assert.match(
    s.autopilot.getState().decisions.channels?.text ?? "",
    // (What is left after this open: 14.9M before it — the note said that
    // figure, from before the open, final review 2026-10-25.)
    /^opened 1,000,000 sat to .* · 5,000,000 sat held for Magma — what your offer can list \(spendable, within your deploy cap\): .* than a routing channel \(~0 ppm\/yr: .*\); 13,9\d\d,\d{3} sat left for routing opens$/,
  );
  assert.equal(s.autopilot.getState().status.channels.state, "acted");
});

test("D10: no deferral without an offer of this node listed — selling realistic, a month-old channel, every offer disabled: the open goes ahead", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  for (const o of s.magma.offers.values()) o.status = "DISABLED";
  s.autopilot.setConfig({ channelEnabled: false });
  await s.autopilot.runOnce(); // the upkeep records the offer disabled
  assert.ok(!s.autopilot.offerSyncStatus().offers.some((e) => e.amboss.status === "ENABLED"));
  s.autopilot.setConfig({ channelEnabled: true });
  const run = await s.autopilot.runOnce();
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.equal(s.node.callsTo("default.openChannel").length, 1);
});

/** The coins gone (all leased), a run, and the coins back: the offer is paused
 *  by the autopilot as the next run begins. */
async function soldOutThenBack(s: Awaited<ReturnType<typeof deferralSetup>>, backSat: number) {
  const [offer] = [...s.magma.offers.values()];
  s.node.chainBalance = 300_000;
  await s.autopilot.runOnce();
  assert.equal(offer.status, "DISABLED");
  assert.ok(s.autopilot.offerControls()[offer.id]?.autoDisabledAt, "paused by the autopilot: nothing to sell");
  assert.equal(s.node.callsTo("default.openChannel").length, 0);
  s.node.chainBalance = backSat;
  return offer;
}

// 2026-12-26: the channel stage ran before the offers' upkeep. When leases
// ended and their coins came back, the offer was still paused as "sold out",
// nothing was held, and a routing open took what it lists again minutes later.
test("D10: an offer the autopilot paused for lack of coins holds them when they come back — no routing open takes them, and the same run lists it again", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  const offer = await soldOutThenBack(s, 8_000_000);
  const run = await s.autopilot.runOnce();
  assert.deepEqual(run.channels, []);
  assert.equal(s.node.callsTo("default.openChannel").length, 0);
  assert.match(
    s.autopilot.getState().decisions.channels?.text ?? "",
    /^deferred: 7,9\d0,000 sat held for Magma — what your offer can list \(spendable, within your deploy cap\): selling there/,
  );
  assert.equal(offer.status, "ENABLED", "listed again in the same run");
});

test("D10: … also while Amboss's public book can't be read (the safe side) — but an offer the operator disabled holds nothing, whatever paused it before", async (t) => {
  quiet(t);
  t.after(() => __resetEligibilityCache());
  const blind = await deferralSetup(t, sellsWell);
  await soldOutThenBack(blind, 8_000_000);
  __resetEligibilityCache();
  blind.market.behaviour = "throw";
  // (The sold-out run made no comparison: none is kept as "nothing to hold".)
  assert.deepEqual((await blind.autopilot.runOnce()).channels, []);
  assert.match(blind.autopilot.getState().decisions.channels?.text ?? "", /^deferred: 7,9\d0,000 sat held for Magma — what your offer can list, on the safe side: /);

  __resetEligibilityCache();
  const byHand = await deferralSetup(t, sellsWell);
  const offer = await soldOutThenBack(byHand, 8_000_000);
  (byHand.autopilot as unknown as { state: { offerControl: Record<string, unknown> } }).state.offerControl = { [offer.id]: { disabledByHandAt: new Date().toISOString() } };
  const run = await byHand.autopilot.runOnce();
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.doesNotMatch(byHand.autopilot.getState().decisions.channels?.text ?? "", /held for Magma/);
  assert.equal(offer.status, "DISABLED");
});

test("D10: … and while Amboss doesn't answer the offers' upkeep, one it paused for lack of coins still holds them — for a day at most", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  await soldOutThenBack(s, 8_000_000);
  (s.autopilot as unknown as { runSell: () => Promise<never> }).runSell = async () => {
    throw new Error("Amboss did not answer");
  };
  assert.deepEqual((await s.autopilot.runOnce()).channels, []);
  assert.match(s.autopilot.getState().decisions.channels?.text ?? "", /^deferred: 7,9\d0,000 sat held for Magma — what your offer can list once Amboss answers \(spendable, within your deploy cap\): /);
  const sync = (s.autopilot as unknown as { state: { offerSync: { at: string } } }).state.offerSync;
  sync.at = new Date(Date.now() - 25 * 3_600_000).toISOString();
  assert.equal((await s.autopilot.runOnce()).channels[0]?.ok, true);
  assert.doesNotMatch(s.autopilot.getState().decisions.channels?.text ?? "", /held for Magma/);
});

test("D10: an offer the upkeep leaves off the market holds nothing back — its smallest channel over the max channel size, or its lease one the engine doesn't price", async (t) => {
  quiet(t);
  // 20M on chain, no channel over 2M sold, and the offer sells none under 3M:
  // held for good, for an offer that is never listed (review, 2026-12-26).
  const big = await deferralSetup(t, sellsWell);
  const [offer] = [...big.magma.offers.values()];
  offer.minSats = 3_000_000;
  big.autopilot.setConfig({ sellAutoSize: false, sellAutoReprice: false, sellMaxChannelSats: 2_000_000 });
  assert.equal((await big.autopilot.runOnce()).channels[0]?.ok, true);
  assert.equal(offer.status, "DISABLED");
  assert.doesNotMatch(big.autopilot.getState().decisions.channels?.text ?? "", /held for Magma/);

  const odd = await deferralSetup(t, sellsWell);
  const [lease] = [...odd.magma.offers.values()];
  lease.minBlockLength = 5_000;
  odd.autopilot.setConfig({ sellAutoSize: false, sellAutoReprice: true });
  await soldOutThenBack(odd, 8_000_000);
  assert.equal((await odd.autopilot.runOnce()).channels[0]?.ok, true);
  assert.equal(lease.status, "DISABLED");
  assert.doesNotMatch(odd.autopilot.getState().decisions.channels?.text ?? "", /held for Magma/);
});

test("D10: selling switched on again — the run that lists the offer holds its coins, and a routing open that takes some has the listing checked again", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  const [offer] = [...s.magma.offers.values()];
  s.autopilot.setConfig({ channelEnabled: false });
  offer.status = "DISABLED";
  s.autopilot.offerStatusSetByHand(offer.id, "DISABLED");
  await s.autopilot.runOnce();
  s.autopilot.setConfig({ sellEnabled: false });
  await s.autopilot.runOnce();
  s.autopilot.setConfig({ sellEnabled: true, channelEnabled: true });
  assert.deepEqual((await s.autopilot.runOnce()).channels, []);
  assert.equal(offer.status, "ENABLED");
  assert.match(s.autopilot.getState().decisions.channels?.text ?? "", /^deferred: 19,\d{3},000 sat held for Magma/);

  // Offers like it don't sell: nothing is held, the open goes out — and what
  // the offer lists is checked against the coins that are left.
  const slow = await deferralSetup(t, () => 0);
  let asked = 0;
  t.mock.method(slow.autopilot, "recheckOfferCapital", () => void asked++);
  assert.equal((await slow.autopilot.runOnce()).channels[0]?.ok, true);
  assert.equal(asked, 1);
});

test("a sold-out offer is judged by the minimum it would be listed with: raised at 30 sat/vB, it comes down at 2 and the offer sells the 2.8M that came back", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  const [offer] = [...s.magma.offers.values()];
  s.autopilot.setConfig({ sellAutoSize: true, sellAutoReprice: true, channelEnabled: false });
  lndEstimatesFee(s.node, 30);
  (s.autopilot as unknown as { saleFloor: unknown }).saleFloor = null;
  await s.autopilot.runOnce();
  assert.ok(offer.minSats > 2_800_000, String(offer.minSats));
  await soldOutThenBack(s, 2_800_000);
  lndEstimatesFee(s.node, 2);
  (s.autopilot as unknown as { saleFloor: unknown }).saleFloor = null;
  (s.autopilot as unknown as { offerFloorRaisedAt: Map<string, number> }).offerFloorRaisedAt.clear(); // (raised hours ago)
  await s.autopilot.runOnce();
  assert.equal(offer.status, "ENABLED", s.autopilot.getState().decisions.magma?.text);
  assert.ok(offer.minSats < 1_000_000, String(offer.minSats));
  assert.ok(offer.maxSats <= 2_800_000 && offer.totalSats <= 2_800_000, `${offer.maxSats} of ${offer.totalSats}`);
});

test("D10: with auto-relist off nothing is listed again — only what the offer still has for sale is held, and nothing once it is sold out", async (t) => {
  quiet(t);
  // 5M for sale, 20M on chain. Before: all 20M held, for an offer that takes 5M.
  const some = await deferralSetup(t, sellsWell);
  some.autopilot.setConfig({ sellAutoRelist: false });
  assert.equal((await some.autopilot.runOnce()).channels[0]?.ok, true);
  assert.match(
    some.autopilot.getState().decisions.channels?.text ?? "",
    /^opened 1,000,000 sat to .* · 5,000,000 sat held for Magma — what your offer still has for sale \(nothing more is listed by itself\): .*; 13,9\d\d,\d{3} sat left for routing opens$/,
  );
  // Sold out: before, every coin was held for good — it sells nothing more.
  const none = await deferralSetup(t, sellsWell);
  none.autopilot.setConfig({ sellAutoRelist: false });
  const [offer] = [...none.magma.offers.values()];
  offer.lockedSats = offer.totalSats;
  none.autopilot.setConfig({ channelEnabled: false });
  await none.autopilot.runOnce(); // the upkeep sees it sold out
  none.autopilot.setConfig({ channelEnabled: true });
  assert.equal((await none.autopilot.runOnce()).channels[0]?.ok, true);
  assert.doesNotMatch(none.autopilot.getState().decisions.channels?.text ?? "", /held for Magma/);
});

test("D10: the same coins are sold at most once per lease — little to sell doesn't make the lease income a sat can expect any higher", async (t) => {
  quiet(t);
  // 2M of room: ~42 fills a year of 2M each would need the same coins 42
  // times; a 30-day lease lets them go 12 times.
  const s = await deferralSetup(t, sellsWell);
  s.autopilot.setConfig({ sellMaxDeploySats: 2_000_000 });
  await s.autopilot.runOnce();
  const text = s.autopilot.getState().decisions.channels?.text ?? "";
  const m = /~(\d+) ppm\/yr: offers like yours fill ~[\d.]+ times a year, these coins at most ~12\.2 times: a lease keeps them 30 days\)/.exec(text);
  assert.ok(m, text);
  // 4,110 ppm a lease, less the service fee and the on-chain costs, 12 times.
  assert.ok(Number(m[1]) > 30_000 && Number(m[1]) <= Math.round(4_110 * (365 / 30)), text);
});

test("D10: a node without a month of routing history always opens its first channels — selling realistic and listed, but no channel older than 4,320 blocks", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  // Its only routing channel is a week old.
  s.node.channels[0].id = `${s.node.blockHeight - 1_000}x1x0`;
  const run = await s.autopilot.runOnce();
  // Without the rule: no routing yield to compare with counts as 0 — every
  // open of a new node with realistic selling would wait "for Magma".
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.equal(s.node.callsTo("default.openChannel").length, 1);
});

test("D10: no deferral while Amboss rejects the key (or there is none) — Magma can't take the capital: the open goes ahead", async (t) => {
  quiet(t);
  for (const keyGone of [false, true]) {
    const s = await deferralSetup(t, sellsWell);
    s.magma.keyValid = false;
    if (keyGone) s.amboss.clear();
    else s.amboss.markInvalid();
    const run = await s.autopilot.runOnce();
    assert.equal(run.channels[0]?.ok, true, `${keyGone ? "no key" : "key rejected"}: ${JSON.stringify(run.channels)}`);
    assert.equal(s.node.callsTo("default.openChannel").length, 1);
  }
});

/** 30 days of forwards out of `channelId`, `feeSats` earned in all (ten forwards). */
function forwardsEarning(node: FakeLnd, channelId: string, feeSats: number): void {
  const nowMs = Date.now();
  const events = Array.from({ length: 10 }, (_, i) => {
    const at = nowMs - (i + 1) * 2 * 86_400_000;
    const fee = feeSats / 10;
    return {
      amt_in: String(1_000_000 + fee),
      amt_in_msat: String((1_000_000 + fee) * 1000),
      amt_out: "1000000",
      amt_out_msat: "1000000000",
      chan_id_in: chanNumber("850000x9x0"),
      chan_id_out: chanNumber(channelId),
      fee: String(fee),
      fee_msat: String(fee * 1000),
      timestamp: String(Math.floor(at / 1000)),
      timestamp_ns: String(BigInt(at) * 1_000_000n),
    };
  });
  // One page: LND answers the next offset with nothing.
  node.override("default.forwardingHistory", (a, cb) =>
    Number(a.index_offset) > 0
      ? cb(null, { forwarding_events: [], last_offset_index: String(a.index_offset) })
      : cb(null, { forwarding_events: events, last_offset_index: String(events.length) }),
  );
}

test("D10: routing that out-earns the lease keeps the open going — selling realistic and listed, but the month-old channel earns more than Magma would", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  // Offers like this node's fill ~42 times a year: ~22,800 ppm a year on the
  // listable capital (the deferral test above). A month-old 2M channel that
  // earned 2,000 sat in 30 days (~12,200 ppm/yr) earns less: the open waits.
  forwardsEarning(s.node, "850000x1x0", 2_000);
  const slow = await s.autopilot.runOnce();
  assert.deepEqual(slow.channels, []);
  assert.match(s.autopilot.getState().decisions.channels?.text ?? "", /^deferred: .* than a routing channel \(~12167 ppm\/yr: what a sat of month-old channels here earned, capacity-weighted\)/);
  assert.equal(s.node.callsTo("default.openChannel").length, 0);
  // One that earned 20,000 sat (~121,700 ppm/yr) beats the lease: routing
  // gets the capital. (Without the comparison — the core of D10 — it would
  // wait "for Magma" too.)
  forwardsEarning(s.node, "850000x1x0", 20_000);
  const run = await s.autopilot.runOnce();
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.equal(s.node.callsTo("default.openChannel").length, 1);
});

// Review 2026-10-25: the comparison asked what the MEDIAN month-old channel
// earned — 0 on a node where most channels route nothing, so any lease
// income deferred every open, however much the others earned.
test("D10: routing is what a sat of month-old channels earned, capacity-weighted — two idle channels beside one that earns don't make it 0", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  for (const n of [2, 3]) {
    s.node.channels.push({ id: `850000x${n}x0`, partnerPublicKey: "02" + (0x70 + n).toString(16).repeat(32), capacity: 2_000_000, localBalance: 1_000_000, transactionId: (0x70 + n).toString(16).repeat(32), transactionVout: 0 });
  }
  // 20,000 sat in 30 days on 6M of month-old channels: ~40,556 ppm/yr; the
  // median channel earned nothing.
  forwardsEarning(s.node, "850000x3x0", 20_000);
  const run = await s.autopilot.runOnce();
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.equal(s.node.callsTo("default.openChannel").length, 1);
  assert.doesNotMatch(s.autopilot.getState().decisions.channels?.text ?? "", /held for Magma/);
});

/** This node's own offer in Amboss's public book: listed `months`, `fills` sold. */
function ownOffer(s: Awaited<ReturnType<typeof deferralSetup>>, months: number, fills: number): void {
  s.market.addOffer({ sellerPubkey: s.node.publicKey, totalSats: 5_000_000, sellerScore: 0, filledOrders: fills, monthsListed: months });
  __resetEligibilityCache(); // the book as Amboss shows it now
}

test("D10: once this node's own offer has 60 days of record, the lease income expected is capped by what it sold itself — an offer unsold for a year no longer holds capital back from a routing channel that earns", async (t) => {
  quiet(t);
  t.after(() => __resetEligibilityCache());
  // Sold 10 in a year (~7.4 a year, other sellers' like it ~42): still more
  // than a routing channel that earned nothing — held, and the note says why.
  const sold = await deferralSetup(t, sellsWell);
  ownOffer(sold, 12, 10);
  await sold.autopilot.runOnce();
  assert.match(sold.autopilot.getState().decisions.channels?.text ?? "", /^deferred: [\d,]+ sat held for Magma — .*\(~\d+ ppm\/yr: offers like yours fill ~7\.4 times a year; yours sold 10 in 12 months listed\) than a routing channel/);
  // Unsold for a year, against a channel that earned 2,000 sat (~12,167
  // ppm/yr): before, the market's ~42 fills a year held the capital back.
  const unsold = await deferralSetup(t, sellsWell);
  ownOffer(unsold, 12, 0);
  forwardsEarning(unsold.node, "850000x1x0", 2_000);
  const run = await unsold.autopilot.runOnce();
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.doesNotMatch(unsold.autopilot.getState().decisions.channels?.text ?? "", /held for Magma/);
  // Under 60 days listed: no record of its own yet — the market's fills.
  const fresh = await deferralSetup(t, sellsWell);
  ownOffer(fresh, 1, 0);
  forwardsEarning(fresh.node, "850000x1x0", 2_000);
  assert.deepEqual((await fresh.autopilot.runOnce()).channels, []);
  assert.match(fresh.autopilot.getState().decisions.channels?.text ?? "", /^deferred: .*offers like yours fill ~[\d.]+ times a year\) than a routing channel \(~12167 ppm\/yr/);
});

test("magmaFillsPerYear: other sellers' fills until this node's own offer has 60 days of record — then its own, never above the market's: up with every sale, down the longer it sits unsold", () => {
  assert.deepEqual(magmaFillsPerYear(24, null), { perYear: 24, ownPerYear: null });
  assert.deepEqual(magmaFillsPerYear(24, { fills: 0, listedDays: MAGMA_OWN_RECORD_DAYS - 1 }), { perYear: 24, ownPerYear: null });
  assert.deepEqual(magmaFillsPerYear(24, { fills: 0, listedDays: 365 }), { perYear: 1 / 1.5, ownPerYear: 1 / 1.5 });
  // Selling more than the market: the market's.
  assert.equal(magmaFillsPerYear(2, { fills: 30, listedDays: 365 }).perYear, 2);
  let prev = 0;
  for (let fills = 0; fills <= 60; fills++) {
    const f = magmaFillsPerYear(24, { fills, listedDays: 365 }).perYear;
    assert.ok(f >= prev && f <= 24, `${fills} fills: ${f}`);
    prev = f;
  }
  prev = Infinity;
  for (let days = MAGMA_OWN_RECORD_DAYS; days <= 1_500; days += 15) {
    const f = magmaFillsPerYear(24, { fills: 3, listedDays: days }).perYear;
    assert.ok(f <= prev, `${days} days: ${f}`);
    prev = f;
  }
});

test("D10: when Amboss's public book can't be read — right after a restart, its copy is in memory only — the last comparison stands for a day, and the note says so; past a day what the listed offer can list is held, on the safe side", async (t) => {
  quiet(t);
  t.after(() => __resetEligibilityCache());
  const s = await deferralSetup(t, sellsWell);
  await s.autopilot.runOnce();
  assert.equal(s.autopilot.getState().status.channels.state, "deferred");
  const kept = JSON.parse(readFileSync(join(s.dir, "autopilot.json"), "utf8")).magmaHold;
  assert.ok(kept.heldSat > 19_000_000, JSON.stringify(kept));
  assert.match(kept.text, /^[\d,]+ sat held for Magma — /);
  // A restart, with Amboss unreachable. Before: the deferral vanished on
  // every such run and the whole wallet went into a routing channel.
  __resetEligibilityCache();
  s.market.behaviour = "throw";
  const again = s.restart();
  (again as unknown as AutopilotSeams).channelSuggestions = async () => ({ suggestions: [suggestion] });
  (again as unknown as AutopilotSeams).openFeeRate = async () => 2;
  assert.deepEqual((await again.runOnce()).channels, []);
  assert.equal(s.node.callsTo("default.openChannel").length, 0);
  assert.match(
    again.getState().decisions.channels?.text ?? "",
    /^deferred: [\d,]+ sat held for Magma — .* \(the comparison of \d{4}-\d\d-\d\d \d\d:\d\d UTC: the selling check has no answer \(Amboss's public offer book could not be read.*\)\) — /,
  );
  // A day later, still no answer: no comparison to go by, but an offer is
  // listed — what it can list is held, on the safe side (N1, final review
  // 2026-10-25: nothing was held, and a routing open took its coins).
  (again as unknown as { state: { magmaHold: { at: string } } }).state.magmaHold.at = new Date(Date.now() - 25 * 3_600_000).toISOString();
  const run = await again.runOnce();
  assert.deepEqual(run.channels, []);
  assert.match(
    again.getState().decisions.channels?.text ?? "",
    /^deferred: [\d,]+ sat held for Magma — what your offer can list, on the safe side: the selling check has no answer \(.*\), and its last comparison \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\) is over a day old — /,
  );
});

test("D10/N1: no comparison on record (or a damaged one) and Amboss's public book unreadable — the first run after the upgrade: what the listed offer can list is held, on the safe side — the note says there is no earlier comparison", async (t) => {
  quiet(t);
  t.after(() => __resetEligibilityCache());
  const s = await deferralSetup(t, sellsWell);
  __resetEligibilityCache();
  s.market.behaviour = "throw";
  (s.autopilot as unknown as { state: { magmaHold: unknown } }).state.magmaHold = { at: "yesterday", heldSat: -5 };
  const run = await s.autopilot.runOnce();
  assert.deepEqual(run.channels, []);
  assert.match(
    s.autopilot.getState().decisions.channels?.text ?? "",
    /^deferred: [\d,]+ sat held for Magma — what your offer can list, on the safe side: the selling check has no answer \(.*\), and there is no earlier comparison — /,
  );
});

test("D10: a sale that nets nothing at today's on-chain fees leaves nothing for Magma — and is not weighed against 30 days of forwards", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  // Comparable leases cleared at 0.05% a year: a fill pays less than its open and close.
  __setHistoryForTests(
    Array.from({ length: 30 }, (_, i) => ({ at: Date.now() - i * 86_400_000, sizeSat: 3_000_000, blocks: 4320, apr: 0.0005, leasePpm: 41, status: "FINISHED" })),
  );
  // (The open's own payback check reads 30 days of forwards too: answered
  // here without a read, so the count below is the Magma comparison's alone.)
  s.autopilot.openEconomics = async () => ({
    ppmYear: null,
    capitalSat: 20_000_000,
    evidence: { channels: 0, capacitySat: 0, offline: 0, forwards: 0, earnedSat: 0, forwardsRead: true },
  });
  const forwardsBefore = s.node.callsTo("default.forwardingHistory").length;
  const run = await s.autopilot.runOnce();
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.equal(s.node.callsTo("default.forwardingHistory").length, forwardsBefore, "no routing comparison for a sale that loses money");
});

test("auto-listing needs selling to be realistic: no offer is created for a node whose comparable offers don't sell — one with the standard lease and the fee promise where they do", async (t) => {
  quiet(t);
  for (const realistic of [false, true]) {
    const s = sellerSetup(t, { chainBalance: 20_000_000, config: { sellAutoReprice: true } });
    lndEstimatesFee(s.node);
    fillMarket(s.market, () => (realistic ? 30 : 0));
    marketHistory(t, soldLeases(170, { ratePpm: 3000, baseSat: 568 }, { everyHours: 3 }));
    await s.autopilot.runOnce();
    const creates = s.magma.calls.filter((c) => c.op === "CreateOffer");
    if (!realistic) {
      assert.equal(creates.length, 0, "no automatic listing on no evidence");
      assert.match(s.autopilot.getState().decisions.magma?.text ?? "", /no offer listed automatically: selling is not realistic for this node yet/);
    } else {
      assert.equal(creates.length, 1);
      const input = creates[0].variables.input as Record<string, unknown>;
      assert.equal(input.min_block_length, 4320);
      assert.equal(input.fee_rate_cap, 2200);
      assert.equal(input.base_fee_cap, 1);
      // What it sells before the next run is on record at the price it was created with.
      const log = (s.autopilot as unknown as { state: { offerPriceLog?: Record<string, { feeRatePpm: number }[]> } }).state.offerPriceLog ?? {};
      assert.deepEqual(Object.values(log).map((l) => l.map((x) => x.feeRatePpm)), [[Number(input.fee_rate)]]);
    }
  }
});

test("a8: the Market page and the autopilot run the engine with the same capital inputs — at 1.2M on chain with a 50k reserve both see 1.15M deployable, and the autopilot lists where the page recommends", async (t) => {
  quiet(t);
  const s = sellerSetup(t, { chainBalance: 1_200_000, config: { sellAutoReprice: true, sellReserveSats: 50_000 } });
  lndEstimatesFee(s.node);
  // Offers like a ~1.15M listing (Amboss fee 1000) that do sell.
  for (let i = 0; i < 6; i++) s.market.addOffer({ totalSats: 1_500_000 + i * 500_000, sellerScore: i * 3, filledOrders: 24, monthsListed: 6 });
  const page = await s.autopilot.magmaReport();
  assert.equal(page.sell.deployableCapitalSat, 1_150_000, "the operator's 50k reserve, not the engine's 250k default");
  assert.equal(page.sell.state, "good_to_sell");
  await s.autopilot.runOnce();
  // Before: the autopilot's own call passed only the pricing level — it saw
  // 950k deployable, "insufficient capital", and listed nothing.
  assert.equal(s.magma.calls.filter((c) => c.op === "CreateOffer").length, 1);
});

test("N3: the last comparison, reused while Amboss's book can't be read, holds no more than the offer can list now — the deploy cap lowered since: what it allows; the note says so (final review 2026-10-25)", async (t) => {
  quiet(t);
  t.after(() => __resetEligibilityCache());
  const s = await deferralSetup(t, sellsWell);
  await s.autopilot.runOnce();
  const kept = JSON.parse(readFileSync(join(s.dir, "autopilot.json"), "utf8")).magmaHold;
  assert.ok(kept.heldSat > 19_000_000, JSON.stringify(kept));
  __resetEligibilityCache();
  s.market.behaviour = "throw";
  const again = s.restart();
  (again as unknown as AutopilotSeams).channelSuggestions = async () => ({ suggestions: [suggestion] });
  (again as unknown as AutopilotSeams).openFeeRate = async () => 2;
  again.setConfig({ sellMaxDeploySats: 1_000_000 });
  const run = await again.runOnce();
  assert.equal(run.channels[0]?.ok, true, JSON.stringify(run.channels));
  assert.match(
    again.getState().decisions.channels?.text ?? "",
    /^opened 1,000,000 sat to .* · 1,000,000 sat held for Magma — what your offer can list now, of the [\d,]+ sat the comparison of \d{4}-\d\d-\d\d \d\d:\d\d UTC held \(the selling check has no answer \(.*\)\); [\d,]+ sat left for routing opens$/,
  );
});

test("closeResale: what freed coins would bring is told only where this node sells and offers like its own do — also with every coin leased, and never past the deploy cap", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  const r = await s.autopilot.closeResale();
  assert.ok(r);
  assert.equal(r.leaseDays, 30);
  assert.equal(r.maxChannelSat, 10_000_000);
  // 3M at 4,110 ppm is 12,330 sat, less the service fee and the sale's open and close.
  const net = r.netSat(3_000_000);
  assert.ok(net > 10_000 && net < 12_330, String(net));
  // Every coin leased: the freed ones are what there would be to sell.
  s.node.chainBalance = 60_000;
  assert.ok(await s.autopilot.closeResale());
  s.autopilot.setConfig({ sellMaxDeploySats: 0 });
  assert.equal(await s.autopilot.closeResale(), null, "the cap reached");
  s.autopilot.setConfig({ sellMaxDeploySats: 50_000_000, sellEnabled: false });
  assert.equal(await s.autopilot.closeResale(), null, "selling off");
  s.autopilot.setConfig({ sellEnabled: true });
  assert.ok(await s.autopilot.closeResale());
  const [offer] = [...s.magma.offers.values()];
  offer.status = "DISABLED";
  s.autopilot.offerStatusSetByHand(offer.id, "DISABLED");
  s.autopilot.setConfig({ channelEnabled: false });
  await s.autopilot.runOnce();
  assert.equal(await s.autopilot.closeResale(), null, "its only offer taken off by the operator");

  const slow = await deferralSetup(t, () => 0);
  assert.equal(await slow.autopilot.closeResale(), null, "offers like this node's don't sell");
});

test("closeResale: the room is what the deploy cap leaves beside the wallet's own coins to sell — and unknown, not empty, until Amboss has listed what is sold", async (t) => {
  quiet(t);
  const s = await deferralSetup(t, sellsWell);
  // 20M on chain fill a 10M cap already: a close would sell nothing more.
  s.autopilot.setConfig({ sellMaxDeploySats: 10_000_000, sellMaxChannelSats: 5_000_000 });
  assert.equal(await s.autopilot.closeResale(), null);
  s.node.chainBalance = 4_000_000;
  const { listableSat } = await s.autopilot.sellCapital();
  const r = await s.autopilot.closeResale();
  assert.equal(r?.roomSat, 10_000_000 - listableSat);
  assert.equal(r?.maxChannelSat, 5_000_000);
  // 10M leased out, and a restart: the ledger starts at 0 sold.
  for (let i = 0; i < 4; i++) s.magma.addSale({ buyerPubkey: "02" + "ab".repeat(32), sizeSats: 2_500_000, status: "VALID_CHANNEL_OPENING", channelId: `86000${i}x1x0`, timeout: null });
  const again = s.restart();
  assert.equal(again.capital.deployedSat(), 0);
  assert.equal(await again.closeResale(), null);
  assert.equal(again.capital.deployedSat(), 10_000_000);
});
