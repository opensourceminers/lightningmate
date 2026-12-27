/**
 * Every P&L cost from a complete ledger (review a5-analytics:rebalance-cost-
 * truncated, a8-engineering:pnl-accounting-truncated, a5-analytics:magma-buy-
 * costs-missing — package P6).
 *
 * Before:
 *  - rebalancing came from LightningMate's own log: the Analytics tab read
 *    its newest 50 records (failures included) for 30 and 90 days, P&L a log
 *    that dropped every success older than 400 days — while P&L offers "All"
 *    and routing revenue covered the node's whole life; rebalances made with
 *    bos, RTL or ThunderHub were never counted at all;
 *  - lease income kept the newest 500 sales, the service-fee ledger its
 *    newest 500 settled entries (paid ones too), the purchase ledger its
 *    newest 300 records (paid ones too);
 *  - what inbound bought on Magma cost was in no P&L figure.
 *
 * Now rebalancing comes from LND's payments to this node itself (every tool's
 * rebalances), with LightningMate's log — which keeps every fee, older ones
 * summed per day — for what LND doesn't list; no ledger drops a cost; and
 * purchases are a P&L cost.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RebalanceLog, type RebalanceRecord } from "../src/services/rebalanceLog.js";
import { EarningsLog } from "../src/services/earningsLog.js";
import { ServiceFeeLedger, type ServiceFeeEntry } from "../src/services/serviceFee.js";
import { MagmaPurchases, type MagmaPurchase } from "../src/services/magmaPurchases.js";
import { forgetSelfPayments, lightningPaymentFees, rebalanceCosts } from "../src/services/rebalanceCosts.js";
import { JsonStore, storeIncidents } from "../src/store.js";
import { stateAlerts } from "../src/services/alerts.js";
import { FakeLnd } from "./helpers/fakeLnd.js";
import { startApi } from "./helpers/apiHarness.js";
import { installChain, installPayments, paymentRpc } from "./helpers/chain.js";
import { makeTempDir } from "./helpers/tmp.js";
import { feeEnv, quiet } from "./helpers/lifecycle.js";
import { incomeSpans } from "../src/services/pnl.js";

const DAY = 86_400_000;
const hash = (n: number) => n.toString(16).padStart(64, "0");
const T1 = "850000x1x0";
const T2 = "850002x1x0";

function record(daysAgo: number, feeSats: number | null, o: Partial<RebalanceRecord> = {}): RebalanceRecord {
  const at = new Date(Date.now() - daysAgo * DAY).toISOString();
  return {
    at,
    startedAt: at,
    via: "autopilot",
    targetId: T1,
    targetAlias: "t1",
    sourceId: "850001x1x0",
    sourceAlias: "s",
    amountSats: 200_000,
    budgetPpm: 1000,
    feeSats,
    costPpm: feeSats === null ? null : feeSats * 5,
    ok: feeSats !== null,
    ...(feeSats === null ? { error: "no route" } : {}),
    ...o,
  };
}

/** A node for P&L: no forwards, no chain activity; LND's payments as given
 *  (`null`: LND can't list them; `ignoreDates`: an LND before 0.16). */
async function ledgerApi(t: TestContext, opts: { payments?: ReturnType<typeof paymentRpc>[] | null; dir?: string; node?: FakeLnd; ignoreDates?: boolean } = {}) {
  quiet(t);
  const node = opts.node ?? new FakeLnd({ chainBalance: 1_000_000 });
  node.override("default.forwardingHistory", (_a, cb) => cb(null, { forwarding_events: [], last_offset_index: "0" }));
  if (opts.payments === null) node.override("default.listPayments", (_a, cb) => cb({ details: "permission denied: offchain:read" }));
  else installPayments(node, opts.payments ?? [], { ignoreDates: opts.ignoreDates });
  installChain(node);
  const api = await startApi(t, { node, dir: opts.dir });
  return { api, node };
}

const selfPay = (node: FakeLnd, daysAgo: number, feeSats: number, o: { id?: string; tokens?: number; channel?: string } = {}) =>
  paymentRpc({
    id: o.id,
    at: Date.now() - daysAgo * DAY,
    tokens: o.tokens ?? 200_000,
    feeMsat: feeSats * 1000,
    destination: node.publicKey,
    lastChannel: o.channel ?? T1,
  });

test("P&L 'All' keeps every rebalancing fee ever paid: successes past 400 days are summed per day, never dropped — from the log when LND can't be read, from LND when it can", async (t) => {
  const dir = makeTempDir(t);
  // A 0.7.x log as it stands on disk: four refills, two older than 400 days.
  const old = [record(10, 40, { paymentId: hash(1) }), record(300, 30, { paymentId: hash(2) }), record(450, 20, { paymentId: hash(3) }), record(600, 10, { paymentId: hash(4) })];
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify(old));
  // A new refill is logged: the log trims — the two oldest go into the daily sums.
  const log = new RebalanceLog(dir);
  log.append(record(0, 5, { paymentId: hash(5) }));
  assert.deepEqual(log.successes().map((r) => r.feeSats), [5, 40, 30], "kept one by one: the last 400 days");
  assert.equal(log.costsSince(-Infinity).feeSats, 105, "every fee, the summed ones too");
  assert.equal(log.trackedSince()?.slice(0, 10), new Date(Date.now() - 600 * DAY).toISOString().slice(0, 10));

  const { api, node } = await ledgerApi(t, { payments: null, dir });
  const all = (await api.request("GET", "/pnl?days=36500")).body;
  assert.deepEqual([all.rebalanceCostSats, all.rebalanceCount, all.rebalanceSource], [105, 5, "log"]);
  assert.ok(all.notes.some((n: string) => /LND's payment history could not be read .*LightningMate's own log \(it covers .* on\) — rebalances made with other tools are not in it/.test(n)), JSON.stringify(all.notes));
  const year = (await api.request("GET", "/pnl?days=365")).body;
  assert.equal(year.rebalanceCostSats, 75);

  // LND readable: its payments are the ledger.
  installPayments(node, [5, 10, 300, 450, 600].map((d, i) => selfPay(node, d, [5, 40, 30, 20, 10][i], { id: hash([5, 1, 2, 3, 4][i]) })));
  forgetSelfPayments(node.lnd);
  const lndAll = (await api.request("GET", "/pnl?days=36500")).body;
  assert.deepEqual([lndAll.rebalanceCostSats, lndAll.rebalanceCount, lndAll.rebalanceSource, lndAll.rebalanceNotLogged], [105, 5, "lnd", 0]);
});

