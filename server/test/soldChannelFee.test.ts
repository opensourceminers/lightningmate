/**
 * What a channel this node sold (Magma, LSP mode) charges for routing.
 *
 * The coins in it are the buyer's inbound until its lease ends, and the next
 * sale's after. Before, the fee engine took it for an idle channel: from a new
 * channel's 80 ppm it was walked down to Min ppm — live on 2026-12-26, 10M and
 * 4.5M sat stood at 25 ppm where others charge 500 into the same buyer — and
 * an LSP sale opened at LND's default 1 sat + 1 ppm. What goes out that
 * cheaply is missing for the next sale, which pays ten to a hundred times it.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRecommendation, marketInto, raiseChainOf, soldChannelFee, type BuildCtx, type FeeChannel } from "../src/services/feeRecommend.js";
import { openingFee, promisedCaps, type LeaseCap, type SoldLease } from "../src/services/leaseCaps.js";
import { SOLD_AFTER_LEASE_BLOCKS, soldState } from "../src/services/leases.js";
import { startApi } from "./helpers/apiHarness.js";
import { BUYER as MAGMA_BUYER, autopilotWith, sellerSetup } from "./helpers/autopilot.js";
import { DAY, HEIGHT, HOUR, NOW, NO_FLOW, cfgOf, chan, ctx, flow, hoursAgo, openedDaysAgo } from "./helpers/feeCtx.js";
import { chanNumber, feeNode, withMarket, type FeeChannel as NodeChannel } from "./helpers/feeNode.js";
import { FakeLnd } from "./helpers/fakeLnd.js";
import { BUYER as LSP_BUYER, lspNode, lspsWallet, zeusOrder } from "./helpers/lsps.js";
import { parsePaymentRequest } from "./helpers/bolt11.js";
import { makeTempDir } from "./helpers/tmp.js";
import { until } from "./helpers/wait.js";

const why = (r: { reasons: string[] }): string => r.reasons.join(" | ");
const TX = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const PEER = (n: number) => "02" + n.toString(16).padStart(2, "0").repeat(32);
const market = (intoPeerPpm: number, samples = 15) => ({ intoPeerPpm, samples, peerFeeToUsPpm: 100 });
const RUNNING = { source: "magma", running: true } as const;
const OVER = { source: "magma", running: false } as const;
/** A sold channel as they all look: full on our side, three weeks old, nothing
 *  routed — with the forwarding history read (no sale at its fee). */
const sold = (o: Partial<BuildCtx> & { ppm?: number } = {}, ch: Partial<FeeChannel> = {}) =>
  buildRecommendation(chan({ id: openedDaysAgo(20), capacity: 10_000_000, localRatio: 1, ...ch }), ctx({ sold: RUNNING, soldSinceChange: NO_FLOW, ...o }));

function silence(t: TestContext): void {
  for (const m of ["warn", "log", "error"] as const) t.mock.method(console, m, () => undefined);
}

// ── the price ───────────────────────────────────────────────────────────────

test("a sold channel's least fee is what others charge into its buyer, on the operator's grid — at least Protect ppm, inside Min..Max; without a reference, Protect ppm", () => {
  const cfg = cfgOf();
  for (const [into, fee] of [[500, 500], [504, 500], [506, 510], [223, 350], [0, 350], [null, 350], [undefined, 350], [Number.NaN, 350], [1_400, 1_000]] as const) {
    assert.equal(soldChannelFee(cfg, into), fee, `others at ${into}`);
  }
  assert.equal(soldChannelFee(cfgOf({ maxPpm: 200 }), 900), 200, "Protect ppm above Max is Max");
  assert.equal(soldChannelFee(cfgOf({ minPpm: 400, protectPpm: 350 }), null), 400);
  assert.equal(soldChannelFee(cfgOf({ stepPpm: 25 }), 510), 500);
});

test("the live case: 10M sold sat at 25 ppm go to the 500 ppm others charge into the buyer in one move, though nothing sold at the fee before — unsold, the same channel stays at Min ppm", () => {
  const r = sold({ ppm: 25, market: market(500) });
  assert.deepEqual([r.targetPpm, r.aimPpm, r.wouldApply, r.state], [500, 500, true, "sold"], why(r));
  assert.equal(
    r.reasons[0],
    "sold: at least 500 ppm while its lease runs — what others charge into its buyer: its coins are sold again after the lease, and what goes out cheaply is missing then",
  );
  assert.equal(r.metrics.soldFloorPpm, 500);
  const idle = sold({ ppm: 25, market: market(500), sold: null });
  assert.equal(idle.targetPpm, 25, why(idle));
  assert.equal(idle.metrics.soldFloorPpm, null);
});

