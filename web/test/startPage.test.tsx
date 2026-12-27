/** @jsxRuntime automatic */
/** @jsxImportSource react */
/**
 * The start page says what needs you; a new install's first start asks what
 * the node is for; Advanced says what was changed and can put it back; the
 * words are the plain ones; Settings is a gear; selling has one home.
 */
import "./helpers/browserGlobals";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isNote, todoItems } from "../src/todoView";
import { niceTop, runningTotals } from "../src/incomeChart";
import { fiat } from "../src/format";
import { activityTitle } from "../src/analyticsView";
import { SETUP_GOALS, setupLines, setupPatch, setupProblem, withoutSelling, type SetupChoice } from "../src/setupView";
import {
  advancedChanged,
  baselineConfig,
  EMPTY_DRAFT,
  OFFER_FLAGS,
  offerManagedView,
  resetToBaseline,
  toggleOfferManaged,
  type AdvancedSet,
  type Draft,
  type FlagKey,
} from "../src/autopilotForm";
import { buildPresets, matchesPreset, SELLING_KEYS } from "../src/presets";
import { GLOSSARY } from "../src/components/SettingsPanel";
import { priceHoldNote } from "../src/magmaView";
import type { AutopilotConfig, ChannelView, DashboardData } from "../src/types";

const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
const NOW = Date.parse("2026-11-09T12:00:00Z");
const iso = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString();

const dash = (o: Partial<DashboardData> = {}, ap: Partial<DashboardData["autopilot"]> = {}): DashboardData =>
  ({
    windowDays: 30,
    forwardCount: 12,
    forwardsComplete: true,
    rolling: { last24h: { forwards: 1, routedSats: 1, feesSats: 1 }, last7d: { forwards: 3, routedSats: 1, feesSats: 1 } },
    idleChannels: null,
    autopilot: {
      fees: true,
      rebalance: false,
      channel: false,
      sell: false,
      maxHtlc: false,
      lastRunAt: iso(44),
      lastRun: { applied: 0, attempted: 0, failed: 0, feeChanges: 0, rebalances: 0, sells: 0, opens: 0, maxHtlc: 0 },
      lastActionAt: iso(120),
      intervalMinutes: 30,
      pausedAt: null,
      lspModeOn: false,
      status: {},
      magmaRefusals: 0,
      magmaRefusalReason: null,
      ...ap,
    },
    ...o,
  }) as unknown as DashboardData;

const channel = (o: Partial<ChannelView>): ChannelView =>
  ({ id: "1x1x1", peerPubkey: "02" + "11".repeat(32), peerAlias: "peer", status: "open", active: true, localBalance: 1_000_000, offline: null, ...o }) as ChannelView;
const away = (hours: number) => ({ since: iso(hours * 60), hours, uptimeShare: null, long: hours >= 72 });

test("with nothing to do the list is empty, and an autopilot run that changed nothing is a footnote, no task", () => {
  const { todo, footnote } = todoItems(dash(), [channel({})], NOW);
  assert.deepEqual(todo, []);
  assert.match(footnote ?? "", /^Autopilot 44m ago: nothing needed changing/);
  assert.match(footnote ?? "", /Last change by the autopilot 2h ago$/);
});

test("a peer away for days is named, its coins counted, and leads to its details; a short outage is no task", () => {
  const key = "02" + "22".repeat(32);
  const { todo } = todoItems(dash(), [channel({ id: "a", active: false, offline: away(5) }), channel({ id: "b", peerPubkey: key, peerAlias: "MOLA", active: false, offline: away(216), localBalance: 3_370_000 })], NOW);
  assert.equal(todo.length, 1);
  assert.equal(todo[0].text, "MOLA is offline ~9 d: 3.37M sat of yours can't move");
  assert.equal(todo[0].warn, true);
  assert.deepEqual(todo[0].node, { pubkey: key, alias: "MOLA" });
});