test("rebalances made with another tool count: LND's payments to this node itself are the ledger — matched to the log by payment hash, nothing counted twice", async (t) => {
  const dir = makeTempDir(t);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  // Two refills by LightningMate (logged), three by bos (not).
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(2, 50, { paymentId: hash(11) }), record(5, 60, { paymentId: hash(12) })]));
  const payments = [
    selfPay(node, 2, 50, { id: hash(11) }),
    selfPay(node, 5, 60, { id: hash(12) }),
    selfPay(node, 1, 70, { channel: T2 }),
    selfPay(node, 3, 80, { channel: T2 }),
    selfPay(node, 8, 90, { channel: T1 }),
    // Not a rebalance: a payment to someone else.
    paymentRpc({ at: Date.now() - DAY, tokens: 5_000, feeMsat: 4_000, destination: "02" + "e5".repeat(32) }),
  ];
  const { api } = await ledgerApi(t, { payments, dir, node });
  const p = (await api.request("GET", "/pnl?days=30")).body;
  // Before: 110 sat — LightningMate's two only.
  // (The log began 5 days ago, with its oldest record: the bos refill from
  // 8 days ago can't be told from one of LightningMate's own the old log may
  // have dropped — counted apart, not "made outside LightningMate".)
  assert.deepEqual([p.rebalanceCostSats, p.rebalanceCount, p.rebalanceNotLogged, p.rebalanceBeforeLog], [350, 5, 2, 1]);
  const costs = (await api.request("GET", "/rebalance/costs?days=30")).body;
  assert.deepEqual(
    costs.perChannel.map((c: { channelId: string; feeSats: number; count: number }) => [c.channelId, c.feeSats, c.count]),
    [
      [T1, 200, 3],
      [T2, 150, 2],
    ],
  );
  assert.equal((await api.request("GET", "/rebalance/costs?days=0")).status, 400);
});

test("a refill LND no longer lists (its payment history pruned) still counts from the log; one logged before the hash was kept is paired with LND's payment by channel, amount and time — once", async (t) => {
  const dir = makeTempDir(t);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const legacy = record(4, 33, { amountSats: 250_000 });
  delete legacy.paymentId;
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(3, 21, { paymentId: hash(21) }), legacy]));
  const payments = [selfPay(node, 4 + 1 / 1440, 33, { tokens: 250_000 })]; // sent a minute before the record's end
  const { api } = await ledgerApi(t, { payments, dir, node });
  const p = (await api.request("GET", "/pnl?days=30")).body;
  assert.deepEqual([p.rebalanceCostSats, p.rebalanceCount, p.rebalanceNotLogged], [54, 2, 0]);
  assert.ok(p.notes.some((n: string) => /1 rebalance LND no longer lists .* counted from LightningMate's log/.test(n)), JSON.stringify(p.notes));
});

test("320 refills and 400 failed attempts interleaved over 300 days: the year's rebalancing is exactly the sum of every successful fee in it", async (t) => {
  const dir = makeTempDir(t);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const log = new RebalanceLog(dir);
  const payments: ReturnType<typeof paymentRpc>[] = [];
  let expected = 0;
  for (let i = 0; i < 720; i++) {
    const daysAgo = 300 - (i * 300) / 720;
    if (i % 9 < 4) {
      const fee = 10 + (i % 17);
      expected += fee;
      log.append(record(daysAgo, fee, { paymentId: hash(1000 + i) }));
      payments.push(selfPay(node, daysAgo, fee, { id: hash(1000 + i) }));
    } else {
      log.append(record(daysAgo, null));
    }
  }
  assert.equal(log.successes().length, 320);
  const { api } = await ledgerApi(t, { payments, dir, node });
  const p = (await api.request("GET", "/pnl?days=365")).body;
  assert.deepEqual([p.rebalanceCostSats, p.rebalanceCount], [expected, 320]);
  node.override("default.listPayments", (_a, cb) => cb({ details: "unavailable" }));
  forgetSelfPayments(node.lnd);
  const fromLog = (await api.request("GET", "/pnl?days=365")).body;
  assert.deepEqual([fromLog.rebalanceCostSats, fromLog.rebalanceCount, fromLog.rebalanceSource], [expected, 320, "log"]);
});

test("the daily sums are saved before the records that went into them leave the log — a stop in between never counts a fee twice", (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(450, 20, { paymentId: hash(31) })]));
  const log = new RebalanceLog(dir);
  log.append(record(1, 7, { paymentId: hash(32) }));
  assert.equal(log.costsSince(-Infinity).feeSats, 27);
  // The process stopped after the sums were saved but before the log was:
  // the summed record is still on file.
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(1, 7, { paymentId: hash(32) }), record(450, 20, { paymentId: hash(31) })]));
  const again = new RebalanceLog(dir);
  assert.equal(again.costsSince(-Infinity).feeSats, 27, "the stale record is not counted beside its sum");
  again.append(record(0, 1, { paymentId: hash(33) }));
  assert.equal(again.costsSince(-Infinity).feeSats, 28);
  const onDisk = JSON.parse(readFileSync(join(dir, "rebalances.json"), "utf8")) as RebalanceRecord[];
  assert.ok(!onDisk.some((r) => r.paymentId === hash(31)), "and it leaves the file at the next save");
});