test("the line says where the price comes from: Protect ppm where others charge less or cannot be compared with, Max ppm where they charge more", () => {
  assert.match(sold({ ppm: 25 }).reasons[0], /^sold: at least 350 ppm while its lease runs — your Protect ppm \(too few public channels into its buyer to compare with\): /);
  assert.match(sold({ ppm: 25, market: market(223) }).reasons[0], /^sold: at least 350 ppm while its lease runs — your Protect ppm \(others charge ~223 ppm into its buyer\): /);
  assert.match(sold({ ppm: 25, market: market(1_400) }).reasons[0], /^sold: at least 1000 ppm while its lease runs — your Max ppm \(others charge ~1400 ppm into its buyer\): /);
});

test("standing at its price a sold channel stays there: full and idle for weeks, no rule offers it cheaper — no 'no flow', no idle test, no 'close candidate' — where the same channel unsold is lowered and called one", () => {
  const busy = { enoughChannels: true, earnerCutoff: 100, bench: { activeChannelCount: 20, topGrossFlow14d: 1, medianGrossFlow14d: 0.3, topRevenue30d: 300, medianRevenue30d: 20, topRevenuePpm30d: 300, medianRevenuePpm30d: 80 } };
  // (At 500 where others charge 500, and at Protect ppm where they charge 40.)
  for (const [ppm, m] of [[500, 500], [350, 40]] as const) {
    const old = { id: openedDaysAgo(29) };
    const r = sold({ ppm, market: market(m), flowAnchor: 60, ...busy }, old);
    assert.deepEqual([r.targetPpm, r.wouldApply, r.state, r.noFlowLowering], [ppm, false, "sold", false], why(r));
    assert.match(r.reasons[0], /^sold: at least \d+ ppm while its lease runs/, "the first line — the one the Fees tab shows — says why");
    assert.ok(!r.reasons.some((x) => /^(no flow|idle test|benchmark|market|close candidate)/.test(x)), why(r));
    const unsold = sold({ ppm, market: market(m), flowAnchor: 60, ...busy, sold: null }, { id: openedDaysAgo(40) });
    assert.ok(unsold.targetPpm < ppm, why(unsold));
    assert.equal(unsold.state, "close_candidate");
  }
});

test("the market into the buyer moves: a little — the fee stays; well up — it follows in one move; down — it comes down step by step and stops at the new price", () => {
  const near = sold({ ppm: 500, market: market(510) });
  assert.deepEqual([near.wouldApply, near.blockedByGuards], [false, ["change below threshold"]], why(near));
  const up = sold({ ppm: 500, market: market(800) });
  assert.deepEqual([up.targetPpm, up.wouldApply], [800, true], why(up));
  let fee = 500;
  for (let i = 0; i < 20; i++) {
    const r = sold({ ppm: fee, market: market(300) });
    if (!r.wouldApply) break;
    assert.ok(fee - r.targetPpm <= 30, `${fee}→${r.targetPpm}`);
    fee = r.targetPpm;
  }
  // (Within the anti-churn threshold of it: a fifth of the fee.)
  assert.ok(fee >= 350 && fee - 350 < fee * 0.2, `ends at Protect ppm: ${fee}`);
  assert.equal(sold({ ppm: 360, market: market(300) }).wouldApply, false);
});

test("a fee above the least that sells is kept, however full the channel is — an ordinary channel that full sells its surplus cheaper — and is tried higher like any fee that sells every day", () => {
  const id = openedDaysAgo(20);
  const sells = {
    ppm: 600,
    market: market(500),
    f14: flow(700_000, 0, 14, 420),
    f30: flow(700_000, 0, 14, 420),
    soldSinceChange: flow(700_000, 0, 14, 420),
    recent: {
      d1: flow(100_000, 0, 2, 60),
      d3: flow(300_000, 0, 6, 180),
      d7: flow(500_000, 0, 10, 300),
      d14: flow(700_000, 0, 14, 420),
    } as BuildCtx["recent"],
    cooldown: { lastApplied: { [id]: hoursAgo(240) }, cooldownHours: 6 },
  };
  const r = sold(sells);
  assert.deepEqual([r.targetPpm, r.wouldApply], [660, true], why(r));
  assert.match(r.reasons[0], /^price test: it sells at 600 ppm \(14 sales since it was set 10 d ago, 10 in the last 7 days\) and what it keeps is sold again — trying 660 ppm: /);
  const ordinary = sold({ ...sells, sold: null });
  assert.ok(ordinary.targetPpm < 600, why(ordinary));
});