test("many away: the biggest stakes by name, the rest counted", () => {
  const list = [1, 2, 3, 4, 5].map((n) => channel({ id: `c${n}`, peerPubkey: `key${n}`, peerAlias: `p${n}`, active: false, offline: away(100), localBalance: n * 1_000_000 }));
  const { todo } = todoItems(dash(), list, NOW);
  assert.deepEqual(todo.map((t) => t.text.split(" ")[0]), ["p5", "p4", "p3", "2"]);
  assert.equal(todo[3].text, "2 more channels offline for days");
  assert.equal(todo[3].tab, "channels");
});

test("four areas reporting one trouble are one line: a read-only node doesn't get a heap of messages", () => {
  const why = "write mode is off (LM_ENABLE_WRITE) — the autopilot can't change anything on the node";
  const blocked = { state: "blocked", text: why };
  const { todo } = todoItems(
    dash({}, { rebalance: true, sell: true, channel: true, status: { fees: blocked, rebalance: blocked, magma: blocked, channels: blocked } as never }),
    [],
    NOW,
  );
  assert.equal(todo.length, 1);
  assert.match(todo[0].text, /blocked: write mode is off/);
  assert.match(todo[0].text, /^[^:]+, [^:]+, [^:]+, [^:]+ blocked:/, "all four named");
  // Different troubles stay apart.
  const two = todoItems(dash({}, { rebalance: true, status: { fees: { state: "error", text: "boom" }, rebalance: blocked } as never }), [], NOW);
  assert.equal(two.todo.length, 2);
});

test("what is merely under way comes after what needs you; idle channels lead to the close list", () => {
  const { todo } = todoItems(
    dash({ idleChannels: { count: 2, localSats: 5_000_000 } }, { pausedAt: iso(10) }),
    [channel({ id: "x", status: "pending_close", active: false }), channel({ id: "y", status: "pending_open", active: false })],
    NOW,
  );
  assert.ok(todo[0].warn, "the pause first");
  assert.deepEqual(
    todo.filter((t) => !t.warn).map((t) => t.text),
    ["2 channels routed nothing in 30 days: 5.00M sat of yours sit idle", "1 channel opening: waiting for confirmation", "1 channel closing"],
  );
  // Can't be told: not said.
  assert.equal(todoItems(dash({ idleChannels: null }), [], NOW).todo.length, 0);
  assert.equal(todoItems(dash({ idleChannels: { count: 0, localSats: 0 } }), [], NOW).todo.length, 0);
});

test("a note about the node is a line of the list, not a bar above every page — a warning and what is acknowledged stay in the bar", () => {
  const dead = {
    level: "info" as const,
    topic: "dead_capital" as const,
    link: { tab: "channels", sub: "close", label: "Channels to close" },
    message: "2 channels have routed nothing in 60 days — 5,000,000 sat of yours earn nothing there. Closed and sold on Magma, they would bring about 9,000 sat per 30-day lease after all costs, each time buyers take them. LightningMate doesn't close channels by itself.",
  };
  const warn = { level: "warn" as const, message: "1 channel offline" };
  const toAck = { level: "info" as const, id: "x", message: "An order was refunded" };
  assert.deepEqual([dead, warn, toAck].map(isNote), [true, false, false]);
  const { todo } = todoItems(dash({ idleChannels: { count: 2, localSats: 5_000_000 } }), [], NOW, [warn, dead, toAck]);
  // One line for the idle coins: the note's, not the dashboard's own beside it.
  assert.deepEqual(todo, [
    {
      key: "note-dead_capital",
      text: "2 channels have routed nothing in 60 days — 5,000,000 sat of yours earn nothing there.",
      more: "Closed and sold on Magma, they would bring about 9,000 sat per 30-day lease after all costs, each time buyers take them. LightningMate doesn't close channels by itself.",
      warn: false,
      tab: "channels",
      sub: "close",
    },
  ]);
  // Another note doesn't take the idle line away.
  assert.deepEqual(todoItems(dash({ idleChannels: { count: 2, localSats: 5_000_000 } }), [], NOW, [{ level: "info", message: "A node update is out." }]).todo.map((t) => t.key), ["note-0", "idle"]);
});