test("the Rebalance tab's totals say the window they cover (they summed an unlabelled 200 attempts)", async (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(2, 10), record(40, 99), record(3, null)]));
  const { api } = await ledgerApi(t, { dir });
  const res = (await api.request("GET", "/rebalance/log")).body;
  assert.deepEqual(
    [res.summary.windowDays, res.summary.count, res.summary.failed, res.summary.totalFeeSats],
    [30, 1, 1, 10],
  );
});

test("lease income: every sale stays in the books — 600 sales, all of them in 'All' (the log kept the newest 500)", async (t) => {
  const dir = makeTempDir(t);
  const earnings = new EarningsLog(dir);
  for (let i = 0; i < 600; i++) earnings.appendOnce({ at: new Date(Date.now() - (600 - i) * DAY).toISOString(), via: "autopilot", orderId: `o-${i}`, leaseSats: 1_000 });
  assert.equal(new EarningsLog(dir).recent().length, 600);
  const { api } = await ledgerApi(t, { dir });
  const all = (await api.request("GET", "/pnl?days=36500")).body;
  assert.deepEqual([all.magmaRevenueSats, all.magmaSaleCount], [600_000, 600]);
});

test("the service-fee ledger never trims a paid fee — only skipped and given-up entries past its bound", (t) => {
  feeEnv(t);
  const dir = makeTempDir(t);
  const paid = (i: number): ServiceFeeEntry => ({
    key: `magma:p-${i}`,
    source: "magma",
    orderId: `p-${i}`,
    earnedSats: 10_000,
    bps: 100,
    feeSats: 100,
    createdAt: new Date(Date.now() - (700 - i) * DAY).toISOString(),
    state: "paid",
    attempts: 1,
    nextAttemptAt: new Date().toISOString(),
    paidAt: new Date(Date.now() - (700 - i) * DAY).toISOString(),
    paidSats: 100,
    routingFeeSats: 1,
  });
  const skipped = (i: number): ServiceFeeEntry => ({ ...paid(i), key: `magma:s-${i}`, orderId: `s-${i}`, state: "skipped", paidAt: undefined, paidSats: undefined, routingFeeSats: undefined });
  writeFileSync(join(dir, "service-fees.json"), JSON.stringify([...Array.from({ length: 50 }, (_, i) => skipped(i)), ...Array.from({ length: 600 }, (_, i) => paid(i)).reverse()]));
  const ledger = new ServiceFeeLedger(dir, null);
  ledger.enqueue({ source: "magma", orderId: "new", earnedSats: 50_000 }); // saves
  const after = new ServiceFeeLedger(dir, null);
  assert.equal(after.paidSince(-Infinity).length, 600, "every paid fee, however many");
  assert.equal(after.entries().filter((e) => e.state === "skipped").length, 0, "trimmed: what carried no cost (newest kept within the bound)");
  assert.equal(after.entries().length, 601);
});

function purchase(o: Partial<MagmaPurchase> & { orderId: string }): MagmaPurchase {
  return {
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    offerId: "offer-1",
    sellerPubkey: "02" + "f6".repeat(32),
    sizeSats: 3_000_000,
    feeSats: 12_300,
    paymentRequest: "lnbc1",
    paymentHash: "aa".repeat(32),
    payee: "02" + "f6".repeat(32),
    expiresAt: new Date().toISOString(),
    leaseBlocks: 4_320,
    feeRateCapPpm: null,
    baseFeeCapSats: null,
    usdCents: null,
    state: "quoted",
    routingFeeSats: null,
    orderStatus: null,
    channelId: null,
    ...o,
  };
}

test("inbound bought on Magma is a P&L cost — the invoice and its Lightning routing fee, in the window it was paid (it was in no P&L figure)", async (t) => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "magma-purchases.json"),
    JSON.stringify([
      purchase({ orderId: "recent", state: "channel_open", paidAt: new Date(Date.now() - 5 * DAY).toISOString(), routingFeeSats: 7 }),
      purchase({ orderId: "older", state: "channel_open", feeSats: 9_000, paidAt: new Date(Date.now() - 40 * DAY).toISOString(), routingFeeSats: 3 }),
      purchase({ orderId: "refunded", state: "order_failed", paidAt: undefined }),
    ]),
  );
  const { api } = await ledgerApi(t, { dir });
  const d30 = (await api.request("GET", "/pnl?days=30")).body;
  assert.deepEqual([d30.inboundPurchaseCostSats, d30.inboundPurchaseCount, d30.totalCostSats, d30.netProfitSats], [12_307, 1, 12_307, -12_307]);
  const d90 = (await api.request("GET", "/pnl?days=90")).body;
  assert.deepEqual([d90.inboundPurchaseCostSats, d90.inboundPurchaseCount], [21_310, 2]);
  // Analytics spreads each over its 30-day lease: of the recent one, the 5
  // days run so far; of the older one, 30 − 10 = the 20 days of its lease in
  // the last 30.
  const spread = (await api.request("GET", "/analytics/bought-inbound?days=30")).body;
  assert.equal(spread.amortizedSats, Math.round((12_307 * 5) / 30 + (9_003 * 20) / 30));
  assert.equal((await api.request("GET", "/analytics/bought-inbound?days=-1")).status, 400);
});