test("a raise nobody bought at goes back no further than the least a sold channel charges", () => {
  const id = openedDaysAgo(20);
  const r = sold({
    ppm: 600,
    market: market(500),
    f14: flow(50_000, 0, 1, 4),
    f30: flow(50_000, 0, 1, 4),
    lastChange: { at: hoursAgo(100), fromPpm: 80, toPpm: 600, via: "autopilot", why: "demand: test" },
    raiseChain: { basePpm: 80, soldPpm: null, raises: 1 } as unknown as BuildCtx["raiseChain"],
    cooldown: { lastApplied: { [id]: hoursAgo(100) }, cooldownHours: 6, sellableSince: { [id]: hoursAgo(300) } },
  });
  assert.equal(r.targetPpm, 500, why(r));
  assert.ok(!r.reasons.some((x) => /back to 80 ppm/.test(x)), why(r));
});

test("a drained sold channel still in demand stands at Protect ppm at once, not by the 40-ppm ramp an ordinary one takes", () => {
  const drained = { localRatio: 0.01, capacity: 725_656, id: openedDaysAgo(6) };
  const flows = { f14: flow(1_412_276, 695_491, 30, 141), f30: flow(1_412_276, 695_491, 30, 141), soldSinceChange: flow(100_000, 0, 2, 20) };
  const r = sold({ ppm: 200, market: market(223, 35), ...flows }, drained);
  assert.deepEqual([r.targetPpm, r.wouldApply, r.state], [350, true, "protecting_liquidity"], why(r));
  assert.match(r.reasons[0], /^sold: at least 350 ppm/);
  assert.ok(!r.reasons.some((x) => /ramping toward 350/.test(x)), why(r));
  const ordinary = sold({ ppm: 200, market: market(223, 35), ...flows, sold: null }, drained);
  assert.ok(ordinary.targetPpm > 200 && ordinary.targetPpm < 350, why(ordinary));
});

test("its price waits only for the operator's cadence, not the 72 h of an ordinary raise", () => {
  const id = openedDaysAgo(20);
  const at = (hours: number) => sold({ ppm: 80, market: market(500), cooldown: { lastApplied: { [id]: hoursAgo(hours) }, cooldownHours: 6 } });
  assert.equal(at(5).wouldApply, false, why(at(5)));
  assert.equal(at(6).wouldApply, true, why(at(6)));
});

test("the operator's own word and the lease's promise stand above it: a pinned fee is the pin, an excluded channel is left alone, a promise of 50 ppm is kept — and not written again every run", () => {
  const pinned = sold({ ppm: 25, market: market(500), override: { mode: "fixed", fixedPpm: 100 } });
  assert.deepEqual([pinned.targetPpm, pinned.wouldApply], [100, true], why(pinned));
  const excluded = sold({ ppm: 25, market: market(500), override: { mode: "exclude" } });
  assert.deepEqual([excluded.targetPpm, excluded.wouldApply], [25, false], why(excluded));
  const leaseCap: LeaseCap & { untilHeight: number } = { fundingOutpoint: `${TX(9)}:0`, source: "magma", orderId: "abcdefgh-1", feeRateCapPpm: 50, baseFeeCapMsat: 1_000, leaseBlocks: 4_320, untilHeight: HEIGHT + 100 };
  const promised = sold({ ppm: 25, market: market(500), leaseCap });
  assert.deepEqual([promised.targetPpm, promised.wouldApply], [50, true], why(promised));
  assert.match(promised.reasons[0], /^lease promise: Magma order abcdefgh… promised at most 50 ppm/);
  const steady = sold({ ppm: 50, market: market(500), leaseCap });
  assert.deepEqual([steady.targetPpm, steady.wouldApply], [50, false], why(steady));
});

test("where Protect ppm is set below a new channel's fee, the new channel's fee leads in its first two weeks, as for any other", () => {
  const cfg = cfgOf({ protectPpm: 50, newChannelMinPpm: 80 });
  const r = sold({ cfg, ppm: 25 }, { id: openedDaysAgo(2) });
  assert.equal(r.targetPpm, 80, why(r));
  assert.equal(sold({ cfg, ppm: 25 }).targetPpm, 50);
});

// ── how long it is sold ─────────────────────────────────────────────────────

const lease = (o: Partial<SoldLease> = {}): SoldLease => ({ fundingOutpoint: `${TX(1)}:0`, source: "magma", orderId: "o1", leaseBlocks: 4_320, ...o });
const ch1 = { id: "850000x7x1", transactionId: TX(1), transactionVout: 0 };

