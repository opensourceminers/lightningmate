/**
 * Every offer is priced for the lease it carries after the autopilot's next
 * write (magmaRecommend.ts pricingLease): the standard lease (4,320 blocks,
 * 30 days) for a new offer; an offer keeps a longer lease buyers use, chosen
 * on purpose (60, 90, 180 days), and is priced as such — with auto-size on
 * too: the minimum lease is the operator's (review 2026-11-10, OFFER-5).
 *
 * And at what leases of that length sell for (2026-12-26): buyers pay about
 * the same for a lease whatever its length — medians of 90 days: 3,153 ppm
 * for 30 days, 2,007 for 90. Priced at the 30-day rate a year, as before, a
 * 90-day offer asked three times what 90-day leases sell for.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sellerSetup } from "./helpers/autopilot.js";
import { quiet } from "./helpers/lifecycle.js";
import { __setHistoryForTests, keptLeaseBlocks, priceFitsLease } from "../src/services/magmaHistory.js";
import type { AfterHook } from "./helpers/tmp.js";

const leases = (n: number, blocks: number, leasePpm: number) =>
  Array.from({ length: n }, (_, i) => ({ at: Date.now() - i * 86_400_000, sizeSat: 1_500_000, blocks, apr: 0, leasePpm, status: "FINISHED" }));
/** What 30-day and 90-day leases sold for (their sellers' part), and what "balanced" asks: 2 % less. */
const SOLD = { thirty: 4110, ninety: 6000 };
const ASKS = { thirty: 4028, ninety: 5880 };

/** A selling node; 30-day leases sold for 4,110 ppm, 90-day ones for 6,000; a listed book around 3,000–5,000 ppm. */
function pricedMarket(t: AfterHook, config: Record<string, unknown>) {
  const s = sellerSetup(t, { chainBalance: 8_000_000, config: { sellAutoReprice: true, sellPricingMode: "balanced", ...config } });
  for (let i = 0; i < 8; i++) {
    s.market.addOffer({ totalSats: 2_000_000, minSats: 1_000_000, maxSats: 2_000_000, feeRatePpm: 3000 + i * 300, baseFeeSats: 568, sellerScore: 50 });
  }
  __setHistoryForTests([...leases(30, 4320, SOLD.thirty), ...leases(30, 12_960, SOLD.ninety)]);
  t.after(() => __setHistoryForTests([]));
  return s;
}

const WINDOW = { minSats: 1_000_000, maxSats: 2_000_000, totalSats: 2_000_000 };
/** Effective ppm of an offer at the engine's representative size (√(min·max)). */
const effective = (o: { feeRatePpm: number; baseFeeSats: number }) => o.feeRatePpm + (o.baseFeeSats / Math.sqrt(1_000_000 * 2_000_000)) * 1e6;

test("a 90-day offer (auto-size off) is priced for 90 days: at what 90-day leases sell for, with the 90-day floor and %/yr — and the page says what the longer lease costs a day", async (t) => {
  quiet(t);
  const { autopilot, magma } = pricedMarket(t, { sellAutoSize: false });
  const ninety = magma.addOffer({ ...WINDOW, feeRatePpm: ASKS.ninety, baseFeeSats: 0, minBlockLength: 12_960 });
  const thirty = magma.addOffer({ ...WINDOW, feeRatePpm: ASKS.thirty, baseFeeSats: 0, minBlockLength: 4320 });
  const rec = await autopilot.magmaReport();
  const r90 = rec.sell.recommendations.find((r) => r.offerId === ninety.id)!;
  const r30 = rec.sell.recommendations.find((r) => r.offerId === thirty.id)!;
  assert.equal(r90.recommended.minBlockLength, 12_960, "priced for the lease it keeps");
  assert.equal(r30.recommended.minBlockLength, 4320);
  assert.equal(r90.economics.leaseYears, 0.25);
  assert.deepEqual([r90.clearing?.medianPpm, r30.clearing?.medianPpm], [SOLD.ninety, SOLD.thirty], "before: three times the 30-day price");
  assert.deepEqual([r90.recommended.feeRatePpm, r30.recommended.feeRatePpm], [ASKS.ninety, ASKS.thirty]);
  // The capital is tied up three times as long: a higher floor.
  assert.ok(r90.economics.profitFloorEffectivePpm > 1.5 * r30.economics.profitFloorEffectivePpm, `${r90.economics.profitFloorEffectivePpm} vs ${r30.economics.profitFloorEffectivePpm}`);
  for (const p of Object.values(r90.pricing)) {
    assert.ok(p.effectiveFeePpm >= r90.economics.profitFloorEffectivePpm, `a price button below the 90-day floor: ${JSON.stringify(p)}`);
  }
  assert.deepEqual([r90.state, r30.state], ["well_priced", "well_priced"], r90.reasons.join(" | "));
  assert.ok(r90.recommended.leaseApy < 0.6 * r30.recommended.leaseApy, `the same coins earn far less a year in it: ${r90.recommended.leaseApy} vs ${r30.recommended.leaseApy}`);
  // E4: the minimum lease is the operator's choice — said with its price.
  assert.ok(
    r90.warnings.includes("a 90-day lease sells for about 6000 ppm, a 30-day one for 4110 — for each day your coins are bound, the longer one brings 51% less"),
    r90.warnings.join(" | "),
  );
  assert.ok(!r30.warnings.some((w) => w.includes("for each day your coins are bound")));
  await autopilot.runOnce();
  assert.deepEqual([ninety.feeRatePpm, ninety.minBlockLength], [ASKS.ninety, 12_960], "well priced for its 90 days: left as it is");
});