test("the purchase ledger never drops a paid purchase: 320 quotes after it, it is still in the books (records past the newest 300 went, paid ones too)", (t) => {
  const dir = makeTempDir(t);
  const ledger = new MagmaPurchases(dir);
  ledger.recordQuote(purchase({ orderId: "bought" }));
  ledger.update("bought", { state: "channel_open", paidAt: new Date().toISOString(), routingFeeSats: 4 });
  for (let i = 0; i < 320; i++) ledger.recordQuote(purchase({ orderId: `q-${i}` }));
  const reread = new MagmaPurchases(dir);
  assert.deepEqual(reread.paidCosts().map((c) => [c.orderId, c.feeSats + c.routingFeeSats]), [["bought", 12_304]]);
  assert.equal(reread.list().filter((p) => p.state === "quoted").length, 300, "quotes that cost nothing stay bounded");
});

test("…nor one whose payment is held or may still be moving: paid with its channel not open yet, being paid, or failed by the pay call's word only — each survives 320 later quotes", (t) => {
  const dir = makeTempDir(t);
  const ledger = new MagmaPurchases(dir);
  // A Magma purchase pays a hold invoice: it stays in flight until the
  // seller's channel is confirmed.
  ledger.recordQuote(purchase({ orderId: "held" }));
  ledger.update("held", { state: "paid" });
  ledger.recordQuote(purchase({ orderId: "paying" }));
  ledger.startPayment("paying");
  ledger.recordQuote(purchase({ orderId: "unclear" }));
  ledger.startPayment("unclear");
  ledger.paymentOutcome("unclear", { status: "failed", error: "the pay stream dropped", confirmed: false });
  for (let i = 0; i < 320; i++) ledger.recordQuote(purchase({ orderId: `q-${i}` }));
  const kept = new Map(new MagmaPurchases(dir).list().map((p) => [p.orderId, p.state]));
  assert.deepEqual(
    ["held", "paying", "unclear"].map((id) => kept.get(id)),
    ["paid", "paying", "pay_failed"],
  );
});

// ── Review of P6 ─────────────────────────────────────────────────────────────

test("LND readable but its payment history pruned: the log's daily sums count for the days before it — and a summed day LND still lists counts once", async (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(450, 20, { paymentId: hash(41) }), record(600, 10, { paymentId: hash(42), targetId: T2 })]));
  const log = new RebalanceLog(dir);
  log.append(record(1, 5, { paymentId: hash(43) })); // trims: the two old ones go into the daily sums
  assert.equal(log.costsSince(-Infinity).feeSats, 35);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  // `lncli deletepayments`: LND lists only the recent one.
  const { api } = await ledgerApi(t, { payments: [selfPay(node, 1, 5, { id: hash(43) })], dir, node });
  const all = (await api.request("GET", "/pnl?days=36500")).body;
  // Before: 5 — the sums were added only when LND couldn't be read at all.
  assert.deepEqual([all.rebalanceCostSats, all.rebalanceCount, all.rebalanceSource], [35, 3, "lnd"]);
  assert.ok(all.notes.some((n: string) => /2 rebalances older than LND's payment history counted from LightningMate's daily sums/.test(n)), JSON.stringify(all.notes));
  const costs = (await api.request("GET", "/rebalance/costs?days=36500")).body;
  assert.deepEqual(
    costs.perChannel.map((c: { channelId: string; feeSats: number; count: number }) => [c.channelId, c.feeSats, c.count]),
    [
      [T1, 25, 2],
      [T2, 10, 1],
    ],
  );
  assert.equal(costs.amountSats, 600_000);
  assert.equal((await api.request("GET", "/pnl?days=365")).body.rebalanceCostSats, 5, "a year: the summed days are older");
  // LND lists the old ones after all: they count from LND, once.
  installPayments(node, [selfPay(node, 1, 5, { id: hash(43) }), selfPay(node, 450, 20, { id: hash(41) }), selfPay(node, 600, 10, { id: hash(42), channel: T2 })]);
  forgetSelfPayments(node.lnd);
  const again = (await api.request("GET", "/pnl?days=36500")).body;
  assert.deepEqual([again.rebalanceCostSats, again.rebalanceCount], [35, 3]);
  // Only the oldest pruned: its day from the sums, the other from LND.
  installPayments(node, [selfPay(node, 1, 5, { id: hash(43) }), selfPay(node, 450, 20, { id: hash(41) })]);
  forgetSelfPayments(node.lnd);
  const part = (await api.request("GET", "/pnl?days=36500")).body;
  assert.deepEqual([part.rebalanceCostSats, part.rebalanceCount], [35, 3]);
});

test("daily sums that can't be saved keep their records on file — nothing summed, nothing lost: after a restart every fee counts once", (t) => {
  t.mock.method(console, "error", () => undefined);
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(450, 20, { paymentId: hash(51) })]));
  const log = new RebalanceLog(dir);
  // The disk refuses the sums file (full, read-only …) while a new refill
  // is logged — the append that would sum the old record.
  const proto = JsonStore.prototype as unknown as { replaceFile: (this: { name: string }, ...args: unknown[]) => void };
  const real = proto.replaceFile;
  const refuse = t.mock.method(proto, "replaceFile", function (this: { name: string }, ...args: unknown[]) {
    if (this.name === "rebalance-totals.json") throw new Error("ENOSPC: no space left on device");
    return real.apply(this, args);
  });
  log.append(record(1, 7, { paymentId: hash(52) }));
  refuse.mock.restore();
  const onDisk = JSON.parse(readFileSync(join(dir, "rebalances.json"), "utf8")) as RebalanceRecord[];
  assert.ok(onDisk.some((r) => r.paymentId === hash(51)), "the old record stays on file");
  assert.equal(log.costsSince(-Infinity).feeSats, 27);
  assert.equal(new RebalanceLog(dir).costsSince(-Infinity).feeSats, 27, "after a restart: every fee, once");
});