test("a channel is sold while its lease runs and for a week after it (the close may wait for the buyer or for lower fees), then an ordinary one again", () => {
  const end = 850_000 + 4_320 + 144; // (Magma counts a day more: MAGMA_LEASE_MARGIN_BLOCKS)
  const at = (height: number, l = lease()) => soldState([l], ch1, height);
  assert.deepEqual(at(850_001), RUNNING);
  assert.deepEqual(at(end - 1), RUNNING);
  assert.deepEqual(at(end), OVER);
  assert.deepEqual(at(end + SOLD_AFTER_LEASE_BLOCKS - 1), OVER);
  assert.equal(at(end + SOLD_AFTER_LEASE_BLOCKS), null);
  // An LSP sale's lease is this node's own count: no extra day.
  assert.deepEqual(at(850_000 + 4_320, lease({ source: "lsps1" })), { source: "lsps1", running: false });
  // Amboss still lists it running: it runs, whatever the count here says.
  assert.deepEqual(at(end + 5_000, lease({ ambossRunning: true })), RUNNING);
  // This node's height unknown, or the channel not confirmed yet: it runs.
  assert.deepEqual(at(0), RUNNING);
  assert.deepEqual(soldState([lease()], { ...ch1, id: "" }, end), RUNNING);
});

test("the sale is found by its funding outpoint, txid and output both — or, for a sale only Amboss knows of, by the channel Amboss names, either way it writes one", () => {
  const h = 851_000;
  assert.equal(soldState([lease({ fundingOutpoint: `${TX(1)}:1` })], ch1, h), null, "another output of the same funding");
  assert.equal(soldState([lease({ fundingOutpoint: `${TX(2)}:0` })], ch1, h), null);
  assert.equal(soldState([], ch1, h), null);
  for (const channelId of [ch1.id, chanNumber(ch1.id)]) {
    assert.deepEqual(soldState([lease({ fundingOutpoint: "", channelId, ambossRunning: true })], ch1, h), RUNNING, channelId);
  }
  // Sold twice: the lease that runs counts, in whatever order they are listed.
  const first = lease({ leaseBlocks: 144, orderId: "old" });
  for (const list of [[first, lease()], [lease(), first]]) assert.deepEqual(soldState(list, ch1, h), RUNNING);
});

test("in the week after its lease the price holds and the line says so — before, the channel's coins went out at the last price that ever won flow while its close waited", () => {
  const after = { id: openedDaysAgo(32) };
  const r = sold({ ppm: 500, market: market(500), flowAnchor: 25, sold: OVER }, after);
  assert.deepEqual([r.targetPpm, r.wouldApply, r.state], [500, false, "sold"], why(r));
  assert.match(r.reasons[0], /^sold: at least 500 ppm for a week after its lease — /);
  const ordinary = sold({ ppm: 500, market: market(500), flowAnchor: 25, sold: null }, after);
  assert.equal(ordinary.targetPpm, 25, why(ordinary));
});

/** The fees a channel goes through, looked at every hour from `fromH` to `toH`
 *  hours after NOW, each applied move its last change (as the fee log keeps
 *  it) — with whatever `at` says of that hour. */
function walk(start: number, fromH: number, toH: number, at: (h: number) => Partial<BuildCtx>): { h: number; from: number; to: number }[] {
  const id = openedDaysAgo(39);
  let fee = start;
  let last: BuildCtx["lastChange"];
  const moves: { h: number; from: number; to: number }[] = [];
  for (let h = fromH; h <= toH; h++) {
    const nowMs = NOW + h * HOUR;
    const r = sold(
      {
        nowMs,
        ppm: fee,
        ...at(h),
        ...(last ? { lastChange: last } : {}),
        cooldown: { lastApplied: last ? { [id]: last.at } : {}, cooldownHours: 6, sellableSince: { [id]: new Date(NOW - 900 * HOUR).toISOString() } },
      },
      { id },
    );
    if (!r.wouldApply || r.targetPpm === fee) continue;
    moves.push({ h, from: fee, to: r.targetPpm });
    last = { at: new Date(nowMs).toISOString(), fromPpm: fee, toPpm: r.targetPpm, via: "autopilot", why: r.reasons[0] };
    fee = r.targetPpm;
  }
  return moves;
}