test("a 90-day offer priced too low is repriced to its 90-day price — never to the 30-day one", async (t) => {
  quiet(t);
  const { autopilot, magma } = pricedMarket(t, { sellAutoSize: false });
  const cheap = magma.addOffer({ ...WINDOW, feeRatePpm: 2_000, baseFeeSats: 852, minBlockLength: 12_960 });
  const r = (await autopilot.magmaReport()).sell.recommendations.find((x) => x.offerId === cheap.id)!;
  await autopilot.runOnce();
  assert.equal(cheap.minBlockLength, 12_960, "auto-size is off: the lease is the operator's");
  assert.ok(effective(cheap) >= r.economics.profitFloorEffectivePpm, `${effective(cheap)} ppm, floor ${r.economics.profitFloorEffectivePpm}`);
  assert.equal(effective(cheap), ASKS.ninety);
});

test("with auto-size on the minimum lease stays the operator's: a 90-day offer the autopilot manages keeps its 90 days and its 90-day price — only a lease no order uses (5,000 blocks) gets the standard one and, in the same write, the price for it", async (t) => {
  quiet(t);
  // Before (OFFER-5): auto-size gave every offer it managed "the standard
  // lease" — a 90-day offer was rewritten to 30 days at the 30-day price.
  for (const [lease, after, perLease] of [[12_960, 12_960, ASKS.ninety], [5_000, 4320, ASKS.thirty]] as const) {
    const { autopilot, magma } = pricedMarket(t, { sellAutoSize: true });
    const managed = magma.addOffer({ ...WINDOW, feeRatePpm: 11_500, baseFeeSats: 852, minBlockLength: lease });
    const theirs = magma.addOffer({ ...WINDOW, feeRatePpm: 11_500, baseFeeSats: 852, minBlockLength: 12_960 });
    autopilot.pauseOfferAutomation(theirs.id, "you edited this offer");
    const rec = await autopilot.magmaReport();
    const byId = (id: string) => rec.sell.recommendations.find((r) => r.offerId === id)!;
    assert.equal(byId(managed.id).recommended.minBlockLength, after, `${lease} blocks: priced for the lease it has after the next write`);
    if (after !== lease) {
      assert.match(byId(managed.id).reasons.join(" "), /priced for a 4320-block \(30-day\) lease — the one auto-size gives this offer with its next write \(it promises 5000 blocks now\)/);
    } else {
      assert.doesNotMatch(byId(managed.id).reasons.join(" "), /priced for a \d+-block/);
    }
    assert.equal(byId(theirs.id).recommended.minBlockLength, 12_960, "the operator's terms: its lease stays, priced as such");
    await autopilot.runOnce();
    assert.equal(managed.minBlockLength, after);
    assert.deepEqual([managed.feeRatePpm, managed.baseFeeSats], [perLease, 0], `the ${after}-block price with the ${after}-block lease, in one write`);
    assert.deepEqual([theirs.feeRatePpm, theirs.minBlockLength], [11_500, 12_960], "not the autopilot's to change");
  }
});

test("a lease the offer keeps that is longer than the price it was given: not repriced, and the sync status and diagnostics say why — a shorter one gets the longer standard lease's price", async (t) => {
  quiet(t);
  const { autopilot, magma } = pricedMarket(t, { sellAutoSize: false });
  // An odd lease longer than the standard (no order uses 5,000 blocks): the
  // engine prices it for the standard 4,320 — a price that would undercharge
  // the 5,000 blocks it promises.
  const odd = magma.addOffer({ ...WINDOW, feeRatePpm: 66, baseFeeSats: 852, minBlockLength: 5_000 });
  // The old 4,032-block default, priced far below the floor: the standard
  // lease's price clears its shorter lease's floor too.
  const old = magma.addOffer({ ...WINDOW, feeRatePpm: 66, baseFeeSats: 852, minBlockLength: 4032 });
  await autopilot.runOnce();
  assert.deepEqual([odd.feeRatePpm, odd.minBlockLength], [66, 5_000], "never the 30-day price on a longer lease");
  const entry = autopilot.offerSyncStatus().offers.find((e) => e.offerId === odd.id);
  assert.match(
    entry?.differences.join(" | ") ?? "",
    /not repriced: the market price is for a 4,320-block lease, and this offer promises 5,000 blocks — that price would undercharge for its own, longer lease/,
  );
  assert.match(autopilot.getState().decisions.magma?.text ?? "", /not repriced/);
  assert.equal(old.minBlockLength, 4032, "auto-size is off: the lease stays");
  assert.equal(effective(old), ASKS.thirty, "repriced to the 4,320-block price");
  const write = autopilot.offerSyncStatus().offers.find((e) => e.offerId === old.id)?.lastWrite;
  assert.match(write?.reason ?? "", /priced for the standard 4,320-block lease; with auto-size off the offer keeps its 4,032 blocks/);
});