test("a refill booked for a day already summed goes straight into the sums — never dropped with the old records", (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(450, 20, { paymentId: hash(61) })]));
  const log = new RebalanceLog(dir);
  log.append(record(1, 7, { paymentId: hash(62) })); // the sums now reach 400 days back
  log.append(record(420, 3, { paymentId: hash(63) })); // a payment that ended 420 days ago, booked only now
  assert.equal(log.costsSince(-Infinity).feeSats, 30);
  assert.equal(new RebalanceLog(dir).costsSince(-Infinity).feeSats, 30, "and after a restart");
});

test("an LND that ignores the payments' date filter (before 0.16): the window is applied here — older rebalances stay out of 30 days", async (t) => {
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const { api } = await ledgerApi(t, { node, payments: [selfPay(node, 2, 10), selfPay(node, 40, 99), selfPay(node, 100, 77)], ignoreDates: true });
  const p = (await api.request("GET", "/pnl?days=30")).body;
  assert.deepEqual([p.rebalanceCostSats, p.rebalanceCount], [10, 1]);
  assert.equal((await api.request("GET", "/pnl?days=365")).body.rebalanceCostSats, 186);
});

test("LND's payments are read again once a minute has passed — a rebalance made since then counts", async (t) => {
  const dir = makeTempDir(t);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const log = new RebalanceLog(dir);
  const now = Date.now();
  installPayments(node, [selfPay(node, 1, 10)]);
  assert.equal((await rebalanceCosts(node.lnd, log, now - 30 * DAY, now)).feeSats, 10);
  installPayments(node, [selfPay(node, 1, 10), selfPay(node, 0, 5)]);
  assert.equal((await rebalanceCosts(node.lnd, log, now - 30 * DAY, now + 30_000)).feeSats, 10, "within the minute: the read serves");
  assert.equal((await rebalanceCosts(node.lnd, log, now - 30 * DAY, now + 61_000)).feeSats, 15);
});

test("LND is asked for its payments without a date filter, a few at a time, and the read ends with the first page past the window — LND walks its whole history for a page it can't fill (an empty 30 days on a live node: 7 s warm, 42 s cold)", async (t) => {
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const log = new RebalanceLog(makeTempDir(t));
  // Two years of rebalances, one a week: five of them in the last 30 days.
  installPayments(node, Array.from({ length: 104 }, (_, i) => selfPay(node, 7 * (103 - i) + 1, 10)));
  const now = Date.now();
  const costs = await rebalanceCosts(node.lnd, log, now - 30 * DAY, now);
  assert.deepEqual([costs.feeSats, costs.count, costs.source], [50, 5, "lnd"]);
  const asked = node.callsTo("default.listPayments");
  assert.equal(asked.length, 1, "the first page reaches past the 30 days");
  assert.ok(!asked[0].creation_date_start && !asked[0].creation_date_end, JSON.stringify(asked[0]));
  assert.ok(Number(asked[0].max_payments) <= 25, JSON.stringify(asked[0]));
  // Two years: page after page, every one of them.
  forgetSelfPayments(node.lnd);
  assert.deepEqual([(await rebalanceCosts(node.lnd, log, now - 800 * DAY, now)).count, node.callsTo("default.listPayments").length], [104, 6]);
});

test("figures asked for at once share one read of LND's payments — the Overview's KPI row, score and P&L (its rebalances and its sends) each started their own", async (t) => {
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const log = new RebalanceLog(makeTempDir(t));
  installPayments(node, [selfPay(node, 40, 99), selfPay(node, 2, 10), paymentRpc({ at: Date.now() - DAY, tokens: 5_000, feeMsat: 4_000, destination: "02" + "e5".repeat(32) })]);
  const now = Date.now();
  const month = now - 30 * DAY;
  const [kpi, score, pnl, sends] = await Promise.all([
    rebalanceCosts(node.lnd, log, month, now),
    rebalanceCosts(node.lnd, log, month, now),
    rebalanceCosts(node.lnd, log, month, now),
    lightningPaymentFees(node.lnd, month, new Set(), now),
  ]);
  assert.equal(node.callsTo("default.listPayments").length, 1);
  assert.deepEqual([kpi.feeSats, score.feeSats, pnl.feeSats, sends?.feeSats, sends?.count], [10, 10, 10, 4, 1]);
  // A year's read under way serves 30 days too.
  forgetSelfPayments(node.lnd);
  const [year, thirty] = await Promise.all([rebalanceCosts(node.lnd, log, now - 365 * DAY, now), rebalanceCosts(node.lnd, log, month, now)]);
  assert.deepEqual([year.feeSats, thirty.feeSats, node.callsTo("default.listPayments").length], [109, 10, 2]);
  // A read that fails fails each figure that shared it (they answer from
  // the log), and the next figure asks LND again.
  forgetSelfPayments(node.lnd);
  node.failNext("default.listPayments", "unable to read payments");
  const failed = await Promise.all([rebalanceCosts(node.lnd, log, month, now), rebalanceCosts(node.lnd, log, month, now)]);
  assert.deepEqual(failed.map((c) => c.source), ["log", "log"]);
  assert.equal(node.callsTo("default.listPayments").length, 3);
  assert.equal((await rebalanceCosts(node.lnd, log, month, now)).source, "lnd");
});