test("the price a sold channel was taken to is no try at a higher one: when it stops being sold the fee comes down step by step — before, the step-back undid it in one move, 500 → 25", () => {
  const moves = walk(25, -20 * 24, 12 * 24, (h) => ({ market: market(500), sold: h < -168 ? RUNNING : h < 0 ? OVER : null }));
  assert.deepEqual(moves[0], { h: -20 * 24, from: 25, to: 500 });
  const after = moves.slice(1);
  assert.ok(after.length >= 5 && after.every((m) => m.h >= 0), JSON.stringify(moves));
  for (const m of after) assert.ok(m.from - m.to > 0 && m.from - m.to <= 50, JSON.stringify(moves));
  // While it is sold: the market into the buyer falls, or can't be read any more.
  for (const later of [market(300), undefined]) {
    const down = walk(25, -20 * 24, -10 * 24, (h) => ({ market: h < -15 * 24 ? market(1_000) : later, sold: RUNNING }));
    assert.deepEqual([down[0].from, down[0].to], [25, 1_000]);
    for (const m of down.slice(1)) assert.ok(m.from - m.to > 0 && m.from - m.to <= 100 && m.to >= 350, JSON.stringify(down));
  }
});

test("… and a raise made on top of it goes back to it, not behind it", () => {
  const at = (h: number) => new Date(NOW - h * HOUR).toISOString();
  const lift = { at: at(200), fromPpm: 25, toPpm: 500, via: "autopilot" as const, why: "sold: at least 500 ppm while its lease runs — …" };
  const probe = { at: at(60), fromPpm: 500, toPpm: 550, via: "autopilot" as const, why: "price test: it sells at 500 ppm …" };
  assert.deepEqual(raiseChainOf([], "850000x1x0", [lift, probe], 550, NOW - 60 * DAY, NOW), { basePpm: 500, soldPpm: null, steps: 1, startedAt: probe.at });
  assert.equal(raiseChainOf([], "850000x1x0", [lift], 500, NOW - 60 * DAY, NOW), null);
});

test("a sold channel whose promise to the buyer isn't read yet is held at its fee — neither taken over a promise nobody knows nor lowered — and with Protect ppm under Min ppm the line names Min", () => {
  const unread = { ...RUNNING, promiseUnread: true } as const;
  const r = sold({ ppm: 25, market: market(500), sold: unread });
  assert.deepEqual([r.targetPpm, r.wouldApply], [25, false], why(r));
  const higher = sold({ ppm: 120, market: market(500), sold: unread });
  assert.deepEqual([higher.targetPpm, higher.wouldApply], [120, false], why(higher));
  assert.ok(higher.reasons.some((x) => x.startsWith("sold: held at 120 ppm — the fee its order promised the buyer isn't read from Amboss yet; once it is, it goes to at least 500 ppm")), why(higher));
  assert.equal(sold({ ppm: 500, market: market(500), sold: unread }).targetPpm, 500);
  assert.match(sold({ ppm: 100, cfg: cfgOf({ minPpm: 400, protectPpm: 350 }) }).reasons.join(" | "), /sold: at least 400 ppm while its lease runs — your Min ppm \(/);
});

// ── the whole engine, on a node ─────────────────────────────────────────────

const now = () => new Date().toISOString();
/** A sale in the Magma journal with a channel, as the order desk saves it. */
const journalSale = (orderId: string, tx: string, o: Record<string, unknown> = {}) => ({
  orderId, phase: "settled", via: "autopilot", createdAt: now(), updatedAt: now(), buyerPubkey: PEER(9),
  sizeSats: 5_000_000, isPrivate: false, feeMsat: "12345000", leaseBlocks: 4_320, feeRateCapPpm: 2_200, baseFeeCapSats: 1,
  invoice: null, acceptAttempts: 1, openAttempts: 1, reportAttempts: 1, fundingOutpoint: `${tx}:0`, settledAt: now(), events: [], ...o,
});
const nodeChannel = (id: string, n: number, o: Partial<NodeChannel> = {}): NodeChannel => ({
  id, partnerPublicKey: PEER(n), capacity: 5_000_000, localBalance: 5_000_000, transactionId: TX(n), transactionVout: 0, feeRatePpm: 25, baseFeeMsat: 0, ...o,
});

test("end to end: the fee autopilot takes a channel sold on Magma to what others charge into its buyer — its order journal says it is sold — and leaves the unsold one beside it alone", async (t) => {
  silence(t);
  const channels = [nodeChannel("857000x1x0", 1), nodeChannel("857000x2x0", 2)];
  const node = feeNode({ blockHeight: HEIGHT, channels });
  withMarket(node, channels, { "857000x1x0": { intoPpm: 500 }, "857000x2x0": { intoPpm: 500 } });
  const { autopilot } = autopilotWith(t, { enabled: true }, {}, { "magma-orders.json": [journalSale("magma-1", TX(1))] }, node);
  await autopilot.runOnce();
  assert.deepEqual(node.policyWrites, [{ outpoint: `${TX(1)}:0`, feeRatePpm: 500, baseFeeMsat: 0 }]);
  const change = autopilot.getState().history[0]?.changes?.find((c) => c.id === "857000x1x0");
  assert.deepEqual([change?.fromPpm, change?.toPpm], [25, 500]);
  // The next run finds it where it belongs: nothing is written again.
  await autopilot.runOnce();
  assert.equal(node.policyWrites.length, 1);
});

test("end to end: the Fees tab's report knows a channel sold in LSP mode — at its price, and no close candidate after 69 idle days, like the unsold one beside it", async (t) => {
  silence(t);
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "lsps1-orders.json"),
    JSON.stringify([
      {
        orderId: "lsps-1", peer: PEER(1), createdAt: now(), lspBalanceSat: 5_000_000, clientBalanceSat: 0,
        requiredChannelConfirmations: 1, fundingConfirmsWithinBlocks: 6, channelExpiryBlocks: 13_140, token: "",
        announceChannel: true, orderState: "COMPLETED", paymentState: "PAID", feeTotalSat: 20_000, orderTotalSat: 20_000,
        invoice: "", invoiceId: "ab".repeat(32), invoiceSecret: "cd".repeat(32), invoiceExpiresAt: now(),
        channel: { fundedAt: now(), fundingOutpoint: `${TX(1)}:0`, expiresAt: new Date(Date.now() + 60 * DAY).toISOString() },
        serviceFeePaidSat: 0, feeRateCapPpm: 2_200, baseFeeCapSats: 1,
      },
    ]),
  );
  // 69 days old, both, and nothing ever routed.
  const channels = [nodeChannel("850000x1x0", 1), nodeChannel("850000x2x0", 2)];
  const node = feeNode({ blockHeight: HEIGHT, channels });
  withMarket(node, channels, { "850000x1x0": { intoPpm: 480 }, "850000x2x0": { intoPpm: 480 } });
  const api = await startApi(t, { node, dir });
  const report = await api.request("GET", "/fees/recommendations");
  assert.equal(report.status, 200);
  const rows = new Map<string, { targetPpm: number; state: string; metrics: { soldFloorPpm: number | null } }>(
    report.body.recommendations.map((r: { channelId: string }) => [r.channelId, r]),
  );
  assert.deepEqual([rows.get("850000x1x0")?.targetPpm, rows.get("850000x1x0")?.state, rows.get("850000x1x0")?.metrics.soldFloorPpm], [480, "sold", 480]);
  assert.equal(rows.get("850000x2x0")?.state, "close_candidate");
});