test("the income chart adds routing and leases up from 0, on a scale whose half is round too; a loss reads −$1.06", () => {
  assert.deepEqual(runningTotals([{ routingSats: 100, leaseSats: 0 }, { routingSats: 50, leaseSats: 3_492 }]), { routing: [0, 100, 150], all: [0, 100, 3_642] });
  assert.deepEqual(runningTotals([]), { routing: [0], all: [0] });
  assert.deepEqual([8_568, 10_000, 10_001, 3, 1, 0, 350_000].map(niceTop), [10_000, 10_000, 20_000, 4, 2, 1, 400_000]);
  assert.equal(fiat(-1_420, 75_000, "usd"), fiat(1_420, 75_000, "usd")!.replace(/^/, "−"));
});

const base: AutopilotConfig = {
  channelMaxFeeRate: 20,
  enabled: false,
  rebalanceEnabled: false,
  channelEnabled: false,
  sellEnabled: false,
  intervalMinutes: 30,
  cooldownMinutes: 360,
  maxChangesPerRun: 5,
  feeFloorAboveMax: false,
  maxRebalancesPerRun: 2,
  rebalanceDailyBudgetSats: 10_000,
  channelReserveSats: 50_000,
  channelSizeSats: 0,
  sellMaxDeploySats: 2_000_000,
  sellMaxChannelSats: 2_000_000,
  sellReserveSats: 50_000,
  sellAutoReprice: true,
  sellAutoSize: true,
  sellAutoRelist: false,
  sellAutoClose: false,
  sellPricingMode: "balanced",
  policy: { minPpm: 25, maxPpm: 1000, neutralPpm: 80, baseFeeMsat: 0, protectPpm: 350, safetyMargin: 1.15, noFlowRatchetSteps: 3, exploreLowerModifier: 0.85, step: 10, minChangePpm: 25 },
  rebalancePolicy: { econRatio: 0.8, minNetProfitSats: 100, maxPaybackDays: 21, maxAmountSats: 2_000_000 },
} as unknown as AutopilotConfig;

const choice = (o: Partial<SetupChoice> = {}): SetupChoice => ({ goal: "routing", openChannels: true, reserveSats: 100_000, sellEverything: false, sellCapSats: 3_000_000, ...o });

test("the first-start answers: routing is the recommended strategy, selling never switches itself on", () => {
  assert.deepEqual(setupPatch(choice({ goal: "watch" }), base, 1e9), {});
  const routing = setupPatch(choice(), base, 1e9);
  assert.equal(routing.enabled, true);
  assert.equal(routing.rebalanceEnabled, true);
  assert.equal(routing.channelEnabled, true);
  assert.equal(routing.channelReserveSats, 100_000);
  const balanced = buildPresets(base).find((p) => p.id === "balanced")?.cfg ?? {};
  assert.ok(matchesPreset({ ...base, ...routing } as AutopilotConfig, balanced), "the Autopilot page shows it as Balanced");
  for (const k of SELLING_KEYS) assert.equal(k in routing, false, k);
  assert.equal(setupPatch(choice({ openChannels: false }), base, 1e9).channelEnabled, false);

  const selling = setupPatch(choice({ goal: "selling", sellEverything: true }), base, 1e9);
  assert.equal(selling.sellEnabled, undefined, "D9: its own dialog");
  assert.equal(selling.sellMaxDeploySats, 1e9);
  assert.equal(selling.sellMaxChannelSats, 5_000_000);
  assert.equal(selling.sellReserveSats, 100_000);
  assert.deepEqual([selling.sellAutoReprice, selling.sellAutoSize, selling.sellAutoRelist, selling.sellAutoClose], [true, true, true, true]);
  const small = setupPatch(choice({ goal: "selling", sellCapSats: 3_000_000 }), base, 1e9);
  assert.equal(small.sellMaxDeploySats, 3_000_000);
  assert.equal(small.sellMaxChannelSats, 3_000_000, "never above what may be listed");
});