test("a rebalance split over two paths: each part's fee goes to the channel it came back through", async (t) => {
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const mpp = paymentRpc({
    at: Date.now() - DAY,
    tokens: 300_000,
    feeMsat: 90_000,
    destination: node.publicKey,
    parts: [
      { lastChannel: T1, tokens: 200_000, feeMsat: 60_000 },
      { lastChannel: T2, tokens: 100_000, feeMsat: 30_000 },
    ],
  });
  const { api } = await ledgerApi(t, { node, payments: [mpp] });
  const costs = (await api.request("GET", "/rebalance/costs?days=30")).body;
  assert.equal(costs.feeSats, 90);
  assert.deepEqual(
    costs.perChannel.map((c: { channelId: string; feeSats: number }) => [c.channelId, c.feeSats]),
    [
      [T1, 60],
      [T2, 30],
    ],
  );
});

// ── review of P6 (final): labels that claimed too much, and a cost shown nowhere ──

test("PROBE-NOTLOGGED: LightningMate's own refill from before its (0.7.x, capped) log began is no longer 'made outside LightningMate' — it is counted apart", async (t) => {
  const dir = makeTempDir(t);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  // A 0.7.7 log as on disk: its oldest kept record is 10 days old (the
  // 200-record cap dropped older ones); 0.7.x records carry no paymentId.
  const r10 = record(10, 40, { startedAt: undefined });
  const r5 = record(5, 30, { startedAt: undefined });
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([r5, r10]));
  const payments = [
    paymentRpc({ at: Date.parse(r5.at) - 60_000, tokens: 200_000, feeMsat: 30_000, destination: node.publicKey, lastChannel: T1 }),
    paymentRpc({ at: Date.parse(r10.at) - 60_000, tokens: 200_000, feeMsat: 40_000, destination: node.publicKey, lastChannel: T1 }),
    // LightningMate's own refill 40 days ago: its record went with 0.7.x's cap.
    paymentRpc({ at: Date.now() - 40 * DAY, tokens: 200_000, feeMsat: 50_000, destination: node.publicKey, lastChannel: T1 }),
  ];
  const { api } = await ledgerApi(t, { payments, dir, node });
  const p = (await api.request("GET", "/pnl?days=90")).body;
  assert.equal(p.rebalanceCostSats, 120, "every fee still counts");
  // Before: rebalanceNotLogged 1 — "incl. 1 made outside LightningMate".
  assert.deepEqual([p.rebalanceNotLogged, p.rebalanceBeforeLog], [0, 1]);
  assert.equal(p.rebalanceLogSince?.slice(0, 10), r10.at.slice(0, 10));
  const c = (await api.request("GET", "/rebalance/costs?days=90")).body;
  assert.deepEqual([c.notLogged, c.beforeLog], [0, 1]);

  // A rebalance after the log began that it has no record of IS another tool's.
  installPayments(node, [...payments, paymentRpc({ at: Date.now() - 2 * DAY, tokens: 300_000, feeMsat: 20_000, destination: node.publicKey, lastChannel: T2 })]);
  forgetSelfPayments(node.lnd);
  const after = (await api.request("GET", "/rebalance/costs?days=90")).body;
  assert.deepEqual([after.notLogged, after.beforeLog], [1, 1]);
});

test("GET /rebalance/costs names each refilled channel and says whether it is still there: an open one refilled with no forward since is open, under its alias — one closed since is 'closed', named by the log", async (t) => {
  const dir = makeTempDir(t);
  const node = new FakeLnd({
    chainBalance: 1_000_000,
    channels: [{ id: T1, partnerPublicKey: "02" + "a1".repeat(32), capacity: 2_000_000, localBalance: 900_000, transactionId: "a1".repeat(32), transactionVout: 0 }],
  });
  const gone = "850009x1x0";
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([record(3, 25, { paymentId: hash(31), targetId: gone, targetAlias: "old-peer" })]));
  const payments = [selfPay(node, 1, 30, { channel: T1 }), selfPay(node, 3, 25, { id: hash(31), channel: gone })];
  const { api } = await ledgerApi(t, { payments, dir, node });
  const c = (await api.request("GET", "/rebalance/costs?days=30")).body;
  const by = Object.fromEntries(c.perChannel.map((x: { channelId: string; alias?: string; status?: string }) => [x.channelId, [x.alias, x.status]]));
  assert.equal(by[T1][1], "open");
  assert.ok(by[T1][0] && by[T1][0] !== T1, `the open channel carries its peer's alias: ${JSON.stringify(by[T1])}`);
  assert.deepEqual(by[gone], ["old-peer", "closed"]);
});