// ── what it opens with ──────────────────────────────────────────────────────

/** Three public channels of other nodes into `buyer`, all at `ppm`. */
function othersInto(node: FakeLnd, buyer: string, ppm: number): void {
  const policy = (rate: number) => ({
    disabled: false, fee_base_msat: "0", fee_rate_milli_msat: String(rate), last_update: Math.floor(Date.now() / 1000) - 86_400,
    max_htlc_msat: "990000000", min_htlc: "1000", time_lock_delta: 40,
  });
  const edges = [1, 2, 3].map((n) => ({
    capacity: "2000000", chan_point: `${TX(0x50 + n)}:0`, channel_id: chanNumber(`840000x${n}x0`),
    node1_pub: "03" + n.toString(16).padStart(2, "0").repeat(32), node2_pub: buyer, node1_policy: policy(ppm), node2_policy: policy(1),
  }));
  node.override("default.describeGraph", (_a, cb) => cb(null, { edges, nodes: [] }));
}

test("an order's caps on the opening fee: never above what was promised — and a cap of 0 is no promise (Amboss reads 0 where the offer set none; such a sale opened at 0 ppm before)", () => {
  const start = { feeRatePpm: 500, baseFeeMsat: 2_000 };
  assert.deepEqual(openingFee(start, { feeRateCapPpm: 2_200, baseFeeCapSats: 1 }), { routingFeePpm: 500, routingBaseFeeMsat: 1_000 });
  assert.deepEqual(openingFee(start, { feeRateCapPpm: 50, baseFeeCapSats: 0 }), { routingFeePpm: 50, routingBaseFeeMsat: 0 });
  for (const none of [0, null, undefined]) {
    assert.deepEqual(openingFee(start, { feeRateCapPpm: none, baseFeeCapSats: 0 }), { routingFeePpm: 500, routingBaseFeeMsat: 2_000 }, String(none));
  }
});