test("listed asks are held against an offer of the same lease — as they stand, not scaled by its length: with five of its own length those count, else all", async (t) => {
  quiet(t);
  const s = sellerSetup(t, { chainBalance: 8_000_000, config: { sellAutoReprice: true, sellAutoSize: false, sellPricingMode: "balanced" } });
  const ask = (feeRatePpm: number, minBlockLength: number) =>
    s.market.addOffer({ totalSats: 2_000_000, minSats: 1_000_000, maxSats: 2_000_000, feeRatePpm, baseFeeSats: 0, sellerScore: 50, minBlockLength });
  for (let i = 0; i < 8; i++) ask(3000 + i * 100, 4320);
  const ninety = s.magma.addOffer({ ...WINDOW, feeRatePpm: 5_000, baseFeeSats: 0, minBlockLength: 12_960 });
  const seen = async () => (await s.autopilot.magmaReport()).sell.recommendations.find((x) => x.offerId === ninety.id)!;
  // Before: 9,000 to 11,100 — the 30-day asks times three.
  let r = await seen();
  assert.deepEqual([r.market.segmentCount, r.market.median], [8, 3400]);
  for (let i = 0; i < 5; i++) ask(4000 + i * 100, 12_960);
  s.autopilot.forgetPageReport();
  r = await seen();
  assert.deepEqual([r.market.segmentCount, r.market.median], [5, 4200], "the 90-day asks alone");
});

test("a price goes only onto a lease it fits: the same one, or a slightly longer standard one for an odd lease — never a shorter one, nor a much longer one", () => {
  assert.equal(priceFitsLease(12_960, 12_960), true);
  assert.equal(priceFitsLease(4320, 4032), true, "the old 4,032-block offer at the 4,320-block price: 7% dearer, above its floor");
  assert.equal(priceFitsLease(4320, 5_000), false, "it would undercharge the longer lease");
  assert.equal(priceFitsLease(4320, 12_960), false, "the 30-day price on a 90-day lease");
  assert.equal(priceFitsLease(8640, 4320), false, "twice what a 30-day lease is worth");
  // The lease an offer keeps when priced as it stands: one buyers use, at least the standard.
  assert.deepEqual([12_960, 25_920, 4032, 5_000, 2_016].map((b) => keptLeaseBlocks(b, 4320)), [12_960, 25_920, 4320, 4320, 4320]);
  assert.equal(keptLeaseBlocks(4320, 8640), 8640);
});

test("when buyers mostly take 60-day leases, the standard lease stays 30 days and the 60 days are shown as information: a 30-day offer is priced for its 30 days, and auto-size leaves its lease alone", async (t) => {
  quiet(t);
  // Before (OFFER-5): the standard lease followed the sales — 8,640 blocks
  // here. With auto-size off the 30-day offer was "not repriced: the market
  // price is for a 8,640-block lease"; with auto-size on its lease was
  // rewritten to 60 days, shutting out every order for 30.
  for (const sellAutoSize of [false, true]) {
    const s = sellerSetup(t, { chainBalance: 8_000_000, config: { sellAutoReprice: true, sellAutoSize, sellPricingMode: "balanced" } });
    for (let i = 0; i < 8; i++) s.market.addOffer({ totalSats: 2_000_000, minSats: 1_000_000, maxSats: 2_000_000, feeRatePpm: 3000 + i * 300, baseFeeSats: 568, sellerScore: 50 });
    __setHistoryForTests([...leases(35, 8640, 4500), ...leases(14, 4320, SOLD.thirty)]);
    t.after(() => __setHistoryForTests([]));
    const thirty = s.magma.addOffer({ ...WINDOW, feeRatePpm: 66, baseFeeSats: 852, minBlockLength: 4320 });
    const rec = await s.autopilot.magmaReport();
    assert.deepEqual([rec.sell.standardLeaseBlocks, rec.sell.popularLeaseBlocks], [4320, 8640], "the operator's standard; the market's most frequent lease beside it");
    assert.equal(rec.sell.recommendations.find((r) => r.offerId === thirty.id)?.recommended.minBlockLength, 4320, "a price button keeps the 30 days");
    await s.autopilot.runOnce();
    assert.equal(thirty.minBlockLength, 4320, `auto-size ${sellAutoSize}: before, 8,640 with it on`);
    assert.deepEqual([thirty.feeRatePpm, thirty.baseFeeSats], [ASKS.thirty, 0], `auto-size ${sellAutoSize}: at what 30-day leases sold for`);
  }
});