test("P&L shows the routing fees of the Lightning payments this node sent — apart, like the other on-chain fees, and never the ones already counted (a Magma purchase, a service fee)", async (t) => {
  const dir = makeTempDir(t);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const bought = hash(41);
  const fee = hash(42);
  // A purchase whose invoice was paid with a 12 sat routing fee, and a
  // service fee paid with a 2 sat one: P&L counts both under their own cost.
  writeFileSync(
    join(dir, "magma-purchases.json"),
    JSON.stringify([
      {
        orderId: "buy-1", createdAt: new Date(Date.now() - 2 * DAY).toISOString(), updatedAt: new Date().toISOString(), offerId: null,
        sellerPubkey: "02" + "f6".repeat(32), sizeSats: 2_000_000, feeSats: 9_000, paymentRequest: "lnbc1", paymentHash: bought,
        payee: "02" + "f6".repeat(32), expiresAt: new Date().toISOString(), leaseBlocks: 4_320, feeRateCapPpm: null, baseFeeCapSats: null,
        usdCents: null, state: "channel_open", routingFeeSats: 12, paidAt: new Date(Date.now() - 2 * DAY).toISOString(),
        orderStatus: "VALID_CHANNEL_OPENING", channelId: null,
      } satisfies MagmaPurchase,
    ]),
  );
  const paidFee: ServiceFeeEntry = {
    key: "magma:sale-1", source: "magma", orderId: "sale-1", earnedSats: 10_000, bps: 100, feeSats: 100, createdAt: new Date().toISOString(),
    state: "paid", attempts: 1, nextAttemptAt: new Date().toISOString(), paymentHash: fee, paidAt: new Date(Date.now() - DAY).toISOString(), paidSats: 100, routingFeeSats: 2,
  };
  writeFileSync(join(dir, "service-fees.json"), JSON.stringify([paidFee]));
  const other = "02" + "e5".repeat(32);
  const payments = [
    paymentRpc({ at: Date.now() - DAY, tokens: 5_000, feeMsat: 4_000, destination: other }),
    paymentRpc({ at: Date.now() - 3 * DAY, tokens: 50_000, feeMsat: 7_500, destination: other }),
    paymentRpc({ id: bought, at: Date.now() - 2 * DAY, tokens: 9_000, feeMsat: 12_000, destination: "02" + "f6".repeat(32) }),
    paymentRpc({ id: fee, at: Date.now() - DAY, tokens: 100, feeMsat: 2_000, destination: other }),
    // A rebalance is a rebalance, never a "Lightning payment sent".
    selfPay(node, 1, 30),
    // Older than the window.
    paymentRpc({ at: Date.now() - 40 * DAY, tokens: 1_000, feeMsat: 9_000, destination: other }),
  ];
  const { api } = await ledgerApi(t, { payments, dir, node });
  const p = (await api.request("GET", "/pnl?days=30")).body;
  // Before: shown nowhere.
  assert.deepEqual([p.lightningPaymentFeesSats, p.lightningPaymentCount], [12, 2], "4 + 7.5 sat: the purchase, the service fee and the rebalance left out");
  assert.equal(p.inboundPurchaseCostSats, 9_012, "the purchase's routing fee stays in its own line");
  assert.equal(p.rebalanceCostSats, 30);
  // Not counted in net: like the other on-chain fees, a cost of spending.
  assert.equal(p.netProfitSats, p.routingRevenueSats + p.magmaRevenueSats - p.totalCostSats);
  assert.equal(p.totalCostSats, p.channelOpenCostSats + p.channelCloseCostSats + p.rebalanceCostSats + p.inboundPurchaseCostSats + p.serviceFeePaidSats);
});

// ── final review of P6: two guards of the rebalance cost ledger ─────────────

// F5: legacyMatch's amount check — a record from before payment hashes were
// kept is paired with an LND payment only of its own amount. Without it, a
// pre-hash record whose own payment LND no longer lists took another tool's
// payment of a different amount into the same channel, and its own fee
// dropped out of P&L.
test("PROBE-LEGACY-AMOUNT: a pre-hash record whose payment LND no longer lists is never paired with another tool's payment of another amount — both fees count", async (t) => {
  quiet(t);
  const dir = makeTempDir(t);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  const at = new Date(Date.now() - 3 * DAY).toISOString();
  const legacy: RebalanceRecord = { at, via: "autopilot", targetId: T1, targetAlias: "t1", sourceId: "850001x1x0", sourceAlias: "s", amountSats: 200_000, budgetPpm: 1000, feeSats: 33, costPpm: 165, ok: true };
  writeFileSync(join(dir, "rebalances.json"), JSON.stringify([legacy]));
  node.override("default.forwardingHistory", (_a, cb) => cb(null, { forwarding_events: [], last_offset_index: "0" }));
  installChain(node);
  // Its own payment pruned from LND; a bos rebalance of 500k into the same
  // channel two minutes earlier is listed.
  installPayments(node, [paymentRpc({ at: Date.parse(at) - 120_000, tokens: 500_000, feeMsat: 70_000, destination: node.publicKey, lastChannel: T1 })]);
  const api = await startApi(t, { node, dir });
  const p = (await api.request("GET", "/pnl?days=30")).body;
  // Without the check: 70 sat, 1 rebalance — the 33 sat of the record gone.
  assert.deepEqual([p.rebalanceCostSats, p.rebalanceCount], [103, 2]);
});

// F4: only an HTLC attempt that succeeded carries the payment back through
// its last-hop channel. A failed earlier attempt — of a multi-path or a
// retried payment — through another channel moved nothing there.
test("a rebalance whose earlier attempt failed through another last-hop channel books its fee only on the channel it came back through — never a share on the failed attempt's channel", async (t) => {
  quiet(t);
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  node.override("default.forwardingHistory", (_a, cb) => cb(null, { forwarding_events: [], last_offset_index: "0" }));
  installChain(node);
  const pay = paymentRpc({
    at: Date.now() - DAY,
    tokens: 300_000,
    feeMsat: 90_000,
    destination: node.publicKey,
    parts: [
      { lastChannel: T2, tokens: 300_000, feeMsat: 120_000 }, // tried first: failed
      { lastChannel: T1, tokens: 300_000, feeMsat: 90_000 }, // the one that paid
    ],
  });
  pay.htlcs[0].status = "FAILED";
  installPayments(node, [pay]);
  const api = await startApi(t, { node });
  const costs = (await api.request("GET", "/rebalance/costs?days=30")).body;
  // Without the check: T2 got 120/210 of the fee (51 sat), T1 39.
  assert.deepEqual(
    costs.perChannel.map((c: { channelId: string; feeSats: number; count: number }) => [c.channelId, c.feeSats, c.count]),
    [[T1, 90, 1]],
  );
  assert.equal(costs.feeSats, 90);
});