test("the first start says what it will do, with the strategy's figures, before it starts", () => {
  const lines = setupLines(choice(), base, false);
  assert.match(lines[0], /25 ppm \(0\.0025 %\) to 1,000 ppm \(0\.1 %\)/);
  assert.match(lines[1], /at most 10,000 sat in fees a day/);
  assert.match(lines[2], /keeping 100\.0k sat on chain and paying at most 20 sat\/vB/);
  assert.match(lines[2], /Until this node has routing history that fee limit is the only check, no payback/, "a new node has no yield to pay back from");
  assert.equal(setupLines(choice({ openChannels: false }), base, false)[2], "New channels: only when you open them, under Channels → To open.");
  assert.equal(setupLines(choice({ goal: "selling" }), base, false)[3], "Selling: off for now. After the start, Settings opens at Amboss: connect your key there (three steps), then switch selling on under Autopilot → Selling.");
  const selling = setupLines(choice({ goal: "selling", sellEverything: true }), base, true)[3];
  assert.match(selling, /^Selling: everything free is listed once you confirm/);
  assert.match(selling, /closes a sold channel after its lease, for an on-chain fee/, "what it switches on, said");
  assert.deepEqual(setupLines(choice({ goal: "watch" }), base, false), ["Nothing runs on its own."]);
  assert.equal(SETUP_GOALS.length, 3);
  const bounds = { reserve: { min: 0, max: 1_000_000 }, cap: { min: 0, max: 1_000_000_000 } };
  assert.equal(setupProblem(choice(), bounds), null);
  assert.match(setupProblem(choice({ reserveSats: NaN }), bounds) ?? "", /Keep on chain/);
  assert.match(setupProblem(choice({ reserveSats: 2_000_000 }), bounds) ?? "", /Keep on chain/);
  assert.match(setupProblem(choice({ reserveSats: 50_000.5 }), bounds) ?? "", /a whole number/, "what the server would refuse is said here");
  assert.match(setupProblem(choice({ goal: "selling", sellCapSats: NaN }), bounds) ?? "", /Capital to sell/);
  assert.match(setupProblem(choice({ goal: "selling", sellCapSats: 2_000_000_000 }), bounds) ?? "", /Capital to sell/);
  assert.equal(setupProblem(choice({ goal: "selling", sellEverything: true, sellCapSats: NaN }), bounds), null);
  assert.equal(setupProblem(choice({ goal: "watch", reserveSats: NaN }), bounds), null);
});