test("a channel sold on Magma opens at what others charge into its buyer — with fee automation off it stays there — and at Protect ppm when the graph can't be read", async (t) => {
  silence(t);
  for (const [others, ppm] of [[470, 470], [120, 350], [null, 350]] as const) {
    const s = sellerSetup(t);
    if (others !== null) othersInto(s.node, MAGMA_BUYER, others);
    const sale = s.magma.addSale({ buyerPubkey: MAGMA_BUYER, sizeSats: 1_000_000, feeSeller: "5000", promises: { minBlockLength: 4_320, feeRateCap: "2200", baseFeeCap: "1" }, timeout: new Date(Date.now() + HOUR).toISOString() });
    await s.autopilot.pollSellOrders();
    s.magma.buyerPays(sale.id, s.node);
    await s.autopilot.pollSellOrders();
    const [open] = s.node.callsTo("default.openChannel");
    assert.ok(open, `others at ${others}: opened`);
    assert.deepEqual([open.use_fee_rate, Number(open.fee_rate), open.use_base_fee], [true, ppm, true], `others at ${others}`);
  }
});

test("a channel sold in LSP mode opens with the same fee, within its order's promise (before: LND's default, 1 sat + 1 ppm)", async (t) => {
  silence(t);
  const asked: string[] = [];
  const lsp = lspNode(t, {
    soldRoutingFee: async (buyer) => {
      asked.push(buyer);
      return { feeRatePpm: 2_500, baseFeeMsat: 0 };
    },
  });
  lsp.svc.start();
  const order = (await lspsWallet(lsp.node, lsp.buyer).call("lsps1.create_order", zeusOrder())).result;
  lsp.node.payHoldInvoice(parsePaymentRequest(order.payment.bolt11.invoice).id);
  await until(() => lsp.svc.orderViews().some((o) => o.orderId === order.order_id && o.orderState === "COMPLETED"), "the channel is open");
  const [open] = lsp.node.callsTo("default.openChannel");
  assert.deepEqual(asked, [LSP_BUYER]);
  // (helpers/lsps.ts: the offers' caps the orders promise are 2,200 ppm + 1 sat.)
  assert.deepEqual([open.use_fee_rate, Number(open.fee_rate), open.use_base_fee, Number(open.base_fee)], [true, 2_200, true, 0]);
});

test("a promise without a base-fee cap leaves the base fee alone (read as a cap of 0 before), and a rate cap under 1 ppm is none", () => {
  assert.deepEqual(promisedCaps({ feeRateCapPpm: 2_200, baseFeeCapSats: null }), { feeRateCapPpm: 2_200, baseFeeCapMsat: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(promisedCaps({ feeRateCapPpm: 2_200, baseFeeCapSats: 0 }), { feeRateCapPpm: 2_200, baseFeeCapMsat: 0 });
  assert.equal(promisedCaps({ feeRateCapPpm: 0.4, baseFeeCapSats: 1 }), null);
});

test("the app's own wiring: LSP mode asks the autopilot what a channel to its buyer charges, and the refill plan and the close list know the sold channels", async (t) => {
  silence(t);
  const node = new FakeLnd({});
  othersInto(node, LSP_BUYER, 470);
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "magma-orders.json"), JSON.stringify([journalSale("magma-1", TX(1))]));
  const api = await startApi(t, { node, dir });
  const start = await (api.lsps1 as unknown as { startingRoutingFee: (o: object) => Promise<object> }).startingRoutingFee({ peer: LSP_BUYER, feeRateCapPpm: 2_200, baseFeeCapSats: 1 });
  assert.deepEqual(start, { routingFeePpm: 470, routingBaseFeeMsat: 0 });
  const [engine, plan] = await (api.autopilot as unknown as { refillPlanInputs: () => Promise<{ soldLeases?: SoldLease[] }[]> }).refillPlanInputs();
  assert.deepEqual([engine.soldLeases?.map((l) => l.orderId), plan.soldLeases?.map((l) => l.orderId)], [["magma-1"], ["magma-1"]]);
});

test("the close list in the week after a lease: as idle as a close candidate it ranks as one, and says its lease is over", async (t) => {
  silence(t);
  // #1: a 30-day lease over for three days; #2 never sold. Both full and idle.
  const height = 860_000;
  const channels = [1, 2].map((n) => nodeChannel(`${height - 4_320 - 144 - 432}x${n}x0`, n, { feeRatePpm: 350 }));
  const node = feeNode({ blockHeight: height, channels });
  withMarket(node, channels, { [channels[0].id]: { intoPpm: 300 }, [channels[1].id]: { intoPpm: 300 } });
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "magma-orders.json"), JSON.stringify([journalSale("magma-1", TX(1))]));
  const api = await startApi(t, { node, dir });
  const res = await api.request("GET", "/suggestions/close");
  const rows = new Map<string, { closeScore: number; feeV2State: string; reasons: string[] }>(res.body.candidates.map((c: { channelId: string }) => [c.channelId, c]));
  const [was, never] = channels.map((c) => rows.get(c.id));
  assert.ok(was && never, JSON.stringify(res.body));
  assert.equal(was.feeV2State, "sold");
  assert.ok(was.reasons.includes("Its lease is over: nothing keeps it open for its buyer any more."), JSON.stringify(was.reasons));
  assert.ok(was.closeScore >= never.closeScore, `${was.closeScore} against ${never.closeScore}`);
});