// Final review of P6: the daily sums of rebalance-totals.json were taken as
// they came — a day of `null`, a channel's sum of `null` or of text made P&L
// throw (Object.entries(null)) or add up strings.
test("malformed daily rebalance sums are checked on load: repaired where the number is there (as text), dropped where it isn't — P&L reads the rest, and the operator is told once", async (t) => {
  quiet(t);
  const dir = makeTempDir(t);
  const old = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 10);
  writeFileSync(
    join(dir, "rebalance-totals.json"),
    JSON.stringify({
      trackedSince: new Date(Date.now() - 900 * DAY).toISOString(),
      throughMs: Date.now() - 410 * DAY,
      days: {
        [old(500)]: { [T1]: { feeSats: 40, amountSats: 400_000, count: 1 } }, // fine
        [old(501)]: null, // before: P&L threw (Object.entries(null))
        [old(502)]: { [T1]: null, [T2]: { feeSats: "12", amountSats: "100000", count: "1" } }, // a null sum; numbers as text
        [old(503)]: { [T2]: { feeSats: "a lot", amountSats: 1, count: 1 } }, // not a number
        [old(504)]: { [T2]: { feeSats: -5, amountSats: 1, count: 1 } }, // a negative fee
        "not a day": { [T1]: { feeSats: 1, amountSats: 1, count: 1 } },
      },
    }),
  );
  const log = new RebalanceLog(dir);
  const all = log.costsSince();
  // Before: a TypeError — or "4012" sat, the text added up.
  assert.deepEqual([all.feeSats, all.amountSats, all.count], [52, 500_000, 2]);
  assert.deepEqual(log.dailySums().map((d) => [d.day, d.targetId, d.feeSats]), [
    [old(502), T2, 12],
    [old(500), T1, 40],
  ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  // Saved repaired: on disk, only the checked sums — numbers as numbers.
  const onDisk = JSON.parse(readFileSync(join(dir, "rebalance-totals.json"), "utf8")) as { days: Record<string, Record<string, Record<string, unknown>>> };
  assert.deepEqual(Object.keys(onDisk.days).sort(), [old(500), old(502)].sort());
  assert.deepEqual(onDisk.days[old(502)], { [T2]: { feeSats: 12, amountSats: 100_000, count: 1 } });
  // Said, once: a second load finds nothing to say.
  const incidents = storeIncidents(dir).filter((i) => i.file === "rebalance-totals.json");
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].kind, "adjusted");
  assert.match(incidents[0].detail, /dropped/);
  assert.match(incidents[0].detail, /numbers stored as text — read as numbers/);
  // The alert says what happened — repaired or dropped, not "outside the
  // current limits" — and that P&L's older costs may be lower for it.
  const [alert] = stateAlerts(dir).filter((a) => a.message.includes("rebalance-totals.json"));
  assert.ok(alert, "an alert");
  assert.doesNotMatch(alert.message, /outside the current limits/);
  assert.match(alert.message, /malformed and have been repaired or dropped: .*not a day of channel sums — dropped/);
  assert.match(alert.message, /P&L may now count less rebalancing cost for those days than you paid/);
  new RebalanceLog(dir);
  assert.equal(storeIncidents(dir).filter((i) => i.file === "rebalance-totals.json").length, 1);
  // P&L over everything, from the log (LND lists no rebalance): answered.
  const node = new FakeLnd({ chainBalance: 1_000_000 });
  node.override("default.forwardingHistory", (_a, cb) => cb(null, { forwarding_events: [], last_offset_index: "0" }));
  installChain(node);
  installPayments(node, []);
  const api = await startApi(t, { node, dir });
  const p = await api.request("GET", "/pnl?days=3650");
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.rebalanceCostSats, 52);
});

test("the income over the window: at most 30 equal spans ending now, each with its routing, leases and forwards — nothing from outside it, and \"All\" starts with the first income", () => {
  const now = Date.parse("2026-12-27T12:00:00Z");
  const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
  const month = incomeSpans(
    [
      { createdAt: ago(0), feeMsat: 1_400 },
      { createdAt: ago(0.5), feeMsat: 1_400 },
      { createdAt: ago(29.9), feeMsat: 7_000 },
      { createdAt: ago(31), feeMsat: 99_000 },
    ],
    [{ at: ago(25.5), leaseSats: 3_492 }, { at: ago(3.5) }, { at: ago(40), leaseSats: 5_000 }],
    30,
    now,
  );
  assert.equal(month.length, 30);
  assert.equal(month[29].to, new Date(now).toISOString());
  assert.equal(month[0].from, ago(30));
  for (let i = 1; i < month.length; i++) assert.equal(month[i].from, month[i - 1].to, "no gap between two spans");
  // (Added up in msat before rounding: 1.4 + 1.4 sat are 3, not 1 + 1.)
  assert.deepEqual([month[29].routingSats, month[29].forwards], [3, 2]);
  assert.deepEqual([month[0].routingSats, month[0].forwards], [7, 1]);
  assert.equal(month.reduce((s, x) => s + x.leaseSats, 0), 3_492, "the lease sold 40 days ago isn't in it; one whose fee isn't known counts 0");
  assert.equal(month[4].leaseSats, 3_492);
  // A year: spans of 13 days, and none of them before the window by more than a span.
  const year = incomeSpans([{ createdAt: ago(364), feeMsat: 5_000 }], [], 365, now);
  assert.ok(year.length <= 30 && year.length >= 28, String(year.length));
  assert.equal(year[0].routingSats, 5);
  // "All" is not a hundred years of nothing.
  const all = incomeSpans([{ createdAt: ago(59.5), feeMsat: 5_000 }], [], 36_500, now);
  assert.equal(all.length, 30);
  assert.equal(all[0].routingSats, 5);
  assert.equal(incomeSpans([], [], 36_500, now).length, 30);
});