test("the first start asks only a new install that can write and has nothing on, and can be skipped at every step", () => {
  const src = read("components/SetupWizard.tsx");
  assert.match(src, /if \(s\.setupDone\) return;/);
  assert.match(src, /if \(!ap\.canWrite\) return;/);
  assert.equal((src.match(/\{skip\}/g) ?? []).length, 3);
  assert.match(src, /await turnSellingOn\(/, "selling's own dialog, its live check");
});

const set: AdvancedSet = { paths: ["intervalMinutes", "policy.minPpm", "policy.step"], flags: ["feeFloorAboveMax"], pricingMode: true };

test("Advanced counts what differs from the strategy in force, unsaved typing included, and resets as a draft", () => {
  const baseline = baselineConfig(base, null);
  assert.equal(advancedChanged(set, EMPTY_DRAFT, base, baseline), 0);
  const edited = { ...base, intervalMinutes: 60, policy: { ...base.policy, step: 5 }, sellPricingMode: "premium" } as AutopilotConfig;
  assert.equal(advancedChanged(set, EMPTY_DRAFT, edited, baseline), 3);
  // Typed, not saved: counted as it stands. Half typed: the saved value counts.
  const typed: Draft = { ...EMPTY_DRAFT, nums: { intervalMinutes: "30", "policy.minPpm": "40" } };
  assert.equal(advancedChanged(set, typed, edited, baseline), 3);
  assert.equal(advancedChanged(set, { ...EMPTY_DRAFT, nums: { "policy.minPpm": "" } }, base, baseline), 0);

  const reset = resetToBaseline(set, typed, edited, baseline);
  assert.deepEqual(reset.nums, { intervalMinutes: "30", "policy.step": "10" });
  assert.equal(reset.pricingMode, "balanced");
  assert.equal(advancedChanged(set, reset, edited, baseline), 0, "nothing left to reset");
  // A setting already at the baseline leaves no draft behind.
  assert.deepEqual(resetToBaseline(set, EMPTY_DRAFT, base, baseline).nums, {});
  assert.equal(resetToBaseline(set, EMPTY_DRAFT, base, baseline).pricingMode, undefined);
  // Without pricing in the set, an unsaved pricing choice is left alone.
  assert.equal(resetToBaseline({ paths: [] }, { ...EMPTY_DRAFT, pricingMode: "fast" }, base, baseline).pricingMode, "fast");
});

test("a strategy's own values aren't 'changed': Advanced measures against the strategy, built on the defaults", () => {
  const routing = buildPresets(base).find((p) => p.id === "routing");
  assert.ok(routing);
  const applied = { ...base, ...routing.cfg } as AutopilotConfig;
  const paths = { paths: ["policy.minPpm", "policy.neutralPpm", "policy.protectPpm", "policy.step", "maxRebalancesPerRun"] } as AdvancedSet;
  assert.ok(advancedChanged(paths, EMPTY_DRAFT, applied, baselineConfig(base, null)) > 0, "against the factory settings they differ");
  const baseline = baselineConfig(base, routing.cfg);
  assert.equal(advancedChanged(paths, EMPTY_DRAFT, applied, baseline), 0);
  // A hand-set rounding on top of the strategy is one change.
  const hand = { ...applied, policy: { ...applied.policy, step: 5 } } as AutopilotConfig;
  const built = buildPresets(hand).find((p) => p.id === "routing");
  assert.ok(built && matchesPreset(hand, built.cfg), "still the same strategy");
  const fromDefaults = buildPresets(base).find((p) => p.id === "routing")?.cfg ?? null;
  assert.equal(advancedChanged(paths, EMPTY_DRAFT, hand, baselineConfig(base, fromDefaults)), 1);
  const panel = read("components/AutopilotPanel.tsx");
  assert.match(panel, /buildPresets\(server\.defaults\)/, "built on the defaults, or the operator's own values would count as the strategy's");
});

test("ENG-4: 'The autopilot manages my offer' shows what is on — all, none or partly, with the parts named", () => {
  const shownOf = (c: AutopilotConfig, d: Draft = EMPTY_DRAFT) => (k: FlagKey) => d.flags[k] ?? (c[k] as boolean);
  // A factory install: it prices and sizes the offer, and the box said nothing was managed.
  const factory = offerManagedView(shownOf(base));
  assert.equal(factory.state, "partly");
  assert.equal(
    factory.text,
    "Partly on: the autopilot sets the price and sizes the offer; it does not list again what is free or close a sold channel after its lease. " +
      "Tick the box to hand it all four — each has its own switch under Advanced.",
  );
  const all = { ...base, sellAutoRelist: true, sellAutoClose: true } as AutopilotConfig;
  const none = { ...base, sellAutoReprice: false, sellAutoSize: false } as AutopilotConfig;
  assert.deepEqual(offerManagedView(shownOf(all)), { state: "all", text: null });
  assert.deepEqual(offerManagedView(shownOf(none)), { state: "none", text: null });
  assert.equal(offerManagedView(shownOf(none, { ...EMPTY_DRAFT, flags: { sellAutoClose: true } })).state, "partly", "an unsaved tick counts");

  // Ticking hands over all four; only what was off is a change.
  const ticked = toggleOfferManaged(EMPTY_DRAFT, base);
  assert.deepEqual(ticked.flags, { sellAutoRelist: true, sellAutoClose: true });
  assert.equal(offerManagedView(shownOf(base, ticked)).state, "all");
  // Unticking that puts back what is saved — pricing and sizing stay on, nothing is left to save.
  const unticked = toggleOfferManaged(ticked, base);
  assert.deepEqual(unticked.flags, {});
  assert.equal(offerManagedView(shownOf(base, unticked)).state, "partly");
  // From a saved "all four", unticking takes all four away.
  const off = toggleOfferManaged(EMPTY_DRAFT, all);
  assert.deepEqual(off.flags, { sellAutoReprice: false, sellAutoSize: false, sellAutoRelist: false, sellAutoClose: false });
  assert.equal(offerManagedView(shownOf(all, off)).state, "none");
  assert.deepEqual(toggleOfferManaged(off, all).flags, {}, "and ticking again is the saved state");
  // Other unsaved settings are left alone.
  const other: Draft = { ...EMPTY_DRAFT, nums: { sellMaxDeploySats: "5000000" }, flags: { feeFloorAboveMax: true } };
  const kept = toggleOfferManaged(other, base);
  assert.deepEqual(kept.nums, other.nums);
  assert.equal(kept.flags.feeFloorAboveMax, true);

  // The four switches sit under Selling's Advanced: its count and its Reset cover them.
  const magma: AdvancedSet = { paths: [], flags: OFFER_FLAGS };
  const baseline = baselineConfig(base, null);
  assert.equal(advancedChanged(magma, EMPTY_DRAFT, base, baseline), 0);
  assert.equal(advancedChanged(magma, ticked, base, baseline), 2);
  assert.equal(advancedChanged(magma, EMPTY_DRAFT, all, baseline), 2);
  assert.deepEqual(resetToBaseline(magma, EMPTY_DRAFT, all, baseline).flags, { sellAutoRelist: false, sellAutoClose: false });
  assert.deepEqual(resetToBaseline(magma, ticked, base, baseline).flags, {});

  const panel = read("components/AutopilotPanel.tsx");
  assert.match(panel, /magma: \{ paths: SELL_NUM_FIELDS\.map\(\(f\) => f\.key\), flags: OFFER_FLAGS, pricingMode: true \}/);
  assert.match(panel, /checked=\{offerManaged\.state === "all"\}/);
  assert.match(panel, /el\.indeterminate = offerManaged\.state === "partly"/);
  assert.match(panel, /aria-checked=\{offerManaged\.state === "partly" \? "mixed" : offerManaged\.state === "all"\}/);
  assert.match(panel, /onChange=\{\(\) => setDraft\(toggleOfferManaged\(draft, config\)\)\}/);
  assert.match(panel, /\{offerManaged\.text \? <p className="muted ap-hint ap-offer-partly">\{offerManaged\.text\}<\/p> : null\}/);
});

test("every area's Advanced is a remembered fold that counts its changes", () => {
  const panel = read("components/AutopilotPanel.tsx");
  for (const area of ["fees", "rebalancing", "channels", "magma"]) assert.match(panel, new RegExp(`advanced\\(\\s*"${area}"`), area);
  assert.doesNotMatch(panel, /<summary>Advanced<\/summary>/);
  assert.match(panel, /note=\{changed > 0 \? `\$\{changed\} changed` : undefined\}/);
});

test("Settings is a gear in the top bar, not a tab; a link to it still works", () => {
  const app = read("App.tsx");
  assert.doesNotMatch(app, /\{ id: "settings", label: "Settings" \}/);
  assert.match(app, /aria-label="Settings"/);
  assert.match(app, /navigate\("settings"\)/);
  assert.match(app, /tab === "settings" \? <SettingsPanel/);
});

test("selling has one home for its settings: Market → Sell shows the offer and points there", () => {
  const sell = read("components/MarketSell.tsx");
  assert.match(sell, /settings under Autopilot → Selling/);
  assert.doesNotMatch(sell, /<Fold /, "price and figures in view, nothing to unfold");
  assert.doesNotMatch(sell, /v2-badge/);
  // An edit under way shows its form; a new offer's form only for a list of
  // offers that was read (marketSell.test.tsx renders the states).
  assert.match(sell, /const formOpen = editingId !== null \|\| \(offersFresh && \(draft !== null \|\| showForm \|\| offers\.length === 0\)\)/);
  const panel = read("components/AutopilotPanel.tsx");
  assert.match(panel, /goTo\("market", "sell"\)/);
});

test("the plain words: nobody has to know 'liquidity provision', and the rest is looked up in one place", () => {
  for (const f of ["components/AutopilotPanel.tsx", "components/SellingSwitch.tsx", "components/MarketSell.tsx", "magmaView.ts", "autopilotView.ts", "autopilotForm.ts", "presets.ts"]) {
    assert.doesNotMatch(read(f), /Liquidity provision/, f);
  }
  assert.doesNotMatch(read("components/SummaryBar.tsx"), /Local \(outbound\)/);
  for (const f of ["components/FeeRecommendations.tsx", "components/RebalanceRecommendations.tsx"]) assert.match(read(f), />Your side</, f);
  const words = GLOSSARY.map(([w]) => w);
  for (const w of ["sat", "Channel", "Forward", "ppm", "Refill (rebalance)"]) assert.ok(words.includes(w), w);
  assert.match(GLOSSARY.find(([w]) => w === "ppm")?.[1] ?? "", /1,000 ppm is 0\.1 %/);
});

test("the close dialog doesn't call a close LND goes on with a failure, and offers nothing more to press", () => {
  const dialog = read("components/CloseChannelDialog.tsx");
  assert.match(dialog, /if \(r\.stillClosing\) \{\s+setUnderWay\(r\.error \?\? ""\);\s+return;/);
  assert.match(dialog, /underWay !== null \? \(/);
  assert.match(dialog, /The close is under way/);
});

test("the start page gives no false all-clear: a failed run is a task, and an alert above keeps the tick away", () => {
  const failed = todoItems(dash({}, { lastRun: { applied: 0, attempted: 2, failed: 2, feeChanges: 0, rebalances: 0, sells: 0, opens: 0, maxHtlc: 0 } as never }), [], NOW);
  assert.equal(failed.todo.length, 1);
  assert.match(failed.todo[0].text, /^Autopilot 44m ago: nothing applied/);
  assert.equal(failed.todo[0].warn, true);
  assert.equal(failed.todo[0].sub, "history");
  assert.equal(failed.footnote?.startsWith("Autopilot"), false, "not also a footnote");
  const overview = read("components/Overview.tsx");
  assert.match(overview, /alerts\.length > 0 \? "Nothing else needs you right now\." : "Nothing needs you right now\."/);
});

test("idle channels lead to the table that marks them, not a list that may leave them out", () => {
  const { todo } = todoItems(dash({ idleChannels: { count: 1, localSats: 1_000_000 } }), [], NOW);
  assert.deepEqual([todo[0].tab, todo[0].sub], ["channels", undefined]);
});

test("Market → Sell shows the price and why it stays: yours against the recommendation, within the threshold, the state and warnings in view", () => {
  const sell = read("components/MarketSell.tsx");
  assert.match(sell, /SELL_STATE_LABEL\[r0\.state\]/);
  assert.match(sell, /r0\.warnings\.map/);
  assert.match(sell, /priceHoldNote\(r0, mine, managedPrice\)/);
  const r = { state: "well_priced", current: { effectiveFeePpm: 4534 }, recommended: { effectiveFeePpm: 4263 }, shouldReprice: false, repriceThresholdPpm: 426 };
  const offer = { feeRatePpm: 4280, baseFeeSats: 284 };
  assert.equal(
    priceHoldNote(r, offer, true),
    "Your 4,280 ppm + 284 sat comes to 4,534 ppm on a typical order. That is 271 ppm above the recommendation, and the autopilot only rewrites an offer from 426 ppm off, so it doesn't change for every small move of the market.",
  );
  assert.equal(priceHoldNote(r, offer, false), "Your 4,280 ppm + 284 sat comes to 4,534 ppm on a typical order. That is 271 ppm above the recommendation: within 426 ppm counts as well priced.");
  assert.match(priceHoldNote({ ...r, current: { effectiveFeePpm: 4100 } }, { feeRatePpm: 4100, baseFeeSats: 0 }, true) ?? "", /^That is 163 ppm below the recommendation/);
  // Nothing to explain: about to be rewritten, already there, or no offer yet.
  assert.equal(priceHoldNote({ ...r, shouldReprice: true }, offer, true), null);
  assert.equal(priceHoldNote({ ...r, current: { effectiveFeePpm: 4263 } }, offer, true), null);
  assert.equal(priceHoldNote({ ...r, current: null }, undefined, true), null);
  // Only a well-priced offer is "held": an offer that is off, exhausted or not worth listing has another story.
  for (const state of ["inactive", "exhausted", "do_not_list_floor", "unprofitable"]) {
    assert.equal(priceHoldNote({ ...r, state }, offer, true), null, state);
  }
  assert.equal(priceHoldNote({ ...r, current: { effectiveFeePpm: 5000 } }, offer, true), null, "past the threshold it isn't held");
});

test("the first start saves once, after selling's own dialog: nothing runs while it is up, and a no leaves no selling settings behind", () => {
  const src = read("components/SetupWizard.tsx");
  assert.equal((src.match(/api\.autopilotSet\(/g) ?? []).length, 1);
  assert.ok(src.indexOf("await turnSellingOn(") < src.indexOf("api.autopilotSet("));
  assert.match(src, /sellingYes \? \{ \.\.\.patch, sellEnabled: true \} : withoutSelling\(patch\)/);
  assert.match(src, /openChannels: false/, "opening channels with someone's coins is theirs to tick");
  const patch = setupPatch(choice({ goal: "selling", sellEverything: true }), base, 1e9);
  const without = withoutSelling(patch);
  assert.equal(Object.keys(without).some((k) => k.startsWith("sell")), false);
  assert.equal(without.enabled, true);
  // Set up by hand, or paused: no questions, now or later.
  assert.match(src, /!allAutomationOff\(ap\.config\) \|\| ap\.paused/);
});

test("a feed row says a thing once", () => {
  assert.equal(activityTitle({ kind: "channel_open", title: "Channel open" }), "Channel open");
  assert.equal(activityTitle({ kind: "channel_close", title: "Sunny Sarah" }), "Channel close · Sunny Sarah");
  assert.equal(activityTitle({ kind: "onchain_in", title: "On-chain receive" } as never), "On-chain in");
});

test("a phone hides table columns, never what a decision rests on: each stays in the row itself", () => {
  const read = (f: string) => readFileSync(new URL(`../src/components/${f}.tsx`, import.meta.url), "utf8");
  // Why an offer can't be bought, its sizes and promise.
  assert.match(read("MarketBuy"), /className=\{`sm-row[\s\S]*?✗ \{blocked\[0\]\?\.text/);
  // A refill's state and its Run button; its payback and net.
  const reb = read("RebalanceRecommendations");
  assert.match(reb, /sm-only reb-sm[\s\S]*?\{stateCell\}[\s\S]*?payback[\s\S]*?net/);
  assert.match(reb, /<td>\{stateCell\}<\/td>/);
  // What a close gives up, above its button.
  assert.match(read("CloseCandidatesPanel"), /sm-only muted small[\s\S]*?inbound lost[\s\S]*?P&amp;L 60 d/);
  // A fee's state; a channel's fee and forwards.
  assert.match(read("FeeRecommendations"), /sm-only reb-sm-state[\s\S]*?STATE_LABEL\[r\.state\]/);
  assert.match(read("ChannelTable"), /ct-sub sm-only[\s\S]*?forwards/);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.sm-only, \.sm-row \{ display: none; \}/);
  assert.match(css, /\.sm-only \{ display: block;/);
});

test("SET-4: selling blocked for want of the Amboss key — the start page's line leads to Settings → Amboss, not to the Autopilot tab", () => {
  const status = { magma: { state: "blocked", text: "no Amboss key — connect it in Settings → Amboss: no offer is kept and no order is taken", needs: "amboss_key", at: null } };
  const { todo } = todoItems(dash({}, { sell: true, status } as never), [channel({})], NOW);
  const line = todo.find((i) => i.key === "ap-magma");
  assert.ok(line, JSON.stringify(todo));
  assert.equal(line.text, "Selling blocked: no Amboss key — connect it in Settings → Amboss: no offer is kept and no order is taken");
  assert.deepEqual([line.tab, line.sub], ["settings", "amboss"]);
  // Blocked for another reason: the Autopilot's Selling, as before.
  const other = todoItems(dash({}, { sell: true, status: { magma: { state: "blocked", text: "write mode is off", at: null } } } as never), [channel({})], NOW).todo.find((i) => i.key === "ap-magma");
  assert.deepEqual([other?.tab, other?.sub], ["autopilot", "magma"]);
});