test("a sale only Amboss knows of: its order is read once — then its promise binds, its lease has a length and its channel counts as sold for the week after it", async (t) => {
  silence(t);
  const s = sellerSetup(t, { config: { sellEnabled: true } });
  const id = "850000x7x1";
  const old = s.magma.addSale({ buyerPubkey: PEER(1), sizeSats: 5_000_000, status: "VALID_CHANNEL_OPENING", channelId: chanNumber(id), transactionId: `${TX(1)}:0`, promises: { minBlockLength: 8_640, feeRateCap: "400", baseFeeCap: "0" }, timeout: null });
  const desk = (s.autopilot as unknown as { magma: { refreshDeployed: (force?: boolean) => Promise<number>; ambossSale: (k: string, id: string) => Promise<unknown>; termsFailedAt: number } }).magma;
  const read = desk.ambossSale.bind(desk);
  let reads = 0;
  let down = true;
  desk.ambossSale = async (k, orderId) => {
    reads++;
    if (down) throw new Error("Amboss did not answer");
    return read(k, orderId);
  };
  const leases = () => s.capital.soldLeases();
  await desk.refreshDeployed(true);
  await until(() => desk.termsFailedAt > 0, "the first read failed");
  assert.deepEqual(leases(), [{ fundingOutpoint: "", source: "magma", orderId: old.id, leaseBlocks: 0, ambossRunning: true, channelId: chanNumber(id), promiseUnread: true }]);
  assert.deepEqual(s.capital.leaseCaps(), []);
  // Asked again a few minutes later, and never once it is known.
  await desk.refreshDeployed(true);
  assert.equal(reads, 1);
  down = false;
  desk.termsFailedAt = 0;
  await desk.refreshDeployed(true);
  await until(() => s.capital.leaseCaps().length === 1, "the order is read");
  await desk.refreshDeployed(true);
  assert.equal(reads, 2);
  assert.deepEqual(leases(), [{ fundingOutpoint: `${TX(1)}:0`, source: "magma", orderId: old.id, leaseBlocks: 8_640, channelId: chanNumber(id), ambossRunning: true }]);
  assert.deepEqual(s.capital.leaseCaps(), [{ fundingOutpoint: `${TX(1)}:0`, channelId: id, source: "magma", orderId: old.id, feeRateCapPpm: 400, baseFeeCapMsat: 0, leaseBlocks: 8_640, ambossRunning: true }]);
  // Over on Amboss, and a restart in between: known from the file, sold for a week more.
  s.magma.setStatus(old.id, "CHANNEL_MONITORING_FINISHED");
  await desk.refreshDeployed(true);
  const again = s.restart();
  const end = 850_000 + 8_640 + 144;
  assert.deepEqual(soldState(again.capital.soldLeases(), ch1, end + 100), OVER);
  assert.equal(soldState(again.capital.soldLeases(), ch1, end + SOLD_AFTER_LEASE_BLOCKS), null);
});

test("a listing of running leases from months ago keeps nothing sold any more: each lease goes by its own length", async (t) => {
  silence(t);
  const file = (days: number) => ({ "magma-amboss-leases.json": { at: new Date(Date.now() - days * DAY).toISOString(), leases: [{ orderId: "legacy", channelId: chanNumber("830000x1x0") }] } });
  assert.equal(autopilotWith(t, {}, {}, file(1)).autopilot.capital.soldLeases().length, 1);
  assert.deepEqual(autopilotWith(t, {}, {}, file(200)).autopilot.capital.soldLeases(), []);
});

test("the reference for a buyer this node has no channel with yet: others' median into it — none with fewer than three public channels, or while the graph takes too long", async (t) => {
  const node = new FakeLnd({});
  othersInto(node, PEER(5), 640);
  assert.equal(await marketInto(node.lnd, PEER(5)), 640);
  assert.equal(await marketInto(node.lnd, PEER(6)), null);
  const slow = new FakeLnd({});
  slow.override("default.describeGraph", () => undefined); // never answers
  // The time limit's timer doesn't keep a process alive: without this Node 22 ends the test before it fires.
  const keepAlive = setInterval(() => undefined, 1_000);
  t.after(() => clearInterval(keepAlive));
  const started = Date.now();
  assert.equal(await marketInto(slow.lnd, PEER(5), 20), null);
  assert.ok(Date.now() - started < 2_000);
});
