import { AsyncLocalStorage } from "node:async_hooks";
import { getChainBalance, getChainFeeRate, getChannels, getFeeRates, getPayment, getPeers, getWalletInfo, type AuthenticatedLnd } from "lightning";
import { JsonStore, recordStoreIncident } from "../store.js";
import {
  checkPeerListing,
  connectForOpen,
  fundChannel,
  isPermissionDenied,
  isPreBroadcastRefusal,
  isUnreachable,
  nodeSideRefusal,
  opensBlocked,
  peerMaxChannelFromError,
  peerMinChannelFromError,
} from "./channelOps.js";
import { isAuthError } from "./amboss.js";
import { NO_EXTRA_TERMS, createOffer, getMyOffer, getMyOffers, termsOf, toggleOffer, updateOffer, type MyOffer, type OfferTerms } from "./magmaApi.js";
import { MagmaDesk, afterLeaseNote, deadlineWords, type MagmaSellAction, type SellActionKind } from "./magmaDesk.js";
import { CapitalLedger, OnchainMutex, channelsWith, listableSat, spendableOnchain, type Spendable } from "./capital.js";
import {
  DEFAULT_LEASE_BLOCKS,
  ambossFeeOf,
  clearingAt,
  initMagmaHistory,
  keptLeaseBlocks,
  marketPrice,
  priceFitsLease,
  refreshMagmaHistory,
  standardLeaseBlocks,
} from "./magmaHistory.js";
import { linePpmAt, lookedAt, searchToKeep, shareOfMarket, type PriceSearch, type PriceSpan, type PricingMode } from "./magmaPricing.js";
import { assessEligibility, cachedPublicBook, publicBook, publicBookFailure, type Eligibility, type PublicBook } from "./magmaEligibility.js";
import type { LeaseBenchmark } from "./dashboard.js";
import { MagmaPurchases, type MagmaPurchase, type PaymentReport } from "./magmaPurchases.js";
import { ChannelUptime } from "./channelUptime.js";
import { CloseTxArchive } from "./closeTxArchive.js";
import type { LeaseSources } from "./leases.js";
import { getOrder } from "./amboss.js";
import { runMaxHtlcPass, type MaxHtlcChange } from "./maxHtlc.js";
import { saleFeeConfig, type ServiceFeeLedger } from "./serviceFee.js";
import type { AmbossStore } from "./ambossStore.js";
import { errorText } from "./errorText.js";
import { logLine } from "./log.js";
import { getOwnPubkey } from "./node.js";
import { torVia } from "./http.js";
import { getChannelSuggestionsV2, type CloseResale, type SuggestionV2 } from "./suggestRecommend.js";
import {
  AUTO_SIZE_MIN_SATS,
  MAX_CAPITAL_SHARE_PER_OPEN,
  MAX_OPEN_TRIES_PER_RUN,
  OPEN_CONF_TARGET,
  OPEN_DIAL_BUDGET_MS,
  openFeeRateOf,
  PEER_BACKOFF_DAYS,
  PEER_RECORDS_KEPT,
  magmaFillsPerYear,
  measuredYield,
  monthOldChannels,
  offlineYieldWords,
  planOpen,
  unmeasuredYieldText,
  type OpenContext,
  type PeerOpenRecord,
  type YieldEvidence,
} from "./openPlan.js";
import type { LnPlusStore } from "./lnplusStore.js";
import {
  COVER_KEEP_MARGIN,
  LISTED_MOVE_HOLD_MS,
  COVER_RELAX_MARGIN,
  autoSizedWindow,
  coveringMinSizeSat,
  getMagmaRecommendations,
  minSizeCoveringSat,
  smallestOrderPaysSat,
  standingMinimumStays,
  saleAcceptFloorSats,
  saleCostFloorSats,
  type MagmaV2Report,
  type MagmaSellRecommendation,
  SMALLEST_ORDER_SAT,
} from "./magmaRecommend.js";
import { onchainCosts } from "./nodeEconomics.js";
import { getFeeElasticity } from "./outcomes.js";
import { DEFAULT_POLICY, applyFees, type FeeApplyItem, type FeeApplyResult } from "./fees.js";
import {
  FEE_REC_DEFAULTS,
  MARKET_RUN_WAIT_MS,
  marketInto,
  soldChannelFee,
  STEP_BACK_KEEP_DAYS,
  STEP_BACK_MAX_REPEATS,
  type StepBackRecord,
  floorWindowStart,
  getFeeRecommendations,
  sellableSats,
  stepBackSellableMin,
  type CooldownInput,
  type FeeEngineInputs,
  type FeeRecConfig,
  type FeeRecommendation,
} from "./feeRecommend.js";
import { FeeChangeLog, type FeeChangeRecord } from "./feeChangeLog.js";
import { getAlias } from "./aliases.js";
import {
  REBALANCE_HARD_TIMEOUT_MS,
  executeRebalance,
  arrivalPaths,
  landedOn,
  type PaidPath,
  type PeerChannelBefore,
  type RebalanceExecOptions,
  type RebalanceExecParams,
  type RebalanceExecResult,
  type RebalanceSource,
  type RefillHooks,
} from "./rebalance.js";
import {
  getRebalanceRecommendations,
  manualRefillRules,
  type ManualRefillRules,
  type RebalanceRecOptions,
  selectRebalanceRuns,
  type RebalanceRecConfig,
  type RebalanceRecReport,
  type RebalanceRecommendation,
} from "./rebalanceRecommend.js";
import { budgetDayOf, type RebalanceLog, type RebalanceRecord } from "./rebalanceLog.js";
import type { OverridesStore } from "./overrides.js";
import type { EarningsLog } from "./earningsLog.js";
import { getChannelsView } from "./channels.js";
import { getForwardsReport } from "./forwards.js";
import { activeCap, capText, offerFeeCaps, type OfferFeeCaps } from "./leaseCaps.js";
import {
  AUTOPILOT_CONFIG_BOUNDS,
  ConfigValidationError,
  DEFAULT_CONFIG,
  applyPatch,
  rebalanceWindowOpen,
  repairCrossFields,
  sanitizePersistedConfig,
  schedulerIntervalMs,
  validateAutopilotPatch,
  type AutopilotConfig,
} from "./autopilotConfig.js";

export type { AutopilotConfig } from "./autopilotConfig.js";
export { ConfigValidationError } from "./autopilotConfig.js";

/** A manual rebalance with nothing left of today's fee budget: refused
 *  before anything is paid (the API answers 409). */
export class RebalanceBudgetError extends Error {
  constructor(readonly budget: RebalanceBudget) {
    super(
      `today's rebalance fee budget is used up (${budget.spentSats.toLocaleString("en-US")} of ${(budget.budgetSats ?? 0).toLocaleString("en-US")} sat, ` +
        `manual runs included) — raise the daily budget on Autopilot → Rebalancing, or wait until 00:00 UTC`,
    );
    this.name = "RebalanceBudgetError";
  }
}

/** A rebalance payment that may still land, as the Rebalancing tab shows it:
 *  its two channels are left alone until LND says how it ended. */
export interface RefillInFlight {
  targetId: string;
  /** The target's peer alias. */
  alias: string;
  /** The channel it drains (absent on records from before this was kept). */
  sourceId?: string;
  sourceAlias?: string;
  amountSats: number;
  /** Charged to the budget of the day it was sent until it ends. */
  maxFeeSats: number;
  /** When it was sent. */
  at: string;
  via: "autopilot" | "manual";
}

/** A manual refill into or out of a channel whose earlier payment may still
 *  land: refused before anything is sent — the API answers 409. A second
 *  refill through that channel could move twice what was planned; the
 *  rebalance stage never sends one (payRefills), and a click on "Run it" no
 *  longer does either (review of P3). */
export class RefillInFlightError extends Error {
  constructor(
    readonly channelId: string,
    readonly payment: RefillInFlight,
    /** Set when the payment is into another channel of the asked target's
     *  peer (that channel is `channelId`). */
    peerOf?: string,
  ) {
    const what =
      channelId === payment.targetId ? `A payment into ${payment.alias || channelId}` : `A payment out of ${payment.sourceAlias || channelId}`;
    super(
      `${what} is still in flight — LightningMate is waiting to learn how it ended (checked every ${INFLIGHT_REBALANCE_CHECK_MS / 60_000} minutes). ` +
        (peerOf
          ? `It refills the same peer as ${peerOf}: until then no other refill goes toward that peer.`
          : `Until then no other refill moves through that channel.`),
    );
    this.name = "RefillInFlightError";
  }
}

/**
 * A manual refill run from a plan older than the target's last refill (or
 * attempt): refused before anything is sent — the API answers 409 and the
 * Rebalancing tab reloads its plan. The tab loads its plan once; after the
 * autopilot refilled that target, the row's Run button paid a second refill
 * into it at once, valued on the same 14-day outflow as the first (review
 * of P3). A plan made after the last refill still bypasses the cooldown on
 * purpose: an explicit run.
 */
export class StalePlanError extends Error {
  constructor(
    readonly targetId: string,
    /** When the target was last refilled (or tried). */
    readonly lastAt: string,
    /** When the plan the request came from was made. */
    readonly planAt: string,
    /** It was another channel of the target's peer that was refilled: a
     *  refill reaches the peer over any of its channels (REB-2), so the row
     *  describes a peer that is no longer as drained as it reads. */
    readonly peerChannelId?: string,
  ) {
    super(
      peerChannelId
        ? "Another channel of this channel's peer was refilled (or tried) after this plan was made: reload it"
        : "This channel was refilled (or tried) after this plan was made: reload it",
    );
    this.name = "StalePlanError";
  }
}

/**
 * A refill by hand the plan's rules do not allow now (manualRefillRules):
 * refused before anything is sent — the API answers 409 and the Rebalancing
 * tab reloads its plan. Its source may give nothing this minute (it routed
 * out since the plan was made, was sold, is draining, belongs to the
 * target's own peer …), or its target was bought on Magma and is still in
 * its lease (review 2026-11-10, REB-3: nothing about the channels was
 * checked, and a manual refill took a source at 15 % local down to 0.5 %).
 */
export class RefillNotAllowedError extends Error {
  constructor(
    /** The channel the rules refuse: the target, or the first source. */
    readonly channelId: string,
    message: string,
  ) {
    super(message);
    this.name = "RefillNotAllowedError";
  }
}

/** The hold a refill is booked with: the gate's value — never above the
 *  fee the target really charged when the refill was sent. A gate from a
 *  plan made before the fee dropped valued the sats above what they sell
 *  for now, and the fee engine would ramp the fee back up toward that hold
 *  (review of P3). The autopilot's own gate is never above the fee. */
function heldAt(gatePpm: number | null | undefined, targetPpm: number | undefined): number | null | undefined {
  if (gatePpm == null || targetPpm === undefined) return gatePpm;
  return Math.min(gatePpm, targetPpm);
}

/** A fee item for a channel LND doesn't have at that outpoint (applyByHand):
 *  refused before anything is written — the API answers 400. */
export class FeeItemError extends Error {
  constructor(readonly problems: string[]) {
    super(`fee items don't match the node's channels: ${problems.join("; ")}`);
    this.name = "FeeItemError";
  }
}

export interface AutopilotChange {
  id: string;
  alias: string;
  fromPpm: number;
  toPpm: number;
  /** Base fee before and after (msat), when the write set it. */
  fromBaseMsat?: number;
  toBaseMsat?: number;
  /** Why: the engine's main reason (every change is explained in the run
   *  history), or the lease promise kept, or "set by hand". */
  why?: string;
  /** Who wrote it (absent: the fee autopilot, on older runs too). */
  via?: "autopilot" | "lease" | "manual";
  /** A sold channel's lease promise lowered what was asked for. */
  clampedBy?: string;
  ok: boolean;
  error?: string;
  /** Failed the same way as the last attempt on this channel: counted in
   *  the pass's own result, left out of the run history (not news). */
  repeat?: boolean;
}

/** A fee write with what the books need about it (writeFees). */
type FeeWrite = FeeApplyItem & {
  alias: string;
  /** The fee before it (null: LND's fee couldn't be read — on record as
   *  unknown, never as 0). */
  fromPpm: number | null;
  fromBaseMsat: number | null;
  why?: string;
  /** It applies a pin: the operator's fee, like one set by hand. */
  pinned?: boolean;
  /** A step-back from this fee: remembered once LND took it (feeStepBacks). */
  stepBackFromPpm?: number;
  /** …that takes back a probe: remembered apart (feeProbeBacks). */
  probeBack?: boolean;
  /** A no-flow lowering: opens the flow-won episode (flowAnchors). */
  noFlowLowering?: boolean;
  /** It fixes a broken lease promise: retried at every chance, whatever
   *  failed before. */
  leaseBreach?: boolean;
};

/** What the engine recommends for a channel, as a write. Its "why" is the
 *  engine's leading reason — the rule that set the move. */
function recommendationWrite(r: FeeRecommendation): FeeWrite {
  return {
    id: r.channelId,
    transactionId: r.transactionId as string,
    transactionVout: r.transactionVout as number,
    feeRatePpm: r.targetPpm,
    // The engine's base fee (volume-first: 0), never the current one.
    baseFeeMsat: r.recommendedBaseMsat,
    alias: r.alias,
    fromPpm: r.currentPpm,
    fromBaseMsat: typeof r.currentBaseMsat === "number" ? r.currentBaseMsat : null,
    ...(r.reasons?.[0] ? { why: r.reasons[0] } : {}),
    noFlowLowering: r.noFlowLowering,
    leaseBreach: r.leaseCapBreach === true,
    ...(r.pinned ? { pinned: true } : {}),
    ...(r.stepBack ? { stepBackFromPpm: r.currentPpm, ...(r.probeBack ? { probeBack: true } : {}) } : {}),
  };
}

export interface AutopilotRebalance {
  alias: string;
  amountSats: number;
  feeSats: number | null;
  costPpm: number | null;
  ok: boolean;
  error?: string;
  /** Sent, and LND hasn't said how it ended yet: no failure (yet) — the run
   *  counts it as neither applied nor failed, and a later run books it. */
  inFlight?: boolean;
}

export interface AutopilotChannelOpen {
  alias: string;
  sizeSats: number;
  ok: boolean;
  transactionId?: string;
  error?: string;
  /** Failed the same way as the last open of its kind (to that peer, or
   *  this node's own trouble): counted in the pass's own result, left out
   *  of the run history (channelNews). */
  repeat?: boolean;
}

/** One Magma action (order lane or offer upkeep) as the run history shows it. */
export type AutopilotSell = MagmaSellAction;

export interface AutopilotRun {
  at: string;
  attempted: number;
  applied: number;
  failed: number;
  changes: AutopilotChange[];
  rebalances: AutopilotRebalance[];
  channels: AutopilotChannelOpen[];
  sells: AutopilotSell[];
  /** Advertised-max_htlc bucket moves (present on newer runs only). */
  maxHtlc?: MaxHtlcChange[];
  /** Stages that threw. Each stage is isolated: one failing (say the fee
   *  engine) no longer skips the others, Magma offer upkeep included. The
   *  run runOnce returns lists every one; its line in the run history only
   *  those that are news (the same failure again is not). */
  errors?: { stage: string; error: string }[];
  /** This exact line happened this many times in a row (≥ 2): the same fee or
   *  max_htlc changes on the same channels, run after run — kept as one line
   *  (`at` the latest time, `firstAt` the first), not one line each. */
  repeats?: number;
  firstAt?: string;
  /** What a stage did after it was given up for its deadline (e.g. "the
   *  channels stage"): the call it waited on answered late, and what it had
   *  under way then — an open, a refill, a fee write — went through. Never
   *  merged with another line. */
  lateStage?: string;
}

/** Where a stage's items go in a history line (lateStageDone). */
type LateKey = "changes" | "rebalances" | "channels" | "sells" | "maxHtlc";

/**
 * A history line with nothing but fee and max_htlc changes, exactly like the
 * newest line before it, is that line again: it counts up there instead of
 * taking a line of its own. On 22–23 Oct 2026 one max_htlc update LND took
 * but never kept (300,000 → 1,048,576 sat, every 30 min for 19 h) filled 35
 * of the 50 lines and pushed every fee change out (review 2026-10-25).
 * Only successes merge: opens, refills, Magma actions, stage errors, a
 * failed write and anything set by hand always get a line of their own (a
 * click is on the record every time, and a failure again is no news anyway:
 * writeFees and the stages say so).
 */
/**
 * The minimum of an offer the autopilot creates: the engine's smallest
 * viable channel (as far as an order of it can be funded), raised to where
 * the smallest order pays for its channel with the room the upkeep keeps
 * (coveringMinSizeSat) — the write margin's size, else the keep margin's,
 * else the bare accept floor's, whichever an order can be funded AND listed
 * at (`maxOrder`, `listable`: the wallet and caps; what can be listed after
 * the reserve, promised orders and the deploy cap). Before, the create path
 * had no such check: an offer went up whose smallest order — or every order
 * — the lane turned down, and the next run's upkeep raised its minimum or
 * took it off the market again (review 2026-11-10, OFFER-8).
 *
 * A minimum written now gets the write margin's room (as near to it as the
 * capital funds). The keep margin is for a minimum that already stands:
 * measured against it here, a new offer went up whose smallest order paid
 * ×1.17 over the lane's floor, and a fee estimate 18 % higher before the
 * next run turned it down (review of P2, R2-1). With no size that pays the
 * floor and can be funded, no offer — `uncovered` says why. (A pure
 * function: the fall-throughs are reached by no real engine run in the
 * probes, as the engine's own realism check gives up first — review of P2,
 * S20, B5, B16, B17.)
 */
export function newOfferMinimum(
  price: { feeRatePpm: number; baseFeeSats: number },
  acceptFloorSat: number | null,
  serviceFeeRate: number,
  viableSat: number,
  maxOrder: (sizeSat: number) => number,
  listable: (sizeSat: number) => number,
): { minSat: number; uncovered: string | null } {
  let minSat = Math.min(viableSat, maxOrder(viableSat));
  if (!acceptFloorSat || !(minSat > 0)) return { minSat, uncovered: null };
  const want = coveringMinSizeSat(price, acceptFloorSat, serviceFeeRate, (x) => maxOrder(x) >= x && listable(x) >= x);
  if (want) return { minSat: Math.max(minSat, want.sizeSat), uncovered: null };
  if (minSizeCoveringSat(price.feeRatePpm, price.baseFeeSats, acceptFloorSat) > minSat) {
    return {
      minSat: 0,
      uncovered: `no offer listed: at the engine's price (${fmtSat(price.feeRatePpm)} ppm + ${fmtSat(price.baseFeeSats)} sat) no order that can be funded now (up to ${fmtSat(maxOrder(minSat))} sat) pays for opening and closing its channel at today's fee rate (${fmtSat(acceptFloorSat)} sat) — the order lane would turn every order down`,
    };
  }
  return { minSat, uncovered: null };
}

export function withHistoryLine(history: AutopilotRun[], line: AutopilotRun, limit: number): AutopilotRun[] {
  const sig = (r: AutopilotRun): string | null =>
    r.lateStage ||
    (r.rebalances?.length ?? 0) ||
    (r.channels?.length ?? 0) ||
    (r.sells?.length ?? 0) ||
    (r.errors?.length ?? 0) ||
    (r.changes ?? []).some((c) => !c.ok || c.via === "manual") ||
    (r.maxHtlc ?? []).some((m) => !m.ok)
      ? null
      : JSON.stringify([
          (r.changes ?? []).map((c) => [c.id, c.fromPpm, c.toPpm, c.fromBaseMsat ?? null, c.toBaseMsat ?? null, c.via ?? null, c.ok, c.error ?? null]),
          (r.maxHtlc ?? []).map((m) => [m.id, m.fromSat, m.toSat, m.ok, m.error ?? null]),
        ]);
  const prev = history[0];
  const s = sig(line);
  if (prev && s !== null && s === sig(prev)) {
    const merged: AutopilotRun = { ...prev, at: line.at, repeats: (prev.repeats ?? 1) + 1, firstAt: prev.firstAt ?? prev.at };
    return [merged, ...history.slice(1)].slice(0, limit);
  }
  return [line, ...history].slice(0, limit);
}

/** An offer's terms as Amboss has them, or as the engine wants them. */
export interface OfferFields {
  status: string;
  minSizeSats: number;
  maxSizeSats: number;
  totalSizeSats: number;
  availableSats: number;
  feeRatePpm: number;
  baseFeeSats: number;
  minBlockLength: number;
  /** The routing-fee promise for the lease (null: none). */
  feeRateCapPpm: number | null;
  baseFeeCapSats: number | null;
}

/**
 * Who decides what about an offer (a6-ux: manual controls were silently
 * undone — a manual "disable" re-enabled within half an hour, a manual edit
 * repriced or resized at the next run). Two separate things:
 *  - its TERMS: an offer the operator created or edited on Market → Sell (or
 *    took over) is theirs — the autopilot changes none of its terms until the
 *    operator hands it back ("Let the autopilot manage it");
 *  - whether it is LISTED: the operator's last click decides. One they
 *    disabled stays disabled; one they enabled is listed. The only status
 *    the autopilot changes is capital safety's: an offer whose smallest
 *    channel can't be funded is disabled — whoever owns its terms — and
 *    listed again once it can be, since listing it was the last thing the
 *    operator chose. Switching selling on is such a choice too:
 *    every offer disabled then is listed again once it has a price and can be
 *    funded (listOnAt) — the switch-off disables them, so before, switching
 *    back on left each to be enabled by hand. A status click never takes
 *    the terms over: before, a manual ENABLE made the offer "yours", so the
 *    autopilot stopped fixing its lease and promise — and never listed it
 *    again after a capital dip.
 * The cut capital safety makes is given back up to the owner's own terms.
 */
export interface OfferControl {
  /** The operator took the offer's terms over: when, and by doing what. */
  manual?: { since: string; why: string };
  /** The autopilot disabled it because its smallest channel couldn't be
   *  funded — the only disabled offer it enables again once it can be. */
  autoDisabledAt?: string;
  /** The autopilot sent that disable, and Amboss's answer hasn't told yet
   *  whether it landed (written before the flip): the next read of the
   *  offer decides — DISABLED, and it was the autopilot's (autoDisabledAt). */
  autoDisablingAt?: string;
  /** The operator disabled it by hand: it stays disabled until they enable it. */
  disabledByHandAt?: string;
  /** The autopilot took it off the market because Amboss listed it for free
   *  (0 ppm + 0 sat) with no price of its own to put back: it stays disabled
   *  until the operator gives it a price and lists it again. */
  freeDisabledAt?: string;
  /** selling was switched on (when) while the offer was disabled:
   *  the autopilot lists it once it has a price and its smallest channel can
   *  be funded — its terms stay with whoever has them. A click on it ends
   *  this (a disable sticks again), and so does switching selling off. */
  listOnAt?: string;
  /** The autopilot took it off the market below cost (auto-size, its terms
   *  the autopilot's): at today's on-chain fee rate not even its largest
   *  fundable order pays for opening and closing its channel — every order
   *  would be one the order lane turns down. Listed again (terms first) once
   *  one can (capitalStatus). */
  costDisabledAt?: string;
}

/** The last write to an offer (autopilot or manual) and what came of it. */
export interface OfferWrite {
  at: string;
  by: "autopilot" | "manual";
  action: "create" | "update" | "enable" | "disable";
  /** The fields sent, as Amboss names them — for a terms write, all of them
   *  (updateOffer: Amboss resets what an update leaves out). */
  fields: Record<string, number | string>;
  /** Of those, the ones this write changed (a terms update by the autopilot). */
  changed?: string[];
  ok: boolean;
  error?: string;
  /** Re-read afterwards: does Amboss hold every term that was sent? */
  verified?: boolean;
  reason?: string;
}

/** What the engine wants for an offer vs what Amboss has (m3: no silent offer
 *  management — a failing write must be visible, not "managed"). */
export interface OfferSyncEntry {
  offerId: string;
  checkedAt: string;
  amboss: OfferFields;
  /** Null when the autopilot does not manage this offer's terms. */
  wanted: OfferFields | null;
  inSync: boolean;
  differences: string[];
  lastWrite: OfferWrite | null;
  /** Who owns the offer's terms (OfferControl): the operator took it over
   *  (manual), and/or the autopilot disabled it for lack of capital. */
  control?: OfferControl;
  /** It is to be listed again but waits for the autopilot's price: none this
   *  run ("report"), or its lease is one the autopilot doesn't price — which
   *  only the operator can change ("lease", an alert). */
  listingWaits?: "report" | "lease";
  /** Orders smaller than this pay less than their channel's on-chain cost at
   *  today's fee rate: the order lane turns them down. Set where the
   *  autopilot doesn't size the offer (its terms the operator's, or auto-size
   *  off) — an alert and Market → Sell say from which size. */
  turnedDownUnderSat?: number;
}

export interface OfferSyncStatus {
  /** Last time the autopilot compared its wishes with Amboss. */
  at: string | null;
  /** selling on: the autopilot manages the offers. */
  managed: boolean;
  offers: OfferSyncEntry[];
  /** The last time offer upkeep itself failed (Amboss unreachable, …). */
  lastError: { at: string; message: string } | null;
}

/**
 * What a capital cut took from an offer, so it is given back once capital
 * returns. Before, the clamp only ever shrank: one dip (an accepted order's
 * reservation, an LSPS1 order, a pending open) rewrote the operator's max and
 * total for good. `set` is what the cut wrote; when Amboss shows anything
 * else, the offer was changed since (by the operator, or a sale shrank the
 * total) and that part is no longer ours to give back.
 */
interface OfferCut {
  /** The max channel before the cut, and the max the cut wrote. */
  max?: { wish: number; set: number };
  /** The listed liquidity the cut took away, and the total it wrote. */
  listed?: { cutSats: number; setTotal: number };
  at: string;
}

/**
 * A rebalance payment that may still land: recorded (and saved) BEFORE it is
 * sent — so a restart or a crash while it is under way can't lose it — and
 * kept until LND says how it ended (reconcilePendingRebalances), or until it
 * ends while this process is still waiting on it.
 */
interface PendingRebalance {
  id: string;
  targetId: string;
  /** The channel it drains (absent on records from before this was kept). */
  sourceId?: string;
  /** The target's peer alias … */
  alias: string;
  /** … and the source's (absent on records from before this was kept). */
  sourceAlias?: string;
  amountSats: number;
  maxFeeSats: number;
  /** The budget day its maximum fee was charged to: the day it was sent. */
  day: string;
  /** When it was sent (its log record's startedAt). */
  at: string;
  /** Who started it. A manual one (Rebalance tab) is tracked the same way,
   *  so the log shows how it really ended; both count toward the daily
   *  budget at their maximum fee until then. Absent = autopilot (older
   *  records). */
  via?: "autopilot" | "manual";
  /** The target's "sent" counter before it, and what the gate valued it at
   *  (a refill that passed the gate — the autopilot's, or one run by hand
   *  with it): the log record gets them once it lands. */
  targetSentBefore?: number;
  holdPpm?: number;
  /** The target's peer's other channels with us as they stood before it:
   *  the peer chooses which channel the payment arrives on, and the log
   *  record follows the sats (landedOn). */
  peerChannels?: PeerChannelBefore[];
}

interface PersistedState {
  config: AutopilotConfig;
  lastRunAt: string | null;
  perChannelLastApplied: Record<string, string>;
  /** Fee updates that failed, per channel: not retried before `until` (the
   *  engine's guard, via feeCooldown), and the failure — the same one again
   *  is not news for the run history (writeFees). Saved: a restart (every
   *  Umbrel update) no longer sends an update LND keeps refusing once more
   *  at once (review 2026-10-25). */
  perChannelFeeRetry?: Record<string, { until: string; error: string }>;
  perTargetLastRebalanced: Record<string, string>;
  lastChannelOpenAt: string | null;
  /** Set when the open behind lastChannelOpenAt ended unclearly (the peer's
   *  alias): its funding may have been broadcast, so the cooldown runs as
   *  after an open — the note says which open it was. */
  lastChannelOpenUnclear?: string | null;
  /** An automatic open handed to LND and not answered yet (write-ahead, set
   *  right before the call): found at the next channel stage — the process
   *  went down mid-open — it counts as an open that ended unclearly
   *  (validOpening). */
  channelOpening?: OpeningRecord | null;
  /** The channel stage's last Magma comparison (leaveForMagma): reused for
   *  up to MAGMA_HOLD_KEEP_MS when Amboss's public book can't be read
   *  (validHold). */
  magmaHold?: MagmaHold | null;
  /** Since when each channel has had sats to sell without a break, as the
   *  fee stage last looked (noteFeeChannels) — the step-back's hours count
   *  from it — and when that was. */
  feeSellableSince?: Record<string, string>;
  feeSellableCheckedAt?: string | null;
  /** Each channel's last step-back — the fee it stepped back from, the fee
   *  it went back to, when, and how often in a row: the fee engine does not
   *  raise back to it for a while that grows with the count (sanitizeStepBacks,
   *  nextStepBack). */
  feeStepBacks?: Record<string, StepBackRecord>;
  /** The same for a probe that was taken back (a fee tried on a channel that
   *  sells daily): it bounds the next probe only — a raise a rule has
   *  evidence for is not held down by a guess that failed. */
  feeProbeBacks?: Record<string, StepBackRecord>;
  lastSellRepriceAt: string | null;
  /** One-shot: derived sellAutoSize for upgraded installs (see constructor). */
  sellAutoSizeMigrated?: boolean;
  /** One-time flag: bumped installs from the old 60-min default to 30 min. */
  intervalMigrated?: boolean;
  /** One-time flag: lowered the old aggressive fee ceiling (2000 → 1000 ppm). */
  feePolicyMigrated?: boolean;
  /** One-time flag: volume-first nudge — competitive floor + zero base fee. */
  feeVolumeMigrated?: boolean;
  /** One-time flag: pins stored outside the policy's min/max were rewritten
   *  to the fee the engine really gave them (see migrateOutOfRangePins). */
  pinRangeMigrated?: boolean;
  /** Flow-won price memory per channel: an open no-flow lowering episode
   *  (episodeAt) and/or the ppm at which routing last returned (anchor). */
  perChannelFlowAnchor?: Record<string, { episodeAt?: string; anchorPpm?: number; anchorAt?: string }>;
  /** Failed refills per source → target pair ("src>tgt"): that pair backs
   *  off (cooldown × 2^fails, at most ×8); the target's other sources don't
   *  (review a2: one dead route blocked the target for days). */
  perPairRebalanceFails?: Record<string, { fails: number; at: string }>;
  /** Rebalance payments still in flight when we stopped waiting. */
  pendingRebalances?: PendingRebalance[];
  /** Offer sync status (engine's wishes vs Amboss), see OfferSyncStatus. */
  offerSync?: OfferSyncStatus;
  /** Each offer's last price that wasn't free (0 ppm + 0 sat), as read or
   *  written — what is put back when Amboss lists it for free (rememberPrice). */
  offerPrices?: Record<string, { feeRatePpm: number; baseFeeSats: number; at: string }>;
  /** Per offer: what a capital cut took, to give back (see OfferCut). */
  offerCuts?: Record<string, OfferCut>;
  /** Per offer: who owns its terms (see OfferControl). */
  offerControl?: Record<string, OfferControl>;
  /** selling was switched on, and the offer upkeep hasn't read
   *  the offers since: when, and which offers LightningMate's last offer sync
   *  showed disabled at that moment (null: there was no sync to go by) — the
   *  ones to be listed again (OfferControl.listOnAt, applySwitchOn). */
  sellSwitchOn?: { at: string; disabled: string[] | null } | null;
  /** Per offer: where the search for the price it sells at stands
   *  (magmaPricing nextSearch), and the record it learns from: when the offer
   *  was for sale, and at which price (lookedAt). Both are the main run's to
   *  write (runSell); dropped with the offer. */
  offerSearch?: Record<string, PriceSearch>;
  offerPriceLog?: Record<string, PriceSpan[]>;
  /** Per offer: when its price last followed LISTED offers (no sale
   *  history) — the next such step waits LISTED_MOVE_HOLD_MS. On disk, and
   *  dropped with the offer: in memory, every restart let one step come
   *  early, and a deleted offer's entry stayed (review of P2, n1). */
  offerListedMovedAt?: Record<string, string>;
  /** The offer the autopilot created last, until a read of this node's
   *  offers shows it (or OFFER_CREATED_WAIT_MS passed): while Amboss's list
   *  is empty and does not show it yet, no second one is created. Before,
   *  the only gate was "no offer in the list": a list one run behind the
   *  create meant a second CreateOffer — the same capital listed twice
   *  (second review of P2 of the 2026-11 programme, m4). */
  offerCreated?: { id: string; at: string };
  /** The order lane's accept floor as LND's fee estimate last gave it, and
   *  when: while the estimate fails, the floor is this one (saleFeeFloor) —
   *  not the minimum relay fee's. */
  lastSaleFloor?: { at: string; sats: number; feePerVbyte?: number };
  /** Per area: its latest decision and why (decisionNote) — what it did, or
   *  why it did nothing (D16). */
  decisions?: Partial<Record<DecisionArea, AreaDecision>>;
  /** What the main run's last pass did — every pass, the ones that did
   *  nothing too (the run history keeps only those that did something). */
  lastRun?: RunSummary;
  /** "Pause all automation": when, and which switches were on then — what
   *  "Resume" switches back on (selling excepted, see resumeAll). Cleared by
   *  a resume, or once the operator switches anything on by hand. */
  paused?: { at: string; was: AutomationSwitch[] } | null;
  /** Peers that refused an automatic open, by pubkey: each waits out its
   *  back-off, and the size limits its refusal named are met next time
   *  (openPlan.ts). A successful open forgets the record. */
  peerOpenFailures?: Record<string, PeerOpenRecord>;
  /** Peers the operator never wants opened to automatically (Channels →
   *  suggestions), by pubkey. */
  neverOpen?: Record<string, { alias: string; at: string }>;
  history: AutopilotRun[];
}

/** The switches that make the autopilot act on its own — every one of them
 *  "Pause all automation" turns off. */
export const AUTOMATION_SWITCHES = ["enabled", "rebalanceEnabled", "channelEnabled", "maxHtlcEnabled", "sellEnabled"] as const;
export type AutomationSwitch = (typeof AUTOMATION_SWITCHES)[number];

/** Each switch in words, for "… was switched off during the run". */
const SWITCH_WORDS: Record<AutomationSwitch, string> = {
  enabled: "fee automation",
  rebalanceEnabled: "auto-rebalance",
  channelEnabled: "the channel autopilot",
  maxHtlcEnabled: "advertising routable size",
  sellEnabled: "Selling",
};

/**
 * A "Pause all automation" record as it was saved, made safe: only the
 * known switches, each once, and a time that parses — or null. "Resume"
 * switches on exactly what this lists, so a file edited by hand (or left
 * half-written by another version) must not name config keys of its own.
 */
export function sanitizePaused(raw: unknown): { at: string; was: AutomationSwitch[] } | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { at?: unknown; was?: unknown };
  if (typeof r.at !== "string" || !Number.isFinite(Date.parse(r.at))) return null;
  const listed = Array.isArray(r.was) ? r.was : [];
  const was = AUTOMATION_SWITCHES.filter((k) => listed.includes(k));
  return { at: r.at, was };
}

const validTime = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const validSats = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * A switch-on not yet applied, as it was saved, made safe: a time that
 * parses and a list of offer ids — or no list (null: no offer sync to go by,
 * so every offer disabled at the first read is listed). A list that isn't
 * one counts as none; without a time there is no switch-on to apply.
 */
export function sanitizeSellSwitchOn(raw: unknown): { at: string; disabled: string[] | null } | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { at?: unknown; disabled?: unknown };
  if (!validTime(r.at)) return null;
  const disabled = Array.isArray(r.disabled) ? r.disabled.filter((id): id is string => typeof id === "string") : null;
  return { at: r.at, disabled };
}

const validShare = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** The offers' price searches as they were saved, made safe: a level above 0
 *  (the engine puts it on the nearest one its mode has), a last step whose
 *  time parses and a whole `bulk`. One without a level is dropped. */
export function sanitizePriceSearch(raw: unknown): Record<string, PriceSearch> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, PriceSearch> = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const e = (v && typeof v === "object" ? v : {}) as { level?: unknown; moved?: unknown; bulk?: unknown };
    if (!validShare(e.level)) continue;
    const m = (e.moved && typeof e.moved === "object" ? e.moved : {}) as { at?: unknown; dir?: unknown; why?: unknown };
    const step = validTime(m.at) && (m.dir === "up" || m.dir === "down") && typeof m.why === "string";
    const b = (e.bulk && typeof e.bulk === "object" ? e.bulk : {}) as { stockSat?: unknown; level?: unknown; left?: unknown };
    out[id] = {
      level: e.level,
      ...(step ? { moved: { at: m.at as string, dir: m.dir as "up" | "down", why: m.why as string } } : {}),
      ...(validShare(b.stockSat) && validShare(b.level) ? { bulk: { stockSat: b.stockSat, level: b.level, ...(b.left === true ? { left: true as const } : {}) } } : {}),
    };
  }
  return out;
}

/** The offers' price records as they were saved, made safe: the whole
 *  stretches of each, the rest dropped. */
export function sanitizePriceLog(raw: unknown): Record<string, PriceSpan[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const whole = (v: unknown): PriceSpan[] => {
    const s = (v && typeof v === "object" ? v : {}) as Partial<Record<keyof PriceSpan, unknown>>;
    if (!validTime(s.from) || !validTime(s.to) || !validShare(s.share)) return [];
    if (!validSats(s.feeRatePpm) || !validSats(s.baseFeeSats) || !validSats(s.minSat) || !validSats(s.maxSat)) return [];
    const { from, to, feeRatePpm, baseFeeSats, share, minSat, maxSat } = s as PriceSpan;
    return [{ from, to, feeRatePpm, baseFeeSats, share, minSat, maxSat, ...(s.ended === true ? { ended: true as const } : {}) }];
  };
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).flatMap(([id, v]) => (Array.isArray(v) ? [[id, v.flatMap(whole)] as const] : [])));
}

/** An automatic open handed to LND (PersistedState.channelOpening). */
export interface OpeningRecord {
  pubkey: string;
  alias: string;
  sizeSats: number;
  at: string;
}

/** The channel stage's Magma comparison (PersistedState.magmaHold): when it
 *  was made, what it held for Magma (sat) and its note (null: nothing held). */
export interface MagmaHold {
  at: string;
  heldSat: number;
  text: string | null;
}

/** A saved Magma comparison stands this long when Amboss's public book can't
 *  be read; past it nothing is held for Magma (and the note says so). */
export const MAGMA_HOLD_KEEP_MS = 24 * 3_600_000;

/** The shared on-chain lock held this long raises an alert (onchainLockAlerts). */
export const ONCHAIN_LOCK_ALERT_MS = 10 * 60_000;
/** The refill lock held this long by work that can't still be paying raises
 *  an alert (refillLockAlerts). */
export const REFILL_LOCK_ALERT_MS = 10 * 60_000;
/** The refill lock's holder in words while a rebalancing stage given up
 *  for its deadline still waits on its payment (refillBusyWhy). */
const GIVEN_UP_REFILL_WORDS = "a refill of the given-up rebalancing stage is still running — LND hasn't answered";
/** Who holds the refill lock: the rebalancing stage (and whether it was
 *  given up for its deadline since), or a manual refill — since when. */
interface RefillHolder {
  by: "stage" | "manual";
  since: number;
  givenUp: () => boolean;
}

/** A saved write-ahead record, made safe (read where it is used: a damaged
 *  value is no open in flight). */
export function validOpening(raw: unknown): OpeningRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Partial<Record<keyof OpeningRecord, unknown>>;
  if (typeof o.pubkey !== "string" || typeof o.alias !== "string" || !validTime(o.at)) return null;
  const sizeSats = typeof o.sizeSats === "number" && Number.isFinite(o.sizeSats) && o.sizeSats > 0 ? o.sizeSats : 0;
  return { pubkey: o.pubkey, alias: o.alias, sizeSats, at: o.at };
}

/** A saved Magma comparison, made safe (null: none usable). */
export function validHold(raw: unknown): MagmaHold | null {
  if (!raw || typeof raw !== "object") return null;
  const h = raw as Partial<Record<keyof MagmaHold, unknown>>;
  if (!validTime(h.at) || typeof h.heldSat !== "number" || !Number.isFinite(h.heldSat) || h.heldSat < 0) return null;
  if (h.text !== null && typeof h.text !== "string") return null;
  return { at: h.at, heldSat: Math.floor(h.heldSat), text: h.text ?? null };
}

/** Per-id times as they were saved, made safe: only those that parse. */
export function sanitizeTimes(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => validTime(e[1])));
}

/** The areas of the autopilot that keep a "last decision" (D16). */
export type DecisionArea = "fees" | "rebalance" | "channels" | "magma" | "maxHtlc";

/**
 * What an area did with its last chance to act:
 *  - acted: it changed something (a fee, a refill, an open, an offer);
 *  - idle: it looked, and nothing needed doing;
 *  - waiting: there is something to do, held back until a condition passes
 *    (a cooldown, the hours, the budget, the fee rate, the funds);
 *  - deferred: deliberately left for something else (capital left for Magma);
 *  - blocked: it can't act until the operator does something (no Amboss key;
 *    selling on with no offer and auto-pricing off — none will be listed);
 *  - error: it failed (the node or Amboss didn't answer, every attempt failed).
 * Waiting and deferred are information, never failures (D15).
 */
export type DecisionState = "acted" | "idle" | "waiting" | "deferred" | "blocked" | "error";

export interface AreaDecision {
  /** When it was made — the latest time, for a decision made again. */
  at: string;
  state: DecisionState;
  text: string;
  /** The same decision run after run (numbers aside): since when, and how
   *  many times — "waiting ×48 since 08:00", not 48 lines. */
  since?: string;
  repeats?: number;
  /** The area's latest error, kept after the next decision (24 h shown). */
  lastError?: { at: string; text: string };
}

/** Selling without an Amboss key, as its status says it. */
export const NO_AMBOSS_KEY_TEXT = "no Amboss key — connect it in Settings → Amboss: no offer is kept and no order is taken";

/** What the UI shows for an area: its last decision — or that it is off, or
 *  blocked right now (write mode off, no Amboss key), whatever it last did. */
export interface AreaStatus {
  /** "not_run": switched on, and no decision made yet. */
  state: DecisionState | "off" | "not_run";
  text: string;
  /** What the operator must do for it, where a page can lead there:
   *  "amboss_key" — connect (or replace) the Amboss key (SET-4). */
  needs?: "amboss_key";
  /** null: no decision yet (never run since it was switched on). */
  at: string | null;
  since?: string;
  repeats?: number;
  lastError?: { at: string; text: string };
  /** An area that is off or blocked: what it decided while it last ran. */
  last?: AreaDecision;
}

/** One change of an area's decision (the decision log, for diagnostics). */
export interface DecisionLogEntry {
  at: string;
  area: DecisionArea;
  state: DecisionState;
  text: string;
}

/** How many decision changes the decision log keeps (newest first). */
export const DECISION_LOG_KEPT = 500;

/** The main run's last pass in numbers — kept for every pass (the Overview
 *  pairs the run's time with these, never with an older run's counts). */
export interface RunSummary {
  at: string;
  attempted: number;
  applied: number;
  /** Everything that failed in the pass — its fee writes, refills, opens,
   *  offer writes and max_htlc updates, and each stage that threw (errors),
   *  also when that failure is no news for the run history. */
  failed: number;
  feeChanges: { ok: number; failed: number };
  rebalances: { ok: number; failed: number; inFlight: number };
  opens: { ok: number; failed: number };
  sells: { ok: number; failed: number };
  maxHtlc: { ok: number; failed: number };
  /** Stages that threw, by name. */
  errors: string[];
}

/**
 * The fee stage's decision (D16): what it changed — or, when it changed
 * nothing, why, counted over every channel: already where the engine wants
 * it, or held by a guard (the cooldown, the once-a-day pacing of lowerings,
 * a change too small to send, the per-run limit, a pin or an exclusion, an
 * update LND refused). Before, a run that changed nothing left no trace.
 */
export function feeDecision(
  recs: readonly Pick<FeeRecommendation, "alias" | "currentPpm" | "targetPpm" | "wouldApply" | "blockedByGuards">[],
  changes: readonly Pick<AutopilotChange, "alias" | "fromPpm" | "toPpm" | "ok" | "error" | "repeat">[],
  /** The operator's "Max fee changes / run": 0 writes none, ever — the
   *  decision says so instead of "over the per-run limit (next run)". */
  maxPerRun?: number,
): { text: string; state: DecisionState } {
  if (maxPerRun === 0 && changes.length === 0) {
    const held = recs.filter((r) => r.blockedByGuards?.some((g) => /max changes per run/.test(g))).length;
    if (held > 0) {
      return {
        text: `Max fee changes / run is 0 — no fee change is written (${held} channel${held === 1 ? " would" : "s would"} change); raise it to let the autopilot change fees`,
        state: "blocked",
      };
    }
  }
  const ok = changes.filter((c) => c.ok);
  const failed = changes.filter((c) => !c.ok);
  // Every write that failed in the pass — one LND refused the same way as
  // last time included (a `repeat`, left out of the run history only): its
  // own words, LND's reason (review of P7: a repeat read "the same refusal
  // as before", with no reason at all). "LND refused" only when it did (its
  // answer, updateRefusal): a channel skipped because its policy couldn't
  // be read, or a write LND never answered, was "not applied" (review
  // 2026-10-25: both read "LND refused").
  const refused = failed.length;
  const verb = failed.every((c) => /^LND refused/.test(c.error ?? "")) ? "LND refused" : "not applied";
  const refusedText = refused ? `${refused} update${refused === 1 ? "" : "s"} ${verb} (${failed[0].error ?? "failed"})` : "";
  if (ok.length) {
    const shown = ok.slice(0, 3).map((c) => `${c.alias} ${c.fromPpm}→${c.toPpm} ppm`);
    return {
      text:
        `${ok.length} fee update${ok.length === 1 ? "" : "s"} applied: ${shown.join(", ")}${ok.length > 3 ? `, and ${ok.length - 3} more` : ""}` +
        (refusedText ? ` · ${refusedText}` : ""),
      state: "acted",
    };
  }
  if (refused) return { text: refusedText, state: "error" };
  if (recs.length === 0) return { text: "no channel to price (no active channel)", state: "idle" };
  // Why each channel kept its fee: at its target, or the first guard.
  const counts = new Map<string, number>();
  const bump = (why: string) => counts.set(why, (counts.get(why) ?? 0) + 1);
  for (const r of recs) {
    const guard = r.blockedByGuards?.[0];
    if (guard) bump(guardWords(guard));
    else if (r.targetPpm === r.currentPpm) bump("already at their target");
    else bump("other");
  }
  const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([why, n]) => `${n} ${why}`);
  return { text: `no fee needed changing — ${recs.length} channel${recs.length === 1 ? "" : "s"} checked: ${parts.join(", ")}`, state: "idle" };
}

/** A fee guard, as the fee decision counts it. */
function guardWords(guard: string): string {
  if (/cooldown|pacing/.test(guard)) return "held by the cooldown or the once-a-day pacing of lowerings";
  if (/below threshold/.test(guard)) return "a change too small to send";
  if (/max changes per run/.test(guard)) return "over the per-run limit (next run)";
  if (/excluded/.test(guard)) return "excluded by you";
  if (/inactive/.test(guard)) return "inactive";
  if (/last fee update failed/.test(guard)) return "waiting after an update that failed";
  return guard;
}

/** The max_htlc pass's decision (D16). `stopped`: why the pass ended early
 *  (the switch went off, all automation was paused) — what it moved before
 *  still counts; nothing after was sent. */
export function maxHtlcDecision(
  moved: readonly Pick<MaxHtlcChange, "alias" | "ok" | "error">[],
  stopped: string | null = null,
): { text: string; state: DecisionState } {
  const ok = moved.filter((m) => m.ok).length;
  const failed = moved.filter((m) => !m.ok);
  const halt = stopped ? `${stopped} — no further update was sent` : "";
  if (!moved.length) {
    return stopped ? { text: halt, state: "waiting" } : { text: "every channel's advertised size is current — nothing to gossip", state: "idle" };
  }
  // (An update LND took that didn't stick, or one it never answered, was
  // not refused.)
  const verb = failed.every((m) => /^LND refused/.test(m.error ?? "")) ? "refused by LND" : "not applied";
  const refused = failed.length ? `${failed.length} ${verb} (${failed[0].error ?? "failed"})` : "";
  if (!ok) return { text: [refused, halt].filter(Boolean).join(" · "), state: "error" };
  return { text: [`${ok} channel${ok === 1 ? "'s" : "s'"} advertised size moved`, refused, halt].filter(Boolean).join(" · "), state: "acted" };
}

/**
 * When the autopilot itself last changed something: the newest line of the
 * run history with an action that landed and was not the operator's — a fee
 * set or applied by hand on the Fees tab is recorded there too (via
 * "manual"), and the Overview's "Last change by the autopilot 2m ago" said so
 * of it (review of P7). So is a Magma accept or reject the order lane sends
 * for the operator, carrying out a decision they made by hand (via "manual":
 * their reject sent again, their accept completed) — not one of its own
 * (review of P9, final round: the resend of their reject, once Amboss
 * confirmed it, read as the autopilot's latest change). A line whose every
 * attempt failed changed nothing.
 */
export function lastAutopilotActionAt(
  history: readonly Pick<AutopilotRun, "at" | "changes" | "rebalances" | "channels" | "sells" | "maxHtlc">[],
): string | null {
  const landed = (xs: readonly { ok: boolean }[] | undefined) => (xs ?? []).some((x) => x.ok);
  const line = history.find(
    (r) =>
      (r.changes ?? []).some((c) => c.ok && c.via !== "manual") ||
      landed(r.rebalances) ||
      landed(r.channels) ||
      (r.sells ?? []).some((s) => s.ok && s.via !== "manual") ||
      landed(r.maxHtlc),
  );
  return line?.at ?? null;
}

/** Why the offer was just written, for the Magma decision: without it a day of
 *  "repriced offer 00479f19…" lines couldn't be told apart afterwards. */
const offerWriteWhy = (entries: OfferSyncEntry[], offerId: string): string => {
  const why = entries.find((e) => e.offerId === offerId)?.lastWrite?.reason;
  return why ? `: ${why}` : "";
};

/** A sold channel stays open after its lease only if it routes at this yield
 *  or better: about what its capital earns sold again (~5,080 ppm/yr on the
 *  live node's comparison, 2026-10-26). The node's own average alone was no bar:
 *  ~340 ppm/yr there, so 56 sat a month kept a 2M channel out of the market. */
export const SOLD_CHANNEL_KEEP_PPM_YEAR = 5_000;
/** What a managed offer lists moves in steps this big (see offer upkeep) … */
const OFFER_DEPTH_STEP_SATS = 500_000;
/** … and a step, or a window's max at the wallet's limit, stays this far under
 *  what can be funded: the wallet's small moves don't reach it. */
const OFFER_DEPTH_MARGIN_SATS = 50_000;
/** A size floor raised by the mempool stays up this long: fees hovering around
 *  a step moved it up and down all day (20 offer writes in 13 hours, 2026-11-05). */
const OFFER_FLOOR_HOLD_MS = 6 * 3_600_000;
/** How long an offer the autopilot created may be missing from Amboss's list
 *  of this node's offers before another one is created (offerCreated). */
const OFFER_CREATED_WAIT_MS = 6 * 3_600_000;

/** Why the engine would not list the offer this wallet can fund (the state
 *  of its "create" recommendation) — said where the autopilot lists none.
 *  Any other state is an offer it would list. */
const NOT_LISTED_WHY: Partial<Record<MagmaSellRecommendation["state"], string>> = {
  do_not_list_uncompetitive: "at the channel size this wallet can fund, the price that pays for a lease is above what buyers pay for comparable leases",
  do_not_list_unprofitable: "at the channel size this wallet can fund, even the recommended price barely beats routing — the capital is better kept routing",
  market_unknown: "what the market pays isn't known — no sale history and too few comparable listed offers",
};

/** What an offer write did, in the Magma decision ("repriced offer 1a2b…"). */
const OFFER_VERB: Partial<Record<SellActionKind, string>> = {
  reprice: "repriced",
  resize: "resized",
  relist: "topped up",
  terms: "set the standard lease and fee promise of",
  enable: "listed again",
  disable: "disabled",
};

/** Two decisions are the same when only their numbers differ ("1,949,000
 *  sat spendable" vs "1,948,000") — a wait, a deferral, a look that found
 *  nothing, an error. Never an action: each is news of its own (decisionNote). */
const decisionSig = (state: string, text: string): string => `${state}:${text.replace(/\d[\d,.]*/g, "#")}`;

/** Today's rebalance fee budget (UTC day): what was spent — every fee paid,
 *  the autopilot's and manual refills alike, and the maximum fee of every
 *  payment still in flight — and what is left. */
export interface RebalanceBudget {
  day: string;
  /** null: the operator chose no daily limit. */
  budgetSats: number | null;
  spentSats: number;
  /** The part of spentSats that is payments still in flight (at their max fee). */
  inFlightSats: number;
  leftSats: number | null;
  /** When the next day's budget starts (00:00 UTC). */
  resetsAt: string;
}

const HISTORY_LIMIT = 50;

/**
 * How long each unit of work may take before it is given up. LND's gRPC
 * calls carry no deadline (the lightning library builds its clients with
 * fixed options: no per-call deadline, no keepalive), so one call that never
 * answers held the main run's lock — and everything waiting behind it: the
 * next runs, "Run once now", the manual fee writes, the lease-promise check —
 * until a restart (review 2026-10-25, PROBE-HANG). Generous on purpose: they
 * bound "forever", never slow work. Mutable for tests.
 */
export const WORK_DEADLINES_MS = {
  /** A main-run stage (fees, lease promises, channels, Magma offers, max_htlc). */
  stage: 15 * 60_000,
  /** The rebalancing stage: on top of `stage`, each refill it may pay (up to
   *  REBALANCE_HARD_TIMEOUT_MS a payment). */
  perRefill: REBALANCE_HARD_TIMEOUT_MS,
  /** The lease-promise check between runs, a manual Apply or fee set by hand. */
  feeWork: 5 * 60_000,
  /** The in-flight refill check (also the main run's bookkeeping stage). */
  inflightCheck: 5 * 60_000,
  /** The order lane's offer price check and purchase follow-up (its pass
   *  has its own deadline in MagmaDesk). */
  laneWork: 5 * 60_000,
};

/** A unit of work that may be given up (a main-run stage, the lease-promise
 *  check, a manual fee apply, the in-flight refill check, the offer price
 *  check): once given up, nothing it still does may write — stopWhy and every
 *  fee write ask (givenUp). The work itself can't be cancelled: a call that
 *  answers late resumes it, and it finds its scope given up. A scope opened
 *  inside another (the in-flight refill check inside the run's bookkeeping
 *  stage) is given up with it. */
interface WorkScope {
  what: string;
  abandoned: boolean;
  parent: WorkScope | null;
}
const workScope = new AsyncLocalStorage<WorkScope>();

/** The work was given up: it did not finish within its deadline. */
export class WorkDeadlineError extends Error {}

/** `work` in a scope of its own, within `ms`: past it the scope is given up
 *  and the promise rejects (WorkDeadlineError) — the caller frees whatever it
 *  holds; the work goes on without being able to write. */
export function withDeadline<T>(what: string, ms: number, work: () => Promise<T>, onLate?: (value: T, lateMs: number) => void): Promise<T> {
  const scope: WorkScope = { what, abandoned: false, parent: workScope.getStore() ?? null };
  let gaveUpAt = 0;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      scope.abandoned = true;
      gaveUpAt = Date.now();
      reject(new WorkDeadlineError(`${what} did not finish in ${deadlineWords(ms)} — LND or Amboss didn't answer; it was given up`));
    }, ms);
    timer.unref?.();
    workScope.run(scope, work).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
        // Finished after it was given up: what it did then is the caller's
        // to put on record (onLate) — after the give-up was recorded (a
        // macrotask later than the rejection's handlers).
        if (scope.abandoned && onLate) {
          const lateMs = Date.now() - gaveUpAt;
          setImmediate(() => {
            try {
              onLate(v, lateMs);
            } catch (err) {
              console.warn(`[autopilot] recording ${what}'s late result: ${errText(err)}`);
            }
          });
        }
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Whether the work this code runs in NOW has been given up since — asked
 *  later, from anywhere (the refill lock's holder, refillBusyWhy). */
export function givenUpCheck(): () => boolean {
  const scope = workScope.getStore();
  return () => {
    for (let s: WorkScope | null | undefined = scope; s; s = s.parent) if (s.abandoned) return true;
    return false;
  };
}

/** Why the work this code runs in may not write any more (null: it may). */
export function givenUp(): string | null {
  for (let s: WorkScope | null | undefined = workScope.getStore(); s; s = s.parent) {
    if (s.abandoned) return `${s.what} was given up (it did not finish in time)`;
  }
  return null;
}

/** The Magma order lane's cadence (D4): independent of the main run. */
export const ORDER_LANE_INTERVAL_MS = 45_000;
/** The confirmation target of a sold channel's open whose time is running
 *  out (soldChannelOpen): about three blocks. */
export const URGENT_OPEN_CONF_TARGET = 3;
/** How often the order lane reads the listed offers to catch one priced below
 *  what the autopilot set, or listed for free (guardOfferPrices). */
export const OFFER_GUARD_INTERVAL_MS = 2 * 60_000;
/** How long the order lane's accept floor (saleFeeFloorSats) is reused. */
const SALE_FLOOR_TTL_MS = 10 * 60_000;
/** How long the last floor LND's fee estimate gave stands in, unremarked,
 *  for an estimate that fails (saleFeeFloor): past it the lane still goes by
 *  it, and says so with each order it turns down below it (saleFloorNote). */
const SALE_FLOOR_KEEP_MS = 6 * 3_600_000;
/** How often the routing-fee promises of sold channels are checked (D7) —
 *  whatever the autopilot switches say (keepLeasePromisesNow). */
export const LEASE_PROMISE_CHECK_MS = 10 * 60_000;
/** After a fee update on a channel failed (LND refused it, or it couldn't be
 *  sent), the autopilot leaves that channel's fee alone this long — a broken
 *  lease promise excepted (writeFees). */
export const FEE_RETRY_BACKOFF_MS = 6 * 3_600_000;
/** The reason on record for a fee found changed where the books did not see
 *  it (noteFeesSetElsewhere). */
export const FEE_SET_ELSEWHERE = "found at this fee — set outside the app, or by it right before a restart";

/** How long past its time a fee retry entry is kept: only its reason is
 *  left to read then ("the same failure again" is no news). */
export const FEE_RETRY_KEEP_MS = 7 * 86_400_000;

/** The saved fee retry back-off, made safe: entries with a time that parses
 *  and a reason only (feeCooldown and writeFees read them) — none whose
 *  time is FEE_RETRY_KEEP_MS past (they piled up, one per channel that ever
 *  failed, closed ones too: final review 2026-10-25). */
export function sanitizeFeeRetry(raw: unknown, nowMs = Date.now()): Record<string, { until: string; error: string }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, { until: string; error: string }> = {};
  for (const [id, r] of Object.entries(raw as Record<string, unknown>)) {
    const e = (r ?? {}) as { until?: unknown; error?: unknown };
    if (typeof e.until !== "string" || typeof e.error !== "string") continue;
    const until = Date.parse(e.until);
    if (Number.isFinite(until) && until > nowMs - FEE_RETRY_KEEP_MS) out[id] = { until: e.until, error: e.error };
  }
  return out;
}

/** The saved step-back records, made safe: a fee above 0 and a time that
 *  parses, under STEP_BACK_KEEP_DAYS old. (The fee engine reads them and
 *  decides how long each one's memory lasts — stepBackMemoryDays; a record
 *  outlives its memory so that the next step-back is told a repeat.) */
export function sanitizeStepBacks(raw: unknown, nowMs = Date.now()): Record<string, StepBackRecord> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, StepBackRecord> = {};
  const fee = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  for (const [id, r] of Object.entries(raw as Record<string, unknown>)) {
    const e = (r ?? {}) as { fromPpm?: unknown; toPpm?: unknown; count?: unknown; at?: unknown };
    const at = typeof e.at === "string" ? Date.parse(e.at) : NaN;
    if (!fee(e.fromPpm) || !Number.isFinite(at)) continue;
    if (nowMs - at >= STEP_BACK_KEEP_DAYS * 86_400_000) continue;
    out[id] = {
      fromPpm: e.fromPpm,
      at: e.at as string,
      ...(fee(e.toPpm) && e.toPpm < e.fromPpm ? { toPpm: e.toPpm } : {}),
      ...(typeof e.count === "number" && Number.isInteger(e.count) && e.count >= 1 ? { count: Math.min(STEP_BACK_MAX_REPEATS, e.count) } : {}),
    };
  }
  return out;
}

/** The record of a step-back LND took, after the one before it (if any): one
 *  that ended no higher than the last is a repeat — the same price failed
 *  again — and the memory grows with the count (review FEE-11). */
export function nextStepBack(was: StepBackRecord | undefined, fromPpm: number, toPpm: number, at: string): StepBackRecord {
  // (A repeat: the two failed stretches overlap. A test that failed at 110 ppm
  // after one at 360 ppm weeks before is a first failure there — the
  // package's own review, R5: it waited 14 days instead of 7.)
  const repeat = was?.toPpm !== undefined && toPpm <= was.toPpm && fromPpm > was.toPpm;
  return { fromPpm, toPpm, at, count: repeat ? Math.min(STEP_BACK_MAX_REPEATS, (was?.count ?? 1) + 1) : 1 };
}

/** Two looks of the fee stage further apart than this (fee automation was
 *  off, say) start every step-back clock again: nobody saw whether the
 *  channel had sats to sell in between. At least three run intervals. */
export const feeSellableGapMs = (intervalMinutes: unknown): number => Math.max(6 * 3_600_000, 3 * schedulerIntervalMs(intervalMinutes));
/** How often rebalance payments still in flight are asked about between
 *  runs — also with every automation off (a manual one must end on record). */
export const INFLIGHT_REBALANCE_CHECK_MS = 2 * 60_000;
const floor10k = (n: number): number => Math.max(0, Math.floor(n / 10_000) * 10_000);
/** Readable for LND's array errors too: stage errors reach the run history. */
const errText = errorText;
/** How long the Overview's lease benchmark looks at a public-book fetch it
 *  had to start (nothing cached yet) before it answers "being read". */
export const BENCHMARK_WAIT_MS = 750;
/** How long the pages share one read of the Magma report (magmaReportShared). */
export const MAGMA_REPORT_SHARE_MS = 60_000;
/** How many purchase reads run at once. (No cap per pass: every purchase
 *  still followed converges to an end — LND confirms or never knew the
 *  payment, Amboss ends the order — so the set empties; a cap only starved
 *  the oldest ones.) */
const PURCHASE_FOLLOW_PARALLEL = 3;

/** `fn` over `items`, at most `parallel` at a time; one that throws is
 *  skipped (asked again next pass), and none starts once `stop()` says so. */
async function eachBounded<T>(items: T[], parallel: number, stop: () => boolean, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop()) {
      const item = items[next++];
      try {
        await fn(item);
      } catch {
        // can't say right now: the next pass asks again
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, worker));
}

/** `p`'s value if it settles within `ms`, else null (p keeps running). The
 *  timer is unref'd: waiting never keeps the process alive on its own. */
function withinMs<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/** What one offer-upkeep pass may advertise, and the engine's wishes. */
interface OfferCtx {
  /** Largest single channel that can be funded now (and within the caps),
   *  for an offer whose smallest channel is `minSizeSats`. */
  maxOrder: (minSizeSats: number) => number;
  /** Most liquidity such an offer may list at once: whatever orders buy it
   *  out, each one's open (with its own fee and anchor-reserve step) can be
   *  funded (capital.ts listableSat), within the deploy cap's headroom. */
  listable: (minSizeSats: number) => number;
  /** What the capital cap still allows (with `listable` at it, the wallet isn't the limit). */
  capRoomSat: number;
  /** How many offers this node has, listed or not. */
  offersKnown: number;
  /** The capital check after a spend (offerCapitalNow): it only cuts. */
  capitalOnly: boolean;
  /** The engine's price for the offer, and the lease that price is for
   *  (magmaRecommend.ts prices each offer for the lease it carries after the
   *  autopilot's next write). `move`: what the move is, with its numbers;
   *  `why`: that, for one that is no move of the market's or the search's (a
   *  price of nothing, or one under the profit floor, put right) — it waits
   *  for nothing. */
  target: (off: MyOffer) => { fee: number; base: number; moved: boolean; lease: number; listed: boolean; move: string; why?: string } | null;
  /** A sane size window (auto-size): null when the current one is fine. */
  reshape: (off: MyOffer) => { minSizeSats: number; maxSizeSats: number } | null;
  /** The lease the offer should promise (auto-size): its own where buyers
   *  use that one, else the standard — or null (its lease is left alone). */
  lease: (off: MyOffer) => number | null;
  /** The routing-fee promise (D7): every offer the autopilot creates carries
   *  it, and auto-size gives it to every offer it manages. */
  caps: { feeRateCapPpm: number; baseFeeCapSats: number };
  /** The order lane's accept floor now (saleFeeFloorSats): an order paying
   *  less is turned down as below cost. Null: not known this run. */
  acceptFloorSat: number | null;
  /** That floor is LND's fee estimate now — not the last one known while the
   *  estimate fails (saleFeeFloor): an offer taken off the market below cost
   *  is listed again only on a real estimate (coverableNow). */
  acceptFloorLive: boolean;
  /** LND's fee estimate is missing and a rate it gave before stands in (the
   *  engine's `feeEstimateMissing`): auto-size takes no offer's minimum down
   *  on it (ctx.reshape). */
  feeEstimateMissing: boolean;
  /** Liquidity this node's offers upkept before this one list: the sellable
   *  amount is shared — two offers never each list all of it. */
  listedElsewhere: number;
  /** Orders that hold part of an offer and aren't sold yet (waiting for
   *  approval, or taken on and not booked): nothing is topped up or given
   *  back meanwhile. */
  ordersPending: number;
}

/** The capital side of OfferCtx, from one spendable reading. */
function sellable(sp: Spendable, headroomSat: number, maxChannelSats: number): Pick<OfferCtx, "maxOrder" | "listable" | "capRoomSat"> {
  const listable = (minSizeSats: number) => floor10k(Math.min(listableSat(sp, minSizeSats), headroomSat));
  return { listable, capRoomSat: floor10k(headroomSat), maxOrder: (minSizeSats: number) => floor10k(Math.min(listable(minSizeSats), maxChannelSats)) };
}

const fmtSat = (n: number): string => Math.round(n).toLocaleString("en-US");

/**
 * The channel note's word on the peers that refused an open this run: one
 * that refused for good reason waits out its back-off (1, 7, then 30 days);
 * one that only refused the SIZE — it named its minimum or maximum — is
 * tried again next run at a size within it. (Review of P4: the note said
 * "each waits before it is tried again" of both.)
 */
export function refusalNote(refused: readonly { alias: string; days: number; sizeLimit: boolean }[]): string {
  const list = (xs: readonly { alias: string }[]) => xs.map((x) => x.alias).join(", ");
  const waiting = refused.filter((r) => !r.sizeLimit);
  const resized = refused.filter((r) => r.sizeLimit);
  const parts: string[] = [];
  if (waiting.length) {
    const days = [...new Set(waiting.map((r) => r.days))];
    const wait = days.length === 1 ? `${days[0]} day${days[0] === 1 ? "" : "s"}` : "1, 7 or 30 days by how often it refused";
    parts.push(`${list(waiting)} refused an open (${waiting.length === 1 ? "it waits" : "each waits"} ${wait} before it is tried again)`);
  }
  if (resized.length) {
    parts.push(
      `${list(resized)} refused the size — ${resized.length === 1 ? "it is" : "they are"} tried again next run, at a size within the limit ${resized.length === 1 ? "it" : "each"} named`,
    );
  }
  return parts.join(" · ");
}

/** The channel stage's run-history key for failures of this node's own (its
 *  wallet, its chain, its connection) — one line while the cause stays the
 *  same, whichever peer the open was meant for (channelNews). */
const SELF_NEWS_KEY = "self";
/** How long the close list's swap line reuses its ranking (swapTargets). */
export const SWAP_SUGGESTIONS_KEEP_MS = 30 * 60_000;

/** The channel decision when the stage was told to stop (stopWhy). */
const openStopped = (why: string): string => `stopped: ${why} — no open was started`;

/**
 * The status capital safety wants for an offer now, or null for none:
 *  - disabled while its smallest channel can't be funded — whoever owns its
 *    terms (an order it couldn't serve would end in a reject, or worse, a
 *    failed open);
 *  - enabled again once it can be, only when the autopilot itself disabled it
 *    for that reason (it restores the listing the operator chose), or when
 *    the operator switched selling on with it disabled (listOnAt)
 *    — never one the operator disabled since. (Before, every DISABLED offer
 *    was re-enabled within the half hour, a manual "disable" included.)
 * Never without a price: capitalToggle refuses to list an offer at 0 ppm +
 * 0 sat.
 */
function capitalStatus(status: string, fundable: boolean, control: OfferControl, coverable = true): "ENABLED" | "DISABLED" | null {
  if (status === "ENABLED" && !fundable) return "DISABLED";
  if (
    status === "DISABLED" &&
    fundable &&
    (!!control.autoDisabledAt || !!control.listOnAt || !!control.costDisabledAt) &&
    !control.disabledByHandAt &&
    !control.freeDisabledAt &&
    // One taken off the market below cost waits until its orders pay again.
    (!control.costDisabledAt || coverable)
  ) {
    return "ENABLED";
  }
  return null;
}

const fieldsOf = (o: MyOffer): OfferFields => ({
  status: o.status,
  minSizeSats: o.minSizeSats,
  maxSizeSats: o.maxSizeSats,
  totalSizeSats: o.totalSizeSats,
  availableSats: o.availableSats,
  feeRatePpm: o.feeRatePpm,
  baseFeeSats: o.baseFeeSats,
  minBlockLength: o.minBlockLength,
  feeRateCapPpm: o.feeRateCapPpm,
  baseFeeCapSats: o.baseFeeCapSats,
});

const emptyFields = (): OfferFields => ({
  status: "UNKNOWN",
  minSizeSats: 0,
  maxSizeSats: 0,
  totalSizeSats: 0,
  availableSats: 0,
  feeRatePpm: 0,
  baseFeeSats: 0,
  minBlockLength: 0,
  feeRateCapPpm: null,
  baseFeeCapSats: null,
});

const FIELD_LABEL: Record<Exclude<keyof OfferFields, "totalSizeSats">, string> = {
  status: "status",
  minSizeSats: "min channel (sat)",
  maxSizeSats: "max channel (sat)",
  availableSats: "listed liquidity (sat)",
  feeRatePpm: "fee rate (ppm)",
  baseFeeSats: "base fee (sat)",
  minBlockLength: "min lease (blocks)",
  feeRateCapPpm: "routing fee-rate cap (ppm)",
  baseFeeCapSats: "routing base-fee cap (sat)",
};

/** Human-readable mismatches between what Amboss has and what is wanted.
 *  (The total follows from listed + locked, so it is not compared itself.) */
function offerDifferences(have: OfferFields, want: OfferFields | null): string[] {
  if (!want) return [];
  return (Object.keys(FIELD_LABEL) as (keyof typeof FIELD_LABEL)[])
    .filter((k) => have[k] !== want[k])
    .map((k) => `${FIELD_LABEL[k]}: Amboss has ${have[k]}, wanted ${want[k]}`);
}

/** The same terms and status — what an edit changes (the listed liquidity
 *  also moves with every sale, so it is not compared). */
function sameTerms(a: MyOffer, b: MyOffer): boolean {
  const x = fieldsOf(a);
  const y = fieldsOf(b);
  return (Object.keys(x) as (keyof OfferFields)[]).every((k) => k === "availableSats" || x[k] === y[k]);
}

/** The terms that differ between what Amboss has and what is wanted, under
 *  Amboss's names (empty: nothing to change). Only for deciding whether to
 *  write and for saying what changed: a write always sends every term
 *  (fullTerms), as Amboss resets the ones an update leaves out. */
function termsChanges(have: MyOffer, want: OfferFields): string[] {
  const changed: string[] = [];
  if (want.feeRatePpm !== have.feeRatePpm) changed.push("fee_rate");
  if (want.baseFeeSats !== have.baseFeeSats) changed.push("base_fee");
  if (want.minSizeSats !== have.minSizeSats) changed.push("min_size");
  if (want.maxSizeSats !== have.maxSizeSats) changed.push("max_size");
  if (want.minBlockLength !== have.minBlockLength) changed.push("min_block_length");
  if (want.totalSizeSats !== have.totalSizeSats) changed.push("total_size");
  if (want.feeRateCapPpm !== null && want.feeRateCapPpm !== have.feeRateCapPpm) changed.push("fee_rate_cap");
  if (want.baseFeeCapSats !== null && want.baseFeeCapSats !== have.baseFeeCapSats) changed.push("base_fee_cap");
  return changed;
}

/** Every term to send for `want`. A promise the autopilot doesn't set (null)
 *  is the one Amboss has: left out, Amboss would clear it. */
function fullTerms(want: OfferFields, have: MyOffer): OfferTerms {
  return {
    totalSizeSats: want.totalSizeSats,
    minSizeSats: want.minSizeSats,
    maxSizeSats: want.maxSizeSats,
    feeRatePpm: want.feeRatePpm,
    baseFeeSats: want.baseFeeSats,
    minBlockLength: want.minBlockLength,
    feeRateCapPpm: want.feeRateCapPpm ?? have.feeRateCapPpm,
    baseFeeCapSats: want.baseFeeCapSats ?? have.baseFeeCapSats,
    // Not the autopilot's to set — sent back as Amboss has them.
    conditions: have.conditions,
    onchainPriority: have.onchainPriority,
    onchainMultiplier: have.onchainMultiplier,
  };
}

/** Does Amboss hold exactly these terms — every one, the price and the
 *  promise included? Before, only the fields a write had sent were compared:
 *  the write that sent only the caps read back "verified" while Amboss had
 *  reset the fee rate to 0. */
export function termsMatch(read: MyOffer, sent: OfferTerms): boolean {
  return termsMismatch(read, sent).length === 0;
}

/** The terms Amboss holds differently from `sent`, said plainly — the listed
 *  total against `totalRange`: what was sent, or less only where a sale
 *  completed in between (writeTerms says by how much at most). Above it, the
 *  offer advertises capital a cut took out; below it, a raise — a cut given
 *  back — didn't land. */
export function termsMismatch(
  read: MyOffer,
  sent: OfferTerms,
  totalRange: [number, number] = [sent.totalSizeSats, sent.totalSizeSats],
): string[] {
  const conditions = (c: OfferTerms["conditions"]) =>
    c.length ? c.map((x) => `${x.condition} ${x.operator} ${x.value}`).sort().join(", ") : "none";
  const pairs: [string, number | string | null, number | string | null][] = [
    ["fee rate (ppm)", read.feeRatePpm, sent.feeRatePpm],
    ["base fee (sat)", read.baseFeeSats, sent.baseFeeSats],
    ["min channel (sat)", read.minSizeSats, sent.minSizeSats],
    ["max channel (sat)", read.maxSizeSats, sent.maxSizeSats],
    ["min lease (blocks)", read.minBlockLength, sent.minBlockLength],
    ["routing fee-rate cap (ppm)", read.feeRateCapPpm, sent.feeRateCapPpm],
    ["routing base-fee cap (sat)", read.baseFeeCapSats, sent.baseFeeCapSats],
    ["buyer conditions", conditions(read.conditions), conditions(sent.conditions)],
    ["on-chain priority", read.onchainPriority, sent.onchainPriority],
    ["on-chain multiplier", read.onchainMultiplier, sent.onchainMultiplier],
  ];
  const out = pairs.filter(([, have, want]) => have !== want).map(([label, have, want]) => `${label}: Amboss has ${have}, sent ${want}`);
  if (read.totalSizeSats < totalRange[0] || read.totalSizeSats > totalRange[1]) {
    out.push(`listed total (sat): Amboss has ${read.totalSizeSats}, sent ${sent.totalSizeSats}`);
  }
  return out;
}

/** An offer's full terms under the names Amboss uses (for the write record). */
export function ambossFields(p: OfferTerms): Record<string, number | string> {
  const out: Record<string, number | string> = {
    total_size: p.totalSizeSats,
    min_size: p.minSizeSats,
    max_size: p.maxSizeSats,
    fee_rate: p.feeRatePpm,
    base_fee: p.baseFeeSats,
    min_block_length: p.minBlockLength,
  };
  if (p.feeRateCapPpm !== null) out.fee_rate_cap = p.feeRateCapPpm;
  if (p.baseFeeCapSats !== null) out.base_fee_cap = p.baseFeeCapSats;
  if (p.conditions.length) out.conditions = p.conditions.map((c) => `${c.condition} ${c.operator} ${c.value}`).join("; ");
  if (p.onchainPriority !== null) out.onchain_priority = p.onchainPriority;
  if (p.onchainMultiplier !== null) out.onchain_multiplier = p.onchainMultiplier;
  return out;
}

/** Listed for free: no fee rate and no base fee. Never what LightningMate
 *  lists (the engine prices at its profit floor at least; a manual offer
 *  needs a base fee above 0) — Amboss matched such an offer at 0 sats. */
const listedForFree = (o: Pick<MyOffer, "feeRatePpm" | "baseFeeSats">): boolean => o.feeRatePpm <= 0 && o.baseFeeSats <= 0;

/** How soon after a spend outside the main run the offers' capital is
 *  checked (recheckOfferCapital): the spend's own records settle first. */
const OFFER_RECHECK_DELAY_MS = 2_000;

/** Why an offer listed for free was taken off the market (disableFree). */
const FREE_DISABLE_REASON = "Amboss listed it for free (0 ppm + 0 sat), and there is no price of its own to put back";
const FREE_DISABLED_WHY =
  "disabled by the autopilot: Amboss listed it for free (0 ppm + 0 sat) — set its price on Market → Sell, then enable it";

type OfferPrices = NonNullable<PersistedState["offerPrices"]>;

/** A price as stored: two finite, non-negative numbers, not both 0. */
function soundPrice(p: unknown): { feeRatePpm: number; baseFeeSats: number } | null {
  if (!p || typeof p !== "object") return null;
  const { feeRatePpm, baseFeeSats } = p as Record<string, unknown>;
  if (typeof feeRatePpm !== "number" || typeof baseFeeSats !== "number") return null;
  if (!Number.isFinite(feeRatePpm) || !Number.isFinite(baseFeeSats) || feeRatePpm < 0 || baseFeeSats < 0) return null;
  return listedForFree({ feeRatePpm, baseFeeSats }) ? null : { feeRatePpm, baseFeeSats };
}

/**
 * The price memory as loaded: what it holds, if sound — and, for an offer it
 * has nothing for, the last price wanted for it, else the last one read,
 * while not free (0.8.0 kept no memory; its partial writes left offers at
 * 0 ppm + 0 sat half the time, and the run after the upgrade must give such
 * an offer its price back, not take it off the market).
 */
function seedOfferPrices(prices: unknown, sync: OfferSyncStatus | undefined): OfferPrices {
  const out: OfferPrices = {};
  for (const [id, p] of Object.entries(prices && typeof prices === "object" ? (prices as Record<string, unknown>) : {})) {
    const price = soundPrice(p);
    const at = (p as { at?: unknown }).at;
    if (price) out[id] = { ...price, at: typeof at === "string" ? at : new Date(0).toISOString() };
  }
  for (const e of Array.isArray(sync?.offers) ? sync.offers : []) {
    if (!e || typeof e.offerId !== "string" || out[e.offerId]) continue;
    const price = soundPrice(e.wanted) ?? soundPrice(e.amboss);
    if (price) out[e.offerId] = { ...price, at: typeof e.checkedAt === "string" ? e.checkedAt : new Date(0).toISOString() };
  }
  return out;
}

export class Autopilot {
  private readonly dataDir: string;
  private readonly store: JsonStore<PersistedState>;
  private state: PersistedState;
  private timer: NodeJS.Timeout | undefined;
  /** The Magma order lane (every 45 s) — its own timer and its own busy flag,
   *  never the main run's: a slow rebalance payment or Amboss call in the
   *  main run must not delay a buyer's order (D4). */
  private laneTimer: NodeJS.Timeout | undefined;
  /** Asks about rebalance payments still in flight between runs (see
   *  checkInFlightRebalances) — runs whenever writing is possible. */
  private inflightTimer: NodeJS.Timeout | undefined;
  /** Keeps sold channels within their routing-fee promise (D7) every
   *  LEASE_PROMISE_CHECK_MS, whatever the switches say. */
  private leaseTimer: NodeJS.Timeout | undefined;
  /** max_htlc updates LND refused, per channel (runMaxHtlcPass backs off). */
  /** When auto-size last raised an offer's size floor (OFFER_FLOOR_HOLD_MS).
   *  In memory: a restart at worst lets a floor come down early. */
  private readonly offerFloorRaisedAt = new Map<string, number>();
  private offerFloorHeld(id: string): boolean {
    const raised = this.offerFloorRaisedAt.get(id);
    return raised !== undefined && Date.now() - raised < OFFER_FLOOR_HOLD_MS;
  }
  /** When an offer's price last followed LISTED offers (state
   *  offerListedMovedAt), and setting it. */
  private listedMovedAt(id: string): number | undefined {
    const at = Date.parse(this.state.offerListedMovedAt?.[id] ?? "");
    return Number.isFinite(at) ? at : undefined;
  }
  private setListedMovedAt(id: string, at: number): void {
    this.state.offerListedMovedAt = { ...(this.state.offerListedMovedAt ?? {}), [id]: new Date(at).toISOString() };
  }
  /** A listing-based step that was sent and not confirmed (the answer never
   *  came, or the read-back failed): the price sent and when. An offer read
   *  at exactly that price later took the step then — the hold counts from
   *  the send; one read at another price did not, and the step is tried
   *  again. Before, a step Amboss applied without answering started no hold
   *  and the next run took a second one (second review of P2 of the 2026-11
   *  programme, m2). */
  private readonly listedMoveSent = new Map<string, { feeRatePpm: number; baseFeeSats: number; at: number }>();
  /** Until when the next listing-based step of this offer's price waits;
   *  null when it may be taken now. */
  private listedMoveHeldUntil(off: Pick<MyOffer, "id" | "feeRatePpm" | "baseFeeSats">): number | null {
    const sent = this.listedMoveSent.get(off.id);
    if (sent && Date.now() - sent.at >= LISTED_MOVE_HOLD_MS) this.listedMoveSent.delete(off.id);
    else if (sent && sent.feeRatePpm === off.feeRatePpm && sent.baseFeeSats === off.baseFeeSats) {
      this.listedMoveSent.delete(off.id);
      this.setListedMovedAt(off.id, Math.max(sent.at, this.listedMovedAt(off.id) ?? 0));
    }
    const moved = this.listedMovedAt(off.id);
    return moved !== undefined && Date.now() - moved < LISTED_MOVE_HOLD_MS ? moved + LISTED_MOVE_HOLD_MS : null;
  }
  /** A listing-based step was sent: confirmed, the hold starts now; not
   *  confirmed, what was sent is kept for the next read (listedMoveSent). */
  private noteListedMove(id: string, sent: { feeRatePpm: number; baseFeeSats: number }, confirmed: boolean): void {
    if (confirmed) {
      this.setListedMovedAt(id, Date.now());
      this.listedMoveSent.delete(id);
    } else {
      this.listedMoveSent.set(id, { feeRatePpm: sent.feeRatePpm, baseFeeSats: sent.baseFeeSats, at: Date.now() });
    }
  }
  private readonly maxHtlcBackoff = new Map<string, number>();
  /** The last max_htlc update applied per channel: one that didn't take is
   *  not resent every run (runMaxHtlcPass). */
  private readonly maxHtlcLastWrites = new Map<string, { fromSat: number | null; toSat: number }>();
  /** When each channel's max_htlc was last changed: a channel's advertised
   *  size is changed at most once in MAX_HTLC_MIN_INTERVAL_MS (runMaxHtlcPass).
   *  In memory: a restart at worst lets one change come early. */
  private readonly maxHtlcLastChanged = new Map<string, number>();
  /** When a raise of each channel's max_htlc last went through the 6 h
   *  interval (maxHtlc.ts, an urgent raise once in it). */
  private readonly maxHtlcLastUrgentRaise = new Map<string, number>();
  /** Every applied fee change (D15) — what fee outcomes and the elasticity
   *  learner measure; never the run history. */
  readonly feeLog: FeeChangeLog;
  /** The reconciliation of in-flight rebalances under way, if any: the timer
   *  and a main run share it instead of booking the same payment twice. */
  private reconciling: Promise<void> | null = null;
  /** A refill's payments are under way — the rebalance stage's or a manual
   *  one. Its own lock, not the main run's: a manual refill (up to the
   *  150 s hard limit) no longer holds back fees, lease promises, channel
   *  opens or Magma upkeep, and the two can't both pass the budget check. */
  private refilling: RefillHolder | null = null;
  /** Refill payments this process is waiting on right now (their
   *  pendingRebalances entries are write-ahead records, not yet the
   *  reconciliation's to book). */
  private readonly sendingRefills = new Set<string>();
  /** One-shot "run soon after enabling" kicks — tracked so stop() clears them. */
  private readonly kickTimers = new Set<NodeJS.Timeout>();
  /** Per order, the last failed lane action written to the run history —
   *  the same failure again is not news (laneNews). */
  private readonly laneLast = new Map<string, string>();
  /** Per stage, the failure last written to the run history — the same one
   *  again is not news (it counts up on the area's status instead). */
  private readonly stageLast = new Map<string, string>();
  /** Per peer, the last failed automatic open written to the run history —
   *  the same failure again is not news (channelNews). */
  private readonly channelLast = new Map<string, string>();
  private running = false;
  /**
   * Every fee write — the main run's fee stage (and its lease-promise stage),
   * its max_htlc stage (it writes the whole policy back), the lease-promise
   * check between runs, a manual Apply or fee set — takes this lock, not the
   * main run's. Before, the lease check and the manual
   * applies took the main run's own lock: a scheduled run that fired during
   * one was skipped without a trace, "Run once now" answered "busy" with no
   * run under way, and a switch-on's listing run was skipped too (review
   * 2026-10-25, PROBE-LOCK-*). FIFO: the fee stage waits for a manual apply
   * under way; a manual apply or the lease check meeting it busy says so.
   */
  private readonly feeLock = new OnchainMutex();
  /** Per sold channel: its broken lease promise LND refused to restore —
   *  since when, LND's reason (writeFees; cleared once a write takes or the
   *  breach is gone). In memory: the next check finds it again after a restart. */
  private readonly leaseFixFailing = new Map<string, { since: string; error: string; alias: string; why: string; outpoint: string }>();
  /** The suggestions the close list's swap line was last ranked from
   *  (swapTargets), and when. */
  private swapSuggestions: { at: number; list: Promise<SuggestionV2[]> } | null = null;
  /** This process's own open while LND hasn't answered it (openTo): its
   *  write-ahead record is not one a restart left. */
  private openInFlight: OpeningRecord | null = null;
  /** The nodes a channel open is under way to — by the autopilot or by a
   *  click — from the dial to LND's answer (review 2026-11-10, CHAN-7: the
   *  manual route kept a set of its own, so an automatic open to a node a
   *  click was dialing, or the reverse, could fund a second channel). */
  private readonly opensUnderWay = new Map<string, "autopilot" | "manual">();

  /** Take the one open under way to `pubkey`; false when one is (by whom:
   *  `openUnderWayBy`). Released with releaseOpen. */
  claimOpen(pubkey: string, by: "autopilot" | "manual"): boolean {
    const key = pubkey.toLowerCase();
    if (this.opensUnderWay.has(key)) return false;
    this.opensUnderWay.set(key, by);
    return true;
  }
  openUnderWayBy(pubkey: string): "autopilot" | "manual" | null {
    return this.opensUnderWay.get(pubkey.toLowerCase()) ?? null;
  }
  releaseOpen(pubkey: string): void {
    this.opensUnderWay.delete(pubkey.toLowerCase());
  }
  /** When the current main run took its lock (null when idle) — exposed so a
   *  run that takes unusually long is visible, not just a stale lastRunAt. */
  private runningSince: string | null = null;
  /** selling was switched on while a run was under way (the run
   *  kicked for it found that one busy): it runs one more when it ends. */
  private sellSwitchedMidRun = false;
  /** The offers' own lock: the offer capital check after a spend
   *  (offerCapitalNow) and the main run's magma stage take it, so neither
   *  works on the offers while the other does — FIFO, each within its own
   *  deadline. Not the main run's lock: no scheduled run is skipped for a
   *  check (final review 2026-10-25, PROBE-RECHECK-HANG/-LOCK). */
  private readonly offerLock = new OnchainMutex();
  private offerRecheckTimer: NodeJS.Timeout | undefined;
  /** Set by shutdown(): no new run may start, the process is going away. */
  private shuttingDown = false;
  /** The on-chain budget shared with Magma fulfilment and LSPS1 (capital.ts):
   *  one mutex for every open, persisted reservations for promised orders. */
  readonly capital: CapitalLedger;
  /** Magma selling: order journal, lane and manual actions (magmaDesk.ts). */
  readonly magma: MagmaDesk;
  /** Inbound bought on Magma (magmaPurchases.ts): followed after each order
   *  lane pass (followPurchases). */
  readonly purchases: MagmaPurchases;
  /** How long each channel's peer has been offline (channelUptime.ts): the
   *  close list and the close dialog read it. Observed every 10 minutes from
   *  start() — a read, so also on a read-only node. */
  readonly uptime: ChannelUptime;
  /** LightningMate's copy of the transactions close costs are worked out
   *  from (closeTxArchive.ts): LND's wallet forgets a force close's
   *  commitment at its next restart. Kept current every hour from start() —
   *  a read, so also on a read-only node — and by every read of the books. */
  readonly closeTxs: CloseTxArchive;
  /** A purchase follow-up is under way (its own flag, not the lane's). */
  private followingPurchases = false;
  /** Per offer: the status change under way (withOffer). */
  private readonly offerChains = new Map<string, Promise<void>>();
  /**
   * When each area's decision CHANGED — newest first, at most
   * DECISION_LOG_KEPT (review a8: no record of when the autopilot started
   * waiting, or failing). A decision made again only counts up on the area
   * (decisionNote), so this holds months of a quiet node. Its own file, written
   * only on a change: the run state is saved far more often.
   */
  private readonly decisionLogStore: JsonStore<DecisionLogEntry[]>;
  private decisionLogEntries: DecisionLogEntry[];
  /** Whether the stored fee policy carried a balanced level of its own. Policies
   *  saved before that setting existed get the default from the volume
   *  migration in start() — after sanitizing, a filled-in default can no longer
   *  be told apart from a stored value, hence the flag. */
  private readonly policyHadNeutral: boolean;

  constructor(
    dataDir: string,
    private readonly readLnd: AuthenticatedLnd,
    private readonly writeLnd: AuthenticatedLnd | undefined,
    private readonly rebalanceLog: RebalanceLog,
    private readonly overrides: OverridesStore,
    private readonly amboss: AmbossStore,
    /** Completed Magma sales are booked here and their service fee enqueued
     *  (paid in the background) — by the order desk, once a sale settles. */
    earnings: EarningsLog,
    serviceFees: ServiceFeeLedger,
    /** LN+ reputation cache — optional; without it peer picking is graph-only. */
    private readonly lnplus?: LnPlusStore,
    /** Shared with LSPS1 (index.ts). A private one when not given (tests). */
    capital?: CapitalLedger,
  ) {
    this.dataDir = dataDir;
    this.store = new JsonStore<PersistedState>(dataDir, "autopilot.json");
    this.capital = capital ?? new CapitalLedger();
    this.magma = new MagmaDesk({
      dataDir,
      readLnd,
      writeLnd,
      amboss,
      capital: this.capital,
      earnings,
      serviceFees,
      config: () => {
        const c = this.state.config;
        return {
          sellEnabled: c.sellEnabled,
          sellMaxChannelSats: c.sellMaxChannelSats,
          sellMaxDeploySats: c.sellMaxDeploySats,
          sellReserveSats: c.sellReserveSats,
        };
      },
      saleFloorSats: () => this.saleFeeFloorSats(),
      saleFloorNote: () => this.saleFloorNote(),
      soldChannelClose: () => this.soldChannelClose(),
      soldChannelOpen: (urgent) => this.soldChannelOpen(urgent),
      offerPrices: () => this.knownOfferPrices(),
      soldRoutingFee: (buyerPubkey) => this.soldRoutingFee(buyerPubkey),
    });
    initMagmaHistory(dataDir);
    this.purchases = new MagmaPurchases(dataDir);
    this.uptime = new ChannelUptime(dataDir);
    this.closeTxs = new CloseTxArchive(dataDir);
    this.feeLog = new FeeChangeLog(dataDir);
    this.decisionLogStore = new JsonStore<DecisionLogEntry[]>(dataDir, "decision-log.json");
    const logged = this.decisionLogStore.read([]);
    this.decisionLogEntries = Array.isArray(logged) ? logged.slice(0, DECISION_LOG_KEPT) : [];
    this.state = this.store.read({
      config: DEFAULT_CONFIG,
      lastRunAt: null,
      perChannelLastApplied: {},
      perTargetLastRebalanced: {},
      lastChannelOpenAt: null,
      lastSellRepriceAt: null,
      history: [],
    });
    // Must be read BEFORE the defaults are merged in below. Otherwise every
    // upgraded install looks as if it had already chosen a value — which is
    // exactly the bug 0.7.6 shipped: the default `true` landed first, the
    // migration further down never fired, and upgrading switched auto-sizing on
    // for operators who had deliberately left auto-pricing off.
    const persistedHadAutoSize = Object.prototype.hasOwnProperty.call(
      this.state.config ?? {},
      "sellAutoSize",
    );
    const storedPolicy = (this.state.config as { policy?: { neutralPpm?: unknown } | null } | undefined)?.policy;
    this.policyHadNeutral = storedPolicy?.neutralPpm != null;
    // Merge in newly added defaults AND bring every stored value into range:
    // older versions saved whatever the API was sent (a 40,000-min interval,
    // "false" as a string, policy: null). Clamp what can be clamped, default
    // what can't, and say so in the log.
    const { config, repairs } = sanitizePersistedConfig(this.state.config);
    this.state.config = config;
    this.reportRepairs(repairs);
    // The price memory, sound — and seeded on the upgrade from 0.8.0 (which
    // kept none): each offer's last wanted price, else its last read, while
    // not free. Its partial writes left offers at 0 ppm + 0 sat half the time;
    // without this the first run would take such an offer off the market
    // instead of giving it its price back.
    this.state.offerPrices = seedOfferPrices(this.state.offerPrices, this.state.offerSync);
    this.state.history = Array.isArray(this.state.history) ? this.state.history : [];
    // What "Resume" may switch on: the known switches only (sanitizePaused).
    this.state.paused = sanitizePaused(this.state.paused);
    // The switch-on and the price searches too: read by the offer upkeep and
    // the engine, a value left half-written must not throw there.
    this.state.sellSwitchOn = sanitizeSellSwitchOn(this.state.sellSwitchOn);
    this.state.offerSearch = sanitizePriceSearch(this.state.offerSearch);
    this.state.offerPriceLog = sanitizePriceLog(this.state.offerPriceLog);
    this.state.offerListedMovedAt = sanitizeTimes(this.state.offerListedMovedAt);
    // The last real accept floor: kept only whole (a time and a floor above 0).
    const lastFloor = this.state.lastSaleFloor as { at?: unknown; sats?: unknown } | null | undefined;
    if (
      lastFloor !== undefined &&
      !(typeof lastFloor?.at === "string" && Number.isFinite(Date.parse(lastFloor.at)) && typeof lastFloor.sats === "number" && Number.isFinite(lastFloor.sats) && lastFloor.sats > 0)
    ) {
      delete this.state.lastSaleFloor;
    } else if (this.state.lastSaleFloor) {
      // The fee rate it came from (the engine's costs while the estimate
      // fails): a number above 0, or none.
      const rate = (this.state.lastSaleFloor as { feePerVbyte?: unknown }).feePerVbyte;
      if (!(typeof rate === "number" && Number.isFinite(rate) && rate > 0)) delete this.state.lastSaleFloor.feePerVbyte;
    }
    // Upgrading to the fee-change log: the fee changes still in the run
    // history move into it (once), so what was measurable stays measurable.
    this.feeLog.seed(
      this.state.history.flatMap((run) =>
        (run.changes ?? [])
          .filter((c) => c.ok && typeof c.fromPpm === "number" && typeof c.toPpm === "number")
          .map(
            (c): FeeChangeRecord => ({
              at: run.at,
              channelId: c.id,
              alias: c.alias,
              fromPpm: c.fromPpm,
              toPpm: c.toPpm,
              fromBaseMsat: c.fromBaseMsat ?? null,
              toBaseMsat: c.toBaseMsat ?? null,
              via: c.via ?? "autopilot",
              ...(c.why ? { why: c.why } : {}),
            }),
          ),
      ),
    );
    this.state.perChannelLastApplied ??= {};
    this.state.perChannelFeeRetry = sanitizeFeeRetry(this.state.perChannelFeeRetry);
    // The step-back's clocks and memories too: the fee engine reads them.
    this.state.feeSellableSince = sanitizeTimes(this.state.feeSellableSince);
    this.state.feeSellableCheckedAt = validTime(this.state.feeSellableCheckedAt) ? this.state.feeSellableCheckedAt : null;
    this.state.feeStepBacks = sanitizeStepBacks(this.state.feeStepBacks);
    this.state.feeProbeBacks = sanitizeStepBacks(this.state.feeProbeBacks);
    this.state.perTargetLastRebalanced ??= {};
    // Today's rebalance spend is read from the rebalance log now
    // (rebalanceBudget) — the separate counter is gone.
    delete (this.state as { perDayRebalanceSpend?: unknown }).perDayRebalanceSpend;
    // So is the per-target fail count from before the back-off was kept per
    // source → target pair (0.7.x): never added to since, it was cleared only
    // by a success — a target with 3 old fails waited 8× its cooldown for
    // good (review 2026-10-25). The pairs back off now.
    delete (this.state as { perTargetRebalanceFails?: unknown }).perTargetRebalanceFails;
    // Sizing used to ride along with auto-pricing. Upgrading must keep exactly
    // the behaviour an install had, so one-shot:
    //   - config from before the switch existed: inherit auto-pricing's value;
    //   - config written by 0.7.6, whose broken migration forced sizing ON even
    //     with pricing OFF: undo that, and ONLY in that direction. The repair may
    //     switch automation off, never on, so it cannot overturn an operator who
    //     deliberately turned sizing off.
    // Persisted immediately so a restart cannot re-derive it after the operator
    // has since made an explicit choice.
    if (!this.state.sellAutoSizeMigrated) {
      const c = this.state.config;
      if (!persistedHadAutoSize) c.sellAutoSize = c.sellAutoReprice;
      else if (c.sellAutoSize && !c.sellAutoReprice) c.sellAutoSize = false;
      this.state.sellAutoSizeMigrated = true;
      this.store.write(this.state);
    } else if (repairs.length > 0) {
      this.store.write(this.state);
    }
    // What priced an offer up to 0.10.1 — a level that only sales raised, and
    // the clocks of a base fee that followed other listings' median: nothing
    // reads them any more (the search per offer, offerSearch, took over).
    for (const gone of [
      "sellAdaptiveLevel",
      "lastSellFilledCount",
      "lastSellFillAt",
      "adaptiveRatchetMigrated",
      "lastSellAdaptiveAdjustAt",
      "offerBaseMoves",
      "offerBaseMovedAt",
    ])
      delete (this.state as unknown as Record<string, unknown>)[gone];
  }

  /** Whether writing to the node is possible at all. */
  get canWrite(): boolean {
    return !!this.writeLnd;
  }

  /** Cooldown view for the fee-recommendation dry-run (read-only) — with the
   *  channels whose last fee update failed and when they are tried again. */
  feeCooldown(): CooldownInput {
    const now = Date.now();
    const retryAfter: Record<string, string> = {};
    for (const [id, r] of Object.entries(this.state.perChannelFeeRetry ?? {})) if (Date.parse(r.until) > now) retryAfter[id] = r.until;
    // The step-back's clocks as the fee stage last saw them — none when that
    // is too long ago to say (the next look starts them again).
    const looked = Date.parse(this.state.feeSellableCheckedAt ?? "");
    const recent = Number.isFinite(looked) && now - looked <= feeSellableGapMs(this.state.config.intervalMinutes);
    return {
      lastApplied: this.state.perChannelLastApplied,
      cooldownHours: this.state.config.cooldownMinutes / 60,
      retryAfter,
      sellableSince: recent ? { ...(this.state.feeSellableSince ?? {}) } : {},
      stepBacks: sanitizeStepBacks(this.state.feeStepBacks, now),
      probeBacks: sanitizeStepBacks(this.state.feeProbeBacks, now),
    };
  }

  /** Map the autopilot's existing policy onto the v2 engine, so v2 honours the
   *  user's own min/max/step/anti-churn caps instead of its wider defaults. */
  feeV2Overrides(): Partial<FeeRecConfig> {
    const p = this.state.config.policy;
    return {
      minPpm: p.minPpm,
      maxPpm: p.maxPpm,
      // Only override when set — an old persisted policy lacks these newer fields
      // and we must not clobber the engine defaults with undefined.
      ...(p.neutralPpm != null ? { neutralPpm: p.neutralPpm } : {}),
      ...(p.protectPpm != null ? { protectPpm: p.protectPpm } : {}),
      ...(p.safetyMargin != null ? { safetyMargin: p.safetyMargin } : {}),
      ...(p.noFlowRatchetSteps != null ? { noFlowRatchetSteps: p.noFlowRatchetSteps } : {}),
      ...(p.exploreLowerModifier != null ? { exploreLowerModifier: p.exploreLowerModifier } : {}),
      baseFeeMsat: p.baseFeeMsat,
      stepPpm: p.step,
      minChangePpm: p.minChangePpm,
      maxChangesPerRun: this.state.config.maxChangesPerRun,
      floorAboveMax: this.state.config.feeFloorAboveMax === true,
    };
  }

  /** Non-stale flow-won prices (channelId → ppm at which routing last returned
   *  after a no-flow lowering) for the fee engine. Demand shifts, so anchors
   *  older than 60 days are ignored. */
  flowAnchors(): Map<string, number> {
    const out = new Map<string, number>();
    const cutoff = Date.now() - 60 * 86_400_000;
    for (const [id, s] of Object.entries(this.state.perChannelFlowAnchor ?? {})) {
      if (s.anchorPpm != null && s.anchorAt && new Date(s.anchorAt).getTime() >= cutoff) {
        out.set(id, s.anchorPpm);
      }
    }
    return out;
  }

  /** Map the user's rebalance settings onto the recommender's gate: every
   *  one of them binds (review a2: three settings on the tab reached
   *  nothing). econRatio is "spend up to this share of what refilled
   *  liquidity earns" — the gate's profitShare. */
  rebalanceRecOverrides(): Pick<RebalanceRecConfig, "profitShare" | "minExpectedNetProfitSats" | "maxPaybackDays" | "maxRebalanceAmountPerChannel"> {
    const p = this.state.config.rebalancePolicy;
    return {
      profitShare: p.econRatio,
      minExpectedNetProfitSats: p.minNetProfitSats,
      maxPaybackDays: p.maxPaybackDays,
      maxRebalanceAmountPerChannel: p.maxAmountSats,
    };
  }

  /** What the engine needs to mirror the autopilot's actual behaviour: the price
   *  mode, where each offer's search for its price stands AND the capital caps,
   *  so the recommended size window can never exceed
   *  what the autopilot would really be willing to serve. Without the caps the
   *  Market page would advertise a size the autopilot then silently refuses. */
  /**
   * The ONE place the Magma engine's inputs are built — the Market page, the
   * autopilot's own offer upkeep and LSPS1 pricing all call the engine with
   * exactly these. (The autopilot used to pass only the pricing level: it
   * priced and sized with the engine's defaults — a 250k reserve, a 10M max —
   * while the page used the operator's caps, so it could refuse to list an
   * offer the page recommended.)
   */
  magmaOverrides(): {
    sellPricingMode: PricingMode;
    autoPrice: boolean;
    priceSearch: Record<string, PriceSearch>;
    priceLog: Record<string, PriceSpan[]>;
    lookGapMs: number;
    maxSellSizeSat: number;
    onchainReserveSat: number;
    offerFeeCaps: OfferFeeCaps;
    autoSizeLease: boolean;
    autoRelist: boolean;
    operatorOfferIds: string[];
    heldFloorOfferIds: string[];
    windowsHeld: boolean;
    lastKnownFeePerVbyte: number | null;
  } {
    const c = this.state.config;
    return {
      sellPricingMode: c.sellPricingMode,
      autoPrice: c.sellEnabled && c.sellAutoReprice,
      priceSearch: this.state.offerSearch ?? {},
      priceLog: this.state.offerPriceLog ?? {},
      lookGapMs: feeSellableGapMs(c.intervalMinutes),
      // A channel bigger than the whole deploy budget can never be served, so the
      // effective ceiling is the smaller of the two.
      maxSellSizeSat: Math.max(0, Math.min(c.sellMaxChannelSats, c.sellMaxDeploySats)),
      onchainReserveSat: c.sellReserveSats,
      offerFeeCaps: this.offerFeeCaps(),
      // Auto-size (and selling) manages every offer whose terms aren't the
      // operator's: its size window, and a lease no order uses, are the
      // upkeep's to write — the engine prices the offer for both.
      autoSizeLease: c.sellEnabled && c.sellAutoSize,
      autoRelist: c.sellAutoRelist,
      operatorOfferIds: Object.entries(this.state.offerControl ?? {})
        .filter(([, control]) => !!control.manual)
        .map(([id]) => id),
      heldFloorOfferIds: [...this.offerFloorRaisedAt.keys()].filter((id) => this.offerFloorHeld(id)),
      windowsHeld: this.magma.ordersPending() > 0,
      // The on-chain fee rate LND last gave (saleFeeFloor): while its estimate
      // fails, the engine costs a channel at this one — as the order lane's
      // floor does — not at 1 sat/vB (review 2026-11-10, OFFER-13).
      lastKnownFeePerVbyte: this.state.lastSaleFloor?.feePerVbyte ?? null,
    };
  }

  /** The routing-fee promise every offer of this node carries (D7, see
   *  leaseCaps.ts) — from the fee policy, so the fee autopilot never has to
   *  break it in normal operation. */
  offerFeeCaps(): OfferFeeCaps {
    return offerFeeCaps(this.state.config.policy);
  }

  /** The peers the operator never wants opened to automatically. */
  neverOpenPeers(): Record<string, { alias: string; at: string }> {
    return { ...(this.state.neverOpen ?? {}) };
  }

  /** Mark a peer "never open automatically" (or allow it again). The
   *  channel stage skips it; opening to it by hand is still the operator's. */
  setNeverOpen(pubkey: string, never: boolean, alias = ""): void {
    const list = (this.state.neverOpen ??= {});
    if (never) list[pubkey] = { alias, at: new Date().toISOString() };
    else delete list[pubkey];
    this.persist();
  }

  /** Where channel leases come from (leases.ts): every channel sold through
   *  Magma or LSPS1 (the capital ledger), the inbound bought on Magma, and
   *  the sales Amboss last listed with a running lease (kept on disk). */
  leaseSources(): LeaseSources {
    return {
      soldLeases: this.capital.soldLeases(),
      purchases: this.purchases.list(),
      ambossRunning: this.magma.runningLeasesOnAmboss(),
      ambossListedAt: this.magma.runningLeasesListedAt(),
    };
  }

  /** The same, with Amboss's listing asked again first when it is more than
   *  an hour old (an Amboss key set) — for the close list and a close, which
   *  must not offer or perform a close inside a lease Amboss knows of. Waits
   *  a few seconds for Amboss at most (MagmaDesk.runningLeasesFresh). */
  async leaseSourcesFresh(): Promise<LeaseSources> {
    await this.magma.runningLeasesFresh();
    return this.leaseSources();
  }

  /** Sell caps shared with LSP mode — one capital budget across both demand sources. */
  sellCaps(): { maxChannelSats: number; reserveSats: number; maxDeploySats: number } {
    return {
      maxChannelSats: this.state.config.sellMaxChannelSats,
      reserveSats: this.state.config.sellReserveSats,
      maxDeploySats: this.state.config.sellMaxDeploySats,
    };
  }

  /** The on-chain reserve the operator's settings keep — the larger of the
   *  channel-open and the sell reserve: what an on-chain send is warned
   *  about dipping into (onchain.ts previewSend). */
  onchainReserveSetting(): number {
    const c = this.state.config;
    return Math.max(c.channelReserveSats, c.sellReserveSats);
  }

  /** A completed LSPS1 sale, surfaced as a run-history entry so it shows up in
   *  the history and the Overview digest like any other capital action. */
  recordExternalSell(orderId: string, sizeSats: number, transactionId: string): void {
    // Its channel has just been opened from the wallet the offers list.
    this.recheckOfferCapital();
    this.state.history = withHistoryLine(
      this.state.history,
      {
        at: new Date().toISOString(),
        attempted: 1,
        applied: 1,
        failed: 0,
        changes: [],
        rebalances: [],
        channels: [],
        sells: [{ orderId: `lsps1:${orderId}`, action: "open", sizeSats, ok: true, transactionId }],
      },
      HISTORY_LIMIT,
    );
    this.persist();
  }

  /** Per-channel learned fee elasticity modifiers — measured from the
   *  fee-change log (D15), never the run history; only channels whose
   *  evidence passes the learner's gate (outcomes.ts) get one. */
  async feeElasticityModifiers(): Promise<Map<string, number>> {
    try {
      const el = await getFeeElasticity(this.readLnd, this.feeLog.all());
      this.logChange("elasticity", null);
      return new Map([...el].map(([id, e]) => [id, e.modifier]));
    } catch (err) {
      // The fee engine works without it (no channel gets a learned
      // modifier) — said in the log once, not every run (it was silent).
      this.logChange("elasticity", `[autopilot] fees: the elasticity learner couldn't read the forwards (${errText(err)}) — fees are set without it`);
      return new Map();
    }
  }

  /** What was last logged per key: a failure is logged when it starts or
   *  changes, not on every run while it lasts (null: none now). */
  private readonly loggedProblems = new Map<string, string>();
  private logChange(key: string, text: string | null): void {
    if (text === null) {
      this.loggedProblems.delete(key);
      return;
    }
    const sig = text.replace(/\d[\d,.]*/g, "#");
    if (this.loggedProblems.get(key) === sig) return;
    this.loggedProblems.set(key, sig);
    logLine("warn", text);
  }

  /** Every applied fee change (for the outcomes report). */
  feeChanges(): FeeChangeRecord[] {
    return this.feeLog.all();
  }

  /** Public, serializable view for the API. */
  getState() {
    return {
      canWrite: this.canWrite,
      config: this.state.config,
      /** Allowed range of every numeric setting — the UI mirrors these. */
      bounds: AUTOPILOT_CONFIG_BOUNDS,
      /** What the deploy cap still lets Magma sell: the cap less what is
       *  deployed and what accepted orders hold — the offer upkeep's
       *  headroom (the close list's Magma hint is never more). */
      sellDeployRoomSat: Math.max(0, this.state.config.sellMaxDeploySats - this.capital.deployedSat() - this.capital.reservedSat()),
      /** Sold Magma channels still open after their lease, and this node's
       *  coins in them: they count against the deploy cap until closed
       *  (review 2026-11-10, LANE-7). */
      sellAfterLease: this.magma.afterLease(),
      lastRunAt: this.state.lastRunAt,
      /** The main run in progress, if any: since when. */
      runningSince: this.runningSince,
      /** The Magma order lane: when it last ran, and whether that worked. */
      magmaLane: this.magma.laneStatus(),
      /** Per area, the latest decision and why (raw, as stored). */
      decisions: this.state.decisions ?? {},
      /** Per area, what the UI shows: the last decision, or off / blocked. */
      status: this.areaStatus(),
      /** The main run's last pass in numbers, no-op passes too. */
      lastRun: this.state.lastRun ?? null,
      /** When the autopilot last changed something itself (lastActionAt):
       *  a run, the order lane, a sold channel's fee promise kept — never a
       *  fee set or applied by hand — null: nothing on record. */
      lastActionAt: lastAutopilotActionAt(this.state.history),
      /** "Pause all automation" in force: since when, and what was on. */
      paused: this.state.paused ?? null,
      /** Today's rebalance fee budget — autopilot and manual runs together. */
      rebalanceBudget: this.rebalanceBudget(),
      // Only surface runs that did something; hide any older "0 applied" no-ops.
      // Normalise older persisted runs that predate newer arrays.
      history: this.state.history
        .filter((r) => (r.attempted ?? 0) > 0)
        .slice(0, 20)
        .map((r) => ({
          ...r,
          changes: r.changes ?? [],
          rebalances: r.rebalances ?? [],
          channels: r.channels ?? [],
          sells: r.sells ?? [],
          maxHtlc: r.maxHtlc ?? [],
        })),
    };
  }

  /** Begin scheduling if enabled and writing is possible. */
  start(): void {
    // One-time: move installs still on the old 60-min default onto the new 30-min
    // default. Deliberate non-default intervals are left untouched.
    if (!this.state.intervalMigrated) {
      if (this.state.config.intervalMinutes === 60) this.state.config.intervalMinutes = 30;
      this.state.intervalMigrated = true;
      this.persist();
    }
    // One-time: lower the old aggressive fee ceiling so the volume-first engine
    // isn't capped by a stale 2000 ppm policy from before the rework.
    if (!this.state.feePolicyMigrated) {
      if (this.state.config.policy.maxPpm >= 2000) this.state.config.policy.maxPpm = 1000;
      this.state.feePolicyMigrated = true;
      this.persist();
    }
    // One-time: bias existing installs toward volume — a competitive fee floor and
    // a zero base fee (base fee deters LND path-finding the most). Only nudges
    // stale high defaults down; a user who set something lower is left alone.
    if (!this.state.feeVolumeMigrated) {
      const p = this.state.config.policy;
      if (p.minPpm >= 50) p.minPpm = 25;
      if (p.baseFeeMsat >= 1000) p.baseFeeMsat = 0;
      // A policy from before the balanced level existed gets the default one,
      // as it always did. Sanitizing already filled it in, but clamped to the
      // OLD floor (the default may sit below a floor this migration just lowered).
      if (!this.policyHadNeutral) p.neutralPpm = DEFAULT_POLICY.neutralPpm;
      // (The newer behaviour knobs and a missing daily budget are filled with
      // their defaults by sanitizePersistedConfig; a null budget now means an
      // explicit "no limit".)
      this.state.feeVolumeMigrated = true;
      this.persist();
    }
    // The migrations above move the fee range on their own and can leave the
    // balanced level outside it — which would make every later save that
    // touches the fee range fail. Repair, say so, and keep it.
    const repairs = repairCrossFields(this.state.config);
    this.reportRepairs(repairs);
    if (repairs.length > 0) this.persist();
    // After the policy's own migrations: a pin is checked against the range
    // the engine would have clamped it to.
    this.migrateOutOfRangePins();
    this.reschedule();
    this.startOrderLane();
    // Whether LND lists its peers to the write client at all (peers:read):
    // without it no channel can be opened, and the channel and Magma areas
    // say so from the start — not first when an order is turned down for it.
    if (this.writeLnd && !this.shuttingDown) void checkPeerListing(this.writeLnd);
    // Offline durations accrue whatever the switches say (a read); so does
    // the copy of the close transactions the books need (a read too).
    if (!this.shuttingDown) {
      this.uptime.start(this.readLnd);
      this.closeTxs.start(this.readLnd);
    }
  }

  /**
   * The Magma order lane runs whenever writing is possible — not only while
   * selling is on: an order this node already took on (a held payment) must
   * always end settled or refunded. Idle passes cost nothing (no key, or
   * selling off and nothing in flight: no network call at all).
   */
  private startOrderLane(): void {
    if (this.laneTimer || this.shuttingDown || !this.canWrite) return;
    // The timers outside any work scope, like kick's.
    workScope.exit(() => this.startLaneTimers());
  }

  private startLaneTimers(): void {
    this.laneTimer = setInterval(() => void this.pollSellOrders(), ORDER_LANE_INTERVAL_MS);
    // A restart picks up orders in flight right away.
    this.kick(() => this.pollSellOrders(), 5_000);
    // Rebalance payments still in flight end on record even with every
    // automation off — a manual one would otherwise wait for a main run that
    // never comes. Idle checks cost nothing (no payment pending: no call).
    this.inflightTimer = setInterval(() => void this.checkInFlightRebalances(), INFLIGHT_REBALANCE_CHECK_MS);
    this.inflightTimer.unref?.();
    // The routing-fee promises of sold channels (D7) are kept whatever the
    // switches say: with every automation off no main run is scheduled at
    // all, and a sale's channel (LSPS1, a Magma order accepted by hand or
    // before selling was switched off) kept a fee above its promise for the
    // whole lease. Idle checks cost nothing (no promise: no call).
    this.leaseTimer = setInterval(() => void this.keepLeasePromisesNow(), LEASE_PROMISE_CHECK_MS);
    this.leaseTimer.unref?.();
  }

  /** Settings adjusted on load are logged AND raised as an alert that stays
   *  until acknowledged: a repair can switch a feature off, and the operator
   *  must learn why from the UI, not from container logs. */
  private reportRepairs(repairs: string[]): void {
    if (repairs.length === 0) return;
    for (const r of repairs) console.warn(`[autopilot] settings repaired — ${r}`);
    recordStoreIncident(this.dataDir, { file: "autopilot.json", kind: "adjusted", detail: repairs.join("; ") });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const t of this.kickTimers) clearTimeout(t);
    this.kickTimers.clear();
    this.timer = undefined;
  }

  /** Process shutdown: stop scheduling for good. A run or order-lane pass
   *  already in progress starts no further payment, channel open or Magma
   *  order step — the one under way finishes (see waitIdle) — and nothing new
   *  starts. */
  shutdown(): void {
    this.shuttingDown = true;
    this.magma.stop();
    if (this.laneTimer) clearInterval(this.laneTimer);
    this.laneTimer = undefined;
    if (this.inflightTimer) clearInterval(this.inflightTimer);
    this.inflightTimer = undefined;
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = undefined;
    if (this.offerRecheckTimer) clearTimeout(this.offerRecheckTimer);
    this.offerRecheckTimer = undefined;
    this.uptime.stop();
    this.closeTxs.stop();
    this.stop();
  }

  /** True while the main run holds its lock. */
  isRunning(): boolean {
    return this.running;
  }

  /** Resolves once nothing is in progress — no main run, no refill (a manual
   *  one included), no order-lane pass or manual Magma action, nobody holding
   *  the on-chain mutex — or after `timeoutMs` (false). Every step under way
   *  has a recorded state by then (a refill payment from before it was sent). */
  async waitIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.running || this.feeLock.busy || this.offerLock.busy || this.refilling || this.magma.isBusy() || this.capital.mutex.busy || this.reconciling || this.guarding) {
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }

  /** Write the current state now (shutdown flush). */
  flush(): void {
    this.persist();
  }

  /**
   * Apply a settings update. The patch is validated against the bounds in
   * autopilotConfig.ts; an invalid value throws ConfigValidationError (the API
   * answers 400) and NOTHING is changed.
   */
  setConfig(raw: unknown): void {
    const result = validateAutopilotPatch(raw, this.state.config);
    if (!result.ok) throw new ConfigValidationError(result.errors);
    const wasSelling = this.state.config.sellEnabled;
    this.state.config = applyPatch(this.state.config, result.patch);
    if (!this.canWrite) {
      // Refuse to "enable" anything when we have no write macaroon.
      this.state.config.enabled = false;
      this.state.config.rebalanceEnabled = false;
      this.state.config.channelEnabled = false;
      this.state.config.maxHtlcEnabled = false;
    }
    // A switch turned on by hand ends a pause: the operator is choosing
    // switch by switch now, and "Resume" would switch on what they left off.
    if (AUTOMATION_SWITCHES.some((k) => result.patch[k] === true)) this.state.paused = null;
    this.noteSellSwitch(wasSelling);
    this.persist();
    this.reschedule();
  }

  /**
   * selling switched on: the offers disabled at this moment are
   * listed again once each has a price and can be funded. Which ones those are
   * is taken now — the offers LightningMate's last offer sync showed disabled —
   * and the first offer read after this marks those still disabled
   * (applySwitchOn); the run reschedule() kicks makes that read within seconds.
   * An offer disabled after the switch — on amboss.tech while Amboss couldn't
   * be read, say — is not among them. Without any offer sync to go by (none
   * kept yet), every offer disabled at that first read is listed. Switched off
   * (by hand, or by "Pause all automation"): what an earlier switch-on had
   * still to list is not listed any more. (Before, the switch-off disabled
   * every listed offer "by hand" and the switch-on listed none: each had to be
   * enabled again on Market → Sell.)
   */
  private noteSellSwitch(wasSelling: boolean): void {
    const selling = this.state.config.sellEnabled;
    if (selling === wasSelling) return;
    if (selling) {
      const sync = this.state.offerSync;
      this.state.sellSwitchOn = {
        at: new Date().toISOString(),
        disabled: sync?.at ? sync.offers.filter((e) => e.amboss.status === "DISABLED").map((e) => e.offerId) : null,
      };
      // A main run under way skips the run reschedule() kicks: it runs one
      // more itself when it ends (runOnce).
      if (this.running) this.sellSwitchedMidRun = true;
      return;
    }
    this.state.sellSwitchOn = null;
    for (const [id, control] of Object.entries(this.state.offerControl ?? {})) {
      if (control.listOnAt) this.setOfferControl(id, { ...control, listOnAt: undefined });
    }
  }

  /**
   * "Pause all automation" (review a6-ux:presets-unconfirmed-capital: there
   * was no global off — stopping everything took five switches on four
   * sub-tabs). Every switch goes off at once, and which ones were on is kept
   * for "Resume". A run in progress starts no further step: each fee write,
   * refill payment, channel open, max_htlc update, offer write and order
   * accept asks the live switch right before it starts, with nothing awaited
   * between that check and the step (stopWhy; the order lane's accept asks
   * the same switch in MagmaDesk.acceptOrder). The step already under way —
   * a payment sent, an open being broadcast — finishes, and the Magma orders
   * already taken on are carried to their end; a sold channel's fee promise
   * is still kept. Listed Magma offers are the operator's call (the UI asks
   * before it pauses). LSP mode is a setting, not one of these switches: the
   * pause leaves it on, and the pages say so (api.ts lspModeOn).
   */
  pauseAll(): void {
    const c = this.state.config;
    const was = AUTOMATION_SWITCHES.filter((k) => c[k]);
    if (was.length === 0) return;
    this.state.paused = { at: new Date().toISOString(), was };
    const wasSelling = c.sellEnabled;
    for (const k of AUTOMATION_SWITCHES) c[k] = false;
    this.noteSellSwitch(wasSelling);
    this.persist();
    this.reschedule();
  }

  /**
   * "Resume": the switches that were on before the pause, on again — except
   * selling: switching selling on is its own decision, made with
   * the live selling check in front of the operator (D9). Returns what was
   * switched on, and whether selling was on before the pause.
   */
  resumeAll(): { resumed: AutomationSwitch[]; sellingWasOn: boolean } {
    const p = this.state.paused;
    if (!p) return { resumed: [], sellingWasOn: false };
    const resumed = this.canWrite ? p.was.filter((k) => k !== "sellEnabled") : [];
    for (const k of resumed) this.state.config[k] = true;
    this.state.paused = null;
    this.persist();
    this.reschedule();
    return { resumed, sellingWasOn: p.was.includes("sellEnabled") };
  }

  /**
   * Why a stage must start no further step now — null: go on. Asked right
   * before every fee write, refill payment, channel open, max_htlc update and
   * offer write, from the LIVE settings — not only once, when the stage
   * begins (review of P7: "Pause all automation" clicked while a run was
   * under way still paid the next planned refill, opened to the next peer and
   * sent the fee writes already planned; the offer upkeep could still list an
   * offer). The step already under way finishes; none starts after the switch
   * went off, or after the shutdown signal.
   */
  private stopWhy(sw: AutomationSwitch): string | null {
    if (this.shuttingDown) return "shutting down";
    // Asked by work that was given up (its deadline passed while LND or
    // Amboss didn't answer) and resumed late: it may not write.
    const gone = givenUp();
    if (gone) return gone;
    if (this.state.config[sw]) return null;
    return this.state.paused ? "all automation was paused during the run" : `${SWITCH_WORDS[sw]} was switched off during the run`;
  }

  /** The autopilot acts on offers now: Selling on, not paused,
   *  write access (what the offer alerts may promise). */
  actsOnOffers(): boolean {
    return this.canWrite && this.amboss.hasKey() && !this.stopWhy("sellEnabled");
  }

  private kick(fn: () => Promise<unknown>, delayMs: number): void {
    // Outside the scope of whatever kicked it: a run kicked from a stage that
    // is later given up must not inherit that.
    const t: ReturnType<typeof setTimeout> = workScope.exit(() =>
      setTimeout(() => {
        this.kickTimers.delete(t);
        void fn();
      }, delayMs),
    );
    this.kickTimers.add(t);
  }

  private reschedule(): void {
    this.stop();
    if (this.shuttingDown) return;
    const { enabled, rebalanceEnabled, channelEnabled, sellEnabled, maxHtlcEnabled } = this.state.config;
    if ((!enabled && !rebalanceEnabled && !channelEnabled && !sellEnabled && !maxHtlcEnabled) || !this.canWrite) return;
    // Clamped again here, whatever reached the config: Node turns any delay
    // above 2^31-1 ms into 1 ms, i.e. a back-to-back loop. Outside any work
    // scope (as kick's): a run must never inherit a given-up one's.
    const everyMs = schedulerIntervalMs(this.state.config.intervalMinutes);
    this.timer = workScope.exit(() => setInterval(() => void this.runOnce(), everyMs));
    // Kick off one run shortly after enabling, without blocking.
    this.kick(() => this.runOnce(), 2_000);
    // Selling just switched on: the order lane looks for orders right away
    // (its own 45 s timer runs from start(), see startOrderLane).
    if (sellEnabled) this.kick(() => this.pollSellOrders(), 5_000);
  }

  /** A target is refilled at most once per cooldown, whatever the outcome
   *  (no hammering a dead route); a pair whose refills failed backs off on
   *  its own (pairBackingOff). */
  private rebalanceCooldownOk(targetId: string, cooldownMin: number): boolean {
    const last = this.state.perTargetLastRebalanced[targetId];
    if (!last) return true;
    return (Date.now() - new Date(last).getTime()) / 60_000 >= cooldownMin;
  }

  /** A source → target pair whose refills failed waits cooldown × 2^fails
   *  (1× → 2× → 4× → 8×) — that pair only: the target's other sources are
   *  tried meanwhile. A success clears it. */
  private pairBackingOff(sourceId: string, targetId: string, cooldownMin: number): boolean {
    const p = this.state.perPairRebalanceFails?.[`${sourceId}>${targetId}`];
    if (!p) return false;
    const mult = Math.min(8, 2 ** p.fails);
    return (Date.now() - Date.parse(p.at)) / 60_000 < cooldownMin * mult;
  }

  /** The books after a refill attempt (the autopilot's or a manual one):
   *  every failed pair backs off, the paying pair is cleared. */
  private notePairs(targetId: string, res: Pick<RebalanceExecResult, "ok" | "sourceId" | "failedSourceIds" | "inFlight">): void {
    const pairs = (this.state.perPairRebalanceFails ??= {});
    const nowIso = new Date().toISOString();
    // (A failure that names no source failed from the one it reports; a
    // payment still in flight is no failure — not yet. A refill the shutdown
    // stopped names the sources that failed before it: only those.)
    for (const src of res.failedSourceIds ?? (res.ok || res.inFlight ? [] : [res.sourceId])) {
      const key = `${src}>${targetId}`;
      pairs[key] = { fails: Math.min(3, (pairs[key]?.fails ?? 0) + 1), at: nowIso };
    }
    if (res.ok) delete pairs[`${res.sourceId}>${targetId}`];
  }

  /**
   * Today's rebalance fee budget, read from the books themselves: every fee
   * the rebalance log holds for today (UTC — the autopilot's refills and
   * manual ones), plus the maximum fee of every payment still in flight that
   * was sent today. Before, a separate counter carried it: it was lost when
   * a later stage threw or the process restarted before the next save, and a
   * manual run never counted (review a2).
   */
  rebalanceBudget(nowMs = Date.now()): RebalanceBudget {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    const dayStart = Date.parse(`${day}T00:00:00.000Z`);
    const paid = this.rebalanceLog
      .successes(dayStart)
      .filter((r) => budgetDayOf(r) === day)
      .reduce((sum, r) => sum + (r.feeSats ?? 0), 0);
    const inFlightSats = (this.state.pendingRebalances ?? []).filter((p) => p.day === day).reduce((sum, p) => sum + p.maxFeeSats, 0);
    const spentSats = paid + inFlightSats;
    const budgetSats = this.state.config.rebalanceDailyBudgetSats;
    return {
      day,
      budgetSats,
      spentSats,
      inFlightSats,
      leftSats: budgetSats === null ? null : Math.max(0, budgetSats - spentSats),
      resetsAt: new Date(dayStart + 86_400_000).toISOString(),
    };
  }

  /**
   * The books against LND (review FEE-10). A channel whose fee is not the
   * one the fee-change log last recorded for it was changed where the books
   * did not see it: a write LND took right before the process died (the
   * record is saved after LND's answer), or a fee set with another tool.
   * Left alone, the engine read the old stamp — "set three days ago" — and
   * the sales made at the fee before as sold at this one, and stepped again
   * at once (100 → 120 taken and lost, then 120 → 140 on the next run).
   * Recorded once, as a change found now and not made by the autopilot: the
   * stamp and the log say so, the fee's clocks start again, and the next
   * look finds the books in order. A channel with no record yet has no
   * books to check; one the operator excluded is not priced here — whatever
   * manages it may change its fee as often as it likes without a record
   * each time.
   */
  private async noteFeesSetElsewhere(): Promise<void> {
    const last = new Map<string, FeeChangeRecord>();
    for (const r of this.feeLog.all()) if (!last.has(r.channelId)) last.set(r.channelId, r);
    if (last.size === 0) return;
    let rates;
    try {
      rates = (await getFeeRates({ lnd: this.readLnd })).channels;
    } catch {
      return; // LND is not answering: the fee stage says so itself
    }
    const overrides = this.overrides.all();
    const nowIso = new Date().toISOString();
    const found: FeeChangeRecord[] = [];
    for (const c of rates) {
      const was = last.get(c.id);
      if (!was || was.toPpm === c.fee_rate || overrides[c.id]?.mode === "exclude") continue;
      const base = Number(c.base_fee_mtokens);
      found.push({
        at: nowIso,
        channelId: c.id,
        alias: was.alias,
        fromPpm: was.toPpm,
        toPpm: c.fee_rate,
        fromBaseMsat: was.toBaseMsat,
        toBaseMsat: Number.isFinite(base) ? base : null,
        via: "manual",
        why: FEE_SET_ELSEWHERE,
      });
      this.state.perChannelLastApplied[c.id] = nowIso;
    }
    if (found.length === 0) return;
    this.feeLog.append(found);
    this.persist();
  }

  /** Compute and apply eligible fee changes. */
  private async runFees(writeLnd: AuthenticatedLnd): Promise<AutopilotChange[]> {
    this.migrateOutOfRangePins();
    await this.noteFeesSetElsewhere();
    // v2 engine — wouldApply already folds in the relative/absolute threshold,
    // cooldown, the retry back-off and max-changes-per-run, so we just apply
    // the eligible ones.
    const elasticity = await this.feeElasticityModifiers();
    // (The scheduled run may wait for the first graph read after a restart;
    // a manual Apply waits no longer than a page does.)
    const report = await this.feeReport(elasticity, MARKET_RUN_WAIT_MS);
    this.noteFlowReturns(report.recommendations);
    this.noteFeeChannels(report.recommendations);
    const eligible = report.recommendations.filter(
      (r) => r.wouldApply && r.transactionId !== null && r.transactionVout !== null,
    );
    const unsent = (n: number, why: string) => `${why} — ${n} planned fee update${n === 1 ? " was" : "s were"} not sent`;
    // The plan took a while (the forwards, the graph): fee automation may
    // have been switched off — or everything paused — meanwhile. Then nothing
    // is written; inside the batch, each write asks again (writeFees).
    const off = eligible.length ? this.stopWhy("enabled") : null;
    if (off) {
      this.decisionNote("fees", unsent(eligible.length, off), "waiting");
      return [];
    }
    const { changes, notSent } = await this.writeFees(writeLnd, eligible.map((r) => recommendationWrite(r)), "autopilot", {
      quietRepeats: true,
      shouldStop: () => this.stopWhy("enabled") !== null,
    });
    this.explain("fees", () => {
      const d = feeDecision(report.recommendations, changes, this.state.config.maxChangesPerRun);
      if (notSent === 0) return d;
      const stopped = unsent(notSent, this.stopWhy("enabled") ?? "stopped during the run");
      // What was sent still counts (applied, or refused); none sent: a wait.
      return d.state === "acted" || d.state === "error" ? { text: `${d.text} · ${stopped}`, state: d.state } : { text: stopped, state: "waiting" };
    });
    return changes;
  }

  /**
   * One-shot, on upgrading to pins that apply exactly as set (P2). Before,
   * the engine rounded a pin to the policy's step and clamped it to its
   * min/max — and the old pin inputs saved a blank field as 0. A pin stored
   * outside that range would now be written as stored, at once: a 0-ppm pin
   * would let the channel forward for free, one of 2,000 jump past the max.
   * Each such pin is rewritten to the fee the engine really gave it, and the
   * operator is told (an alert that stays until acknowledged). Pins inside
   * the range, and every pin saved after the upgrade, are left exactly as set.
   */
  private migrateOutOfRangePins(): void {
    if (this.state.pinRangeMigrated) return;
    const p = this.state.config.policy;
    const step = Math.max(1, p.step);
    const adjusted: string[] = [];
    for (const [id, ov] of Object.entries(this.overrides.all())) {
      if (ov.mode !== "fixed" || typeof ov.fixedPpm !== "number" || !Number.isFinite(ov.fixedPpm)) continue;
      if (ov.fixedPpm >= p.minPpm && ov.fixedPpm <= p.maxPpm) continue;
      // Exactly what the engine applied for it so far.
      const applied = Math.min(p.maxPpm, Math.max(p.minPpm, Math.round(ov.fixedPpm / step) * step));
      this.overrides.set(id, { mode: "fixed", fixedPpm: applied });
      adjusted.push(`${id} pinned at ${ov.fixedPpm} ppm is now pinned at ${applied} ppm, the fee it was given so far (pins now apply exactly as set)`);
    }
    this.state.pinRangeMigrated = true;
    this.persist();
    if (adjusted.length === 0) return;
    for (const a of adjusted) console.warn(`[autopilot] fee pin adjusted — ${a}`);
    recordStoreIncident(this.dataDir, { file: "overrides.json", kind: "adjusted", detail: adjusted.join("; ") });
  }

  /**
   * Flow-anchor bookkeeping: a channel in an open no-flow episode that routed
   * out again did so at its CURRENT fee — remember that price as its anchor
   * (the next no-flow episode jumps straight there instead of blind stepping).
   * Episodes with no outbound flow for 45 days are abandoned (peer is dead —
   * the close-candidate path handles it, an anchor would be meaningless).
   */
  private noteFlowReturns(recs: Pick<FeeRecommendation, "channelId" | "currentPpm" | "metrics">[]): void {
    const fa = (this.state.perChannelFlowAnchor ??= {});
    const nowIso = new Date().toISOString();
    for (const r of recs) {
      const s = fa[r.channelId];
      if (!s?.episodeAt) continue;
      if (r.metrics.routedOut14d > 0) {
        s.anchorPpm = r.currentPpm;
        s.anchorAt = nowIso;
        delete s.episodeAt;
      } else if (Date.now() - new Date(s.episodeAt).getTime() > 45 * 86_400_000) {
        delete s.episodeAt;
      }
    }
  }

  /**
   * The step-back's clocks (A1, final review 2026-10-25): since when each
   * channel has had sats to sell (stepBackSellableMin) without a break, as
   * the fee stage sees it each run — one drained meanwhile starts again when
   * its liquidity is back, and its raise is not stepped back on the first
   * run it could sell; two looks too far apart (feeSellableGapMs) start
   * every clock again. What closed channels left goes: their clocks, their
   * fee retry back-off (and entries a week past their time), their
   * step-back memories.
   */
  private noteFeeChannels(recs: readonly Pick<FeeRecommendation, "channelId" | "capacity" | "metrics">[]): void {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const looked = Date.parse(this.state.feeSellableCheckedAt ?? "");
    const was = Number.isFinite(looked) && nowMs - looked <= feeSellableGapMs(this.state.config.intervalMinutes) ? (this.state.feeSellableSince ?? {}) : {};
    const since: Record<string, string> = {};
    for (const r of recs) {
      if (sellableSats(r.capacity, r.metrics.localRatio) >= stepBackSellableMin(r.capacity)) since[r.channelId] = was[r.channelId] ?? nowIso;
    }
    this.state.feeSellableSince = since;
    this.state.feeSellableCheckedAt = nowIso;
    const open = new Set(recs.map((r) => r.channelId));
    const keep = <T>(m: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(m).filter(([id]) => open.has(id)));
    this.state.perChannelFeeRetry = keep(sanitizeFeeRetry(this.state.perChannelFeeRetry, nowMs));
    this.state.feeStepBacks = keep(sanitizeStepBacks(this.state.feeStepBacks, nowMs));
    this.state.feeProbeBacks = keep(sanitizeStepBacks(this.state.feeProbeBacks, nowMs));
  }

  /**
   * Every fee write goes through here — the autopilot's, the lease-promise
   * keeper's and a manual apply alike — so the books always match what LND
   * has (review a1: a manual Apply stamped no cooldown and wrote no history,
   * so the autopilot stepped the same channel again on its next run and the
   * outcome tracker never saw the change). Clamped to sold channels' lease
   * promises at the last gate (feeApply). Only what LND took counts: the
   * cooldown, the no-flow episode, the fee-change log. Saved at once:
   * cooldowns protect against gossip spam only if a crash in a later stage
   * can't lose them.
   *
   * A write that failed (LND refused it, or it couldn't be sent) is not
   * retried for FEE_RETRY_BACKOFF_MS — the engine's guard holds the channel —
   * and says so; a broken lease promise is retried at every chance. Before,
   * an update LND kept refusing was resent every run, each a failed line in
   * the run history (~48 a day: the 50-line history held one day). With
   * `quietRepeats` (the autopilot's own passes) the same failure again on a
   * channel is marked `repeat`: it is in the pass's own result — what "Run
   * once now" and the Overview count, with LND's reason — and left out of
   * the run history only (runOnce): the first one is on record there, and
   * the Fees tab shows the channel held. (Review of P7: it was dropped from
   * the result itself, and the Overview read "nothing needed changing"
   * right above "Fee automation failed".)
   *
   * `shouldStop` (the fee autopilot's batch): asked before each write — the
   * writes after it says yes are not sent; `notSent` counts them. Nothing
   * is booked for them (no cooldown, no back-off): they were never written.
   *
   * Each write is booked — and saved — as LND answers it, before the next is
   * sent: a restart in the middle of a batch (an Umbrel update) lost the
   * cooldowns and log records of the writes LND had taken, and the restarted
   * process sent them again (review 2026-10-25).
   */
  private async writeFees(
    writeLnd: AuthenticatedLnd,
    writes: FeeWrite[],
    via: NonNullable<AutopilotChange["via"]>,
    opts: { quietRepeats?: boolean; shouldStop?: () => boolean; engine?: boolean } = {},
  ): Promise<{ changes: AutopilotChange[]; notSent: number }> {
    if (writes.length === 0) return { changes: [], notSent: 0 };
    const byId = new Map(writes.map((w) => [w.id, w]));
    const fa = (this.state.perChannelFlowAnchor ??= {});
    const retry = (this.state.perChannelFeeRetry ??= {});
    const changes: AutopilotChange[] = [];
    const booked = new Set<FeeApplyResult>();
    const book = (res: FeeApplyResult) => {
      if (booked.has(res)) return;
      booked.add(res);
      const w = byId.get(res.id);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const toBaseMsat = res.baseFeeMsat ?? w?.baseFeeMsat;
      const why = w?.why;
      let error = res.error;
      let repeat = false;
      // A broken lease promise LND refuses to restore is the operator's to
      // know (leasePromiseFailures → an alert), not one history line.
      if (w?.leaseBreach) {
        if (res.ok) this.leaseFixFailing.delete(res.id);
        else {
          const was = this.leaseFixFailing.get(res.id);
          this.leaseFixFailing.set(res.id, {
            since: was?.since ?? nowIso,
            error: res.error ?? "failed",
            alias: w.alias ?? res.id,
            why: w.why ?? "",
            outpoint: `${w.transactionId}:${w.transactionVout}`,
          });
        }
      }
      if (res.ok) {
        delete retry[res.id];
        // The stamp is the fee's "set at": what sold since is counted from
        // it, and the raise wait runs from it. A write that left the rate as
        // it was — the base fee alone, after the setting changed — is no new
        // price: it reset the sale count to 0 and started the 72 h raise
        // wait again on every channel it touched (review FEE-12).
        if (w?.fromPpm == null || res.feeRatePpm !== w.fromPpm) this.state.perChannelLastApplied[res.id] = nowIso;
        // Applied a no-flow lowering → open (or refresh) the flow-won episode.
        if (w?.noFlowLowering) fa[res.id] = { ...fa[res.id], episodeAt: nowIso };
        // A step-back LND took: the fee it left is not raised to again for a
        // while (the fee engine reads the record).
        if (w?.stepBackFromPpm !== undefined && res.feeRatePpm < w.stepBackFromPpm) {
          const backs = w.probeBack ? (this.state.feeProbeBacks ??= {}) : (this.state.feeStepBacks ??= {});
          backs[res.id] = nextStepBack(backs[res.id], w.stepBackFromPpm, res.feeRatePpm, nowIso);
        }
        this.feeLog.append([
          {
            at: nowIso,
            channelId: res.id,
            alias: w?.alias ?? res.id,
            // (Not known stays unknown: a 0 read as a raise from 0 — and the
            // step-back took such a raise back to 0.)
            fromPpm: w?.fromPpm ?? null,
            toPpm: res.feeRatePpm,
            fromBaseMsat: w?.fromBaseMsat ?? null,
            toBaseMsat: toBaseMsat ?? null,
            via,
            ...(w?.pinned ? { pinned: true } : {}),
            // ("Apply recommended": the engine's move, the operator's click.)
            ...(opts.engine && via === "manual" ? { engine: true } : {}),
            ...(why || res.clampedBy ? { why: [why, res.clampedBy].filter(Boolean).join("; ") } : {}),
          },
        ]);
      } else {
        const raw = res.error ?? "failed";
        repeat = opts.quietRepeats === true && retry[res.id]?.error === raw;
        retry[res.id] = { until: new Date(nowMs + FEE_RETRY_BACKOFF_MS).toISOString(), error: raw };
        if (!w?.leaseBreach) error = `${raw} — not retried for ${Math.round(FEE_RETRY_BACKOFF_MS / 3_600_000)} h`;
      }
      changes.push({
        id: res.id,
        alias: w?.alias ?? res.id,
        fromPpm: w?.fromPpm ?? 0,
        toPpm: res.feeRatePpm,
        ...(w?.fromBaseMsat != null ? { fromBaseMsat: w.fromBaseMsat } : {}),
        ...(toBaseMsat != null ? { toBaseMsat } : {}),
        ...(why ? { why } : {}),
        via,
        ...(res.clampedBy ? { clampedBy: res.clampedBy } : {}),
        ok: res.ok,
        ...(res.ok ? {} : { error }),
        ...(repeat ? { repeat: true } : {}),
      });
      this.persist();
    };
    const results = await this.feeApply(
      writeLnd,
      writes.map(({ id, transactionId, transactionVout, feeRatePpm, baseFeeMsat }) => ({ id, transactionId, transactionVout, feeRatePpm, baseFeeMsat })),
      // Every write asks — the lease keeper's and a manual apply's too — whether
      // the work it belongs to was given up meanwhile (withDeadline).
      { shouldStop: () => givenUp() !== null || (opts.shouldStop?.() ?? false), onResult: book },
    );
    // (Whatever was not booked as it came — none, with applyFees — now.)
    for (const res of results as FeeApplyResult[]) book(res);
    const answered = new Set((results as FeeApplyResult[]).map((r) => r.id));
    const notSent = writes.filter((w) => !answered.has(w.id)).length;
    return { changes, notSent };
  }

  /**
   * The fees that break a sold channel's routing-fee promise (D7), read
   * straight from LND — what to write to keep it: each lowered to the cap its
   * order locked, nothing else. Cheap (no forwards, no graph), so it can run
   * every LEASE_PROMISE_CHECK_MS.
   */
  private async leaseBreaches(): Promise<FeeWrite[]> {
    const caps = this.capital.leaseCaps();
    if (caps.length === 0) return [];
    const [{ channels }, rates, wallet] = await Promise.all([
      getChannels({ lnd: this.readLnd }),
      getFeeRates({ lnd: this.readLnd }),
      getWalletInfo({ lnd: this.readLnd }),
    ]);
    const peerOf = new Map(channels.map((c) => [c.id, c.partner_public_key]));
    const out: FeeWrite[] = [];
    for (const r of rates.channels) {
      const cap = activeCap(caps, { outpoint: `${r.transaction_id}:${r.transaction_vout}`, channelId: r.id }, wallet.current_block_height);
      if (!cap) continue;
      const base = Number(r.base_fee_mtokens);
      if (r.fee_rate <= cap.feeRateCapPpm && base <= cap.baseFeeCapMsat) continue;
      const peer = peerOf.get(r.id);
      out.push({
        id: r.id,
        transactionId: r.transaction_id,
        transactionVout: r.transaction_vout,
        // Only ever lowered: a channel whose base fee alone breaks the
        // promise keeps its rate (min), it is not raised to the cap.
        feeRatePpm: Math.min(r.fee_rate, cap.feeRateCapPpm),
        baseFeeMsat: Math.min(base, cap.baseFeeCapMsat),
        alias: peer ? await getAlias(this.readLnd, peer) : r.id,
        fromPpm: r.fee_rate,
        fromBaseMsat: base,
        why: `lease promise: ${capText(cap)} — its fee (${r.fee_rate} ppm, ${base} msat base) was above that`,
        leaseBreach: true,
      });
    }
    return out;
  }

  /**
   * Fee automation off (or every switch off): lower the fees that break a
   * sold channel's promise to the cap its order locked — nothing else.
   */
  private async keepLeasePromises(writeLnd: AuthenticatedLnd): Promise<AutopilotChange[]> {
    // Never stopped by a switch: a promise to a buyer holds whatever the
    // automation switches say (also while everything is paused).
    const breaches = await this.leaseBreaches();
    // A channel whose fee is back within its promise (fixed by hand, by
    // another tool, or the lease ended) is no failure any more.
    const breaching = new Set(breaches.map((b) => b.id));
    for (const id of [...this.leaseFixFailing.keys()]) if (!breaching.has(id)) this.leaseFixFailing.delete(id);
    return (await this.writeFees(writeLnd, breaches, "lease", { quietRepeats: true })).changes;
  }

  /** Sold channels whose fee breaks their routing-fee promise (D7) and that
   *  LND keeps refusing to lower: since when, and LND's reason (an alert;
   *  the fee area's status says so too). */
  leasePromiseFailures(): { channelId: string; alias: string; since: string; error: string; why: string }[] {
    // Only channels a promise is still registered for: a lease that ended
    // takes its failure with it — before, the last one ending left the alert
    // and the fee status for good (the check returns without caps, review
    // 2026-10-25, PROBE-LEASE-ALERT-STALE).
    const caps = this.capital.leaseCaps();
    return [...this.leaseFixFailing.entries()]
      .filter(([, f]) => caps.some((c) => c.fundingOutpoint === f.outpoint))
      .map(([channelId, f]) => ({ channelId, alias: f.alias, since: f.since, error: f.error, why: f.why }));
  }

  /**
   * The lease-promise check of the timer (every LEASE_PROMISE_CHECK_MS, from
   * start-up, whatever the switches say): skipped while fees are being
   * written (the main run's fee stage keeps the promises itself; a manual
   * write is clamped to them), and holding the fee lock while it writes —
   * not the main run's lock: a run that comes due meanwhile runs (its fee
   * stage waits for the lock). Within WORK_DEADLINES_MS.feeWork: a check whose
   * LND reads never answer is given up, the lock freed. Only ever lowers a
   * breaching fee to its cap; a write is recorded in the run history like any
   * other.
   */
  async keepLeasePromisesNow(): Promise<AutopilotChange[]> {
    if (this.shuttingDown || this.feeLock.busy || !this.writeLnd) return [];
    if (this.capital.leaseCaps().length === 0) {
      // No promise left on this node: nothing can be breaking one.
      this.leaseFixFailing.clear();
      return [];
    }
    const writeLnd = this.writeLnd;
    try {
      return await this.feeLock.run("lease-promise check", () =>
        withDeadline("the lease-promise check", WORK_DEADLINES_MS.feeWork, async () => {
          const changes = await this.keepLeasePromises(writeLnd);
          if (changes.length) this.recordRun({ changes });
          return changes;
        }),
      );
    } catch (err) {
      console.warn(`[autopilot] keeping lease promises: ${errText(err)}`);
      return [];
    }
  }

  /**
   * "Apply" on the Fees tab: what the engine recommends, through the same
   * path as the autopilot's own changes — the recommended target AND base
   * fee (the page sent the CURRENT base fee, so a base-fee-only row never
   * changed), the cooldown stamped, the run history and the fee-change log
   * written. Recomputed here, so a stale page applies nothing the engine no
   * longer wants. `channelIds`: the rows the operator saw (all when absent).
   * Null while fees are being written — the main run's fee stage, the
   * lease-promise check, another apply (the caller says "try again"): the
   * fee lock, not the main run's (a run's other stages don't hold it up).
   * Within WORK_DEADLINES_MS.feeWork (WorkDeadlineError past it).
   */
  async applyRecommended(channelIds?: string[]): Promise<AutopilotChange[] | null> {
    if (!this.writeLnd) throw new Error("writing is disabled");
    if (this.feeLock.busy || this.shuttingDown) return null;
    const writeLnd = this.writeLnd;
    try {
      return await this.feeLock.run("fee apply", () =>
        withDeadline("the fee apply", WORK_DEADLINES_MS.feeWork, async () => {
          this.migrateOutOfRangePins();
          await this.noteFeesSetElsewhere();
          const report = await this.feeReport(await this.feeElasticityModifiers());
          this.noteFlowReturns(report.recommendations);
          const wanted = channelIds ? new Set(channelIds) : null;
          const eligible = report.recommendations.filter(
            (r) => r.wouldApply && r.transactionId !== null && r.transactionVout !== null && (!wanted || wanted.has(r.channelId)),
          );
          const { changes } = await this.writeFees(writeLnd, eligible.map((r) => recommendationWrite(r)), "manual", { engine: true });
          if (changes.length) this.recordRun({ changes });
          return changes;
        }),
      );
    } finally {
      this.persist();
    }
  }

  /**
   * A fee set by hand (POST /fees/apply): written as asked — clamped to a
   * sold channel's promise — and kept on the books like every other write.
   *
   * Every item's channel is resolved from LND by its funding outpoint first,
   * and an item whose id is not the channel at that outpoint is refused
   * (FeeItemError, the API answers 400) before anything is written. The
   * client's id is what the books key on — the lease clamp's funding height,
   * the cooldown, the fee-change log, the retry back-off — so a sold
   * channel's outpoint sent with an older channel's id was written past its
   * lease promise and booked on the wrong channel (P2 final review).
   *
   * Null while fees are being written (the fee lock, as applyRecommended);
   * within WORK_DEADLINES_MS.feeWork.
   */
  async applyByHand(items: FeeApplyItem[]): Promise<{ changes: AutopilotChange[]; results: FeeApplyResult[] } | null> {
    if (!this.writeLnd) throw new Error("writing is disabled");
    if (this.feeLock.busy || this.shuttingDown) return null;
    const writeLnd = this.writeLnd;
    return this.feeLock.run("fee set by hand", () => withDeadline("the fee set by hand", WORK_DEADLINES_MS.feeWork, () => this.setFeesByHand(writeLnd, items)));
  }

  private async setFeesByHand(writeLnd: AuthenticatedLnd, items: FeeApplyItem[]): Promise<{ changes: AutopilotChange[]; results: FeeApplyResult[] }> {
    // What each channel charges now (the "from" of the record) and whose
    // it is — read once. The channel list must be read: it is how each
    // item is checked (no list, no write).
    const [rates, chans] = await Promise.all([
      getFeeRates({ lnd: this.readLnd }).catch(() => ({ channels: [] as { id: string; fee_rate: number; base_fee_mtokens: string }[] })),
      getChannels({ lnd: this.readLnd }),
    ]);
    const atOutpoint = new Map(chans.channels.map((c) => [`${c.transaction_id}:${c.transaction_vout}`, c.id]));
    const mismatched = items.flatMap((it) => {
      const outpoint = `${it.transactionId}:${it.transactionVout}`;
      const id = atOutpoint.get(outpoint);
      if (id === undefined) return [`${outpoint}: no open channel has this funding outpoint`];
      return id === it.id ? [] : [`${it.id}: the channel at ${outpoint} is ${id}`];
    });
    if (mismatched.length) throw new FeeItemError(mismatched);
    const now = new Map(rates.channels.map((c) => [c.id, c]));
    const peerOf = new Map(chans.channels.map((c) => [c.id, c.partner_public_key]));
    const writes: FeeWrite[] = [];
    for (const it of items) {
      const peer = peerOf.get(it.id);
      const rate = now.get(it.id);
      writes.push({
        ...it,
        alias: peer ? await getAlias(this.readLnd, peer) : it.id,
        fromPpm: rate?.fee_rate ?? null,
        fromBaseMsat: rate ? Number(rate.base_fee_mtokens) : null,
        why: "set by hand",
      });
    }
    const { changes } = await this.writeFees(writeLnd, writes, "manual");
    if (changes.length) this.recordRun({ changes });
    const results: FeeApplyResult[] = changes.map((c) => ({
      id: c.id,
      ok: c.ok,
      feeRatePpm: c.toPpm,
      ...(c.toBaseMsat != null ? { baseFeeMsat: c.toBaseMsat } : {}),
      ...(c.clampedBy ? { clampedBy: c.clampedBy } : {}),
      ...(c.error ? { error: c.error } : {}),
    }));
    return { changes, results };
  }

  /** A run-history line for work done outside the main run (lease keeper,
   *  manual applies). Not lastRunAt: that is the main run's. News only, as
   *  the main run's line: a write that failed the same way as the last one
   *  on its channel (`repeat`) is no new line. */
  private recordRun(part: Partial<Pick<AutopilotRun, "changes">>): void {
    const changes = (part.changes ?? []).filter((c) => !c.repeat);
    if (changes.length === 0) return;
    this.state.history = withHistoryLine(
      this.state.history,
      {
        at: new Date().toISOString(),
        attempted: changes.length,
        applied: changes.filter((c) => c.ok).length,
        failed: changes.filter((c) => !c.ok).length,
        changes,
        rebalances: [],
        channels: [],
        sells: [],
      },
      HISTORY_LIMIT,
    );
    this.persist();
  }

  /**
   * What a main-run stage did after it was given up (withDeadline's onLate):
   * the call it waited on answered late, and the open, refill or fee write it
   * had under way went through — nothing after it (a given-up stage writes
   * nothing more). A history line of its own says so, and the area's
   * decision says what happened — over the deadline's own (when something
   * went through: with nothing done, "did not finish" stays true) or a later
   * run's waiting for this very work (a refill of the given-up stage "still
   * running", no longer true either way); never over anything a later run
   * decided otherwise (review 2026-10-25: an open made late was in no
   * history line, a late refill and fee write neither, and the area kept
   * saying "did not finish").
   */
  private lateStageDone(name: string, area: DecisionArea, key: LateKey | undefined, items: unknown[], mark: { decisionAt?: string }, lateMs: number): void {
    type Done = { ok: boolean; inFlight?: boolean; repeat?: boolean; action?: string };
    const done = (key ? (items as Done[]) : []).filter((x) => !x.repeat && x.action !== "skip");
    const applied = done.filter((x) => x.ok).length;
    const failed = done.filter((x) => !x.ok && !x.inFlight).length;
    const inFlight = done.filter((x) => !x.ok && x.inFlight).length;
    if (key && done.length > 0) {
      const line: AutopilotRun = {
        at: new Date().toISOString(),
        attempted: done.length,
        applied,
        failed,
        changes: key === "changes" ? (done as unknown as AutopilotChange[]) : [],
        rebalances: key === "rebalances" ? (done as unknown as AutopilotRebalance[]) : [],
        channels: key === "channels" ? (done as unknown as AutopilotChannelOpen[]) : [],
        sells: key === "sells" ? (done as unknown as AutopilotSell[]) : [],
        ...(key === "maxHtlc" ? { maxHtlc: done as unknown as MaxHtlcChange[] } : {}),
        lateStage: `the ${name} stage`,
      };
      this.state.history = withHistoryLine(this.state.history, line, HISTORY_LIMIT);
    }
    const cur = this.state.decisions?.[area];
    const waitingOnIt = key === "rebalances" && !!cur?.text.startsWith(GIVEN_UP_REFILL_WORDS);
    const givenUpNote = !!cur && mark.decisionAt !== undefined && cur.at === mark.decisionAt;
    if (waitingOnIt || (givenUpNote && done.length > 0)) {
      const what: Record<LateKey, [string, string]> = {
        changes: ["fee change", "fee changes"],
        rebalances: ["refill", "refills"],
        channels: ["channel open", "channel opens"],
        sells: ["Magma action", "Magma actions"],
        maxHtlc: ["max_htlc update", "max_htlc updates"],
      };
      const n = (count: number) => (key ? `${count} ${what[key][count === 1 ? 0 : 1]}` : `${count}`);
      const parts = [applied ? `${n(applied)} went through` : "", failed ? `${n(failed)} failed` : "", inFlight ? `${n(inFlight)} still in flight` : ""];
      const after = `the ${name} stage finished ${deadlineWords(lateMs)} after it was given up`;
      this.decisionNote(
        area,
        done.length > 0 ? `${after}: ${parts.filter(Boolean).join(", ")} — see the run history` : `${after} — nothing more was changed`,
        applied ? "acted" : failed ? "error" : inFlight ? "waiting" : "idle",
      );
    }
    this.persist();
  }

  /** Within the configured rebalance hour window (UTC — the budget's day is
   *  UTC too; the container's clock is UTC unless TZ is set)? */
  private inRebalanceWindow(): boolean {
    const { rebalanceHourStart: s, rebalanceHourEnd: e } = this.state.config;
    return rebalanceWindowOpen(s, e, new Date().getUTCHours());
  }

  /** The sources a planned refill may pull from, in order: those whose route
   *  didn't fail the probe, not busy with a payment in flight, and whose pair
   *  with this target isn't backing off. */
  private refillSources(r: RebalanceRecommendation, inFlight: Set<string>, cooldownMin: number): RebalanceSource[] {
    const listed: RebalanceSource[] = r.sourceCandidates?.length
      ? // (Each gives no more than the plan found it can spare — its peer's
        // channels together, less the plan's earlier moves: REB-2.)
        r.sourceCandidates.filter((c) => !c.rejected).map((c) => ({ id: c.channelId, keepRatio: c.keepRatio, maxSats: c.spareSats }))
      : r.selectedSourceChannel
        ? [{ id: r.selectedSourceChannel }]
        : [];
    return listed.filter((s) => !inFlight.has(s.id) && !this.pairBackingOff(s.id, r.channelId, cooldownMin));
  }

  /**
   * Execute eligible (profitable, off-cooldown) refills, best first, within
   * today's fee budget. Each payment's max fee is the profit gate's own cap
   * at its size and never more than the budget left (review a2: the payment
   * could pay more than the gate allowed and overshoot the budget by its
   * whole cap). Moves the budget or the per-run limit leave for later are
   * NOT failed runs (D15): they go into the rebalance decision note, not the
   * run history — before, each was a red "✗" every 30 minutes until the day
   * rolled over, flushing the 50-run history. It holds the refill lock: a
   * manual refill and this stage never pay side by side (both would pass the
   * budget check); while a manual one is under way, the stage waits for the
   * next run and the rest of the run goes on.
   */
  private async runRebalances(writeLnd: AuthenticatedLnd): Promise<AutopilotRebalance[]> {
    const { rebalanceHourStart, rebalanceHourEnd } = this.state.config;
    if (!this.inRebalanceWindow()) {
      this.decisionNote("rebalance", `outside the rebalance hours (${rebalanceHourStart}–${rebalanceHourEnd} UTC) — no refills now`, "waiting");
      return [];
    }
    if (this.refilling) {
      const why = this.refillBusyWhy() ?? "";
      // (The given-up stage's words carry a dash of their own.)
      this.decisionNote("rebalance", `${why}${why.includes(" — ") ? ";" : " —"} the autopilot's refills wait for the next run`, "waiting");
      return [];
    }
    this.refilling = { by: "stage", since: Date.now(), givenUp: givenUpCheck() };
    try {
      return await this.payRefills(writeLnd);
    } finally {
      this.refilling = null;
    }
  }

  /** The rebalance stage's planning and payments (runRebalances holds the
   *  refill lock around it). */
  private async payRefills(writeLnd: AuthenticatedLnd): Promise<AutopilotRebalance[]> {
    const { rebalancePolicy, maxRebalancesPerRun, rebalanceCooldownMinutes } = this.state.config;
    // (Payments we stopped waiting for were reconciled at the start of the
    // run, so the budget below already counts what they really cost.)
    const budget = this.rebalanceBudget();
    const dailyBudget = budget.budgetSats === null ? Number.POSITIVE_INFINITY : budget.budgetSats;
    // A channel with a payment still in flight is left alone, target or
    // source: once its cooldown is over, a second rebalance of it could start
    // while the first may still land — moving twice what was planned.
    const inFlight = new Set((this.state.pendingRebalances ?? []).flatMap((p) => [p.targetId, ...(p.sourceId ? [p.sourceId] : [])]));
    // A peer's channels wait together (review 2026-11-10, REB-2): a payment
    // toward a peer may arrive on any of its channels with us, so one still
    // in flight into a channel, or a refill of it within its cooldown, holds
    // the peer's other channels back too. (Before, the refill that arrived on
    // the other channel left the planned one drained, and it was refilled
    // again one cooldown later.)
    const inFlightInto = new Set((this.state.pendingRebalances ?? []).map((p) => p.targetId));
    const withPeer = (r: RebalanceRecommendation) => [r.channelId, ...(r.peerChannels ?? [])];
    const report = await this.rebalanceReport();
    const profitable = report.recommendations.filter((r) => r.wouldRebalance && r.recommendedAmount);
    const waiting: string[] = [];
    const eligible: { r: RebalanceRecommendation; sources: { id: string; keepRatio?: number }[] }[] = [];
    for (const r of profitable) {
      if (inFlight.has(r.channelId)) {
        waiting.push(`${r.alias}: a payment into it is still in flight`);
        continue;
      }
      if (withPeer(r).some((id) => inFlightInto.has(id))) {
        waiting.push(`${r.alias}: a payment into its peer's other channel is still in flight`);
        continue;
      }
      if (!this.rebalanceCooldownOk(r.channelId, rebalanceCooldownMinutes)) {
        waiting.push(`${r.alias}: refilled or tried within its cooldown`);
        continue;
      }
      if (!withPeer(r).every((id) => this.rebalanceCooldownOk(id, rebalanceCooldownMinutes))) {
        waiting.push(`${r.alias}: its peer's other channel was refilled or tried within its cooldown`);
        continue;
      }
      const sources = this.refillSources(r, inFlight, rebalanceCooldownMinutes);
      if (sources.length === 0) {
        waiting.push(`${r.alias}: every source is busy or backing off after failed attempts`);
        continue;
      }
      eligible.push({ r, sources });
    }
    const sourcesOf = new Map(eligible.map((e) => [e.r, e.sources]));
    // Pure planner: order by profitability, then walk the list until the
    // per-run limit is filled with moves that fit the budget left.
    const plan = selectRebalanceRuns(
      eligible.map((e) => e.r),
      { dailyBudgetSats: dailyBudget, alreadySpentSats: budget.spentSats, maxPerRun: maxRebalancesPerRun },
    );
    const budgetSkips = plan.skipped.map((s) => `${s.rec.alias} (~${s.rec.estimatedRouteFeeSats ?? 0} sat)`);
    const out: AutopilotRebalance[] = [];

    // Why the executor stopped a refill, when it did (its last ask).
    const halted: { why: string | null } = { why: null };
    for (const r of plan.run) {
      // Shutdown, or auto-rebalance switched off (all automation paused)
      // since the stage began: the payment already under way finishes (it is
      // being awaited right here); none of the moves planned after it starts.
      const stop = this.stopWhy("rebalanceEnabled");
      if (stop) {
        waiting.push(`${r.alias}: skipped, ${stop}`);
        continue;
      }
      // Actual-spend backstop: an earlier move's real fee may exceed its
      // estimate. A move whose estimate no longer fits what is left waits
      // for tomorrow — it is not sent with a starved fee cap (which would
      // fail, and back the pair off for a budget reason).
      const live = this.rebalanceBudget();
      if (live.leftSats !== null && (live.leftSats <= 0 || live.leftSats < (r.estimatedRouteFeeSats ?? 0))) {
        budgetSkips.push(`${r.alias} (~${r.estimatedRouteFeeSats ?? 0} sat)`);
        continue;
      }
      // (A payment of this run left in flight takes its channels out too.)
      const sources = (sourcesOf.get(r) ?? []).filter((s) => !inFlight.has(s.id));
      if (inFlight.has(r.channelId) || withPeer(r).some((id) => inFlightInto.has(id)) || sources.length === 0) {
        waiting.push(`${r.alias}: its channels are busy with a payment still in flight`);
        continue;
      }
      // (A refill of this run into the peer's other channel started that
      // channel's cooldown: the plan lists one refill per peer, and the stage
      // sends no second one whatever the plan says.)
      if (!(r.peerChannels ?? []).every((id) => this.rebalanceCooldownOk(id, rebalanceCooldownMinutes))) {
        waiting.push(`${r.alias}: its peer's other channel was refilled or tried within its cooldown`);
        continue;
      }
      // (The books start the target's cooldown — refillBooks.)
      let res: RebalanceExecResult;
      try {
        res = await this.refillBooks({ targetId: r.channelId, via: "autopilot", holdPpm: r.expectedRevenuePpm }).settle((hooks) =>
          this.rebalanceExec(
            writeLnd,
            {
              targetId: r.channelId,
              sourceId: sources[0].id,
              sources,
              amountSats: r.recommendedAmount as number,
              econRatio: rebalancePolicy.econRatio,
              maxFeePpm: r.maxCostPpm ?? undefined,
              // The gate's limits at every size — and never more than is left today.
              maxFeeSats: Math.min(r.maxCostSatsByPayback ?? Infinity, live.leftSats ?? Infinity),
              ...(r.expectedRevenuePpm != null
                ? { gate: { revenuePpm: r.expectedRevenuePpm, demandSats: r.earningDemandSats, minNetSats: r.minNetProfitSats } }
                : {}),
              // The plan's route cost, for the executor's fitted size
              // (fitBelowPlanned) — which this run hardly ever reaches: a move
              // whose estimated fee is more than the budget left waits for the
              // budget (the backstop above) before any size is tried, and the
              // plan's size already fits its other limits. It is a manual
              // run's (POST /rebalance/execute), whose cap — the budget left,
              // what the dialog promised — can be below the plan's.
              ...(r.estimatedRouteCostPpm != null ? { routeCostPpm: r.estimatedRouteCostPpm } : {}),
            },
            // Inside the refill too, no attempt starts after the shutdown
            // signal — or once auto-rebalance is off.
            { ...hooks, shouldStop: () => (halted.why = this.stopWhy("rebalanceEnabled")) ?? false },
          ),
        );
      } catch (err) {
        // LND failed the refill before anything was sent (the executor's
        // first reads: "waiting to start, RPC services not available"): that
        // refill's error, given its cooldown back (settle) — the stage goes
        // on with the next planned one (review 2026-10-25: one such answer
        // ended the stage, and the target sat out its cooldown unrefilled).
        out.push({ alias: r.alias, amountSats: r.recommendedAmount ?? 0, feeSats: null, costPpm: null, ok: false, error: `not started: ${errText(err)}` });
        continue;
      }
      if (res.stopped) {
        // A deliberate skip (D15), like the moves planned after it: a source
        // whose attempt failed before the signal backs off (refillBooks).
        const failed = res.failedSourceIds?.length ?? 0;
        waiting.push(
          `${r.alias}: skipped, ${halted.why ?? "shutting down"}${failed ? ` (after ${failed === 1 ? "a source" : `${failed} sources`} found no route)` : ""}`,
        );
        continue;
      }
      if (res.inFlight) {
        // We stopped waiting; the payment may still land. Its maximum fee
        // counts as spent (pendingRebalances), and the books are settled when
        // a later run learns how it ended.
        inFlight.add(res.targetId).add(res.sourceId);
        inFlightInto.add(res.targetId);
        out.push({ alias: res.targetAlias, amountSats: res.amountSats, feeSats: null, costPpm: null, ok: false, inFlight: true, error: res.error });
        continue;
      }
      out.push({
        alias: res.targetAlias,
        amountSats: res.amountSats,
        feeSats: res.feeSats,
        costPpm: res.costPpm,
        ok: res.ok,
        error: res.error,
      });
    }

    this.explain("rebalance", () => this.rebalanceDecision(report.recommendations, out, plan.later, budgetSkips, waiting));
    return out;
  }

  /** The rebalance stage's decision, said plainly (D16): what ran, what waits
   *  and why — or why nothing qualifies. Refills sent: acted (all of them
   *  failing: an error; one still in flight is no failure yet); moves left for
   *  the budget, the per-run limit or a busy channel: waiting; nothing that
   *  clears the profit check: idle. */
  private rebalanceDecision(
    recs: Pick<RebalanceRecommendation, "state">[],
    ran: AutopilotRebalance[],
    later: RebalanceRecommendation[],
    budgetSkips: string[],
    waiting: string[],
  ): { text: string; state: DecisionState } {
    const parts: string[] = [];
    const inFlight = ran.filter((r) => r.inFlight).length;
    if (ran.length) {
      parts.push(
        `${ran.filter((r) => r.ok).length} of ${ran.length} refill${ran.length === 1 ? "" : "s"} paid` + (inFlight ? ` (${inFlight} still in flight)` : ""),
      );
    }
    if (budgetSkips.length) {
      const b = this.rebalanceBudget();
      parts.push(
        `${budgetSkips.length} profitable refill${budgetSkips.length === 1 ? " waits" : "s wait"} for the daily budget — ` +
          `${b.spentSats.toLocaleString("en-US")} of ${(b.budgetSats ?? 0).toLocaleString("en-US")} sat spent today, resets 00:00 UTC: ${budgetSkips.join(", ")}`,
      );
    }
    // 0 per run runs none, ever: say so — "the next run" never came (review
    // 2026-10-25). The decision is the operator's to change: blocked.
    if (later.length && this.state.config.maxRebalancesPerRun === 0 && ran.length === 0) {
      return {
        text: `Max rebalances / run is 0 — no refill runs (${later.length} profitable refill${later.length === 1 ? " passes" : "s pass"} the check); raise it to let the autopilot refill`,
        state: "blocked",
      };
    }
    if (later.length) parts.push(`${later.length} more wait${later.length === 1 ? "s" : ""} for the next run (at most ${this.state.config.maxRebalancesPerRun} per run)`);
    if (waiting.length) parts.push(waiting.join("; "));
    if (parts.length) {
      const state: DecisionState = ran.length
        ? ran.some((r) => r.ok || r.inFlight)
          ? "acted"
          : "error"
        : "waiting";
      return { text: parts.join(" · "), state };
    }
    const drained = recs.filter((r) => r.state !== "not_needed").length;
    return {
      text: drained
        ? `no refill clears the profit check right now (${drained} drained channel${drained === 1 ? "" : "s"} watched — see what each would need on the Rebalancing tab)`
        : "no channel needs a refill",
      state: "idle",
    };
  }

  /** A finished rebalance as the log keeps it. A refill that passed the
   *  profit gate — the autopilot's, or one run by hand from a recommended row
   *  (the gate went with it) — carries the price the gate valued it at: the
   *  fee engine holds it while the refilled sats are in the channel. One run
   *  by hand without the gate chose its own price and sets no floor.
   *
   *  The record follows the sats (review 2026-11-10, REB-2): a paid refill
   *  that arrived on another channel of the target's peer (`res.landed`) is
   *  that channel's — its id, its "sent" counter from before — so the fee
   *  engine's refill lot and hold stand where the sats are, and the channel
   *  it was planned for is kept beside it (plannedTargetId). */
  private rebalanceRecord(res: RebalanceExecResult, via: "autopilot" | "manual", holdPpm?: number | null): RebalanceRecord {
    const landed = res.ok ? res.landed : undefined;
    const sentBefore = landed ? landed.sentBefore : res.targetSentBefore;
    return {
      at: new Date().toISOString(),
      via,
      targetId: landed?.id ?? res.targetId,
      ...(landed ? { plannedTargetId: res.targetId } : {}),
      targetAlias: res.targetAlias,
      sourceId: res.sourceId,
      sourceAlias: res.sourceAlias,
      amountSats: res.amountSats,
      budgetPpm: res.budgetPpm,
      feeSats: res.feeSats,
      costPpm: res.costPpm,
      ok: res.ok,
      error: res.error,
      ...(res.paymentId ? { paymentId: res.paymentId } : {}),
      ...(sentBefore !== undefined ? { targetSentBefore: sentBefore } : {}),
      ...(res.ok && holdPpm != null ? { holdPpm } : {}),
    };
  }

  /**
   * The books of one refill — the autopilot's or a manual one — attempt by
   * attempt, write-ahead (review P3): each payment attempt is a
   * pendingRebalances entry ON DISK before it is sent. A shutdown waits at
   * most 37 s (shutdown.ts) and a crash not at all, while a payment can take
   * up to the 150 s hard limit; before, the record was written only once the
   * payment returned or hit that limit, so a restart mid-payment left nothing:
   * today's budget didn't count it, the restarted autopilot refilled the same
   * channel again while the first payment could still land, and if it landed
   * its fee and the gate's hold were never booked. Now the restarted process
   * counts it at its maximum fee, leaves its two channels alone, and books it
   * — fee, hold, sent counter, the day it was sent — once LND says how it
   * ended (reconcilePendingRebalances). An attempt that can't be saved first
   * is not sent.
   *
   * settle() runs the executor with these hooks and books what it returns —
   * the pair back-off, the log record, the record of a payment left in
   * flight — before the attempts are released to the reconciliation, in one
   * synchronous step (the reconciliation can't book a payment twice).
   *
   * `holdPpm`: what the profit gate valued the refill at — given for one
   * that passed the gate (the autopilot's, or one run by hand with it); the
   * fee engine holds that price while the refilled sats are in the channel.
   * It is booked at no more than the target's fee as the executor read it
   * when the refill was sent (heldAt): in the write-ahead record and in the
   * log record alike — and, for a refill that arrived on another channel of
   * the target's peer, at no more than that channel's fee.
   */
  private refillBooks(meta: { targetId: string; via: "autopilot" | "manual"; holdPpm?: number | null }) {
    const sent = new Map<string, PendingRebalance>();
    // The target's cooldown starts with the refill, whatever its outcome —
    // no hammering a dead route. Set before anything is sent: the first
    // attempt's record saves it. (A refill the shutdown stopped before it
    // sent anything was no attempt: settle() puts the cooldown back.)
    const cooldownBefore = this.state.perTargetLastRebalanced[meta.targetId];
    this.state.perTargetLastRebalanced[meta.targetId] = new Date().toISOString();
    // The record of an attempt, sent now: its fee is today's budget's.
    const record = (p: {
      id: string;
      sourceId: string;
      sourceAlias?: string;
      alias: string;
      amountSats: number;
      maxFeeSats: number;
      targetSentBefore?: number;
      targetPpm?: number;
      peerChannels?: PeerChannelBefore[];
    }): PendingRebalance => {
      const at = new Date().toISOString();
      const hold = heldAt(meta.holdPpm, p.targetPpm);
      return {
        id: p.id,
        targetId: meta.targetId,
        sourceId: p.sourceId,
        alias: p.alias,
        ...(p.sourceAlias ? { sourceAlias: p.sourceAlias } : {}),
        amountSats: p.amountSats,
        maxFeeSats: p.maxFeeSats,
        day: at.slice(0, 10),
        at,
        via: meta.via,
        ...(p.targetSentBefore !== undefined ? { targetSentBefore: p.targetSentBefore } : {}),
        ...(hold != null ? { holdPpm: hold } : {}),
        ...(p.peerChannels?.length ? { peerChannels: p.peerChannels } : {}),
      };
    };
    const hooks: RefillHooks = {
      onSend: (a) => {
        const entry = record({
          id: a.paymentId,
          sourceId: a.sourceId,
          sourceAlias: a.sourceAlias,
          alias: a.targetAlias,
          amountSats: a.amountSats,
          maxFeeSats: a.maxFeeSats,
          targetSentBefore: a.targetSentBefore,
          targetPpm: a.targetPpm,
          peerChannels: a.peerChannels,
        });
        (this.state.pendingRebalances ??= []).push(entry);
        try {
          this.store.writeOrThrow(this.state);
        } catch (err) {
          this.dropPending(entry.id);
          throw err;
        }
        sent.set(entry.id, entry);
        this.sendingRefills.add(entry.id);
      },
      onEnd: (paymentId, outcome) => {
        // Paid: settle() books it the moment the executor returns. Still in
        // flight: it stays pending — the reconciliation learns how it ends.
        if (outcome !== "failed") return;
        this.dropPending(paymentId);
        this.sendingRefills.delete(paymentId);
        this.persist();
      },
    };
    // Nothing was sent after all: no attempt, so no cooldown.
    const giveCooldownBack = () => {
      if (sent.size > 0) return;
      if (cooldownBefore === undefined) delete this.state.perTargetLastRebalanced[meta.targetId];
      else this.state.perTargetLastRebalanced[meta.targetId] = cooldownBefore;
    };
    const settle = async (exec: (hooks: RefillHooks) => Promise<RebalanceExecResult>): Promise<RebalanceExecResult> => {
      try {
        let res: RebalanceExecResult;
        try {
          res = await exec(hooks);
        } catch (err) {
          // The executor threw before its first attempt (LND didn't answer
          // its reads) — or after one, if ever: then the cooldown stays.
          giveCooldownBack();
          this.persist();
          throw err;
        }
        this.notePairs(meta.targetId, res);
        if (res.inFlight) {
          const { paymentId, maxFeeSats } = res.inFlight;
          // (An executor that announced nothing: recorded now.)
          if (!(this.state.pendingRebalances ?? []).some((p) => p.id === paymentId)) {
            (this.state.pendingRebalances ??= []).push(
              record({
                id: paymentId,
                sourceId: res.sourceId,
                sourceAlias: res.sourceAlias,
                alias: res.targetAlias,
                amountSats: res.amountSats,
                maxFeeSats,
                targetSentBefore: res.targetSentBefore,
                targetPpm: res.targetPpm,
                peerChannels: res.peerChannels,
              }),
            );
          }
        } else if (res.stopped) {
          // Stopped by the shutdown before its next attempt: a skip (D15),
          // nothing for the log — nothing was paid, and what failed before
          // it backs off (notePairs above). Nothing sent at all: no attempt,
          // no cooldown.
          giveCooldownBack();
        } else {
          // Its fee belongs to the budget day it was sent on, like a payment
          // that ends after a restart.
          const entry = res.paymentId ? sent.get(res.paymentId) : undefined;
          // Arrived on the peer's other channel: that channel's cooldown
          // starts too — the sats are there (the planned one keeps its own).
          // On regtest the planned target's alone was stamped (P4b).
          if (res.ok && res.landed) this.state.perTargetLastRebalanced[res.landed.id] = new Date().toISOString();
          this.rebalanceLog.append({
            ...this.rebalanceRecord(res, meta.via, heldAt(meta.holdPpm, res.ok && res.landed ? res.landed.ppm : res.targetPpm)),
            ...(entry ? { startedAt: entry.at } : {}),
          });
          if (entry) this.dropPending(entry.id);
        }
        // Spent sats and the back-off must not be forgotten if a later stage
        // of the run throws or the process restarts: saved after every refill.
        this.persist();
        return res;
      } finally {
        for (const id of sent.keys()) this.sendingRefills.delete(id);
      }
    };
    return { hooks, settle };
  }

  /** Forget a pending rebalance (it ended, or was booked). */
  private dropPending(id: string): void {
    this.state.pendingRebalances = (this.state.pendingRebalances ?? []).filter((p) => p.id !== id);
  }

  /** Rebalance payments that were still in flight when we stopped waiting —
   *  the autopilot's and manual ones, from this process or one before it: ask
   *  LND how each ended, and write the log (today's spend follows from it).
   *  One at a time: a main run and the timer share the reconciliation under
   *  way. */
  private reconcilePendingRebalances(): Promise<void> {
    // Within WORK_DEADLINES_MS.inflightCheck: a payment-status call LND never
    // answers frees the reconciliation for the next one (it books nothing
    // twice — reconcileNow asks again after every answer).
    this.reconciling ??= withDeadline("the in-flight refill check", WORK_DEADLINES_MS.inflightCheck, () => this.reconcileNow()).finally(() => {
      this.reconciling = null;
    });
    return this.reconciling;
  }

  /** The timer's share (every INFLIGHT_REBALANCE_CHECK_MS): only when a
   *  payment is pending, and never next to a main run (it reconciles first).
   *  Beside a manual refill it leaves that refill's own payments alone. */
  async checkInFlightRebalances(): Promise<void> {
    if (this.shuttingDown || this.running || (this.state.pendingRebalances ?? []).length === 0) return;
    try {
      await this.reconcilePendingRebalances();
    } catch (err) {
      console.warn(`[autopilot] checking in-flight rebalances: ${errText(err)}`);
    }
  }

  private async reconcileNow(): Promise<void> {
    const pending = this.state.pendingRebalances ?? [];
    if (pending.length === 0) return;
    const done = new Set<PendingRebalance>();
    for (const p of pending) {
      // Still this one's to book? Not while this process waits on it (a
      // manual refill under way: its entry is a write-ahead record, and LND
      // may not even know the payment yet), nor once its own refill dropped
      // it while this one asked LND about an earlier entry. (An entry no
      // refill waits on any more is left to this reconciliation alone.)
      if (this.sendingRefills.has(p.id) || !(this.state.pendingRebalances ?? []).includes(p)) continue;
      // Booked already — the process stopped between the log record and
      // saving its state: nothing to book twice.
      if (this.rebalanceLog.hasPayment(p.id)) {
        done.add(p);
        continue;
      }
      let st: { state: "confirmed"; feeSats: number; paths?: readonly PaidPath[] } | { state: "failed" | "pending" };
      try {
        st = await this.rebalancePaymentStatus(p.id, !!p.peerChannels?.length);
      } catch {
        continue; // LND can't say right now — ask again later
      }
      if (st.state === "pending") continue;
      // The answer took a while: this check may have been given up (another
      // has booked it since, or will) — and its payment may be on the books
      // already. Never twice.
      if (givenUp() || this.rebalanceLog.hasPayment(p.id) || !(this.state.pendingRebalances ?? []).includes(p)) continue;
      const manual = p.via === "manual";
      const ok = st.state === "confirmed";
      // Where it arrived: on the channel it was planned for, or on another
      // one of that peer — then that one's record (rebalanceRecord).
      const landed = st.state === "confirmed" ? landedOn(st.paths, p.targetId, p.peerChannels ?? []) : null;
      const sentBefore = landed ? landed.sentBefore : p.targetSentBefore;
      const hold = ok ? heldAt(p.holdPpm, landed ? landed.ppm : undefined) : null;
      if (p.sourceId) this.notePairs(p.targetId, { ok, sourceId: p.sourceId, failedSourceIds: ok ? [] : [p.sourceId] });
      // Arrived on the peer's other channel: its cooldown starts too, as
      // when the refill is booked at once (the review of P4, P12).
      if (landed) this.state.perTargetLastRebalanced[landed.id] = new Date().toISOString();
      // Written with the time it was sent: its fee belongs to that day's
      // budget (the maximum fee was charged there meanwhile).
      this.rebalanceLog.append({
        at: new Date().toISOString(),
        startedAt: p.at,
        via: manual ? "manual" : "autopilot",
        targetId: landed?.id ?? p.targetId,
        ...(landed ? { plannedTargetId: p.targetId } : {}),
        targetAlias: p.alias,
        sourceId: p.sourceId ?? "",
        sourceAlias: p.sourceAlias ?? "",
        amountSats: p.amountSats,
        budgetPpm: 0,
        feeSats: ok ? (st as { feeSats: number }).feeSats : null,
        costPpm: ok && p.amountSats > 0 ? Math.round(((st as { feeSats: number }).feeSats / p.amountSats) * 1_000_000) : null,
        ok,
        error: ok ? undefined : "the payment that was still in flight failed",
        paymentId: p.id,
        ...(sentBefore !== undefined ? { targetSentBefore: sentBefore } : {}),
        // (Only a refill that passed the gate carries a hold — a manual one
        // run with it too; see refillBooks.)
        ...(hold != null ? { holdPpm: hold } : {}),
      });
      done.add(p);
      console.log(`[autopilot] in-flight rebalance ${p.id.slice(0, 12)}… ended ${st.state}${ok ? ` (fee ${(st as { feeSats: number }).feeSats} sat)` : ""}`);
    }
    // Payments tracked while this ran (a manual one) stay pending.
    this.state.pendingRebalances = (this.state.pendingRebalances ?? []).filter((p) => !done.has(p));
    this.persist();
  }

  /**
   * A rebalance by hand (Rebalance tab). It counts toward the same daily fee
   * budget as the autopilot's refills (review a2: manual runs bypassed it):
   * its fee is capped at what is left — and at `maxFeeSats`, what the confirm
   * dialog promised — and with nothing left it is refused before anything is
   * paid (RebalanceBudgetError). It starts the target's cooldown and books the
   * source → target pair like the autopilot's own attempts; it is not held
   * back by them — an explicit run, and the dialog says so. It never pays
   * beside the autopilot's rebalance stage or another manual refill (null:
   * busy — the refill lock), so two payments can't both pass the budget
   * check; the rest of a main run (fees, lease promises, channel opens,
   * Magma) goes on meanwhile. Each attempt is on disk before it is sent
   * (refillBooks); a payment still in flight at the hard limit is not a
   * failure — it may land later: it is tracked like the autopilot's own
   * (pendingRebalances, which also keeps the autopilot off its two channels
   * meanwhile), and the log gets its real outcome once LND knows it.
   *
   * Like the rebalance stage, it never moves liquidity into or out of a
   * channel whose earlier payment may still land (RefillInFlightError) — a
   * second move could double what was planned — and no attempt starts after
   * the shutdown signal. A refill run from a recommended row carries the
   * gate: it passed the same check as the autopilot's refills (its payment
   * capped by it at every size), so it holds the price the gate valued it at
   * the same way (refillLots), as the Rebalancing tab says (review of P3: it
   * got no hold, and the engine could cut the fee right after it). One run
   * without the gate chose its own price and sets no floor.
   *
   * `planAt`: when the plan the request came from was made (the tab sends
   * its plan's generatedAt). A target refilled — or tried — since then is
   * refused (StalePlanError): the row was planned for a channel that is no
   * longer the one it describes (review of P3: a stale row paid a second
   * refill into a target the autopilot had just refilled). A request
   * without it (an API client of its own) is not checked. The same holds
   * for a refill of another channel of the target's peer since the plan —
   * it reached that peer (REB-2).
   *
   * Its channels are checked against the plan's rules as they stand now
   * (review 2026-11-10, REB-3 — refillRules): each source asked for must be
   * one the plan would list this minute, and the executor gets it with the
   * share it keeps and the most it gives, from those rules — whatever the
   * request says of either. A source the rules refuse is left out; with none
   * left, or a target bought on Magma in its lease, nothing is sent
   * (RefillNotAllowedError). Before, the row's one source went out without
   * its share, and a source that had routed down to 15 % local since the
   * plan was taken to 0.5 %.
   */
  async rebalanceByHand(params: RebalanceExecParams & { planAt?: string }): Promise<RebalanceExecResult | null> {
    const writeLnd = this.writeLnd;
    if (!writeLnd) throw new Error("writing is disabled");
    if (this.refilling || this.shuttingDown) return null;
    const asked = [...new Set([params.sourceId, ...(params.sources ?? []).map((s) => s.id)])];
    const busy = this.inFlightThrough([params.targetId, ...asked]);
    if (busy) throw new RefillInFlightError(busy.channelId, busy.payment);
    const { planAt, ...exec } = params;
    // A channel's last refill (or try): when it started — the cooldown
    // stamp — and when it ended, as booked. A plan made while one was under
    // way read the channel drained and is as stale as one made before it:
    // the start alone let it through (review of P4: a plan stamped between
    // an autopilot refill's start and its landing paid a second refill).
    const refilledSince = (channelId: string): string | null => {
      const lastAt = [this.state.perTargetLastRebalanced[channelId], this.rebalanceLog.lastInto(channelId)]
        .filter((at): at is string => typeof at === "string" && Number.isFinite(Date.parse(at)))
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
      return planAt !== undefined && lastAt !== undefined && Date.parse(lastAt) > Date.parse(planAt) ? lastAt : null;
    };
    const stale = refilledSince(params.targetId);
    if (stale && planAt !== undefined) throw new StalePlanError(params.targetId, stale, planAt);
    const budget = this.rebalanceBudget();
    if (budget.leftSats !== null && budget.leftSats <= 0) throw new RebalanceBudgetError(budget);
    this.refilling = { by: "manual", since: Date.now(), givenUp: () => false };
    try {
      // Under the lock: the rules are read from the node as it stands, and
      // nothing else refills between that and the payment.
      const rules = await this.refillRules(params.targetId, asked);
      if (rules.targetRefused) {
        throw new RefillNotAllowedError(params.targetId, `${rules.targetAlias} is never refilled: ${rules.targetRefused}`);
      }
      for (const id of rules.peerChannels) {
        const at = refilledSince(id);
        if (at && planAt !== undefined) throw new StalePlanError(params.targetId, at, planAt, id);
      }
      // A refill into the peer's other channel still in flight: the peer is
      // being refilled already, and that payment may still land — a second
      // one would buy its lack twice. The stage holds the whole peer back;
      // a run by hand does too (the package's review, P2: the click paid a
      // second refill toward the peer). (Its stamp is older than the plan,
      // so the stale-plan check above does not see it.)
      const intoPeer = this.inFlightThrough(rules.peerChannels);
      if (intoPeer) throw new RefillInFlightError(intoPeer.channelId, intoPeer.payment, rules.targetAlias || params.targetId);
      if (rules.sources.length === 0) {
        const [first, ...more] = rules.refused;
        throw new RefillNotAllowedError(
          first?.id ?? params.sourceId,
          more.length === 0
            ? `${first?.alias ?? params.sourceId} can't give liquidity now: ${first?.why ?? "it is not an open channel"}`
            : `None of this refill's sources can give liquidity now — ${rules.refused.map((r) => `${r.alias}: ${r.why}`).join("; ")}`,
        );
      }
      const maxFeeSats = Math.min(params.maxFeeSats ?? Infinity, budget.leftSats ?? Infinity);
      return await this.refillBooks({ targetId: params.targetId, via: "manual", holdPpm: params.gate?.revenuePpm ?? null }).settle((hooks) =>
        this.rebalanceExec(
          writeLnd,
          { ...exec, sourceId: rules.sources[0].id, sources: rules.sources, ...(Number.isFinite(maxFeeSats) ? { maxFeeSats } : {}) },
          { ...hooks, shouldStop: () => this.shuttingDown },
        ),
      );
    } finally {
      this.refilling = null;
      this.persist();
    }
  }

  /** Who holds the refill lock, in words (null: free) — the rebalancing
   *  decision and a refused manual refill say it (review 2026-10-25: a given-
   *  up rebalancing stage still holding it read "a manual refill is under
   *  way"). */
  refillBusyWhy(): string | null {
    const h = this.refilling;
    if (!h) return null;
    if (h.by === "manual") return "a manual refill is under way";
    return h.givenUp() ? GIVEN_UP_REFILL_WORDS : "the autopilot's rebalancing stage is paying a refill";
  }

  /** The 409 a refused manual refill answers with: who holds the lock. */
  refillBusyMessage(): string {
    const h = this.refilling;
    if (h?.by === "stage" && h.givenUp()) {
      return "A refill of the given-up rebalancing stage is still running — LND hasn't answered its payment yet. Try again once it does (restarting Lightning Mate frees the lock; a payment still in flight is then followed up from LND).";
    }
    return `A refill is already under way (${h?.by === "manual" ? "another manual one" : "the autopilot's"}) — try again in a few minutes.`;
  }

  /** An alert while the refill lock is held REFILL_LOCK_ALERT_MS or longer by
   *  work that can't still be legitimately paying: a manual refill (150 s at
   *  most) or a rebalancing stage given up for its deadline. A stage within
   *  its deadline may pay several refills in a row — no alarm for that. */
  refillLockAlerts(nowMs = Date.now()): { level: "warn"; message: string }[] {
    const h = this.refilling;
    if (!h || nowMs - h.since < REFILL_LOCK_ALERT_MS) return [];
    if (h.by === "stage" && !h.givenUp()) return [];
    const minutes = Math.floor((nowMs - h.since) / 60_000);
    return [
      {
        level: "warn",
        message:
          `The refill lock has been held for ${minutes} minutes by ${h.by === "manual" ? "a manual refill" : "the given-up rebalancing stage"} — LND hasn't answered its payment, and the autopilot's and manual refills wait behind it. ` +
          "If LND doesn't answer, restarting Lightning Mate frees it (a payment still in flight is then followed up from LND and booked once).",
      },
    ];
  }

  /** Rebalance payments that may still land (pendingRebalances), as the
   *  Rebalancing tab shows them. */
  refillsInFlight(): RefillInFlight[] {
    return (this.state.pendingRebalances ?? []).map((p) => ({
      targetId: p.targetId,
      alias: p.alias,
      ...(p.sourceId ? { sourceId: p.sourceId } : {}),
      ...(p.sourceAlias ? { sourceAlias: p.sourceAlias } : {}),
      amountSats: p.amountSats,
      maxFeeSats: p.maxFeeSats,
      at: p.at,
      via: p.via ?? "autopilot",
    }));
  }

  /** The first payment still in flight into or out of any of `channelIds`,
   *  and which of them it goes through. */
  private inFlightThrough(channelIds: string[]): { channelId: string; payment: RefillInFlight } | null {
    for (const payment of this.refillsInFlight()) {
      const channelId = channelIds.find((id) => id === payment.targetId || id === payment.sourceId);
      if (channelId) return { channelId, payment };
    }
    return null;
  }

  /**
   * The rebalance report the Rebalancing tab shows — exactly the plan the
   * rebalance stage works from (rebalanceReport), with today's fee budget
   * and the payments still in flight: a row whose channels one goes through
   * shows that instead of a Run button (a manual refill there is refused).
   */
  async rebalanceRecommendations(): Promise<RebalanceRecReport & { budget: RebalanceBudget; inFlight: RefillInFlight[] }> {
    const report = (await this.rebalanceReport()) as RebalanceRecReport;
    return { ...report, budget: this.rebalanceBudget(), inFlight: this.refillsInFlight() };
  }

  /**
   * The channel stage: open a channel to the best suggestion that can really
   * be opened, when on-chain funds allow (review a3-channels — package P4).
   *
   * Before, it looked at suggestion #1 only. A peer that refused (its minimum
   * channel size, no address, offline) was asked again every 30 minutes,
   * forever, and nothing else was ever tried; a top pick bigger than the
   * wallet ended the stage silently. Every deferral was written as a failed
   * run — 48 a day in a 50-run history.
   *
   * Now it walks down the ranked suggestions (planOpen decides per peer:
   * usefulness, LN+ sentiment, a recent close, an earlier refusal's back-off,
   * an address to dial, the peer's known minimum and maximum, the funds, the
   * payback) and dials at most MAX_OPEN_TRIES_PER_RUN of them; a peer that
   * refuses before anything is broadcast is remembered with a back-off and
   * the next one is tried. Opens pay an economy fee rate (OPEN_CONF_TARGET)
   * at or below the operator's maximum, and only when opening and later
   * closing pay back within OPEN_PAYBACK_MONTHS of what a channel earns here.
   * Every open goes through the shared on-chain mutex and capital ledger.
   * Waits and deferrals are the stage's decision note (D15/D16), not failed
   * runs; a real attempt that failed is a run entry — once, not again while
   * it keeps failing the same way.
   */
  private async runChannels(writeLnd: AuthenticatedLnd): Promise<AutopilotChannelOpen[]> {
    const cfg = this.state.config;
    const note = (text: string, state: DecisionState) => this.decisionNote("channels", text, state);

    // LND refused the write client the peer listing every open needs (no
    // peers:read — at start, or in an earlier run's open): asked again, which
    // is cheap, and while it still refuses no plan is worked out (LN+ lookups
    // and all) for an open that can't go out. The run that ran into it has
    // the failed open on record; this is the area's standing state.
    if (opensBlocked(writeLnd)) {
      await checkPeerListing(writeLnd);
      const blocked = opensBlocked(writeLnd);
      if (blocked) {
        note(`no channel opened — ${blocked}`, "blocked");
        return [];
      }
    }

    // An open handed to LND that never got its answer: the process went down
    // mid-open (write-ahead, openTo). Its funding may be out — it counts as
    // an open that ended unclearly, so the cooldown runs from it (review
    // 2026-10-25: a restart while LND funded an open knew no cooldown, and
    // the next run opened a second channel at once).
    if (this.state.channelOpening !== undefined && this.state.channelOpening !== null) {
      // This process's own open, LND still answering it (the stage that sent
      // it was given up meanwhile): no restart cut it off — left alone, its
      // answer books it, and no other open goes out before that (final review
      // 2026-10-25: a run in between counted it as unclear).
      const mine = this.openInFlight;
      if (mine && mine.at === this.state.channelOpening.at && mine.pubkey === this.state.channelOpening.pubkey) {
        note(
          `the open to ${mine.alias} (${fmtSat(mine.sizeSats)} sat, sent ${mine.at.slice(11, 16)} UTC) is still waiting for LND's answer — no other open until it has one`,
          "waiting",
        );
        return [];
      }
      const left = validOpening(this.state.channelOpening);
      this.state.channelOpening = null;
      if (left) {
        const prev = this.state.lastChannelOpenAt ? Date.parse(this.state.lastChannelOpenAt) : NaN;
        if (!(prev >= Date.parse(left.at))) this.state.lastChannelOpenAt = left.at;
        this.state.lastChannelOpenUnclear = left.alias;
        logLine("warn", `[autopilot] channels: the open to ${left.alias} (${fmtSat(left.sizeSats)} sat, ${left.at}) never got LND's answer — it counts as unclear, and the cooldown runs from it`);
      }
      this.persist();
    }

    // Respect the cooldown between auto-opens — after an open, and after one
    // that ended unclearly (it may have opened a channel).
    if (this.state.lastChannelOpenAt) {
      const elapsedMin = (Date.now() - new Date(this.state.lastChannelOpenAt).getTime()) / 60_000;
      if (elapsedMin < cfg.channelCooldownMinutes) {
        const unclear = this.state.lastChannelOpenUnclear;
        note(
          unclear
            ? `the open to ${unclear} ${Math.round(elapsedMin)} min ago ended unclearly — it may have opened a channel; the next open waits for the ${cfg.channelCooldownMinutes}-minute cooldown`
            : `a channel was opened ${Math.round(elapsedMin)} min ago — the next open waits for the ${cfg.channelCooldownMinutes}-minute cooldown`,
          "waiting",
        );
        return [];
      }
    }

    // A cheap look first: no point in the slow planning reads below without
    // coins to spend. What counts is the shared budget (capital.ts): balance
    // minus the effective reserve (LND's anchor reserve and the funding fee
    // included) minus every coin promised to a sold channel not yet opened —
    // Magma and LSPS1 alike, across runs and restarts.
    const pre = await spendableOnchain(this.readLnd, this.capital, cfg.channelReserveSats);
    if (pre.spendableSat <= 0) {
      note(
        `nothing to open with: ${fmtSat(pre.chainSat)} sat on chain, all of it needed for the reserve (${fmtSat(pre.reserve.totalSat)} sat)` +
          (pre.reservedSat > 0 ? ` and the ${fmtSat(pre.reservedSat)} sat promised to sold channels` : ""),
        "waiting",
      );
      return [];
    }

    // The on-chain fee an open pays: an economy rate — an open is not
    // urgent — and never above the operator's maximum. No estimate from LND:
    // no open (LND would have to guess the fee itself).
    const rate = await this.openFeeRate();
    if (rate === null) {
      note("LND gave no on-chain fee estimate — no channel is opened until it does", "waiting");
      return [];
    }
    if (rate > cfg.channelMaxFeeRate) {
      note(`on-chain fees are ${rate} sat/vB at the economy rate — above your ${cfg.channelMaxFeeRate} sat/vB maximum for opens; waiting for cheaper fees`, "waiting");
      return [];
    }

    // Capital engine (D10): with selling on, the coins Magma can
    // list are held for it — only when Magma can actually take them and is
    // expected to earn more on them (leaveForMagma) — and the rest stays free
    // for routing opens. Before, the deferral read no lease data at all (a
    // dispersion test of routing yields), and later held back every coin,
    // also what the deploy cap keeps Magma from ever listing.
    let hold: { heldSat: number; text: string | null } = { heldSat: 0, text: null };
    if (cfg.sellEnabled) {
      try {
        hold = await this.leaveForMagma();
      } catch (err) {
        // No comparison could be made: as when Amboss's book can't be read,
        // the last one stands for a day — else, with an offer listed, what
        // it can list is held (the safe side). Said in the log, with what is
        // held: it said "nothing is held back" (final review 2026-10-25).
        const why = `the comparison couldn't be made (${errText(err)})`;
        hold = await this.magmaHoldWithout(why).catch(() => ({ heldSat: 0, text: null }));
        logLine(
          "warn",
          `[autopilot] channels: the Magma comparison couldn't be made (${errText(err)}) — ${hold.heldSat > 0 ? `${fmtSat(hold.heldSat)} sat held for Magma meanwhile` : "nothing is held back for it"}`,
        );
      }
    }
    const free = Math.max(0, pre.spendableSat - hold.heldSat);
    /** Every note of the stage carries what is held for Magma, and what is
     *  free — less what an open of this run spent (`spentSat`: the note of an
     *  open read the figure from before it). */
    const withHold = (text: string, spentSat = 0): string =>
      hold.text ? `${text} · ${hold.text}${hold.heldSat > 0 ? `; ${fmtSat(Math.max(0, free - spentSat))} sat left for routing opens` : ""}` : text;
    // What is left can't fund the smallest open this stage makes (your
    // channel size, else the auto-size floor): the open waits for Magma.
    const smallest = cfg.channelSizeSats > 0 ? cfg.channelSizeSats : AUTO_SIZE_MIN_SATS;
    if (hold.heldSat > 0 && free < smallest) {
      note(
        `deferred: ${hold.text} — ${free > 0 ? `the ${fmtSat(free)} sat left` : "nothing left"} for a routing open ` +
          `(${fmtSat(pre.spendableSat)} sat spendable; the smallest open is ${fmtSat(smallest)} sat)`,
        "deferred",
      );
      return [];
    }

    // The autopilot opens channels with real capital, so it gets the LN+ trust
    // signal too: a peer other operators rate badly is a bad place to lock funds.
    const [{ suggestions }, earning, connected] = await Promise.all([
      this.channelSuggestions(),
      this.openEconomics(),
      this.connectedPeers(),
    ]);
    // The reads above take a while: the shutdown signal, or the switch going
    // off (all automation paused), may have come meanwhile.
    const halt = this.stopWhy("channelEnabled");
    if (halt) {
      note(openStopped(halt), "waiting");
      return [];
    }
    // This node's own connection first: LND keeps a few peers connected for
    // gossip at all times, so none at all means Tor or the internet is down
    // here — every dial would fail, and each failure would be booked against
    // a good peer (a day's back-off, then a week's). Nobody is dialed, and
    // nobody held back, until LND is connected again.
    if (connected === null) {
      note("LND didn't list its connected peers — no peer is dialed this run (and none is held back for it)", "error");
      return [];
    }
    if (connected.size === 0) {
      note("this node is connected to no peer at all right now (Tor or the internet down?) — no peer is dialed, and none is held back for it, until it is", "error");
      return [];
    }
    if (suggestions.length === 0) {
      note("no peer to suggest right now (no candidate in the graph passes the filters)", "idle");
      return [];
    }
    const ctx: OpenContext = {
      fixedSize: cfg.channelSizeSats > 0 ? cfg.channelSizeSats : null,
      spendableSat: free,
      heldSat: hold.heldSat,
      feeRate: rate,
      yieldPpmYear: earning?.ppmYear ?? null,
      yieldEvidence: earning?.evidence ?? null,
      maxRaiseSat: Math.floor((earning?.capitalSat ?? pre.chainSat) * MAX_CAPITAL_SHARE_PER_OPEN),
      peers: this.state.peerOpenFailures ?? {},
      connected,
      neverOpen: new Set(Object.keys(this.state.neverOpen ?? {})),
      nowMs: Date.now(),
    };

    const skipped: string[] = [];
    const refused: { alias: string; days: number; sizeLimit: boolean }[] = [];
    const out: AutopilotChannelOpen[] = [];
    let tries = 0;
    const dialsFrom = Date.now();
    for (const s of suggestions) {
      if (tries >= MAX_OPEN_TRIES_PER_RUN || (tries > 0 && Date.now() - dialsFrom > OPEN_DIAL_BUDGET_MS)) break;
      // Before each peer: an open to the one before may have taken a minute
      // and a half (a slow dial over Tor) — time enough for a pause.
      const stop = this.stopWhy("channelEnabled");
      if (stop) {
        this.persist();
        note([refusalNote(refused), openStopped(stop)].filter(Boolean).join(" · "), "waiting");
        return out;
      }
      const plan = planOpen(s, ctx);
      if ("skip" in plan) {
        skipped.push(`${s.alias}: ${plan.skip}`);
        continue;
      }
      tries += 1;
      const res = await this.openTo(writeLnd, s, plan.sizeSats, rate, hold.heldSat);
      // Its coins are gone (or may be): what the offers list is checked again,
      // as after an open by hand — this run's upkeep came before it.
      if (res.kind === "opened" || (res.kind === "refused" && !res.preBroadcast)) this.recheckOfferCapital();
      if (res.kind === "opened") {
        delete this.state.peerOpenFailures?.[s.pubkey];
        this.channelLast.delete(s.pubkey);
        this.channelLast.delete(SELF_NEWS_KEY);
        // Said when the payback could not be checked (only the fee cap applied).
        const unchecked =
          earning === null
            ? "what a channel earns here couldn't be read from LND"
            : earning.ppmYear === null
              ? unmeasuredYieldText(earning.evidence)
              : null;
        note(
          withHold(
            `opened ${fmtSat(plan.sizeSats)} sat to ${s.alias} at ${rate} sat/vB${plan.why ? ` (${plan.why})` : ""}` +
              (unchecked ? ` — no payback check: ${unchecked}` : ""),
            plan.sizeSats,
          ),
          "acted",
        );
        this.persist();
        return [...out, { alias: s.alias, sizeSats: plan.sizeSats, ok: true, transactionId: res.transactionId }];
      }
      if (res.kind === "deferred") {
        // The final capital check (inside the mutex), the shutdown or the
        // switch going off: not the peer's doing — nothing to remember about
        // it. (Earlier peers' refusals this run are said too.)
        note(withHold([refusalNote(refused), res.reason].filter(Boolean).join(" · ")), "waiting");
        return out;
      }
      if (res.kind === "blocked") {
        // LND won't list its peers to the write macaroon (no peers:read): no
        // connection can be checked, so no open can go out — to this peer or
        // any other. This node's setup, not the peer's refusal: nobody is
        // held back for it, no further peer is tried, and the area says it
        // is blocked until the operator fixes the macaroon (before, it read
        // "the peer looks offline", and each healthy peer was backed off a
        // day, then a week, then a month). In the pass's result every time;
        // a line of history only while it is news.
        const repeat = !this.channelNews(SELF_NEWS_KEY, res.reason);
        out.push({ alias: s.alias, sizeSats: plan.sizeSats, ok: false, error: res.reason, ...(repeat ? { repeat } : {}) });
        note([refusalNote(refused), `no channel opened — ${res.reason}`].filter(Boolean).join(" · "), "blocked");
        this.persist();
        return out;
      }
      // This node's own doing — its wallet, its chain, its connection — is
      // not the peer's: nobody is held back for it, and no further peer is
      // tried (each would fail the same way). One line of history while the
      // cause stays the same.
      const own = nodeSideRefusal(res.error) ?? (isUnreachable(res.error) ? await this.connectivityLost() : null);
      if (own) {
        // In the pass's result every time; a line of history only while
        // it is news (runOnce leaves `repeat` out of the history).
        const repeat = !this.channelNews(SELF_NEWS_KEY, own);
        out.push({ alias: s.alias, sizeSats: plan.sizeSats, ok: false, error: `${own} — not the peer's doing (${res.error})`, ...(repeat ? { repeat } : {}) });
        // (LND's text in full: "need 0.05 BTC only have 0.045 BTC available"
        // says how far the wallet is from it.)
        // (A macaroon LND refuses the open: the operator's to fix — blocked.)
        note(
          `no channel opened — ${own}: the open to ${s.alias} failed (${res.error.replace(/^\w+: /, "")}), not by the peer's doing — ` +
            "no peer is held back for it, and the next run tries again",
          isPermissionDenied(res.error) ? "blocked" : "error",
        );
        this.persist();
        return out;
      }
      // The node itself was fine: its next trouble is news again.
      this.channelLast.delete(SELF_NEWS_KEY);
      refused.push({ alias: s.alias, ...this.notePeerRefusal(s, res.error, plan.sizeSats) });
      const repeat = !this.channelNews(s.pubkey, res.error);
      out.push({ alias: s.alias, sizeSats: plan.sizeSats, ok: false, error: res.error, ...(repeat ? { repeat } : {}) });
      if (!res.preBroadcast) {
        // The outcome is unclear (a dropped stream, a timeout): the funding
        // may have been broadcast. No other open now — the next run sees the
        // wallet as it really is — and the cooldown runs as after an open:
        // before, the next run (30 minutes later) opened another channel
        // beside the one that may exist, whatever the operator's cooldown.
        this.state.lastChannelOpenAt = new Date().toISOString();
        this.state.lastChannelOpenUnclear = s.alias;
        note(`the open to ${s.alias} ended unclearly (${res.error}) — it may have opened a channel: no other open this run, and the next waits for the cooldown`, "error");
        this.persist();
        return out;
      }
    }
    this.persist();
    // (Every refusal counts here, also one not repeated in the run history.)
    const why = skipped.slice(0, 3).join("; ") + (skipped.length > 3 ? `; and ${skipped.length - 3} more` : "");
    // A refusal or a peer waiting out its back-off or the funds: waiting;
    // only nothing to open at all is idle.
    note(
      withHold(`no channel opened — ${[refusalNote(refused), why].filter(Boolean).join(" · ") || "no suggestion qualified"}`),
      refused.length || skipped.length ? "waiting" : "idle",
    );
    return out;
  }

  /** The peers LND is connected to right now (null: LND didn't say). */
  private async connectedPeers(): Promise<Set<string> | null> {
    try {
      const { peers } = await getPeers({ lnd: this.readLnd });
      return new Set(peers.map((p) => p.public_key));
    } catch {
      return null;
    }
  }

  /**
   * What a sold channel's open goes by (MagmaDesk.openFeeFor; review
   * 2026-11-10, LANE-4): the on-chain fee rate it pays now — LND's estimate
   * for its default 6-block target, the one the accept floor is priced with
   * (saleFeeFloor), as a whole rate (openFeeRateOf); null when LND gives
   * none — and the service fee's share of a sale's fee. Not the economy rate
   * of a routing open (openFeeRate): a sold channel has to confirm while the
   * buyer's payment is held. `urgent`: the estimate for about three blocks
   * (URGENT_OPEN_CONF_TARGET) — for the open decided at the last moment
   * (made when it costs no more than the order brings) because its time is
   * running out.
   */
  async soldChannelOpen(urgent = false): Promise<{ feeRate: number | null; serviceFeeRate: number }> {
    let feeRate: number | null = null;
    try {
      // `urgent`: an order whose time to open is running out (its buyer paid
      // Amboss, and Amboss pays us only for a channel confirmed in time) —
      // LND's estimate for about three blocks, not the default six: a cheap
      // funding transaction sent at the last moment may not get there.
      const { tokens_per_vbyte } = await getChainFeeRate({ lnd: this.readLnd, ...(urgent ? { confirmation_target: URGENT_OPEN_CONF_TARGET } : {}) });
      if (Number.isFinite(tokens_per_vbyte) && tokens_per_vbyte > 0) feeRate = openFeeRateOf(tokens_per_vbyte);
    } catch {
      feeRate = null;
    }
    return { feeRate, serviceFeeRate: saleFeeConfig().bps / 10_000 };
  }

  /** After a peer couldn't be reached: whether this node lost its own
   *  connection meanwhile — no peer connected at all (or LND can't say) —
   *  and then what to call it; null: other peers are connected, so the
   *  unreachable one is the peer's doing. */
  private async connectivityLost(): Promise<string | null> {
    const peers = await this.connectedPeers();
    if (peers === null) return "LND didn't list its connected peers";
    return peers.size === 0 ? "this node lost its connection to every peer (Tor or the internet down?)" : null;
  }

  /** The economy fee rate an automatic open pays (sat/vB, at least 1:
   *  openFeeRateOf — up only past a tenth over a whole rate), or null when
   *  LND can't estimate one. LND lifts a rate below its floor itself. */
  private async openFeeRate(): Promise<number | null> {
    try {
      const { tokens_per_vbyte } = await getChainFeeRate({ lnd: this.readLnd, confirmation_target: OPEN_CONF_TARGET });
      return Number.isFinite(tokens_per_vbyte) && tokens_per_vbyte > 0 ? openFeeRateOf(tokens_per_vbyte) : null;
    } catch {
      return null;
    }
  }

  /**
   * What a sat in this node's month-old channels earned (ppm/yr, the last
   * 30 days, capacity-weighted) — what a new channel's open and close must
   * pay back — with what that stands on, and the node's capital (on chain +
   * its side of open channels). Every open month-old channel counts, its peer
   * connected or not (monthOldChannels, CHAN-1). Yield null: no channel older
   * than a month, too little routing through them to tell (measuredYield), or
   * a forwarding history LND handed over only in part (CHAN-13: a part of
   * the earnings is not a measurement) — then there is nothing to measure a
   * payback against, and only the maximum fee rate applies (a node can
   * always open its first channels).
   *
   * (The Magma comparison, D10, quotes the same capacity-weighted figure
   * since 2026-10-25 — it asked what the MEDIAN month-old channel earned, 0
   * on a node where most channels route nothing, and deferred every open.)
   */
  async openEconomics(): Promise<{ ppmYear: number | null; capitalSat: number; evidence: YieldEvidence } | null> {
    try {
      const [chans, report, info, chain] = await Promise.all([
        getChannelsView(this.readLnd),
        getForwardsReport(this.readLnd, 30).catch(() => null),
        getWalletInfo({ lnd: this.readLnd }),
        getChainBalance({ lnd: this.readLnd }),
      ]);
      const capitalSat = chain.chain_balance + chans.filter((c) => c.status === "open").reduce((s, c) => s + c.localBalance, 0);
      const aged = monthOldChannels(chans, info.current_block_height);
      const stats = new Map((report?.perChannel ?? []).map((c) => [c.channelId, c]));
      const evidence: YieldEvidence = {
        channels: aged.length,
        capacitySat: aged.reduce((s, c) => s + c.capacity, 0),
        offline: aged.filter((c) => !c.active).length,
        forwards: aged.reduce((s, c) => s + (stats.get(c.id)?.forwardCount ?? 0), 0),
        earnedSat: aged.reduce((s, c) => s + (stats.get(c.id)?.feesEarnedSats ?? 0), 0),
        forwardsRead: report !== null && report.complete,
      };
      return { ppmYear: measuredYield(evidence), capitalSat, evidence };
    } catch {
      return null;
    }
  }

  /** An alert while the shared on-chain lock has been held for more than
   *  ONCHAIN_LOCK_ALERT_MS: an LND call that never answers (an open's
   *  funding has no deadline) holds every spend behind it — Magma accepts,
   *  LSP opens, manual opens. Derived: gone once the lock is free. */
  onchainLockAlerts(nowMs = Date.now()): { level: "warn"; message: string }[] {
    const stuck = this.capital.mutex.heldTooLong(ONCHAIN_LOCK_ALERT_MS, nowMs);
    if (!stuck) return [];
    return [
      {
        level: "warn",
        message:
          `The on-chain lock has been held by "${stuck.holder}" for ${stuck.minutes} minutes — channel opens, Magma accepts and LSP opens wait behind it. ` +
          "If LND doesn't answer, restarting Lightning Mate frees it (an open it was waiting for then counts as unclear: no second one is made during the cooldown).",
      },
    ];
  }

  /**
   * Where the capital a close frees could go, for the close list's line: the
   * opens the channel autopilot would make — its ranked suggestions, LN+
   * sentiment included, that pass its peer rules (usefulness, an LN+ rating,
   * a recent close, a refusal's back-off, an address to dial, "never open
   * automatically", a peer's size limits against your channel size and a
   * third of the node's capital) — funds and payback aside: the close frees
   * the funds (review 2026-10-25: it named the top suggestion without LN+ or
   * the skip rules, a 6–10M open the autopilot would never make).
   */
  async swapTargets(): Promise<{ alias: string; score: number; sizeSats: number }[]> {
    const cfg = this.state.config;
    // Ranked at most every SWAP_SUGGESTIONS_KEEP_MS: the ranking asks LN+
    // about peers it has no profile of, and every close-list load asked
    // again (final review 2026-10-25). A ranking that failed is not kept.
    let ranked = this.swapSuggestions;
    if (!ranked || Date.now() - ranked.at > SWAP_SUGGESTIONS_KEEP_MS) {
      const list = this.channelSuggestions().then((r) => r.suggestions);
      ranked = this.swapSuggestions = { at: Date.now(), list };
      list.catch(() => {
        if (this.swapSuggestions?.list === list) this.swapSuggestions = null;
      });
    }
    const [suggestions, connected, earning] = await Promise.all([ranked.list, this.connectedPeers(), this.openEconomics()]);
    const ctx: OpenContext = {
      fixedSize: cfg.channelSizeSats > 0 ? cfg.channelSizeSats : null,
      spendableSat: Number.POSITIVE_INFINITY,
      feeRate: 1,
      yieldPpmYear: null,
      // (A close moves capital on chain; the node's capital stays what it is.)
      maxRaiseSat: earning ? Math.floor(earning.capitalSat * MAX_CAPITAL_SHARE_PER_OPEN) : Number.POSITIVE_INFINITY,
      peers: this.state.peerOpenFailures ?? {},
      connected: connected ?? new Set(),
      neverOpen: new Set(Object.keys(this.state.neverOpen ?? {})),
      nowMs: Date.now(),
    };
    return suggestions
      .flatMap((s) => {
        const plan = planOpen(s, ctx);
        return "skip" in plan ? [] : [{ alias: s.alias, score: s.score, sizeSats: plan.sizeSats }];
      })
      .slice(0, 3);
  }

  /** For the close of a finished lease's channel (MagmaDesk
   *  closeFinishedLeases): the economy fee rate a close pays now, the
   *  operator's maximum for on-chain fees, and whether a channel routes well
   *  enough to keep — it earned (30 days), on the coins a close would free, at
   *  least what a sat of this node's month-old channels earned, capacity-weighted,
   *  and at least SOLD_CHANNEL_KEEP_PPM_YEAR — null when that can't be
   *  told: the forwarding history not read in full, or the channel list
   *  not read (final review 2026-10-25: a failed read made every sold
   *  channel "not routing well", and auto-close closed them). */
  async soldChannelClose(): Promise<{ feeRate: number | null; maxFeeRate: number; routesWell: (channelId: string) => boolean | null }> {
    const [feeRate, earning, report, chans] = await Promise.all([
      this.openFeeRate(),
      this.openEconomics(),
      getForwardsReport(this.readLnd, 30).catch(() => null),
      getChannelsView(this.readLnd).catch(() => null),
    ]);
    const ev = earning?.evidence;
    const nodePpm = earning?.ppmYear ?? (ev && ev.capacitySat > 0 ? (ev.earnedSat / ev.capacitySat) * (365 / 30) * 1_000_000 : null);
    const earned = new Map((report?.perChannel ?? []).map((c) => [c.channelId, c.feesEarnedSats]));
    const local = new Map((chans ?? []).map((c) => [c.id, c.localBalance]));
    const known = report !== null && report.complete && chans !== null;
    return {
      feeRate,
      maxFeeRate: this.state.config.channelMaxFeeRate,
      routesWell: (channelId) => {
        const sat = earned.get(channelId) ?? 0;
        const coins = local.get(channelId);
        if (!known || coins === undefined) return null;
        if (sat <= 0) return false;
        // On the coins a close would free: that is what could be sold again.
        const ppm = (sat / Math.max(coins, 1)) * (365 / 30) * 1_000_000;
        return ppm >= Math.max(nodePpm ?? 0, SOLD_CHANNEL_KEEP_PPM_YEAR);
      },
    };
  }

  /**
   * Dial the peer (outside the mutex: over Tor that can take a minute and a
   * half, and a slow routing peer must not hold up a Magma accept's capital
   * check), then check the capital again and open, inside the on-chain mutex
   * every commitment shares (Magma fulfilment, LSPS1, manual opens).
   */
  private async openTo(
    writeLnd: AuthenticatedLnd,
    s: Pick<SuggestionV2, "pubkey" | "alias" | "socket" | "sockets">,
    sizeSats: number,
    feeRate: number,
    /** Of the spendable coins, those held for Magma (leaveForMagma): not
     *  this open's either, checked again with the fresh balance. */
    heldSat = 0,
  ): Promise<
    | { kind: "opened"; transactionId?: string }
    | { kind: "deferred"; reason: string }
    | { kind: "blocked"; reason: string }
    | { kind: "refused"; error: string; preBroadcast: boolean }
  > {
    if (!this.claimOpen(s.pubkey, "autopilot")) {
      return { kind: "deferred", reason: `deferred: an open to ${s.alias} is already under way (${this.openUnderWayBy(s.pubkey) === "manual" ? "by hand" : "by the autopilot"})` };
    }
    try {
      return await this.openToClaimed(writeLnd, s, sizeSats, feeRate, heldSat);
    } finally {
      this.releaseOpen(s.pubkey);
    }
  }

  private async openToClaimed(
    writeLnd: AuthenticatedLnd,
    s: Pick<SuggestionV2, "pubkey" | "alias" | "socket" | "sockets">,
    sizeSats: number,
    feeRate: number,
    heldSat: number,
  ): Promise<
    | { kind: "opened"; transactionId?: string }
    | { kind: "deferred"; reason: string }
    | { kind: "blocked"; reason: string }
    | { kind: "refused"; error: string; preBroadcast: boolean }
  > {
    // Every address it advertises, in dialing order (then the graph's).
    const sockets = [...new Set([...(s.sockets ?? []), ...(s.socket ? [s.socket] : [])])];
    const connected = await connectForOpen(writeLnd, { pubkey: s.pubkey, sockets });
    if (!connected.ok) {
      return connected.blocked ? { kind: "blocked", reason: connected.error } : { kind: "refused", error: connected.error, preBroadcast: true };
    }
    return this.capital.mutex.run("autopilot open", async () => {
      // The reads, the dial and the wait for the mutex take a while. A
      // shutdown signal — or the switch going off — that came meanwhile must
      // not be followed by a funding broadcast.
      const halt = this.stopWhy("channelEnabled");
      if (halt) return { kind: "deferred" as const, reason: openStopped(halt) };
      // Authoritative check with a fresh balance: a Magma order accepted since
      // the look above has its coins reserved, and they are not ours to spend
      // — nor what its own open will need on top: its funding fee, its step
      // of LND's anchor reserve, and the SELL reserve its check applies (a
      // sell reserve above the channel reserve used to be spent here).
      const sp = await spendableOnchain(this.readLnd, this.capital, this.state.config.channelReserveSats);
      if (sp.spendableSat - heldSat < sizeSats) {
        return {
          kind: "deferred" as const,
          reason:
            `deferred: only ${fmtSat(Math.max(0, sp.spendableSat - heldSat))} sat spendable after the reserve` +
            (heldSat > 0
              ? `, the ${fmtSat(sp.reservedSat)} sat promised to sold channels and the ${fmtSat(heldSat)} sat held for Magma`
              : ` and the ${fmtSat(sp.reservedSat)} sat promised to sold channels`) +
            ` — ${s.alias} needs ${fmtSat(sizeSats)} sat`,
        };
      }
      const late = this.stopWhy("channelEnabled");
      if (late) return { kind: "deferred" as const, reason: openStopped(late) };
      // A channel to this node may have come since the suggestions were
      // read — a click's open that finished while this stage dialed earlier
      // picks (the review of P4, P4: the claim covers only opens that
      // overlap; the stage then funded a second channel). LND is asked here,
      // under the mutex every open takes: open or pending, it is not opened
      // to again; a look LND does not answer opens nothing either.
      let existing: Awaited<ReturnType<typeof channelsWith>>;
      try {
        existing = await channelsWith(this.readLnd, s.pubkey);
      } catch (err) {
        return { kind: "deferred" as const, reason: `deferred: LND didn't list its channels with ${s.alias} (${errText(err)}) — not opened to until it does` };
      }
      if (existing.length > 0) {
        return { kind: "deferred" as const, reason: `deferred: a channel with ${s.alias} exists already (${existing[0].pending ? "pending" : "open"}) — not opened to again` };
      }
      const routing = this.initialRoutingFee();
      // Write-ahead: on record before LND has it — a process that goes down
      // while LND funds the open finds it at the next channel stage, as an
      // open that ended unclearly (its cooldown runs). Saved, or the open is
      // not sent: a record only in memory protects nothing (final review
      // 2026-10-25: the plain write logged a failed save and went on).
      this.state.channelOpening = { pubkey: s.pubkey, alias: s.alias, sizeSats, at: new Date().toISOString() };
      try {
        this.store.writeOrThrow(this.state);
      } catch (err) {
        this.state.channelOpening = null;
        return {
          kind: "blocked" as const,
          reason: `the open to ${s.alias} couldn't be put on record before it is sent (${errText(err)}) — no open goes out until LightningMate can save its state`,
        };
      }
      const opening = this.state.channelOpening;
      this.openInFlight = opening;
      let res: Awaited<ReturnType<typeof fundChannel>>;
      try {
        res = await fundChannel(writeLnd, {
          pubkey: s.pubkey,
          localTokens: sizeSats,
          feeRate,
          routingFeePpm: routing.feeRatePpm,
          routingBaseFeeMsat: routing.baseFeeMsat,
        });
      } finally {
        if (this.openInFlight === opening) this.openInFlight = null;
      }
      // Answered: the caller records how it ended (the cooldown for an open,
      // or an unclear one; nothing for a refusal before the broadcast).
      this.state.channelOpening = null;
      if (res.ok) {
        this.state.lastChannelOpenAt = new Date().toISOString();
        this.state.lastChannelOpenUnclear = null;
        // The open cooldown is the only thing between runs that stops another
        // open — it must survive a crash right after this one.
        this.persist();
        return { kind: "opened" as const, transactionId: res.transactionId };
      }
      this.persist();
      const error = res.error ?? "the open failed";
      return { kind: "refused" as const, error, preBroadcast: isPreBroadcastRefusal(error) };
    });
  }

  /**
   * The routing fee a new channel starts with — the protected fee the fee
   * engine gives a brand-new channel (FEE_REC_DEFAULTS.newChannelMinPpm),
   * within the policy's range, and the policy's base fee. Without it a new
   * channel kept LND's own default (stock: 1 sat + 1 ppm) until something set
   * a fee: forever, with fee automation off. Manual opens start the same way.
   */
  initialRoutingFee(): { feeRatePpm: number; baseFeeMsat: number } {
    const p = this.state.config.policy;
    return {
      feeRatePpm: Math.min(p.maxPpm, Math.max(p.minPpm, FEE_REC_DEFAULTS.newChannelMinPpm)),
      baseFeeMsat: p.baseFeeMsat,
    };
  }

  /**
   * The routing fee a channel sold on Magma or through LSP mode opens with:
   * the least the fee engine lets it charge while it is sold (soldChannelFee:
   * what other nodes charge into the buyer, at least Protect ppm) — so that it
   * does not start at a new channel's 80 ppm and wait for the next fee run,
   * and stands right with fee automation off as well. Reads the public graph
   * (cached for hours; waited for MARKET_WAIT_MS at most): without a
   * reference, Protect ppm. Never fails. The caller keeps it within what the
   * lease promised (openingFee).
   */
  async soldRoutingFee(buyerPubkey: string): Promise<{ feeRatePpm: number; baseFeeMsat: number }> {
    const intoBuyer = await marketInto(this.readLnd, buyerPubkey).catch(() => null);
    return {
      feeRatePpm: soldChannelFee({ ...FEE_REC_DEFAULTS, ...this.feeV2Overrides() }, intoBuyer),
      baseFeeMsat: this.state.config.policy.baseFeeMsat,
    };
  }

  /** A peer refused an open (or couldn't be reached): remember it, with a
   *  back-off — none when it told its size limits: the next plan meets them
   *  (or skips the peer, saying why). Returns the wait, for the note. */
  private notePeerRefusal(s: Pick<SuggestionV2, "pubkey" | "alias">, error: string, sizeSats: number): { days: number; sizeLimit: boolean } {
    const peers = (this.state.peerOpenFailures ??= {});
    const prev = peers[s.pubkey];
    const fails = (prev?.fails ?? 0) + 1;
    const min = peerMinChannelFromError(error);
    const max = peerMaxChannelFromError(error);
    const sizeLimit = (min !== null && min > sizeSats) || (max !== null && max < sizeSats);
    const backoffDays = sizeLimit ? 0 : PEER_BACKOFF_DAYS[Math.min(fails, PEER_BACKOFF_DAYS.length) - 1];
    const nowMs = Date.now();
    peers[s.pubkey] = {
      alias: s.alias,
      fails,
      lastAt: new Date(nowMs).toISOString(),
      retryAt: new Date(nowMs + backoffDays * 86_400_000).toISOString(),
      error,
      ...(min !== null ? { minChannelSats: min } : prev?.minChannelSats !== undefined ? { minChannelSats: prev.minChannelSats } : {}),
      ...(max !== null ? { maxChannelSats: max } : prev?.maxChannelSats !== undefined ? { maxChannelSats: prev.maxChannelSats } : {}),
    };
    // Bounded: the oldest records go first.
    const keys = Object.keys(peers);
    if (keys.length > PEER_RECORDS_KEPT) {
      for (const k of keys.sort((a, b) => Date.parse(peers[a].lastAt) - Date.parse(peers[b].lastAt)).slice(0, keys.length - PEER_RECORDS_KEPT)) delete peers[k];
    }
    return { days: backoffDays, sizeLimit };
  }

  /** Whether a failed open is news for the run history: the first of a run
   *  of identical failures to one peer is; the same one again is not (it is
   *  counted on the peer's record and said in the decision note). Amounts
   *  don't make a failure different. */
  private channelNews(pubkey: string, error: string): boolean {
    const sig = error.replace(/\d[\d,.]*/g, "#");
    if (this.channelLast.get(pubkey) === sig) return false;
    this.channelLast.set(pubkey, sig);
    while (this.channelLast.size > 500) this.channelLast.delete(this.channelLast.keys().next().value as string);
    return true;
  }

  /**
   * Magma offer upkeep — the main run's share of selling (orders are the
   * order lane's, see pollSellOrders). With selling on, every
   * offer is kept:
   *  - fundable: it never advertises a channel the wallet can't fund after the
   *    reserve and the coins promised to other buyers, within the deploy cap.
   *    It is shrunk to what can be funded, disabled when not even its smallest
   *    channel can, and enabled again once it can. (An order the offer could
   *    not serve would otherwise end in a reject — or worse, a failed open.)
   *  - priced and shaped as configured (auto-pricing, auto-sizing, relisting).
   * Every write checks Amboss's answer, is read back to verify, and lands in
   * the run history and in the offer sync status (offerSyncStatus): a write
   * that fails is never silent, and the UI never calls an offer "managed"
   * when the writes don't land.
   */
  /**
   * After a spend outside the main run — a channel opened by hand, an
   * on-chain send, an LSPS1 sale's channel — the offers' capital is checked
   * within seconds (offerCapitalNow): before, a listed offer kept inviting
   * orders the wallet could no longer fund until the next main run, up to
   * half an hour later (review 2026-10-25, O5). One check for a burst of
   * spends; one that comes while the offers are worked on — the main run's
   * magma stage, or a check under way — waits for that (offerLock).
   */
  recheckOfferCapital(): void {
    if (this.shuttingDown || this.offerRecheckTimer) return;
    this.offerRecheckTimer = setTimeout(() => {
      this.offerRecheckTimer = undefined;
      void this.offerCapitalNow();
    }, OFFER_RECHECK_DELAY_MS);
    this.offerRecheckTimer.unref?.();
  }

  /**
   * The capital part of the offer upkeep, on its own: each offer listed only
   * while fundable, its window and total cut to what can be funded now — no
   * market read, no price, size or lease move, no new offer, no lease closed
   * (those are the main run's). Under the offers' lock (offerLock): after
   * the magma stage or a check under way, never beside one — and within
   * WORK_DEADLINES_MS.laneWork: a call that never answers frees the lock,
   * and what the given-up check still does writes nothing (stopWhy). Never
   * the main run's lock: holding it, a check skipped the run that came due
   * meanwhile without a trace — and every run, "Run once now" too, while
   * an LND call of it never answered (final review 2026-10-25,
   * PROBE-RECHECK-HANG/-LOCK). Recorded like the order lane's pass.
   */
  async offerCapitalNow(): Promise<AutopilotSell[]> {
    if (this.shuttingDown || !this.writeLnd || !this.amboss.hasKey() || this.stopWhy("sellEnabled")) return [];
    try {
      return await this.offerLock.run("the offer capital check", () =>
        withDeadline("the offer capital check", WORK_DEADLINES_MS.laneWork, async () => {
          const sells = await this.runSell({ capitalOnly: true });
          if (!givenUp()) this.recordLanePass(sells);
          return sells;
        }),
      );
    } catch (err) {
      console.warn(`[autopilot] offer capital check: ${errText(err)}`);
      return [];
    } finally {
      this.persist();
    }
  }

  private async runSell(opts: { capitalOnly?: boolean } = {}): Promise<AutopilotSell[]> {
    const cfg = this.state.config;
    if (!cfg.sellEnabled || this.shuttingDown) return [];
    if (!this.amboss.hasKey()) {
      this.decisionNote("magma", NO_AMBOSS_KEY_TEXT, "blocked");
      return [];
    }
    const key = this.amboss.getKey();
    const out: AutopilotSell[] = [];
    // What the upkeep left as it is, and why (the offer notes).
    const notes: string[] = [];
    const sync = this.syncState();
    sync.managed = true;
    const failed = (message: string): AutopilotSell[] => {
      // Given up (its deadline said so): a newer run's record stands.
      if (givenUp()) return out;
      sync.lastError = { at: new Date().toISOString(), message };
      this.decisionNote("magma", `offer upkeep failed: ${message}`, "error");
      return [...out, { orderId: "offers", action: "error", sizeSats: 0, ok: false, error: message }];
    };

    // The offers before the capital: an order that locks part of an offer after
    // this read is in the capital read below (sold, or pending), and one that
    // locked before it is in what the offer shows. The other way round it was in
    // neither, and with listing up to the cap it was listed a second time.
    let offers: MyOffer[];
    // When the listing below was asked for: an operator's click recorded
    // since then is newer than what it shows (see settleStatusRecords).
    let readAt = Date.now();
    let own: string;
    try {
      own = await getOwnPubkey(this.readLnd);
    } catch (err) {
      // LND still starting: nothing to do with Amboss.
      return failed(`could not work out the sellable capital: ${errText(err)}`);
    }
    try {
      // This node's offers only: one Amboss account can list offers for
      // several nodes, and another node's are not ours to reprice, resize,
      // enable or disable.
      readAt = Date.now();
      offers = await getMyOffers(key, own);
      this.amboss.markValid();
    } catch (err) {
      if (isAuthError(err)) await this.amboss.recheckAfterRefusal();
      return failed(`could not read your offers from Amboss: ${errText(err)}`);
    }
    // What can be sold right now: the coins (D5 reserve, minus what other
    // buyers were promised and what their opens will need) and the deploy
    // cap's headroom.
    let ctx: OfferCtx;
    try {
      await this.magma.refreshDeployed(true);
      const sp = await spendableOnchain(this.readLnd, this.capital, cfg.sellReserveSats);
      const headroom = Math.max(0, cfg.sellMaxDeploySats - this.capital.deployedSat() - this.capital.reservedSat());
      ctx = {
        ...sellable(sp, headroom, cfg.sellMaxChannelSats),
        target: () => null,
        reshape: () => null,
        lease: () => null,
        caps: this.offerFeeCaps(),
        // The lane's own floor, at the lane's fee rate (one number for both)
        // — and whether LND's estimate gave it now (saleFeeFloor).
        ...(await this.saleFeeFloor()
          .then((f) => ({ acceptFloorSat: f.sats, acceptFloorLive: f.live }))
          .catch(() => ({ acceptFloorSat: null, acceptFloorLive: false }))),
        // (Set from the engine's report below, once it is read.)
        feeEstimateMissing: false,
        listedElsewhere: 0,
        offersKnown: offers.length,
        capitalOnly: opts.capitalOnly === true,
        ordersPending: this.magma.ordersPending(),
      };
    } catch (err) {
      if (isAuthError(err)) await this.amboss.recheckAfterRefusal();
      return failed(`could not work out the sellable capital: ${errText(err)}`);
    }

    // Given up while the listing was on its way: nothing of this stage is
    // written any more — not the offers' sync record, not what it prunes;
    // a newer run's stands (final review 2026-10-25, PROBE-MAGMA-STAGE-LATE:
    // "left as it is: … given up" written over the next run's record).
    if (givenUp()) return out;
    sync.lastError = null;
    // Upkeep works again: its next failure is news (laneNews).
    this.laneLast.delete("offers");
    this.applySwitchOn(offers);

    // Nothing listed: nothing a spend can have left unfunded.
    if (opts.capitalOnly && !offers.some((o) => o.status === "ENABLED")) return out;

    let rec: MagmaV2Report | null = null;
    if ((cfg.sellAutoReprice || cfg.sellAutoSize) && !opts.capitalOnly) {
      try {
        // The same inputs the Market page uses (one builder, magmaOverrides).
        rec = await this.magmaReport(key);
      } catch (err) {
        // No recommendation: prices and shapes stay; the capital limits below
        // still apply. Not silent: the sync status says why.
        if (!givenUp()) sync.lastError = { at: new Date().toISOString(), message: `no market recommendation this run: ${errText(err)}` };
      }
    }
    const recByOffer = new Map(
      (rec?.sell.recommendations ?? []).filter((r) => r.offerId).map((r) => [r.offerId as string, r] as const),
    );
    // Each offer's search for the price it sells at, as this look left it. Only
    // the run keeps it: a page's report shows the step that is due, and takes
    // none. (Only offers whose price is the autopilot's have one.) And what
    // the offers asked until now goes into their price records — as read
    // above, and once more as this run leaves them, so that what an offer
    // sells before the next run is on record at the price it sold at.
    const searchedBefore = this.state.offerSearch ?? {};
    if (!givenUp()) {
      const looked = [...recByOffer].flatMap(([id, r]) => {
        const keep = r.search && searchToKeep(searchedBefore[id], r.search, cfg.sellPricingMode);
        return keep ? [[id, keep] as const] : [];
      });
      if (looked.length > 0) this.state.offerSearch = { ...searchedBefore, ...Object.fromEntries(looked) };
      this.notePrices(offers, recByOffer, readAt);
    }

    // The price the engine would like — handed out ONLY when the operator has
    // delegated pricing. The recommendation is also fetched for auto-sizing,
    // and in 0.7.6 every consumer treated "we have a recommendation" as "we may
    // reprice". Gating it here, at the single source, covers every path.
    ctx.target = (off) => {
      if (!cfg.sellAutoReprice) return null;
      const r = recByOffer.get(off.id);
      if (!r) return null;
      // What the move is, when it isn't the market price moving: a price of
      // nothing replaced, or a price under the profit floor raised (it is
      // raised first, whatever else the engine says — magmaRecommend).
      const why = listedForFree(off)
        ? `priced at the engine's ${fmtSat(r.recommended.feeRatePpm)} ppm + ${fmtSat(r.recommended.baseFeeSat)} sat (Amboss had it at 0 ppm + 0 sat)`
        : r.state === "below_profit_floor"
          ? `below its profit floor (${fmtSat(r.economics.profitFloorEffectivePpm)} ppm effective) — raised to the engine's ${fmtSat(r.recommended.feeRatePpm)} ppm + ${fmtSat(r.recommended.baseFeeSat)} sat`
          : undefined;
      // Any other move, with its numbers: the decision log is where a price is
      // looked up later. A step the search took since the offer has had its
      // price says why — this run's, or one a sold-out offer waited with.
      const step = r.search?.moved;
      const pricedAt = Date.parse(this.state.offerPrices?.[off.id]?.at ?? "");
      const stepNow = step && (step !== searchedBefore[off.id]?.moved || Date.parse(step.at) > pricedAt) ? step : null;
      const from = `${fmtSat(off.feeRatePpm)} ppm + ${fmtSat(off.baseFeeSats)} sat`;
      const to = `${fmtSat(r.recommended.feeRatePpm)} ppm + ${fmtSat(r.recommended.baseFeeSat)} sat`;
      const at = r.marketShare === null ? "" : ` (${Math.round(r.marketShare * 100)}% of the market's price)`;
      const move = stepNow ? `price a step ${stepNow.dir}, ${from} → ${to}${at}: ${stepNow.why}` : `price moved with the market's, ${from} → ${to}${at}`;
      return {
        fee: r.recommended.feeRatePpm,
        base: r.recommended.baseFeeSat,
        moved: r.shouldReprice,
        lease: r.recommended.minBlockLength,
        // Read from listed offers: no sale history to price from.
        listed: !r.clearing,
        move,
        ...(why ? { why } : {}),
      };
    };

    // Auto-size is offer-shape hygiene (D19): a lease buyers use and a sane
    // size window — not a lever that makes an offer fill (it isn't one below
    // Amboss's score/depth gate).
    //
    // The lease first, on its own: it needs no market recommendation and no
    // capital, so it is corrected on a capital-limited node too. Before, it
    // sat inside the window logic below — behind its "no recommendation" and
    // "not enough room" exits — and only ever moved a lease DOWN: the live
    // 4032-block offer (a length no order had used since 2022) was never
    // raised to the standard 4320.
    //
    // Only a lease no order uses is corrected (keptLeaseBlocks): a longer one
    // buyers take — 60, 90, 180 days — is the operator's choice and stays
    // (review 2026-11-10, OFFER-5: every managed offer got "the standard
    // lease", which followed the sales — 20 of 35 at 60 days, and the offer's
    // minimum went to 60 days, shutting out the 15 buyers of 30).
    ctx.lease = (off) => (cfg.sellAutoSize && !opts.capitalOnly ? keptLeaseBlocks(off.minBlockLength) : null);

    ctx.feeEstimateMissing = !!rec?.sell.feeEstimateMissing;
    // The size window: from the smallest channel that still pays for itself
    // up to what can be funded. Null when the current one is fine, so we
    // don't churn updates.
    ctx.reshape = (off) => {
      if (!rec || !cfg.sellAutoSize) return null;
      const sell = rec.sell;
      // The size floor only holds at the price it was computed for. With
      // auto-pricing off the offer keeps the operator's own price, so the floor
      // has to come from that price — otherwise sizing could open the window to
      // orders that lose money at the price actually listed.
      const floorAtOwnPrice = (): number => {
        const cost = saleCostFloorSats(sell);
        const stillNeeded = cost - off.baseFeeSats; // what the rate must earn on top of the base
        if (stillNeeded <= 0) return 0; // the base fee alone covers any size
        if (off.feeRatePpm <= 0) return Number.POSITIVE_INFINITY;
        return Math.ceil((stillNeeded * 1_000_000) / off.feeRatePpm / 50_000) * 50_000;
      };
      const wantMin = cfg.sellAutoReprice
        ? sell.recommendedMinSizeSat
        : Math.max(sell.recommendedMinSizeSat, floorAtOwnPrice());
      const room = ctx.maxOrder(Math.min(wantMin, off.minSizeSats));
      // At the wallet's or the cap's limit, a little under it (OFFER_DEPTH_MARGIN_SATS).
      const roomBelow = room < cfg.sellMaxChannelSats ? Math.max(wantMin, room - OFFER_DEPTH_MARGIN_SATS) : room;
      const wantMax = Math.max(wantMin, Math.min(sell.recommendedMaxSizeSat, roomBelow));
      if (wantMax < wantMin || room < wantMin) return null;
      // Only on a MEANINGFUL difference (autoSizedWindow, ±20 %): a window
      // much narrower than what can be funded, a floor above what is
      // economic — or one well under it: the smallest channel that pays for
      // itself moves with the mempool, both ways (review 2026-10-25: at
      // 10 sat/vB the engine wanted 850k and the offer kept 250k). The engine
      // priced the offer for this same window (magmaRecommend buildSell).
      // (Auto-relist off: never wider than what is still listed — OFFER-2.)
      // (Nor does the floor come down while LND's fee estimate is missing —
      // one it gave before stands in: the smallest channel that pays for
      // itself is read from today's rate, and prices and listing wait for
      // it too — review of P2, n5: a minimum went from 1,330,000 to 950,000
      // on the last known rate. A raise, which only turns small orders away,
      // still goes through. The engine holds the same floor, and prices the
      // window this writes.)
      return autoSizedWindow(off, wantMin, wantMax, this.offerFloorHeld(off.id) || ctx.feeEstimateMissing, cfg.sellAutoRelist ? null : off.availableSats);
    };

    const entries: OfferSyncEntry[] = [];
    for (const off of offers) {
      // Shutting down: offer upkeep can wait for the next start (its Amboss
      // calls must not use up the shutdown grace the order lane may still
      // need). Selling switched off — or all automation paused —
      // since the stage began: the offers are the operator's again, left
      // exactly as they are (the pause asked them about listed offers).
      const stop = this.stopWhy("sellEnabled");
      if (stop) {
        entries.push(this.syncEntry(off, null, undefined, this.shuttingDown ? undefined : `left as it is: ${stop}`));
        continue;
      }
      const entry = await this.upkeepOffer(key, off, ctx, out, readAt, notes);
      entries.push(entry);
      // What this offer lists now is not the next one's to list again.
      if (entry.amboss.status === "ENABLED") ctx.listedElsewhere += Math.max(0, entry.amboss.availableSats);
    }
    // Given up during the upkeep: the records stay as a newer run left them.
    if (givenUp()) return out;
    // Cut memories of offers that are gone have nothing left to give back,
    // and their ownership records nothing left to own.
    for (const id of Object.keys(this.state.offerCuts ?? {})) {
      if (!offers.some((o) => o.id === id)) delete this.state.offerCuts?.[id];
    }
    for (const id of Object.keys(this.state.offerControl ?? {})) {
      if (!offers.some((o) => o.id === id)) delete this.state.offerControl?.[id];
    }
    for (const id of Object.keys(this.state.offerPrices ?? {})) {
      if (!offers.some((o) => o.id === id)) delete this.state.offerPrices?.[id];
    }
    // (What a price search has learned takes months: one answer without any
    // offer doesn't take it. It goes once there is another offer.)
    for (const kept of offers.length > 0 ? [this.state.offerSearch, this.state.offerPriceLog] : []) {
      for (const id of Object.keys(kept ?? {})) if (!offers.some((o) => o.id === id)) delete kept?.[id];
    }
    for (const id of Object.keys(this.state.offerListedMovedAt ?? {})) {
      if (!offers.some((o) => o.id === id)) delete this.state.offerListedMovedAt?.[id];
    }
    // The offer created last: seen in the list, or missing for hours (deleted
    // on amboss.tech, or never stored) — no longer waited for.
    const made = this.state.offerCreated;
    if (made && (offers.some((o) => o.id === made.id) || !(Date.now() - Date.parse(made.at) < OFFER_CREATED_WAIT_MS))) delete this.state.offerCreated;
    const awaited = offers.length === 0 ? this.state.offerCreated : undefined;

    // Auto-list idle capital: no offer at all, leasing beats routing, and
    // auto-pricing on (listing means choosing a price, which only that switch
    // may do). Sized to what can be funded now — never the old flat 1M floor.
    // And only where selling is realistic at all (D8/m4: no automatic offer
    // for a node whose comparable offers don't sell — it would only park
    // capital and invite orders it may then have to turn down).
    const createRec = rec?.sell.recommendations.find((r) => r.mode === "create");
    // (Not while LND gives no fee estimate: what a channel costs today isn't
    // known, and a new offer's smallest order is sized by it — OFFER-13. Not
    // with a last known rate to go by, and not without one: a first start, or
    // an install from before the rate was kept, whose LND has given none yet,
    // listed an offer costed at the engine's defaults — about 1 sat/vB
    // (review of this package, R2-6).)
    // And only an offer the engine itself would list: the summary speaks for
    // the node's capital as a whole, the recommendation for the offer this
    // wallet can fund (review of this package, R2-3: with 1.2M on chain the
    // summary said "good to sell", the recommendation for that very offer
    // "do not list — above what buyers paid", and it was listed).
    const canCreate =
      !this.shuttingDown &&
      cfg.sellAutoReprice &&
      offers.length === 0 &&
      !awaited &&
      rec?.sell.state === "good_to_sell" &&
      rec.sell.onchainFeePerVbyte !== null &&
      !!createRec &&
      !NOT_LISTED_WHY[createRec.state];
    const realistic = canCreate ? await this.sellingRealistic() : null;
    let noOffer: { text: string; state: DecisionState } | null = null;
    if (offers.length === 0) {
      noOffer = awaited
        ? {
            text: `no further offer created: the one created at ${awaited.at.slice(11, 16)} UTC isn't in Amboss's list of your offers yet — looked at again next run`,
            state: "waiting",
          }
        : this.whyNoOffer(rec, createRec, realistic);
    }
    if (canCreate && rec && createRec && realistic?.ok) {
      const viable = rec.sell.minViableSizeSat ?? 1_000_000;
      const price = { feeRatePpm: createRec.recommended.feeRatePpm, baseFeeSats: createRec.recommended.baseFeeSat };
      const first = newOfferMinimum(price, ctx.acceptFloorSat, saleFeeConfig().bps / 10_000, viable, ctx.maxOrder, ctx.listable);
      const minCh = first.minSat;
      const uncovered = first.uncovered;
      const maxCh = ctx.maxOrder(minCh);
      const listed = ctx.listable(minCh);
      if (uncovered) {
        noOffer = { text: uncovered, state: "waiting" };
      } else if (!(minCh > 0 && listed >= minCh && maxCh >= minCh)) {
        noOffer = {
          text:
            `no offer listed: only ${fmtSat(listed)} sat could be listed after the reserve, promised orders and the deploy cap — below the smallest channel worth selling (${fmtSat(viable)} sat)` +
            (ctx.capRoomSat < viable ? afterLeaseNote(this.magma.afterLease()) : ""),
          state: "waiting",
        };
      }
      // The selling check above reads Amboss's public book (it can take a
      // while): the switch is asked again here — which spares the key read
      // below — and once more after that read, right before the create.
      const stop = this.stopWhy("sellEnabled");
      if (stop && minCh > 0 && listed >= minCh && maxCh >= minCh) {
        noOffer = { text: `no offer listed: ${stop}`, state: "waiting" };
      } else if (minCh > 0 && listed >= minCh && maxCh >= minCh) {
        const terms: OfferTerms = {
          totalSizeSats: listed,
          minSizeSats: minCh,
          maxSizeSats: maxCh,
          feeRatePpm: createRec.recommended.feeRatePpm,
          baseFeeSats: createRec.recommended.baseFeeSat,
          minBlockLength: standardLeaseBlocks(),
          // The routing-fee promise, always (D7) — kept by the fee autopilot.
          feeRateCapPpm: ctx.caps.feeRateCapPpm,
          baseFeeCapSats: ctx.caps.baseFeeCapSats,
          ...NO_EXTRA_TERMS,
        };
        const write: OfferWrite = {
          at: new Date().toISOString(),
          by: "autopilot",
          action: "create",
          fields: ambossFields(terms),
          ok: false,
          reason: "no offer listed, and leasing beats routing",
        };
        try {
          const pubkey = (await getWalletInfo({ lnd: this.readLnd })).public_key;
          // That read is awaited too: the switch, once more — with nothing
          // awaited between this check and the create (review of P7, round
          // 2: a pause that landed during the key read still listed the
          // offer, with nobody fulfilling its orders).
          const late = this.stopWhy("sellEnabled");
          if (late) {
            noOffer = { text: `no offer listed: ${late}`, state: "waiting" };
          } else {
            const id = await createOffer(key, pubkey, terms);
            write.ok = true;
            this.state.offerCreated = { id, at: write.at };
            const created = await getMyOffer(key, id).catch(() => null);
            write.verified = created ? termsMatch(created, terms) : undefined;
            this.rememberPrice({ id, ...terms });
            // What is wanted for it is what was sent — not what Amboss shows.
            if (created) entries.push(this.syncEntry(created, { ...fieldsOf(created), ...terms }, write));
            recByOffer.set(id, createRec);
            out.push({ orderId: id, action: "create", sizeSats: terms.totalSizeSats, ok: true });
          }
        } catch (err) {
          write.error = errText(err);
          out.push({ orderId: "new-offer", action: "create", sizeSats: terms.totalSizeSats, ok: false, error: write.error });
          sync.lastError = { at: write.at, message: `creating an offer failed: ${write.error}` };
        }
      }
    }
    this.notePrices(entries.map((e) => ({ id: e.offerId, ...e.amboss })), recByOffer, Date.now());
    sync.offers = entries;
    sync.at = new Date().toISOString();
    // Switched off (or paused) during the run: whatever was written before
    // stands; nothing was written after — said, and a wait (not "nothing to
    // do") when nothing was written at all.
    const halted = this.shuttingDown ? null : this.stopWhy("sellEnabled");
    if (halted && !noOffer?.text.endsWith(halted)) notes.push(`${halted} — no further offer change was made`);
    this.explain("magma", () => {
      const d = this.upkeepDecision(offers, entries, out, notes, noOffer, cfg);
      return halted && d.state === "idle" ? { text: d.text, state: "waiting" } : d;
    });
    return out;
  }

  /**
   * Lease over: close the sold channel to reclaim its capital ("Auto-close
   * channels after the lease ends"; MagmaDesk.closeFinishedLeases has the
   * rules). The magma stage's second half, after the offer upkeep — and
   * without it: before, the close sat inside the upkeep, which ends at once
   * with "Liquidity provision" off, so a node that stopped selling kept every
   * finished lease's channel open, its coins neither sold nor reclaimed
   * (review 2026-11-10, OFFER-9). Auto-close is a setting, not one of the
   * automation switches, so "Pause all automation" does not flip it: nothing
   * is closed while all automation is paused — nor once auto-close was
   * switched off, the process is shutting down, or this stage was given up
   * (asked again right before each close: the reads before one may answer
   * late).
   */
  private async closeEndedLeases(): Promise<AutopilotSell[]> {
    const stop = () => this.shuttingDown || givenUp() !== null || !!this.state.paused || !this.state.config.sellAutoClose;
    if (stop()) return [];
    try {
      return await this.magma.closeFinishedLeases({ shouldStop: stop });
    } catch (err) {
      return [{ orderId: "leases", action: "error", sizeSats: 0, ok: false, error: `closing finished leases: ${errText(err)}` }];
    }
  }

  /**
   * Why the autopilot lists no offer, with none on Amboss (D16: "Magma — no
   * offer listed: auto-pricing is off" was silent). Listing means choosing a
   * price, which only auto-pricing may do; then the market must pay above
   * this node's profit floor, there must be capital to list, and selling must
   * be realistic for this node (D8).
   */
  private whyNoOffer(
    rec: MagmaV2Report | null,
    createRec: MagmaSellRecommendation | undefined,
    realistic: { ok: boolean; why: string } | null,
  ): { text: string; state: DecisionState } | null {
    const cfg = this.state.config;
    // Blocked, not idle: with selling on, nothing will ever be listed until
    // the operator acts — the Overview showed "Selling ON ·
    // nothing to do" (review of P7).
    if (!cfg.sellAutoReprice) {
      return { text: "no offer listed — auto-pricing is off, so the autopilot lists none: create one on Market → Sell, or turn auto-pricing on", state: "blocked" };
    }
    if (!rec) return { text: "no offer listed: the market recommendation could not be worked out this run (see Market → Sell)", state: "error" };
    const st = rec.sell.state;
    if (st === "insufficient_capital") {
      return { text: `no offer listed: ${rec.sell.reasons[0] ?? "not enough on-chain capital to list one"}`, state: "waiting" };
    }
    if (st !== "good_to_sell") {
      return { text: `no offer listed automatically: ${rec.sell.reasons[0] ?? "leasing doesn't beat routing at today's prices"}`, state: "idle" };
    }
    if (rec.sell.onchainFeePerVbyte === null) {
      return {
        text: "no offer listed for now: LND gives no on-chain fee estimate, so what a channel costs today isn't known — one is listed once the estimate is back",
        state: "waiting",
      };
    }
    if (!createRec) return { text: "no offer listed: the engine has no price to list one at", state: "idle" };
    const notListed = NOT_LISTED_WHY[createRec.state];
    if (notListed) return { text: `no offer listed automatically: ${notListed}`, state: "idle" };
    if (realistic && !realistic.ok) return { text: `no offer listed automatically: ${realistic.why}`, state: "idle" };
    return null;
  }

  /**
   * The offer upkeep's decision (D16), said plainly: what it wrote to Amboss,
   * or why it left the offers as they are — or why there is none.
   */
  private upkeepDecision(
    offers: MyOffer[],
    entries: OfferSyncEntry[],
    out: AutopilotSell[],
    notes: string[],
    noOffer: { text: string; state: DecisionState } | null,
    cfg: AutopilotConfig,
  ): { text: string; state: DecisionState } {
    const writes = out.filter((a) => a.action !== "error" && a.action !== "skip" && a.action !== "close");
    const done = writes.filter((a) => a.ok);
    const bad = writes.filter((a) => !a.ok);
    const extra = notes.length ? ` · ${notes.join(" · ")}` : "";
    if (bad.length && !done.length) return { text: `an offer change Amboss didn't take: ${bad[0].error ?? "failed"}${extra}`, state: "error" };
    if (done.length) {
      const what = done.map((a) =>
        a.action === "create"
          ? "listed a new offer"
          : `${OFFER_VERB[a.action] ?? a.action} offer ${a.orderId.slice(0, 8)}…${a.action === "disable" && a.error ? ` (${a.error})` : offerWriteWhy(entries, a.orderId)}`,
      );
      return {
        text: `${what.join(", ")}${bad.length ? ` — ${bad.length} change${bad.length === 1 ? "" : "s"} failed (${bad[0].error ?? "failed"})` : ""}${extra}`,
        state: "acted",
      };
    }
    if (offers.length === 0) return noOffer ? { text: noOffer.text + extra, state: noOffer.state } : { text: `no offer listed${extra}`, state: "idle" };
    const listed = offers.filter((o) => o.status === "ENABLED");
    const enabled = listed.length;
    const disabled = offers.length - enabled;
    const terms = !cfg.sellAutoReprice && !cfg.sellAutoSize ? " — their terms are yours; the autopilot only keeps them fundable" : "";
    const inSync = entries.every((e) => e.wanted === null || e.inSync);
    // What is on Amboss, so "nothing to change" says what it left as it is.
    const shown = listed
      .slice(0, 2)
      .map((o) => `${o.id.slice(0, 8)}… ${fmtSat(o.availableSats)} sat, ${fmtSat(o.minSizeSats)}–${fmtSat(o.maxSizeSats)} per order at ${fmtSat(o.feeRatePpm)} ppm + ${fmtSat(o.baseFeeSats)} sat`);
    return {
      text:
        `${enabled} offer${enabled === 1 ? "" : "s"} listed${shown.length ? ` (${shown.join("; ")}${enabled > 2 ? "; …" : ""})` : ""}` +
        `${disabled ? `, ${disabled} not (${offers.filter((o) => o.status !== "ENABLED").map((o) => o.status.toLowerCase()).join(", ")})` : ""}` +
        `${inSync ? ", nothing to change" : ""}${terms}${extra}`,
      state: "idle",
    };
  }

  /** One offer's upkeep: listed only while fundable, then its terms. */
  private async upkeepOffer(
    key: string,
    off: MyOffer,
    ctx: OfferCtx,
    out: AutopilotSell[],
    readAt: number,
    notes: string[] = [],
  ): Promise<OfferSyncEntry> {
    if (off.status === "ADMIN_DISABLED") {
      return this.syncEntry(off, null, undefined, "disabled by Amboss support — only Amboss can enable it again");
    }
    this.rememberPrice(off);
    let control = this.settleStatusRecords(off, readAt);
    // One that is off the market is judged by the minimum it would be listed
    // with (auto-size; termsBeforeListing writes it first). Before, a minimum
    // raised in a week of high on-chain fees kept a sold-out offer paused for
    // good: 2.8M came back at 2 sat/vB, and it waited for the 3.03M one
    // channel had to have at 30 (2026-12-26).
    const resized = off.status === "ENABLED" || control.manual || ctx.ordersPending > 0 ? null : ctx.reshape(off);
    const smallest = Math.min(off.minSizeSats, resized?.minSizeSats ?? off.minSizeSats);
    const sellableNow = ctx.maxOrder(smallest);
    const fundable = sellableNow >= Math.max(1, smallest);
    const lackOfCapital = () =>
      `disabled by the autopilot for lack of capital: its smallest channel (${fmtSat(off.minSizeSats)} sat) can't be funded — ` +
      `${fmtSat(sellableNow)} sat sellable after the reserve, promised orders and the deploy cap; it is listed again once it can be` +
      (ctx.capRoomSat < off.minSizeSats ? afterLeaseNote(this.magma.afterLease()) : "");
    const unanswered =
      "the autopilot disabled it for lack of capital, and Amboss's answer never came — the next read of the offer tells whether the disable landed";
    const priceSource = () =>
      !control.manual && this.state.config.sellAutoReprice
        ? "the autopilot prices it once it knows a price (the market recommendation, or one it had)"
        : "edit it on Market → Sell to give it one";
    const disabledWhy = (status: string): string =>
      control.listOnAt
        ? `Selling was switched on, so it is listed again ${
            listedForFree(off)
              ? `once it has a price — Amboss has it at 0 ppm + 0 sat: ${priceSource()}`
              : !fundable
                ? `once its smallest channel (${fmtSat(off.minSizeSats)} sat) can be funded — ${fmtSat(sellableNow)} sat sellable after the reserve, promised orders and the deploy cap`
                : "with the next run"
          }; "keep disabled" on Market → Sell keeps it off`
        : listedForFree(off) && !control.freeDisabledAt
        ? `offer is ${status} and has no price on Amboss (0 ppm + 0 sat) — ${
            !control.manual && this.state.config.sellAutoReprice
              ? "the autopilot prices it once it knows a price (the market recommendation, or one it had); or edit it on Market → Sell"
              : "edit it on Market → Sell to give it one"
          }, then enable it`
        : control.freeDisabledAt
        ? !control.manual && this.state.config.sellAutoReprice
          ? "disabled by the autopilot: Amboss listed it for free (0 ppm + 0 sat) — it is listed again at the autopilot's price for it once there is one (auto-pricing), or set one on Market → Sell"
          : FREE_DISABLED_WHY
        : control.disabledByHandAt
        ? "disabled by you — the autopilot leaves it disabled; enable it on Market → Sell to list it again"
        : control.costDisabledAt
        ? `taken off the market by the autopilot below cost: at ${
            ctx.acceptFloorLive ? "today's" : "the last known"
          } on-chain fee rate opening and closing a channel costs ${fmtSat(ctx.acceptFloorSat ?? 0)} sat, and not even its largest order pays that with room to spare (${Math.round((COVER_KEEP_MARGIN - 1) * 100)} % over it) — the order lane would turn its orders down, or take them for next to nothing; listed again (its terms first) once fees are lower, or once there is capital for an order that pays for it${
            ctx.acceptFloorLive ? "" : " — on a fee rate LND's estimate gives: it isn't answering now"
          }`
        : control.autoDisabledAt
          ? lackOfCapital()
          : control.autoDisablingAt
            ? unanswered
            : `offer is ${status} — the autopilot doesn't enable an offer it didn't disable; enable it on Market → Sell to list it`;
    // A disabled offer the autopilot prices (auto-pricing on, terms not the
    // operator's) is never left at a price of nothing: its price is written —
    // whether it is listed stays the operator's click (or capital safety's,
    // just below: so one disabled for lack of capital, or disabled when
    // selling was switched on, is listed in the same run once it
    // can be funded). Without this, an offer disabled at
    // 0 ppm + 0 sat — by hand after 0.8.0's partial writes, or for capital —
    // couldn't be listed again: enabling a free offer is refused, the price
    // buttons are the autopilot's, and the autopilot priced listed offers only.
    let pricedWhileOff: OfferWrite | undefined;
    if (off.status === "DISABLED" && listedForFree(off) && !control.manual && this.state.config.sellAutoReprice) {
      const r = await this.priceDisabledFree(key, off, ctx, out);
      if (r) {
        pricedWhileOff = r.write;
        if (r.offer) off = r.offer;
      }
    }
    // Capital safety, for every offer (the operator's own too): see
    // capitalStatus and capitalToggle. One taken off the market below cost
    // waits until its orders pay for their channels again (coverableNow).
    const coverable = control.costDisabledAt ? this.coverableNow(off, ctx, control) : true;
    const wantStatus = capitalStatus(off.status, fundable, control, coverable);
    // The status change made this run, for the record when no terms write
    // follows (the Sell page says why the offer was listed again).
    let statusWrite: OfferWrite | undefined;
    if (wantStatus) {
      // Listed again only once the terms it is listed with are on Amboss —
      // written in full and read back (termsBeforeListing): its price, the size
      // that can be funded, the standard lease and promise. Before, the flip
      // came first: an offer disabled at 300 ppm + 100 sat was listed at that
      // price and repriced afterwards — or, that write not taken, stayed listed
      // at it, with a max channel it couldn't fund, until the next run.
      let firstWrite: OfferWrite | undefined;
      if (wantStatus === "ENABLED") {
        const prep = await this.termsBeforeListing(key, off, ctx, control, out);
        if ("stopped" in prep) return this.syncEntry(prep.offer, null, prep.write, `left as it is: ${prep.stopped}`);
        if ("failed" in prep) {
          if (prep.waits) return { ...this.syncEntry(prep.offer, prep.wanted, prep.write, prep.failed), listingWaits: prep.waits };
          return this.syncEntry(prep.offer, prep.wanted, prep.write, `not listed again: ${prep.failed}`);
        }
        off = prep.offer;
        firstWrite = prep.write;
      }
      const r = await this.capitalToggle(key, off, wantStatus, { fundable, sellableNow, coverable }, out);
      // Switched off before the flip (nothing sent), or while it was on its
      // way (taken off the market again: r.write says how that went).
      if (r.stopped) return this.syncEntry(r.offer, null, r.write ?? firstWrite, `left as it is: ${r.stopped}`);
      control = this.offerControlOf(off.id);
      const wanted = r.write ? { ...fieldsOf(r.offer), status: wantStatus } : null;
      if (r.unresolved) {
        // How the status change ended isn't known: nothing else is changed on
        // this offer until a read says what Amboss has.
        const why =
          wantStatus === "DISABLED" && control.autoDisablingAt
            ? unanswered
            : `${wantStatus === "DISABLED" ? "not disabled" : "not listed again"} yet: ${r.write?.error ?? "Amboss did not answer"} — tried again next run`;
        return this.syncEntry(r.offer, wanted, r.write ?? undefined, why);
      }
      if (r.offer.status !== "ENABLED") return this.syncEntry(r.offer, wanted, r.write ?? firstWrite, disabledWhy(r.offer.status));
      off = r.offer;
      statusWrite =
        r.write && firstWrite ? { ...r.write, reason: `${r.write.reason} — after its terms were written: ${firstWrite.reason}` } : (r.write ?? firstWrite);
    }
    // Taken off the market for being free, its price the autopilot's
    // (auto-pricing on, terms not the operator's): its price goes back on and
    // it is listed again once there is one — as capital safety lists again
    // what it disabled. (On the upgrade from 0.8.0, an offer the first run
    // found at 0 ppm + 0 sat with the market report down would otherwise
    // have stayed off for good.)
    if (off.status === "DISABLED" && control.freeDisabledAt && !control.manual && this.state.config.sellAutoReprice && fundable) {
      const listed = await this.relistFree(key, off, ctx, out);
      if (listed === "below_cost") {
        return this.syncEntry(
          off,
          null,
          pricedWhileOff,
          `disabled by the autopilot: Amboss listed it for free (0 ppm + 0 sat) — not listed again yet: at the autopilot's price for it no order it can fund pays for opening and closing its channel at today's fee rate (${fmtSat(ctx.acceptFloorSat ?? 0)} sat); tried again next run`,
        );
      }
      if (listed) {
        off = listed;
        control = this.offerControlOf(off.id);
      }
    }
    if (off.status !== "ENABLED") return this.syncEntry(off, null, pricedWhileOff, disabledWhy(off.status));

    let want = this.wantedTerms(off, ctx, !!control.manual);
    if (listedForFree(want.fields)) {
      // Never a price of nothing — not kept as the wanted price, never sent.
      // (A run that keeps "what Amboss has" kept 0 ppm + 0 sat: 0.8.0's
      // partial writes left offers there.) The price the offer last had goes
      // back on; with none known — or one the operator owns — it is taken off
      // the market until it has a price.
      const last = control.manual ? null : this.priceForFree(off, ctx, want.fields.minBlockLength);
      if (!last) {
        const r = await this.disableFree(key, off, out);
        return this.syncEntry(
          r.offer,
          null,
          r.write ?? undefined,
          r.offer.status === "ENABLED" ? `listed for free (0 ppm + 0 sat) and not yet taken off the market: ${r.write?.error ?? "left for the next check"}` : FREE_DISABLED_WHY,
        );
      }
      // Its sizes judged at the price it gets — the min that covers the
      // lane's accept floor among them, or off the market below cost — not
      // at 0 ppm + 0 sat, where no such check holds (final review 2026-10-25).
      want = this.wantedTerms(off, ctx, !!control.manual, {
        feeRatePpm: last.feeRatePpm,
        baseFeeSats: last.baseFeeSats,
        why: `${last.engine ? "priced at the engine's" : "price put back to the last one it had,"} ${fmtSat(last.feeRatePpm)} ppm + ${fmtSat(last.baseFeeSats)} sat (Amboss listed it at 0 ppm + 0 sat)`,
      });
    }
    if (want.belowCost) {
      // Every order it could get would be turned down by the lane: off the
      // market until fees drop (disableBelowCost), not left inviting them.
      const r = await this.disableBelowCost(key, off, want.belowCost, ctx.acceptFloorLive, out);
      control = this.offerControlOf(off.id); // its record now says why (disabledWhy)
      return this.syncEntry(r.offer, null, r.write ?? undefined, r.offer.status === "ENABLED" ? `below cost and not yet taken off the market: ${r.write?.error ?? "left for the next run"}` : disabledWhy(r.offer.status));
    }
    if (want.notes.length) notes.push(`offer ${off.id.slice(0, 8)}…: ${want.notes.join("; ")}`);
    const changed = termsChanges(off, want.fields);
    const underNote =
      want.turnedDownUnderSat !== null
        ? [
            `orders under ${fmtSat(want.turnedDownUnderSat)} sat pay less than opening and closing their channel costs at today's fee rate (${fmtSat(ctx.acceptFloorSat ?? 0)} sat) — the order lane turns them down; ${
              control.manual ? "raise its min channel (or its price) on Market → Sell" : "turn on auto-size, or raise its min channel on Market → Sell"
            }`,
          ]
        : [];
    const withUnder = (e: OfferSyncEntry): OfferSyncEntry => (want.turnedDownUnderSat !== null ? { ...e, turnedDownUnderSat: want.turnedDownUnderSat } : e);
    if (changed.length === 0) {
      // Amboss already has exactly this: the cut memory matches it as is.
      this.keepCut(off.id, want.cut);
      return withUnder(this.syncEntry(off, want.fields, statusWrite, [...want.notes, ...underNote]));
    }
    // Every term is sent, the unchanged ones too: Amboss resets what an update
    // leaves out (updateOffer) — sending only the new caps once listed this
    // node's offer at 0 ppm.
    const terms = fullTerms(want.fields, off);
    const write: OfferWrite = {
      at: new Date().toISOString(),
      by: "autopilot",
      action: "update",
      fields: ambossFields(terms),
      changed,
      ok: false,
      reason: want.reasons.join("; "),
    };
    let after = off;
    // One write per offer at a time (withOffer): an edit on Market → Sell
    // waits for this write and its read-back, and this one for the edit's.
    // Inside, the offer is read afresh: one whose terms changed since this
    // run read it — the operator's edit, or one on amboss.tech — is left as
    // it now is; the next run starts from it. (Review of P1b: the manual
    // write and this one crossed, the later one won, and the other's
    // read-back reported "not stored".)
    const outcome = await this.withOffer(off.id, async (): Promise<{ changed: MyOffer } | { stopped: string } | null> => {
      const fresh = await getMyOffer(key, off.id).catch(() => null);
      const takenOver = !control.manual && !!this.offerControlOf(off.id).manual;
      if (takenOver || (fresh && !sameTerms(fresh, off))) return { changed: fresh ?? off };
      // Right before the write, the switch — live (stopWhy): the reads before
      // it, and the wait for another write to this offer, take a while.
      const stop = this.stopWhy("sellEnabled");
      if (stop) return { stopped: stop };
      // What LightningMate doesn't set, as Amboss has it now: an edit of a
      // buyer condition on amboss.tech since this run read the offer stands.
      const now = fresh ? { ...terms, conditions: fresh.conditions, onchainPriority: fresh.onchainPriority, onchainMultiplier: fresh.onchainMultiplier } : terms;
      write.fields = ambossFields(now);
      const read = await this.writeTerms(key, off.id, now, write, fresh ?? off);
      if (read) after = read;
      return null;
    });
    if (outcome && "stopped" in outcome) return this.syncEntry(off, want.fields, statusWrite, [...want.notes, `not changed: ${outcome.stopped}`]);
    if (outcome) {
      return this.syncEntry(
        outcome.changed,
        null,
        undefined,
        "the offer changed while this run priced it (an edit on Market → Sell or on amboss.tech) — left as it is now; the next run starts from it",
      );
    }
    const ok = write.ok && write.verified !== false;
    out.push({ orderId: off.id, action: want.kind, sizeSats: want.fields.maxSizeSats, ok, ...(ok ? {} : { error: write.error }) });
    // The cut memory follows what Amboss has: updated only when the write
    // landed (a failed one left the offer — and the old memory — as it was).
    if (ok) this.keepCut(off.id, want.cut);
    if (want.listedMove) this.noteListedMove(off.id, want.fields, ok);
    if (ok) {
      console.log(`[autopilot] updated offer ${off.id}: ${changed.map((k) => `${k}=${write.fields[k]}`).join(", ")} (${write.reason})`);
    } else {
      console.warn(`[autopilot] offer ${off.id} update failed: ${write.error}`);
    }
    return withUnder(this.syncEntry(after, want.fields, write, [...want.notes, ...underNote]));
  }

  /**
   * Whether an offer taken off the market below cost would now get orders the
   * lane takes: at the price it is listed again at (the autopilot's current
   * one, its terms the autopilot's with auto-pricing on; else its own), the
   * smallest order that covers today's accept floor is one it can fund — with
   * auto-size its min goes up to it.
   *
   * "Covers" with room (COVER_KEEP_MARGIN, the margin a standing minimum is
   * kept at): it went off the market when not even the bare floor could be
   * covered, and comes back only once fees are clearly lower. Held against
   * the bare floor both ways, a fee estimate moving 4 % around that point
   * took the offer off the market and listed it again run after run (review
   * of P2 of the 2026-11 programme, R2-9).
   */
  private coverableNow(off: MyOffer, ctx: OfferCtx, control: OfferControl): boolean {
    const floorSat = ctx.acceptFloorSat;
    // Not known this run, or not LND's estimate now (the last one known while
    // it fails): it waits for a run that knows today's fee rate.
    if (!floorSat || !ctx.acceptFloorLive) return false;
    let price = { feeRatePpm: off.feeRatePpm, baseFeeSats: off.baseFeeSats };
    if (!control.manual && this.state.config.sellAutoReprice) {
      const lp = this.listingPrice(off, ctx, ctx.lease(off) ?? off.minBlockLength);
      if ("waits" in lp) return false;
      price = lp;
    }
    const cover = minSizeCoveringSat(price.feeRatePpm, price.baseFeeSats, smallestOrderPaysSat(floorSat, COVER_KEEP_MARGIN, saleFeeConfig().bps / 10_000));
    if (!Number.isFinite(cover)) return false;
    return ctx.maxOrder(Math.max(cover, off.minSizeSats)) >= Math.max(cover, off.minSizeSats);
  }

  /**
   * Take a listed offer off the market below cost (wantedTerms belowCost) —
   * a status change, never its terms: like capital safety, and listed again
   * by it (costDisabledAt, capitalStatus) once its orders pay for their
   * channels. The intent is recorded first; an answer showing it listed takes
   * the record back.
   *
   * `live`: the floor is LND's estimate now. While the estimate fails the
   * lane turns orders down by the last floor it gave, so the offer goes off
   * the market by that floor too — orders the lane rejects cost seller score
   * — and the reason says which rate it is: "today's" was untrue of a rate
   * hours old (review of P2 of the 2026-11 programme, R2-6). It is listed
   * again only on a real estimate (coverableNow).
   */
  private disableBelowCost(
    key: string,
    off: MyOffer,
    cost: { coverSat: number; floorSat: number },
    live: boolean,
    out: AutopilotSell[],
  ): Promise<{ offer: MyOffer; write: OfferWrite | null }> {
    return this.withOffer(off.id, async () => {
      const fresh = await getMyOffer(key, off.id).catch(() => null);
      if (!fresh || fresh.status !== "ENABLED") return { offer: fresh ?? off, write: null };
      if (this.stopWhy("sellEnabled")) return { offer: fresh, write: null };
      const reason =
        `below cost at ${live ? "today's on-chain fee rate" : "the last known on-chain fee rate (LND gives no estimate right now)"}: ${
          Number.isFinite(cost.coverSat) ? `only an order of ${fmtSat(cost.coverSat)} sat or more pays` : "no order pays"
        } for opening and closing its channel (${fmtSat(cost.floorSat)} sat), and it can't fund one that big — every order would be turned down; taken off the market until ${
          live ? "fees drop" : "the estimate is back and its orders pay for their channels"
        }`;
      const write: OfferWrite = { at: new Date().toISOString(), by: "autopilot", action: "disable", fields: { offer_id: off.id }, ok: false, reason };
      this.setOfferControl(off.id, { ...this.offerControlOf(off.id), costDisabledAt: write.at });
      this.persist();
      let status: string | null;
      try {
        status = await toggleOffer(key, off.id);
      } catch (err) {
        write.error = errText(err);
        status = (await getMyOffer(key, off.id).catch(() => null))?.status ?? null;
      }
      write.ok = status === "DISABLED";
      write.verified = status === null ? undefined : write.ok;
      if (status === "ENABLED") this.setOfferControl(off.id, { ...this.offerControlOf(off.id), costDisabledAt: undefined });
      if (write.ok) write.error = undefined;
      else if (!write.error) write.error = `Amboss reports the offer ${status ?? "unknown"}, not DISABLED`;
      out.push({ orderId: off.id, action: "disable", sizeSats: fresh.totalSizeSats, ok: write.ok, error: write.ok ? reason : write.error });
      this.persist();
      return { offer: { ...fresh, status: status ?? fresh.status }, write };
    });
  }

  /**
   * Send an offer's full terms and read them back (inside withOffer). Amboss's
   * "success" is its word; the stored offer is the proof, compared on EVERY
   * term. Held differently, the same terms go out once more at once — not at
   * the next run half an hour later, while the offer may be listed at a price
   * nobody chose. Still different: the write is unverified, with the
   * differences named (the offer upkeep's alert, offerAlerts). Returns the
   * offer as read back last (null: it couldn't be read).
   */
  private async writeTerms(
    key: string,
    offerId: string,
    terms: OfferTerms,
    write: OfferWrite,
    before?: Pick<MyOffer, "lockedSats" | "filledOrders">,
  ): Promise<MyOffer | null> {
    if (listedForFree(terms)) {
      // Never sent, whoever asks: it would list the offer for free.
      write.ok = false;
      write.error = "not sent: a price of 0 ppm + 0 sat would list the offer for free";
      return null;
    }
    let read: MyOffer | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        write.ok = await updateOffer(key, offerId, terms);
        write.error = write.ok ? undefined : "Amboss did not apply the update (success: false)";
      } catch (err) {
        write.ok = false;
        write.error = errText(err);
      }
      if (!write.ok) return read;
      read = await getMyOffer(key, offerId).catch(() => null);
      if (!read) {
        write.verified = undefined;
        return null;
      }
      // The total comes back as sent — a new order's lock, or one released
      // without a sale, moves only what is available — unless a sale
      // completed in between (Amboss counts it filled): then it may be lower,
      // by up to what was locked before, and is never resent higher.
      const sale = before !== undefined && read.filledOrders > before.filledOrders;
      const lowest = sale && before ? Math.max(0, terms.totalSizeSats - before.lockedSats) : terms.totalSizeSats;
      const off = termsMismatch(read, terms, [lowest, terms.totalSizeSats]);
      write.verified = off.length === 0;
      if (write.verified) {
        this.rememberPrice(read);
        if (attempt > 1) write.reason = `${write.reason ? `${write.reason} — ` : ""}stored on the second try (the first read back different)`;
        return read;
      }
      write.error = `Amboss answered success, but the offer reads back different: ${off.join("; ")}`;
      // The switch, live, before the second send (the reads take a while).
      if (attempt === 1 && this.stopWhy("sellEnabled")) return read;
      // Once more: a cut that didn't land is sent again, and so is a cut given
      // back — but after a sale never more than Amboss lists now, so what
      // went into a channel is not listed back in.
      terms = { ...terms, totalSizeSats: sale ? Math.min(terms.totalSizeSats, read.totalSizeSats) : terms.totalSizeSats };
      before = { lockedSats: read.lockedSats, filledOrders: read.filledOrders };
    }
    console.warn(`[autopilot] offer ${offerId}: ${write.error}`);
    return read;
  }

  /**
   * The offer's status records, settled against the listing this run read
   * (`readAt`: when it was asked for):
   *  - a disable the autopilot sent whose answer never came: the offer reads
   *    DISABLED now, so it landed — the autopilot's (listed again once
   *    capital returns), unless the operator has disabled it by hand since;
   *  - a record describes a DISABLED offer: once the listing shows it listed
   *    again (a click here or on amboss.tech), it is history — but only a
   *    record from BEFORE that read. A click recorded since (the operator
   *    disabled it while this run priced other offers) is newer than what the
   *    listing shows; it used to be cleared on the strength of the older
   *    read, and the click was lost.
   */
  private settleStatusRecords(off: MyOffer, readAt: number): OfferControl {
    const control = this.offerControlOf(off.id);
    const older = (at: string | undefined) => !!at && Date.parse(at) < readAt;
    const next: OfferControl = { ...control };
    if (older(control.autoDisablingAt)) {
      if (off.status === "DISABLED" && !control.disabledByHandAt) next.autoDisabledAt = control.autoDisablingAt;
      next.autoDisablingAt = undefined;
    }
    if (off.status === "ENABLED") {
      if (older(next.autoDisabledAt)) next.autoDisabledAt = undefined;
      if (older(next.disabledByHandAt)) next.disabledByHandAt = undefined;
      if (older(next.freeDisabledAt)) next.freeDisabledAt = undefined;
      if (older(next.listOnAt)) next.listOnAt = undefined;
      if (older(next.costDisabledAt)) next.costDisabledAt = undefined;
    }
    const changed =
      next.autoDisabledAt !== control.autoDisabledAt ||
      next.disabledByHandAt !== control.disabledByHandAt ||
      next.autoDisablingAt !== control.autoDisablingAt ||
      next.freeDisabledAt !== control.freeDisabledAt ||
      next.listOnAt !== control.listOnAt ||
      next.costDisabledAt !== control.costDisabledAt;
    if (changed) this.setOfferControl(off.id, next);
    return this.offerControlOf(off.id);
  }

  /**
   * The price an offer whose terms the autopilot sets (auto-pricing on) is
   * listed again at: the engine's current one for it, for the lease the offer
   * carries after the write — whether or not the engine calls it a move (a
   * disabled offer's report is "inactive") — and never an older one. Before,
   * with the report down that run, or a lease the engine's price doesn't fit
   * (auto-size off, a 5,000-block lease), it was listed at the price it had been
   * disabled at: 300 ppm + 100 sat, and never repriced. None this run: why,
   * and whether it waits for the operator ("lease") or for the next run.
   */
  private listingPrice(
    off: MyOffer,
    ctx: OfferCtx,
    leaseBlocks: number,
  ): { feeRatePpm: number; baseFeeSats: number; listed?: boolean; heldUntil?: number } | { waits: "report" | "lease"; why: string } {
    const t = ctx.target(off);
    if (!t || listedForFree({ feeRatePpm: t.fee, baseFeeSats: t.base })) {
      return { waits: "report", why: "there is no market report for it this run — tried again next run" };
    }
    // A price that follows listed offers (no sale history) moves one step
    // every six hours, and being taken off the market and listed again is
    // not a way round it: within the hold the offer comes back at the price
    // it has — written under the same rule. Before, every relist was one
    // more quarter step: 4,512 to 9,802 ppm in four dips of the wallet
    // inside one hold (second review of P2 of the 2026-11 programme, m1).
    const follows = t.listed && !t.why;
    const heldUntil = follows && !listedForFree(off) && (t.fee !== off.feeRatePpm || t.base !== off.baseFeeSats) ? this.listedMoveHeldUntil(off) : null;
    if (heldUntil !== null) return { feeRatePpm: off.feeRatePpm, baseFeeSats: off.baseFeeSats, heldUntil };
    if (!priceFitsLease(t.lease, leaseBlocks)) {
      return {
        waits: "lease",
        why:
          `its ${fmtSat(leaseBlocks)}-block lease isn't one the autopilot prices (its price is for ${fmtSat(t.lease)} blocks, and with auto-size off ` +
          "the offer keeps its lease) — set its price or its lease on Market → Sell, or turn on auto-size",
      };
    }
    return { feeRatePpm: t.fee, baseFeeSats: t.base, listed: follows };
  }

  /**
   * The terms a disabled offer is listed again with — capital safety's relist
   * and the switch-on's — put on Amboss before the listing: what it wants as a
   * listed offer (wantedTerms: the size that can be funded, with auto-size the
   * standard lease and promise), priced — its terms the autopilot's, with
   * auto-pricing on — at the autopilot's current price for it (listingPrice;
   * without one this run it waits, `failed` with `waits`). The operator's own
   * offer, or any with auto-pricing off, keeps its price; only its size is cut
   * to what can be funded. Written in full and read back; a write that fails,
   * or reads back different, keeps the offer off and says why (`failed`).
   */
  private async termsBeforeListing(
    key: string,
    off: MyOffer,
    ctx: OfferCtx,
    control: OfferControl,
    out: AutopilotSell[],
  ): Promise<
    | { offer: MyOffer; write?: OfferWrite }
    | { offer: MyOffer; write?: OfferWrite; stopped: string }
    | { offer: MyOffer; write?: OfferWrite; failed: string; wanted: OfferFields; waits?: "report" | "lease" }
  > {
    const manual = !!control.manual;
    let listAt: { feeRatePpm: number; baseFeeSats: number; listed?: boolean; heldUntil?: number } | undefined;
    if (!manual && this.state.config.sellAutoReprice) {
      const price = this.listingPrice(off, ctx, ctx.lease(off) ?? off.minBlockLength);
      if ("waits" in price) {
        return {
          offer: off,
          failed: `waits for the autopilot's price before it is listed again: ${price.why}`,
          wanted: this.wantedTerms(off, ctx, manual).fields,
          waits: price.waits,
        };
      }
      listAt = price;
    }
    // Its sizes judged at the price it is listed at (the min that covers the
    // lane's accept floor among them).
    const want = this.wantedTerms(off, ctx, manual, listAt);
    if (want.belowCost) {
      return {
        offer: off,
        failed: `not listed again: below cost at today's fee rate — no order it can fund pays for opening and closing its channel (${fmtSat(want.belowCost.floorSat)} sat); tried again next run`,
        wanted: want.fields,
      };
    }
    // A price of nothing is never written: capital safety refuses to list it.
    if (listedForFree(want.fields)) return { offer: off };
    const changed = termsChanges(off, want.fields);
    if (changed.length === 0) return { offer: off };
    const write: OfferWrite = {
      at: new Date().toISOString(),
      by: "autopilot",
      action: "update",
      fields: ambossFields(fullTerms(want.fields, off)),
      changed,
      ok: false,
      reason: `before it is listed again: ${want.reasons.join("; ") || "its terms as they are to be listed"}`,
    };
    type Done = { read: MyOffer | null } | { stopped: string; fresh: MyOffer } | { changedMeanwhile: MyOffer | null } | { listedMeanwhile: MyOffer };
    const done = await this.withOffer(off.id, async (): Promise<Done> => {
      const fresh = await getMyOffer(key, off.id).catch(() => null);
      // Listed meanwhile (a click, amboss.tech): no flip follows — its terms
      // are kept as a listed offer's, by the upkeep below.
      if (fresh?.status === "ENABLED") return { listedMeanwhile: fresh };
      if (!fresh || !sameTerms(fresh, off) || !!this.offerControlOf(off.id).manual !== manual) return { changedMeanwhile: fresh };
      const stop = this.stopWhy("sellEnabled");
      if (stop) return { stopped: stop, fresh };
      // What LightningMate doesn't set goes back as Amboss has it now.
      const terms = fullTerms(want.fields, fresh);
      write.fields = ambossFields(terms);
      return { read: await this.writeTerms(key, off.id, terms, write, fresh) };
    });
    if ("listedMeanwhile" in done) return { offer: done.listedMeanwhile };
    if ("stopped" in done) return { offer: done.fresh, stopped: done.stopped };
    if ("changedMeanwhile" in done) {
      return {
        offer: done.changedMeanwhile ?? off,
        failed: done.changedMeanwhile
          ? "the offer changed while this run priced it (an edit on Market → Sell or on amboss.tech) — the next run starts from it"
          : "it couldn't be read from Amboss before its terms were written — tried again next run",
        wanted: want.fields,
      };
    }
    const ok = write.ok && write.verified === true;
    out.push({ orderId: off.id, action: want.kind, sizeSats: want.fields.maxSizeSats, ok, ...(ok ? {} : { error: write.error }) });
    if (want.listedMove) this.noteListedMove(off.id, want.fields, ok);
    if (!ok || !done.read) {
      return {
        offer: done.read ?? off,
        write,
        failed: `the terms it is to be listed with weren't taken — ${write.error ?? "Amboss's read-back doesn't show them"}; tried again next run`,
        wanted: want.fields,
      };
    }
    this.keepCut(off.id, want.cut);
    console.log(`[autopilot] offer ${off.id}: ${write.reason}`);
    return { offer: done.read, write };
  }

  /**
   * selling went off — or all automation was paused — while a
   * flip that lists the offer was on its way: the switch-off (its dialog
   * disables what is listed) saw nothing listed, so nobody would decide this
   * offer's orders. Off again, by state: it was just listed. Recorded as the
   * switch-off's disable; one that doesn't land is raised as an alert
   * (offerPriceAlerts: listed with selling off).
   */
  private async unlistAfterSwitchOff(key: string, offerId: string, why: string, out: AutopilotSell[]): Promise<{ status: string | null; write: OfferWrite }> {
    const write: OfferWrite = {
      at: new Date().toISOString(),
      by: "autopilot",
      action: "disable",
      fields: { offer_id: offerId },
      ok: false,
      reason: `${why} while it was being listed — taken off the market again: with selling off nobody decides its orders`,
    };
    let status: string | null;
    try {
      status = await toggleOffer(key, offerId);
    } catch (err) {
      write.error = errText(err);
      status = (await getMyOffer(key, offerId).catch(() => null))?.status ?? null;
    }
    write.ok = status === "DISABLED";
    write.verified = status === null ? undefined : write.ok;
    if (write.ok) write.error = undefined;
    else if (!write.error) write.error = `Amboss reports the offer ${status ?? "unread"}, not DISABLED`;
    if (write.ok) {
      this.setOfferControl(offerId, { ...this.offerControlOf(offerId), autoDisabledAt: undefined, listOnAt: undefined, costDisabledAt: undefined, disabledByHandAt: write.at });
    } else {
      console.warn(`[autopilot] offer ${offerId} listed with selling off — could not take it off the market: ${write.error}`);
    }
    out.push({ orderId: offerId, action: "disable", sizeSats: 0, ok: write.ok, ...(write.ok ? {} : { error: write.error }) });
    return { status, write };
  }

  /**
   * Capital safety's status change, safe against everyone else who changes
   * the status. Amboss's toggle FLIPS whatever the status is, so a flip sent
   * on a status that changed since it was read does the opposite of what was
   * decided. Before, the flip went by the listing read at the start of the
   * run (the engine call and other offers' upkeep came in between): an
   * operator's disable landing in that window was ENABLED again by the
   * autopilot's "disable" — an unfundable offer listed, the click lost — and
   * a disable Amboss applied without answering in time left no record that
   * the autopilot had made it, so the offer was never listed again. Now:
   *  - one status change per offer at a time (withOffer): a click on Market
   *    → Sell waits for this one, and reads the offer afresh;
   *  - the offer and its record are read afresh, and the flip is sent only
   *    while they still call for it;
   *  - a disable is recorded as the autopilot's intent before it is sent: an
   *    answer that never comes is settled by the next read of the offer;
   *  - an answer that isn't the wanted status means another flip crossed this
   *    one (on amboss.tech, another tool) — wanting the same status, as there
   *    are only two: read again, and flipped once more while Amboss still
   *    shows the other;
   *  - the result is merged into the record as it is NOW: a click recorded
   *    meanwhile stands (the operator's disable wins over the autopilot's).
   */
  private capitalToggle(
    key: string,
    off: MyOffer,
    want: "ENABLED" | "DISABLED",
    cap: { fundable: boolean; sellableNow: number; coverable?: boolean },
    out: AutopilotSell[],
  ): Promise<{ offer: MyOffer; write: OfferWrite | null; unresolved?: boolean; stopped?: string }> {
    return this.withOffer(off.id, async () => {
      const action = want === "ENABLED" ? "enable" : "disable";
      const byCapital = !!this.offerControlOf(off.id).autoDisabledAt;
      const byCost = !!this.offerControlOf(off.id).costDisabledAt;
      const reason =
        want === "ENABLED"
          ? byCost
            ? "its orders pay for their channels again at today's fee rate (the autopilot had taken it off the market below cost)"
            : byCapital
            ? "its smallest channel can be funded again (the autopilot had disabled it for lack of capital)"
            : "Selling was switched on with it disabled — it has a price, and its smallest channel can be funded"
          : `its smallest channel (${off.minSizeSats} sat) can't be funded: ${cap.sellableNow} sat sellable after the reserve, promised orders and the deploy cap`;
      const write: OfferWrite = { at: new Date().toISOString(), by: "autopilot", action, fields: { offer_id: off.id }, ok: false, reason };
      const report = (ok: boolean) =>
        out.push({ orderId: off.id, action, sizeSats: off.totalSizeSats, ok, error: ok ? (want === "ENABLED" ? undefined : reason) : write.error });
      const read = (): Promise<MyOffer | null> => getMyOffer(key, off.id).catch(() => null);
      const fresh = await read();
      if (!fresh) {
        write.error = "could not read the offer from Amboss before changing its status — tried again next run";
        report(false);
        return { offer: off, write, unresolved: true };
      }
      // Changed since the listing was read (a click, amboss.tech): decided
      // afresh at the next run, on what Amboss shows then.
      if (capitalStatus(fresh.status, cap.fundable, this.offerControlOf(off.id), cap.coverable ?? true) !== want) return { offer: fresh, write: null };
      // Never listed again without a price (listedForFree): it stays disabled
      // until it has one — the operator's to set on Market → Sell.
      if (want === "ENABLED" && listedForFree(fresh)) {
        return { offer: fresh, write: null, stopped: "it has no price on Amboss (0 ppm + 0 sat) — listed again once it has one" };
      }
      // Whose price it is listed at, said: the autopilot's (written just before,
      // termsBeforeListing), or the offer's own — the operator's terms, or
      // auto-pricing off.
      if (want === "ENABLED") {
        const whose = this.offerControlOf(off.id).manual
          ? "your price"
          : this.state.config.sellAutoReprice
            ? "the autopilot's price"
            : "its own price (auto-pricing is off)";
        write.reason = `${reason} — listed at ${whose}, ${fmtSat(fresh.feeRatePpm)} ppm + ${fmtSat(fresh.baseFeeSats)} sat`;
      }
      // selling switched off (or all automation paused) since the
      // run began: no flip — the operator was asked what to do with listed
      // offers when they paused, and an offer is listed again only while
      // selling is on.
      const stop = this.stopWhy("sellEnabled");
      if (stop) return { offer: fresh, write: null, stopped: stop };
      if (want === "DISABLED") {
        this.setOfferControl(off.id, { ...this.offerControlOf(off.id), autoDisablingAt: write.at });
        this.persist();
      }
      const flip = async (): Promise<string | null> => {
        try {
          const answered = await toggleOffer(key, off.id);
          if (answered === want) return answered;
          // Another flip crossed this one: what does Amboss show now?
          const now = await read();
          if (!now || now.status === want) return now?.status ?? null;
          write.reason = `${reason} — the offer was flipped by someone else meanwhile, so it was flipped once more`;
          return await toggleOffer(key, off.id);
        } catch (err) {
          write.error = errText(err);
          // It may have landed without its answer: the offer says.
          return (await read())?.status ?? null;
        }
      };
      const status = await flip();
      // Merged into the record as it is now: a click recorded meanwhile — the
      // operator's disable — wins over the autopilot's.
      const current = this.offerControlOf(off.id);
      const next: OfferControl = { ...current };
      if (status === want) {
        next.autoDisabledAt = want === "DISABLED" && !current.disabledByHandAt ? write.at : undefined;
        next.autoDisablingAt = undefined;
        // Listed: what the switch-on asked for is done, and so is a below-cost
        // disable (its orders pay again).
        if (want === "ENABLED") {
          next.listOnAt = undefined;
          next.costDisabledAt = undefined;
        }
      } else if (status !== null) {
        next.autoDisablingAt = undefined; // it didn't land
      }
      // (Status unknown — no answer, and the offer can't be read: the intent
      // stays, and the next read of the offer settles it.)
      this.setOfferControl(off.id, next);
      write.ok = status === want;
      write.verified = status === null ? undefined : write.ok;
      if (write.ok) write.error = undefined;
      else if (!write.error) write.error = `Amboss reports the offer ${status}, not ${want}`;
      report(write.ok);
      // Listed — while selling went off (or all automation was
      // paused) after the check above: off again (unlistAfterSwitchOff).
      const late = write.ok && want === "ENABLED" && !this.state.config.sellEnabled ? this.stopWhy("sellEnabled") : null;
      if (late) {
        const undo = await this.unlistAfterSwitchOff(key, off.id, late, out);
        return { offer: { ...fresh, status: undo.status ?? "ENABLED" }, write: undo.write, stopped: late };
      }
      return status === null ? { offer: fresh, write, unresolved: true } : { offer: { ...fresh, status }, write };
    });
  }

  /**
   * The terms the autopilot wants for an enabled offer, and what a capital
   * cut among them would have to give back later (OfferCut). An offer the
   * operator took over (`manual`) keeps every term of theirs — only the
   * capital cut (and giving it back) applies to it. `notes`: what it would
   * have changed but didn't, and why (for the sync status).
   */
  private wantedTerms(
    off: MyOffer,
    ctx: OfferCtx,
    manual: boolean,
    /** The price it is to be listed again at (termsBeforeListing, relistFree),
     *  or the one a free offer gets back (upkeepOffer): applied before the
     *  size checks below, which judge the price it gets. `why`: the reason
     *  said for it (else "priced at the engine's …"). */
    listAt?: { feeRatePpm: number; baseFeeSats: number; why?: string; listed?: boolean; heldUntil?: number },
  ): {
    fields: OfferFields;
    kind: SellActionKind;
    reasons: string[];
    notes: string[];
    cut: OfferCut | null;
    /** Not even its largest fundable order pays for its channel at today's
     *  fee rate (auto-size, terms the autopilot's): taken off the market. */
    belowCost: { coverSat: number; floorSat: number } | null;
    /** Orders under this size are turned down as below cost (the operator's
     *  terms, or auto-size off: the window stays theirs — said, not changed). */
    turnedDownUnderSat: number | null;
    /** The price follows LISTED offers in these terms (no sale history):
     *  written, the next such step waits (listedMoveHeldUntil). */
    listedMove: boolean;
  } {
    const cfg = this.state.config;
    const w = fieldsOf(off);
    const reasons: string[] = [];
    const notes: string[] = [];
    let kind: SellActionKind = "reprice";
    let repriced = false;
    let listedMove = false;
    const heldNote = (until: number) =>
      `not repriced yet: there is no sale history to price from, and the price follows listed offers one step every ${Math.round(LISTED_MOVE_HOLD_MS / 3_600_000)} hours (a quarter at most) — the next one is due ${new Date(until).toISOString().slice(11, 16)} UTC`;
    const shape = manual ? null : ctx.reshape(off);
    // Auto-relist off and less listed than the offer's own smallest order:
    // nothing can be ordered from it, and nothing is listed again. Such an
    // offer is left as it is until the operator lists more — no price that
    // follows the market, no minimum raised a second time: the first raise
    // above the listing changed the size the engine prices for, so the next
    // run moved the price back down and the minimum up again, two writes for
    // an offer that sells nothing (review of P2 of the 2026-11 programme,
    // R2-5). A reshape that brings the window back within the listing ends it.
    // Only the move that follows the market is held: a price of nothing and a
    // price under the profit floor are still put right — they lift it once, and
    // neither comes back the run after.
    const unorderable = !manual && !cfg.sellAutoRelist && off.availableSats < off.minSizeSats && !(shape && ctx.ordersPending === 0);
    if (!manual) {
      // The lease first: a price holds only for the lease it is for. The
      // engine prices each offer for the lease it carries after this write
      // (magmaRecommend.ts) — the one it keeps, or the standard one in place
      // of a lease no order uses; a price meant for another lease goes on only where it
      // can't undercharge (priceFitsLease: the old 4,032-block offer takes
      // the 4,320-block price; a 5,000-block one never the 4,320 one).
      const lease = ctx.lease(off);
      const leaseAfter = lease ?? w.minBlockLength;
      const t = ctx.target(off);
      if (t?.moved && unorderable && !t.why) {
        notes.push(
          `not repriced: less is listed (${fmtSat(off.availableSats)} sat) than its smallest order (${fmtSat(off.minSizeSats)} sat) and auto-relist is off — it sells nothing until you list more, and is priced again then`,
        );
      } else if (t?.moved && t.listed && !t.why && this.listedMoveHeldUntil(off) !== null) {
        // Asks are prices nobody has to pay: followed a quarter at a time
        // (the engine's cap), and one step every six hours — not one a run
        // (review of P2 of the 2026-11 programme, R2-4).
        notes.push(heldNote(this.listedMoveHeldUntil(off) as number));
      } else if (t?.moved) {
        if (priceFitsLease(t.lease, leaseAfter)) {
          w.feeRatePpm = t.fee;
          w.baseFeeSats = t.base;
          repriced = true;
          listedMove = t.listed && !t.why;
          const move = t.why ?? t.move;
          reasons.push(
            t.lease === leaseAfter
              ? move
              : `${move} (priced for the standard ${fmtSat(t.lease)}-block lease; with auto-size off the offer keeps its ${fmtSat(leaseAfter)} blocks)`,
          );
        } else {
          notes.push(
            `not repriced: the market price is for a ${fmtSat(t.lease)}-block lease, and this offer promises ${fmtSat(leaseAfter)} blocks — ` +
              (t.lease < leaseAfter ? "that price would undercharge for its own, longer lease" : "that price is for a much longer lease than its own") +
              ". With auto-size off its lease stays: turn on auto-size (it gives the offer the standard lease, priced for it), or edit the offer on Market → Sell",
          );
        }
      }
      if (listAt && (listAt.feeRatePpm !== w.feeRatePpm || listAt.baseFeeSats !== w.baseFeeSats)) {
        w.feeRatePpm = listAt.feeRatePpm;
        w.baseFeeSats = listAt.baseFeeSats;
        repriced = true;
        // Listed again at a price read from listed offers: a step like any
        // other, and the next one waits (listingPrice).
        listedMove = !!listAt.listed;
        reasons.push(listAt.why ?? `priced at the engine's ${fmtSat(listAt.feeRatePpm)} ppm + ${fmtSat(listAt.baseFeeSats)} sat`);
      }
      if (listAt?.heldUntil !== undefined && !notes.includes(heldNote(listAt.heldUntil))) notes.push(heldNote(listAt.heldUntil));
      if (shape && ctx.ordersPending > 0) {
        // What a pending order holds isn't sold yet: a wider window lists it a
        // second time, and the next order is turned down for capital.
        notes.push("size window left as it is: an order waits for approval or is being served");
      } else if (shape) {
        w.minSizeSats = shape.minSizeSats;
        w.maxSizeSats = shape.maxSizeSats;
        // With auto-relist the listing follows the window's max. Without it
        // what a sale took stays out: the window was sized within what is
        // still listed (autoSizedWindow), and the listing is not touched
        // (review 2026-11-10, OFFER-2: 1M left of a 3M offer was 2M for sale
        // again as soon as the window moved — a fee move is enough — and the
        // write named only the size window).
        if (cfg.sellAutoRelist) w.availableSats = Math.max(w.availableSats, shape.maxSizeSats);
        kind = "resize";
        reasons.push(
          cfg.sellAutoRelist
            ? "size window set from the smallest channel that pays for itself up to what can be funded"
            : "size window set from the smallest channel that pays for itself up to what can be funded and is still listed (auto-relist is off: what was sold is not listed again)",
        );
      }
      // Standard offer terms (D7, with auto-size): a lease buyers use, and
      // the routing-fee promise the fee autopilot keeps for every sold
      // channel. With every offer-automation switch off, an offer's terms are
      // the operator's — its promise too (one set on amboss.tech stays) — and
      // only the capital limits below apply. (Before, the promise was written
      // with every switch off, while the diagnostics said "only the capital
      // limits apply".)
      if (lease !== null && lease !== w.minBlockLength) {
        reasons.push(`lease set to the standard ${lease} blocks (was ${w.minBlockLength} — a length no order uses)`);
        w.minBlockLength = lease;
        if (kind === "reprice" && !repriced) kind = "terms";
      }
      if (cfg.sellAutoSize && (w.feeRateCapPpm !== ctx.caps.feeRateCapPpm || w.baseFeeCapSats !== ctx.caps.baseFeeCapSats)) {
        reasons.push(`routing-fee promise set to ${ctx.caps.feeRateCapPpm} ppm + ${ctx.caps.baseFeeCapSats} sat base for the lease`);
        w.feeRateCapPpm = ctx.caps.feeRateCapPpm;
        w.baseFeeCapSats = ctx.caps.baseFeeCapSats;
        if (kind === "reprice" && !repriced) kind = "terms";
      }
    }
    // Never inviting an order the order lane turns down as below cost (review
    // 2026-10-25): at today's fee rate an order must pay at least opening and
    // closing its channel (the lane's accept floor, the same sum — rate × size
    // + base — the base fee's check uses). With auto-size, its terms the
    // autopilot's, the min goes up to the smallest order that pays that with
    // room over it and the minimum profit (coveringMinSizeSat: a fee estimate
    // a little higher by the time an order comes must not make the lane turn
    // the offer's own smallest order down; review 2026-11-10, OFFER-10 and
    // OFFER-4) — as near to it as the capital funds; when not even the
    // largest order it can fund pays the bare floor, it is taken off the
    // market (belowCost, the upkeep). Otherwise the window stays the
    // operator's, and the sync record says from which size orders are turned
    // down.
    let belowCost: { coverSat: number; floorSat: number } | null = null;
    let turnedDownUnderSat: number | null = null;
    const floorSat = ctx.acceptFloorSat;
    if (floorSat && !listedForFree(w)) {
      const cover = minSizeCoveringSat(w.feeRatePpm, w.baseFeeSats, floorSat);
      if (!manual && cfg.sellAutoSize) {
        const share = saleFeeConfig().bps / 10_000;
        // An order can be funded — and, with auto-relist off, is no larger
        // than what the offer still lists (nothing is listed again for it).
        const fundable = (x: number) => ctx.maxOrder(x) >= x;
        const want = coveringMinSizeSat(w, floorSat, share, (x) => fundable(x) && (cfg.sellAutoRelist || x <= w.availableSats));
        const keepSize = minSizeCoveringSat(w.feeRatePpm, w.baseFeeSats, smallestOrderPaysSat(floorSat, COVER_KEEP_MARGIN, share));
        if (!want) {
          if (unorderable) {
            // Nothing can be ordered from it as it is: no order the lane
            // would turn down, so no minimum to raise and nothing to take
            // off the market.
          } else if (cover > w.minSizeSats && Number.isFinite(cover) && fundable(cover)) {
            // Auto-relist off and less listed than the smallest order that
            // pays: the minimum goes there all the same — the offer sells
            // nothing until more is listed, instead of orders the lane turns down.
            w.minSizeSats = cover;
            w.maxSizeSats = Math.max(w.maxSizeSats, cover);
            kind = "resize";
            reasons.push(
              `min channel raised to ${fmtSat(cover)} sat: at today's fee rate a smaller order pays less than opening and closing its channel costs (${fmtSat(floorSat)} sat) — the order lane would turn it down. Less than that is still listed and auto-relist is off: the offer sells nothing until you list more`,
            );
          } else if (cover > w.minSizeSats) {
            belowCost = { coverSat: cover, floorSat };
          }
        } else if (w.minSizeSats < (w.minSizeSats === off.minSizeSats ? Math.min(keepSize, want.sizeSat) : want.sizeSat)) {
          // Two margins, so that a fee estimate moving by a little rewrites
          // nothing: the minimum the offer HAS stands while its smallest
          // order pays the keep margin; a minimum written now — this one, or
          // the one the reshape above just set — gets the write margin's
          // room. (Review of this package, R2-1: the keep margin was held
          // against the reshaped minimum too, so a fresh one went out paying
          // ×1.16 over the lane's floor and was rewritten on the next 2 %.)
          //
          // Where the reshape lowered it (it asks for the smallest channel
          // worth selling, run after run, wherever that is well under the
          // offer's), the minimum the offer has is put back as long as it
          // pays the keep margin and no more than the relax margin: the
          // estimate creeping down doesn't rewrite it either.
          const relaxSize = minSizeCoveringSat(w.feeRatePpm, w.baseFeeSats, smallestOrderPaysSat(floorSat, COVER_RELAX_MARGIN, share));
          const stays = off.minSizeSats > w.minSizeSats && standingMinimumStays(off.minSizeSats, want, relaxSize);
          const to = stays ? off.minSizeSats : want.sizeSat;
          w.minSizeSats = to;
          w.maxSizeSats = Math.max(w.maxSizeSats, to);
          // (A minimum that stays what the offer has is no change and gets no
          // line. One the reshape took down comes out lower than the offer's:
          // the line said "raised to" for a move from 3.89M to 3.42M.)
          if (to !== off.minSizeSats) {
            const moved = to > off.minSizeSats ? "raised to" : "lowered to";
            kind = "resize";
            reasons.push(
              want.level === "margin"
                ? `min channel ${moved} ${fmtSat(to)} sat: a smaller order pays less than ${fmtSat(want.paysSat)} sat — opening and closing its channel costs ${fmtSat(floorSat)} sat at today's fee rate, the rest is the minimum profit and room for on-chain fees to rise before the order lane turns the smallest order down`
                : `min channel ${moved} ${fmtSat(to)} sat: at today's fee rate a smaller order pays less than opening and closing its channel costs (${fmtSat(floorSat)} sat) — the order lane would turn it down (no room over that: a larger smallest order can't be funded)`,
            );
          }
        }
      } else if (cover > w.minSizeSats) {
        turnedDownUnderSat = Number.isFinite(cover) ? cover : w.maxSizeSats + 1;
      }
    }
    // What an earlier capital cut took goes back in — up to what it was, and
    // no further than what can be funded now (the clamp below). Auto-sizing
    // decided the window afresh this run: then its max is the wish. Not while
    // an order holds part of an offer unsold — waiting for approval, or taken
    // on and not yet booked: what it holds would be listed a second time
    // (review 2026-10-25: a run during a pending 1.95M order raised the total
    // 4.5M → 6.45M; after the accept the next order was refused for capital).
    const earlier = this.liveCut(off);
    const holdBack = ctx.ordersPending > 0;
    const pendingNote = () =>
      `${ctx.ordersPending} order${ctx.ordersPending === 1 ? " waits" : "s wait"} for approval or ${ctx.ordersPending === 1 ? "is" : "are"} being served — what ${ctx.ordersPending === 1 ? "it holds isn't" : "they hold isn't"} sold yet`;
    if (!holdBack) {
      if (earlier?.max && !shape && earlier.max.wish > w.maxSizeSats) w.maxSizeSats = earlier.max.wish;
      if (earlier?.listed) w.availableSats += earlier.listed.cutSats;
    } else if (earlier) {
      notes.push(`what a capital cut took is not given back yet: ${pendingNote()}`);
    }
    // Shared with this node's other offers: what they list is not this one's.
    const listable = Math.max(0, ctx.listable(w.minSizeSats) - ctx.listedElsewhere);
    const fundableMax = Math.max(w.minSizeSats, ctx.maxOrder(w.minSizeSats));
    // (Its max as it will be: an earlier cut's wish above what can be funded
    // kept an offer listed with nothing for sale.)
    const topUpTo = Math.min(w.maxSizeSats, fundableMax);
    if (!manual && cfg.sellAutoRelist && w.availableSats < topUpTo && topUpTo <= listable) {
      if (holdBack) {
        notes.push(`not topped back up: ${pendingNote()}`);
      } else {
        w.availableSats = topUpTo;
        kind = "relist";
        reasons.push("sold out — topped back up");
      }
    }
    // With auto-size and auto-relist the offer lists what the capital cap and
    // the wallet allow, not just its largest order: a cap of 10M listed 5M, a
    // window of up to 2M on 4.6M spendable listed 2M — and offers with little
    // listed rarely sell (≤ 5M: 2 of 33; 5–50M: 4 of 10, review 2026-10-17). In
    // whole steps, a step of the wallet's counting once what can be listed clears
    // it by a margin, so that its small moves (a fee estimate, a reserve) don't
    // rewrite it. Only for a node's one offer: several share the capital as they
    // are set. Auto-relist off keeps its meaning: what a sale took stays out.
    const depthManaged = !manual && cfg.sellAutoSize && cfg.sellAutoRelist && ctx.offersKnown <= 1;
    const walletLimited = listable < ctx.capRoomSat - ctx.listedElsewhere;
    const depth = Math.floor(Math.max(0, listable - (walletLimited ? OFFER_DEPTH_MARGIN_SATS : 0)) / OFFER_DEPTH_STEP_SATS) * OFFER_DEPTH_STEP_SATS;
    // (Not in the capital check after a spend: that only cuts.)
    if (depthManaged && !ctx.capitalOnly && w.availableSats < depth && (!walletLimited || depth - off.availableSats >= OFFER_DEPTH_MARGIN_SATS)) {
      if (holdBack) {
        notes.push(`not listed up to ${fmtSat(depth)} sat yet: ${pendingNote()}`);
      } else {
        w.availableSats = depth;
        kind = "resize";
        reasons.push(`listed up to the ${fmtSat(depth)} sat your capital cap and the wallet allow`);
      }
    }
    // Never advertise what can't be funded (shared capital, D4/D5).
    const wantMax = w.maxSizeSats;
    const wantListed = w.availableSats;
    w.maxSizeSats = Math.min(w.maxSizeSats, fundableMax);
    // Down to the step below — never under the largest order it takes, nor over
    // what can be funded: a listing under its max sells nothing bigger (the
    // engine calls an offer "exhausted" only once less is listed than its
    // smallest order).
    if (w.availableSats > listable) w.availableSats = depthManaged ? Math.min(listable, Math.max(depth, w.maxSizeSats)) : listable;
    if (depthManaged && walletLimited) {
      // Up by less than the margin, at the wallet's limit, isn't worth a write:
      // a wallet hovering there gave capital cuts and give-backs of 10–20k, run
      // after run. With room to spare what a cut took goes back, however little.
      if (w.maxSizeSats > off.maxSizeSats && w.maxSizeSats - off.maxSizeSats < OFFER_DEPTH_MARGIN_SATS && fundableMax - wantMax < OFFER_DEPTH_MARGIN_SATS && off.maxSizeSats >= w.minSizeSats) w.maxSizeSats = off.maxSizeSats;
      if (w.availableSats > off.availableSats && w.availableSats - off.availableSats < OFFER_DEPTH_MARGIN_SATS && listable - wantListed < OFFER_DEPTH_MARGIN_SATS && off.availableSats >= w.maxSizeSats) w.availableSats = off.availableSats;
    }
    w.totalSizeSats = off.lockedSats + w.availableSats;
    if (w.minSizeSats > off.minSizeSats) this.offerFloorRaisedAt.set(off.id, Date.now());
    if (w.maxSizeSats < off.maxSizeSats) {
      kind = "resize";
      reasons.push(`max channel cut to the ${w.maxSizeSats} sat that can be funded`);
    }
    if (w.availableSats < off.availableSats) {
      kind = "resize";
      reasons.push(`listed liquidity cut to the ${w.availableSats} sat that can be funded`);
    }
    if (earlier && (w.maxSizeSats > off.maxSizeSats || w.availableSats > off.availableSats)) {
      kind = "resize";
      reasons.push(
        `capital is back — giving back what a capital cut took (max channel ${off.maxSizeSats} → ${w.maxSizeSats}, listed ${off.availableSats} → ${w.availableSats} sat)`,
      );
    }
    const cut: OfferCut = { at: new Date().toISOString() };
    if (w.maxSizeSats < wantMax) cut.max = { wish: wantMax, set: w.maxSizeSats };
    if (w.availableSats < wantListed) cut.listed = { cutSats: wantListed - w.availableSats, setTotal: w.totalSizeSats };
    // Held back: the earlier cut's memory stays (merged with one made now), so
    // what it took is given back once the pending orders are decided.
    if (holdBack && earlier) {
      cut.at = earlier.at;
      if (earlier.max) cut.max = cut.max ? { wish: Math.max(cut.max.wish, earlier.max.wish), set: cut.max.set } : earlier.max;
      if (earlier.listed) cut.listed = cut.listed ? { cutSats: cut.listed.cutSats + earlier.listed.cutSats, setTotal: cut.listed.setTotal } : earlier.listed;
    }
    return { fields: w, kind, reasons, notes, cut: cut.max || cut.listed ? cut : null, belowCost, turnedDownUnderSat, listedMove };
  }

  /** The memory of an earlier capital cut on this offer — only the parts
   *  Amboss still shows as the cut left them. A value changed since (by the
   *  operator on amboss.tech, or a sale that shrank the total) is no longer
   *  the autopilot's to give back. */
  private liveCut(off: MyOffer): OfferCut | null {
    const c = this.state.offerCuts?.[off.id];
    if (!c) return null;
    const live: OfferCut = { at: c.at };
    if (c.max && c.max.set === off.maxSizeSats) live.max = c.max;
    if (c.listed && c.listed.setTotal === off.totalSizeSats) live.listed = c.listed;
    return live.max || live.listed ? live : null;
  }

  private keepCut(offerId: string, cut: OfferCut | null): void {
    if (cut) (this.state.offerCuts ??= {})[offerId] = cut;
    else if (this.state.offerCuts) delete this.state.offerCuts[offerId];
  }

  // ── who owns an offer's terms (OfferControl) ────────────────────────────────

  private offerControlOf(offerId: string): OfferControl {
    return this.state.offerControl?.[offerId] ?? {};
  }

  private setOfferControl(offerId: string, control: OfferControl): void {
    const clean: OfferControl = {
      ...(control.manual ? { manual: control.manual } : {}),
      ...(control.autoDisabledAt ? { autoDisabledAt: control.autoDisabledAt } : {}),
      ...(control.autoDisablingAt ? { autoDisablingAt: control.autoDisablingAt } : {}),
      ...(control.disabledByHandAt ? { disabledByHandAt: control.disabledByHandAt } : {}),
      ...(control.freeDisabledAt ? { freeDisabledAt: control.freeDisabledAt } : {}),
      ...(control.listOnAt ? { listOnAt: control.listOnAt } : {}),
      ...(control.costDisabledAt ? { costDisabledAt: control.costDisabledAt } : {}),
    };
    if (Object.keys(clean).length) (this.state.offerControl ??= {})[offerId] = clean;
    else if (this.state.offerControl) delete this.state.offerControl[offerId];
  }

  /**
   * The offers read first after selling was switched on
   * (sellSwitchOn): each one that was disabled at the switch — as the last
   * offer sync showed it — and still is gets listed again once it has a price
   * and its smallest channel can be funded (listOnAt, capitalStatus), whoever
   * owns its terms. Not one disabled since: listed at the switch (or unknown
   * to that sync), or disabled by hand after it. With no sync to go by, every
   * offer disabled now. Once per switch-on: an offer disabled by hand
   * afterwards stays off.
   */
  private applySwitchOn(offers: MyOffer[]): void {
    const sw = this.state.sellSwitchOn;
    if (!sw) return;
    for (const o of offers) {
      if (o.status !== "DISABLED") continue;
      if (sw.disabled && !sw.disabled.includes(o.id)) continue;
      const control = this.offerControlOf(o.id);
      if (control.disabledByHandAt && Date.parse(control.disabledByHandAt) > Date.parse(sw.at)) continue;
      // The switch-on supersedes the disable it found — the operator's, or
      // the autopilot's for a price of nothing (still never listed free).
      this.setOfferControl(o.id, { ...control, disabledByHandAt: undefined, freeDisabledAt: undefined, listOnAt: sw.at });
    }
    this.state.sellSwitchOn = null;
    this.persist();
  }

  /** The operator created or edited the offer by hand (or took it over): its
   *  terms are theirs until they hand it back (resumeOfferAutomation). Who
   *  disabled it, if anyone, is unchanged — an edit is not a status click. */
  pauseOfferAutomation(offerId: string, why: string): void {
    this.forgetPageReport();
    this.setOfferControl(offerId, { ...this.offerControlOf(offerId), manual: { since: new Date().toISOString(), why } });
    this.persist();
  }

  /** "Let the autopilot manage it": the offer's terms are the autopilot's
   *  again (with selling on), from the next run. A disable by
   *  hand still stands. */
  resumeOfferAutomation(offerId: string): void {
    this.forgetPageReport();
    this.setOfferControl(offerId, { ...this.offerControlOf(offerId), manual: undefined });
    this.persist();
  }

  /** The operator enabled or disabled the offer by hand (Market → Sell, or
   *  turning selling off): the listing is theirs — a disable
   *  sticks (until they enable it, or switch selling on again:
   *  noteSellSwitch), an enable lists it — and the terms stay with whoever
   *  had them. */
  offerStatusSetByHand(offerId: string, status: string, read?: MyOffer): void {
    this.forgetPageReport();
    // What the click found (a click that changed nothing: the offer was so
    // already): the offer sync shows it — a switch-on goes by what that shows.
    if (read) this.noteOfferRead(read);
    const control = this.offerControlOf(offerId);
    this.setOfferControl(offerId, {
      ...control,
      // Whatever the autopilot had disabled (or was disabling, or was to list
      // after selling was switched on) is superseded by the click.
      autoDisabledAt: undefined,
      autoDisablingAt: undefined,
      freeDisabledAt: undefined,
      listOnAt: undefined,
      costDisabledAt: undefined,
      disabledByHandAt: status === "DISABLED" ? new Date().toISOString() : undefined,
    });
    this.persist();
  }

  /**
   * One status change per offer at a time, whoever makes it — the offer
   * upkeep's capital safety, or a click on Market → Sell (the toggle route).
   * Amboss's toggle flips whatever the status is, so two flips that cross
   * undo each other; each reads the offer afresh inside this, never by a
   * status the other just changed.
   */
  async withOffer<T>(offerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.offerChains.get(offerId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chain = prev.then(() => mine);
    this.offerChains.set(offerId, chain);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.offerChains.get(offerId) === chain) this.offerChains.delete(offerId);
    }
  }

  // ── the Magma engine, eligibility and sellable capital ──────────────────────

  /** The Magma engine's report with THIS autopilot's inputs — the one call the
   *  Market page and the offer upkeep share (a8: they used to differ). */
  async magmaReport(key: string = this.amboss.getKey()): Promise<MagmaV2Report> {
    // The lane's own sellable figure, where it can be read: "what your wallet
    // can fund now" is what the lane would accept now.
    const capital = await this.sellCapital().catch(() => null);
    const inputs = {
      ...this.magmaOverrides(),
      sellableNowSat: capital?.maxChannelSat ?? null,
      listableNowSat: capital?.listableSat ?? null,
      laneOpens: (id: string) => this.magma.opensItself(id),
    };
    return getMagmaRecommendations(this.readLnd, key, inputs);
  }

  /** The report the pages read — shared (see magmaReportShared). */
  private pageReport: { at: number; sig: string; report: Promise<MagmaV2Report> } | null = null;

  /**
   * The Magma report for the pages, read once and shared for
   * MAGMA_REPORT_SHARE_MS (review a6-ux:polling-and-stale-data: each read
   * is four Amboss calls plus LND's channels, chain and 30 days of flow, and
   * seven views asked for it — Market → Orders every 30 s: ~600 Amboss calls
   * an hour). Concurrent asks share one read; a different key or different
   * engine inputs (a settings change) read afresh, and so does the first ask
   * after an offer was written or taken over by hand (forgetPageReport). A
   * failed read is not kept. The autopilot's own offer upkeep always reads
   * fresh (magmaReport).
   */
  magmaReportShared(key: string = this.amboss.getKey()): Promise<MagmaV2Report> {
    const sig = JSON.stringify([key, this.magmaOverrides()]);
    const now = Date.now();
    const hit = this.pageReport;
    if (hit && hit.sig === sig && now - hit.at < MAGMA_REPORT_SHARE_MS) return hit.report;
    const report = this.magmaReport(key);
    const entry = { at: now, sig, report };
    this.pageReport = entry;
    report.catch(() => {
      if (this.pageReport === entry) this.pageReport = null;
    });
    return report;
  }

  /** Something the pages' report shows changed (an offer written or taken
   *  over by hand): the next ask reads afresh. */
  forgetPageReport(): void {
    this.pageReport = null;
  }

  /** What this node could list on Magma now: the coins after the effective
   *  reserve (D5) and every promised order, within the deploy cap's headroom;
   *  and the largest single channel of that (the max-channel cap).
   *  `refreshDeployed: false` takes the deploy cap's share as the ledger last
   *  knew it (the order lane and the main run keep it current) instead of
   *  asking Amboss — for callers that must not wait on Amboss (the Overview). */
  async sellCapital(opts: { refreshDeployed?: boolean } = {}): Promise<{ listableSat: number; maxChannelSat: number }> {
    const cfg = this.state.config;
    // The deploy cap's share of channels sold and still leased (Amboss).
    if (opts.refreshDeployed !== false && this.amboss.hasKey()) await this.magma.refreshDeployed().catch(() => undefined);
    const sp = await spendableOnchain(this.readLnd, this.capital, cfg.sellReserveSats);
    const headroom = Math.max(0, cfg.sellMaxDeploySats - this.capital.deployedSat() - this.capital.reservedSat());
    const listableSat = floor10k(Math.min(sp.spendableSat, headroom));
    return { listableSat, maxChannelSat: floor10k(Math.min(listableSat, cfg.sellMaxChannelSats)) };
  }

  /** Can this node realistically sell on Magma (D8)? From Amboss's public
   *  book (cached a day) and the capital it could list now. */
  async magmaEligibility(force = false): Promise<Eligibility> {
    const own = await getOwnPubkey(this.readLnd);
    const [capital, book] = await Promise.all([this.sellCapital(), publicBook(own, force).catch(() => null)]);
    const result = assessEligibility(book, capital);
    this.lastEligibility = result;
    return result;
  }

  /** Better than "not realistic"? (D8/D10) Unknown counts as no: nothing is
   *  listed, and no capital held back, on evidence that isn't there. */
  private async sellingRealistic(): Promise<{ ok: boolean; why: string; eligibility: Eligibility | null }> {
    let e: Eligibility | null = null;
    try {
      e = await this.magmaEligibility();
    } catch (err) {
      return { ok: false, why: `the selling check could not be made (${errText(err)})`, eligibility: null };
    }
    if (e.verdict === "possible_but_slow" || e.verdict === "realistic") return { ok: true, why: e.reasons[0] ?? "", eligibility: e };
    return {
      ok: false,
      why:
        e.verdict === "unknown"
          ? `the selling check has no answer (${e.reasons[0] ?? "no public data"})`
          : `selling is not realistic for this node yet — ${e.reasons[0] ?? ""}`,
      eligibility: e,
    };
  }

  /**
   * How much of the spendable capital the channel stage leaves for Magma
   * (D10, a3-channels; 2026-10-25), with the note that says why — nothing
   * when any of these fails:
   *  - Magma can take it: a key Amboss accepts, and an offer of this node
   *    listed as of this run's upkeep, which comes first (offersTake);
   *  - selling is better than "not realistic" (the eligibility check, D8);
   *  - the lease income it can expect — offers like this node's fill ~N
   *    times a year (capped by its own offer's record once listed
   *    MAGMA_OWN_RECORD_DAYS: magmaFillsPerYear), each netting what leases
   *    sell for (marketPrice: Amboss's own fee not in it) minus the on-chain
   *    costs and the service fee — beats what a sat of this node's month-old
   *    channels earned
   *    (capacity-weighted: the figure the payback check quotes; before, the
   *    MEDIAN channel — 0 on a node where most channels route nothing, so any
   *    lease income deferred every open, for good).
   * What is held is only what Magma can list — the deploy cap's headroom
   * (sellCapital), and no more than the offers take (offersTake): before, a
   * deferral held the whole wallet (20M on chain against a 2M cap left ~18M
   * neither routed nor leased); the rest is free for routing opens. Each
   * comparison is kept (magmaHold): when Amboss's public book can't be read — it is cached in memory, so right after a
   * restart — the last one stands for MAGMA_HOLD_KEEP_MS and the note says
   * so; past that nothing is held. No routing history (no month-old
   * channel) or no clearing price: nothing held — a node can always open its
   * first channels.
   */
  private async leaveForMagma(): Promise<{ heldSat: number; text: string | null }> {
    const none = { heldSat: 0, text: null };
    if (!this.amboss.hasKey() || this.amboss.getValidity() === false) return none;
    if (!this.offersTake(null)) return none;
    const realistic = await this.sellingRealistic();
    const e = realistic.eligibility;
    // No answer from Amboss's public book (unreadable, or nothing to judge
    // by): the last comparison stands, for a day — else the safe side.
    if (!e || e.verdict === "unknown") return this.magmaHoldWithout(realistic.why, e?.own.listableSat);
    const keep = (hold: { heldSat: number; text: string | null }) => {
      this.state.magmaHold = { at: new Date().toISOString(), ...hold };
      this.persist(); // the comparison a restart's first runs fall back on
      return hold;
    };
    if (!realistic.ok || !e.comparable) return keep(none);
    // Nothing to sell right now is no comparison: kept as one, "0 held" stood
    // for a day whenever Amboss's book couldn't be read after the coins came
    // back.
    const takes = this.offersTake(e.own.listableSat);
    const heldSat = Math.min(e.own.listableSat, takes?.sat ?? 0);
    if (!takes || heldSat <= 0) return none;
    const own = await getOwnPubkey(this.readLnd).catch(() => null);
    const book = own ? cachedPublicBook(own)?.book : undefined;
    const mine = book && own ? book.offers.filter((o) => o.sellerPubkey === own) : [];
    const since = Math.min(...mine.map((o) => Date.parse(o.createdAt)).filter(Number.isFinite));
    const record = mine.length && Number.isFinite(since) ? { fills: mine.reduce((s, o) => s + o.filledOrders, 0), listedDays: (Date.now() - since) / 86_400_000 } : null;
    const comparablePerYear = e.comparable.fillsPerMonth * 12;
    const fills = magmaFillsPerYear(comparablePerYear, record);
    const market = marketPrice({ ambossFeePpm: ambossFeeOf(book?.offers) });
    if (!market || fills.perYear <= 0) return keep(none);
    const fillSize = Math.min(e.own.maxChannelSat || e.own.listableSat, market.medianSizeSat, heldSat);
    const costs = await onchainCosts(this.readLnd);
    const netPerFill = (linePpmAt(market, fillSize) / 1_000_000) * fillSize * (1 - saleFeeConfig().bps / 10_000) - costs.openCostSat - costs.closeCostSat;
    if (netPerFill <= 0) return keep(none);
    // The same coins can't be sold more often than leases end: with little to
    // sell, ~42 fills a year would each need coins that are still leased.
    const leasesPerYear = (365 * 144) / DEFAULT_LEASE_BLOCKS;
    const coinsAllow = (heldSat / fillSize) * leasesPerYear;
    const leasePpmYear = Math.round(((Math.min(fills.perYear, coinsAllow) * netPerFill) / heldSat) * 1_000_000);
    // What a sat of month-old channels earned, capacity-weighted (the payback
    // check's measure; with too little routing to trust it there, the figure
    // as it stands — little routing is what it says).
    const earning = await this.openEconomics();
    if (!earning || !earning.evidence.forwardsRead || earning.evidence.channels === 0) return keep(none);
    const ev = earning.evidence;
    const routing = earning.ppmYear ?? (ev.capacitySat > 0 ? Math.round((ev.earnedSat / ev.capacitySat) * (365 / 30) * 1_000_000) : 0);
    if (leasePpmYear <= routing) return keep(none);
    const ownLine =
      record && fills.ownPerYear !== null && fills.perYear < comparablePerYear
        ? `; yours sold ${record.fills} in ${Math.max(1, Math.round(record.listedDays / 30))} months listed`
        : "";
    return keep({
      heldSat,
      text:
        `${fmtSat(heldSat)} sat held for Magma — ${takes.what}: selling there is expected to earn more on it ` +
        `(~${leasePpmYear} ppm/yr: offers like yours fill ~${fills.perYear.toFixed(1)} times a year${ownLine}${
          coinsAllow < fills.perYear ? `, these coins at most ~${coinsAllow.toFixed(1)} times: a lease keeps them ${Math.round(DEFAULT_LEASE_BLOCKS / 144)} days` : ""
        }) than a routing channel ` +
        `(~${routing} ppm/yr: what a sat of month-old channels here earned, capacity-weighted${offlineYieldWords(ev) ? ` — ${offlineYieldWords(ev)}` : ""})`,
    });
  }

  /**
   * What this node's offers can take of the coins Magma may use
   * (`listableSat`; null: not known yet) — for the channel stage's hold.
   * Null: no offer sells.
   *
   * An offer counts while it is listed. The upkeep comes before the channel
   * stage, so one whose coins just came back is listed by now, and one it
   * leaves off the market — below cost, waiting for its lease or price,
   * disabled by the operator or by Amboss — holds nothing back. Only when
   * this run's upkeep didn't get through (Amboss not answering) does an offer
   * it paused for lack of coins count too, for a day at most: it is listed
   * again as soon as Amboss answers.
   *
   * It takes everything while auto-relist tops it up. Without (or with its
   * terms the operator's) nothing is listed again: only what is still for
   * sale. Before, a sold-out offer with auto-relist off held every coin back
   * from routing, for good.
   */
  private offersTake(listableSat: number | null): { sat: number; what: string } | null {
    const cfg = this.state.config;
    const have = listableSat ?? Number.POSITIVE_INFINITY;
    const offers = this.state.offerSync?.offers ?? [];
    const listedAt = Date.parse(this.state.offerSync?.at ?? "");
    const missed = this.runningSince !== null && listedAt < Date.parse(this.runningSince) && Date.now() - listedAt <= MAGMA_HOLD_KEEP_MS;
    let sat = 0;
    let selling = 0;
    let paused = 0;
    for (const { offerId, amboss: o } of offers) {
      const control = this.offerControlOf(offerId);
      if (o.status !== "ENABLED") {
        if (!missed || o.status !== "DISABLED" || !control.autoDisabledAt || control.disabledByHandAt || listedForFree(o)) continue;
        paused += 1;
      }
      selling += 1;
      // No channel under its minimum is sold.
      if (have < Math.max(1, o.minSizeSats)) continue;
      if (!control.manual && cfg.sellAutoRelist) sat = Number.POSITIVE_INFINITY;
      else if (o.availableSats >= o.minSizeSats) sat += o.availableSats;
    }
    if (selling === 0) return null;
    const your = selling === 1 ? "your offer" : "your offers";
    const what =
      sat < have
        ? `what ${your} still ${selling === 1 ? "has" : "have"} for sale (nothing more is listed by itself)`
        : paused === selling
          ? `what ${your} can list once Amboss answers (spendable, within your deploy cap)`
          : `what ${your} can list (spendable, within your deploy cap)`;
    return { sat, what };
  }

  /** No comparison can be made now (Amboss's public book unreadable, or the
   *  comparison failed): lastMagmaHold, with what the offer can list now
   *  (`listableSat`, else read here) — while an offer sells (offersTake). */
  private async magmaHoldWithout(why: string, listableSat?: number): Promise<{ heldSat: number; text: string | null }> {
    if (!this.amboss.hasKey() || this.amboss.getValidity() === false || !this.offersTake(null)) return { heldSat: 0, text: null };
    const listable = listableSat ?? (await this.sellCapital({ refreshDeployed: false }).then((c) => c.listableSat, () => null));
    const takes = this.offersTake(listable)?.sat ?? 0;
    return this.lastMagmaHold(why, listable === null && !Number.isFinite(takes) ? null : Math.min(listable ?? takes, takes));
  }

  /**
   * The last Magma comparison, when none can be made now: it stands for
   * MAGMA_HOLD_KEEP_MS (said so) — holding no more than the offer can list
   * now (`listableNow`; null: unknown): a comparison of yesterday held what
   * the deploy cap allowed then. Without one that recent, with an offer
   * listed, what it can list is held, on the safe side: an order the lane
   * accepts must find its coins (final review 2026-10-25: on the first run
   * after the upgrade, Amboss's book unreadable, nothing was held and a 6M
   * routing open could take the coins of a listed offer).
   */
  private lastMagmaHold(why: string, listableNow: number | null): { heldSat: number; text: string | null } {
    const last = validHold(this.state.magmaHold);
    const asOf = last ? `${last.at.slice(0, 16).replace("T", " ")} UTC` : "";
    if (last && Date.now() - Date.parse(last.at) <= MAGMA_HOLD_KEEP_MS) {
      if (last.heldSat <= 0) return { heldSat: 0, text: null };
      const held = listableNow === null ? last.heldSat : Math.min(last.heldSat, listableNow);
      if (held <= 0) return { heldSat: 0, text: `nothing held for Magma: your offer can list nothing now (the comparison of ${asOf} held ${fmtSat(last.heldSat)} sat: ${why})` };
      return held < last.heldSat
        ? { heldSat: held, text: `${fmtSat(held)} sat held for Magma — what your offer can list now, of the ${fmtSat(last.heldSat)} sat the comparison of ${asOf} held (${why})` }
        : { heldSat: held, text: `${last.text ?? `${fmtSat(held)} sat held for Magma`} (the comparison of ${asOf}: ${why})` };
    }
    const gone = last ? `its last comparison (${asOf}) is over a day old` : "there is no earlier comparison";
    if (listableNow !== null && listableNow > 0) {
      return { heldSat: listableNow, text: `${fmtSat(listableNow)} sat held for Magma — what your offer can list, on the safe side: ${why}, and ${gone}` };
    }
    return { heldSat: 0, text: `nothing held for Magma: ${why}, and ${gone}` };
  }

  /**
   * The Overview's lease benchmark (D12): what leases sell for a year, where
   * this node can sell, else that it can't yet. Never throws —
   * and never waits for Amboss: the Overview loads on LND alone. Before, every
   * Overview load (each minute, for every user, Magma user or not) asked
   * Amboss for this node's sold capital and, with no answer cached, for the
   * public book — so while Amboss was slow or down the KPIs, activity and
   * autopilot tiles waited out its query deadline (15 s) on every load.
   *
   * Now it is judged from what is cached: the public book (a day; a missing or
   * old copy is fetched in the background for the next load, and a failed
   * fetch is not repeated for 15 minutes) and the capital as the ledger knows
   * it (no sold-capital listing is fetched here). Only a cold cache gets a
   * short look — BENCHMARK_WAIT_MS — at the fetch it starts.
   */
  async leaseBenchmark(): Promise<LeaseBenchmark> {
    const { e, book, failed } = await this.cachedEligibility().catch(() => ({ e: null, book: null, failed: false })); // LND could not say (the rest of the Overview shows that)
    if (!e || e.verdict === "unknown") {
      return {
        status: "unknown",
        aprPct: null,
        sales: null,
        windowDays: null,
        text: failed ? `the Magma market could not be read${torVia()} — asked again in a few minutes` : "the Magma market is being read",
      };
    }
    if (e.verdict === "not_realistic") {
      return {
        status: "not_realistic",
        aprPct: null,
        sales: null,
        windowDays: null,
        text: "Magma selling is not realistic for this node yet — offers like yours don't sell",
      };
    }
    const market = marketPrice({ ambossFeePpm: ambossFeeOf(book?.offers) });
    if (!market) return { status: "no_data", aprPct: null, sales: null, windowDays: null, text: "no completed Magma leases to compare with" };
    const clearing = clearingAt(market, Math.max(1, Math.min(e.own.maxChannelSat || e.own.listableSat || market.medianSizeSat, market.medianSizeSat)));
    const pct = Math.round(clearing.medianApr * 10_000) / 100;
    return {
      status: "eligible",
      aprPct: pct,
      sales: clearing.count,
      windowDays: clearing.windowDays,
      text: `Magma leases sell for ~${pct}%/yr to their sellers, before on-chain costs (${clearing.count} sales in ${clearing.windowDays} days)`,
    };
  }

  /** Can this node sell on Magma, judged from what is cached (leaseBenchmark):
   *  no page waits for Amboss. `freed`: judged by what it could list with
   *  coins freed for all of the deploy cap's room. */
  private async cachedEligibility(freed?: { roomSat: number }): Promise<{ e: Eligibility | null; book: PublicBook | null; failed: boolean }> {
    const own = await getOwnPubkey(this.readLnd);
    const cached = cachedPublicBook(own);
    let book: PublicBook | null = cached?.book ?? null;
    if (!cached?.fresh) {
      // Deduplicated with any fetch under way; never rejects.
      const fetching = publicBook(own).catch(() => null);
      if (!book) book = await withinMs(fetching, BENCHMARK_WAIT_MS);
    }
    const failed = !book && publicBookFailure(own) !== null;
    if (!book) return { e: null, book, failed };
    const cfg = this.state.config;
    const capital = freed
      ? { listableSat: floor10k(freed.roomSat), maxChannelSat: floor10k(Math.min(freed.roomSat, cfg.sellMaxChannelSats)) }
      : await this.sellCapital({ refreshDeployed: false });
    return { e: assessEligibility(book, capital), book, failed };
  }

  /**
   * What the coins a close frees would bring sold on Magma, for the close
   * list and the dead-capital alert: one sale at the market's price, after
   * the service fee and the sale's own open and close. Null unless this node
   * sells (selling on, a key Amboss accepts, its offers not all disabled by
   * the operator or by Amboss) and offers like its own do (D8) — a lease rate
   * nobody pays it is no reason to close anything. The room for it is what
   * the deploy cap leaves after everything sold, promised and already in the
   * wallet to be sold: freed coins come on top of those. Nothing is closed
   * for it: closing stays the operator's (E3).
   */
  async closeResale(): Promise<CloseResale | null> {
    const cfg = this.state.config;
    if (!cfg.sellEnabled || !this.amboss.hasKey() || this.amboss.getValidity() === false) return null;
    const offers = this.state.offerSync?.offers ?? [];
    const off = (o: OfferSyncEntry) => o.amboss.status === "ADMIN_DISABLED" || !!this.offerControlOf(o.offerId).disabledByHandAt;
    if (offers.length > 0 && offers.every(off)) return null;
    // Right after a start nothing says yet what is sold: a full deploy cap
    // would read as an empty one. (A short look, never a wait on Amboss.)
    if (!this.magma.deployedKnown()) await withinMs(this.magma.refreshDeployed().catch(() => 0), BENCHMARK_WAIT_MS);
    if (!this.magma.deployedKnown()) return null;
    const capRoomSat = Math.max(0, cfg.sellMaxDeploySats - this.capital.deployedSat() - this.capital.reservedSat());
    const { listableSat } = await this.sellCapital({ refreshDeployed: false });
    const roomSat = capRoomSat - listableSat;
    const maxChannelSat = Math.min(roomSat, cfg.sellMaxChannelSats);
    if (maxChannelSat <= 0) return null;
    // Judged by what it could list with the room filled: with everything
    // leased, "nothing to list" would hide what the freed coins could do.
    const { e, book } = await this.cachedEligibility({ roomSat: capRoomSat });
    if (!e || (e.verdict !== "possible_but_slow" && e.verdict !== "realistic")) return null;
    const market = marketPrice({ ambossFeePpm: ambossFeeOf(book?.offers) });
    if (!market) return null;
    const costs = await onchainCosts(this.readLnd);
    const share = 1 - saleFeeConfig().bps / 10_000;
    return {
      roomSat,
      maxChannelSat,
      minChannelSat: SMALLEST_ORDER_SAT,
      leaseDays: Math.round(DEFAULT_LEASE_BLOCKS / 144),
      netSat: (size) => (linePpmAt(market, size) / 1_000_000) * size * share - costs.openCostSat - costs.closeCostSat,
    };
  }

  /** The latest eligibility the autopilot computed (null until it has). */
  lastEligibility: Eligibility | null = null;

  /**
   * The area's latest decision, with its reason (D16): what it did, or why it
   * did nothing — visible on the Autopilot tab and the Overview, and logged
   * once when it changes (the same decision again only counts up, never a
   * new line: a standing wait used to be logged, and shown, every 30 minutes).
   * An error is also kept as the area's last error.
   */
  private decisionNote(area: DecisionArea, text: string, state: DecisionState): void {
    // A stage given up for its deadline, resumed late: the area's decision is
    // the deadline's (or a later run's) — not what the stale stage says now.
    if (givenUp()) return;
    const nowIso = new Date().toISOString();
    const prev = this.state.decisions?.[area];
    // An action is never "the same again": "opened 2,000,000 sat to X" today
    // and "… to Y" next week differ only in numbers and names the signature
    // can't tell apart — the second was neither logged nor in the decision
    // log (review of P7). Only standing states count up.
    const same = !!prev && state !== "acted" && decisionSig(prev.state ?? "waiting", prev.text) === decisionSig(state, text);
    const next: AreaDecision = {
      at: nowIso,
      state,
      text,
      since: same ? (prev.since ?? prev.at) : nowIso,
      repeats: same ? (prev.repeats ?? 1) + 1 : 1,
      ...(prev?.lastError ? { lastError: prev.lastError } : {}),
    };
    if (state === "error") next.lastError = { at: nowIso, text };
    (this.state.decisions ??= {})[area] = next;
    if (!same) {
      logLine(state === "error" ? "warn" : "info", `[autopilot] ${area}: ${state} — ${text}`);
      this.decisionLogEntries = [{ at: nowIso, area, state, text }, ...this.decisionLogEntries].slice(0, DECISION_LOG_KEPT);
      this.decisionLogStore.write(this.decisionLogEntries);
    }
  }

  /** When each area's decision changed, newest first (diagnostics). */
  decisionLog(): DecisionLogEntry[] {
    return [...this.decisionLogEntries];
  }

  /** The Magma report the pages last read, if it is at hand — never a new
   *  read (diagnostics must not wait for Amboss). */
  async cachedPageReport(): Promise<MagmaV2Report | null> {
    const hit = this.pageReport;
    if (!hit) return null;
    return hit.report.catch(() => null);
  }

  /** Record an area's decision worked out by `make` — never at the cost of
   *  the stage's own result: what it did is already done, and must reach the
   *  run history whatever goes wrong in saying why. */
  private explain(area: DecisionArea, make: () => { text: string; state: DecisionState }): void {
    try {
      const d = make();
      this.decisionNote(area, d.text, d.state);
    } catch (err) {
      logLine("warn", `[autopilot] ${area}: the decision could not be worded (${errText(err)})`);
    }
  }

  /**
   * Each area's status as the UI shows it (D16): its last decision — unless
   * it is off, or blocked right now whatever it last decided: write mode off
   * (nothing can run), or for selling no Amboss key / a key Amboss rejects.
   * A decision from before states were kept reads as "waiting" (they were
   * all notes on why nothing was done).
   */
  areaStatus(): Record<DecisionArea, AreaStatus> {
    const c = this.state.config;
    const stored = this.state.decisions ?? {};
    const last = (area: DecisionArea): AreaDecision | undefined => {
      const d = stored[area];
      return d ? { ...d, state: d.state ?? "waiting" } : undefined;
    };
    const status = (area: DecisionArea, on: boolean, offText: string): AreaStatus => {
      const d = last(area);
      if (!this.canWrite) {
        return { state: "blocked", text: "write mode is off (LM_ENABLE_WRITE) — the autopilot can't change anything on the node", at: null, ...(d ? { last: d } : {}) };
      }
      if (!on) return { state: "off", text: offText, at: null, ...(d ? { last: d } : {}) };
      // LND won't list its peers to the write macaroon (no peers:read): no
      // channel can be opened — an autopilot open's or a Magma order's —
      // whatever the area last decided, until a listing goes through again
      // (a restart with a macaroon that has it). Checked at start too
      // (checkPeerListing), so it shows before an order is turned down for it.
      const blocked = area === "channels" || area === "magma" ? opensBlocked(this.writeLnd) : null;
      if (blocked) {
        const what = area === "magma" ? "new orders are turned down, and a paid order's channel can't be opened" : "no channel can be opened";
        return { state: "blocked", text: `${what}: ${blocked}`, at: null, ...(d ? { last: d } : {}) };
      }
      if (area === "magma") {
        if (!this.amboss.hasKey()) {
          return { state: "blocked", text: NO_AMBOSS_KEY_TEXT, needs: "amboss_key", at: null, ...(d ? { last: d } : {}) };
        }
        if (this.amboss.getValidity() === false) {
          return {
            state: "blocked",
            text: "Amboss rejects your key (expired or revoked) — connect a fresh one in Settings → Amboss; orders in flight are still carried to their end",
            needs: "amboss_key",
            at: null,
            ...(d ? { last: d } : {}),
          };
        }
      }
      // Switched on, not decided yet: its own state — "nothing to do" said
      // something nobody had checked (review of P7).
      if (!d) return { state: "not_run", text: "not run yet since it was switched on — the next run decides", at: null };
      return { ...d };
    };
    // A sold channel's promise the keeper can't restore (LND refuses): the
    // status mustn't claim the cap is kept (review 2026-10-25, PROBE-LEASE-FAIL).
    const failing = this.leasePromiseFailures();
    const leaseWords = failing.length
      ? `a sold channel's promised fee cap could not be restored — LND refuses (${failing[0].error}); see the alert`
      : "a sold channel's promised fee cap is still kept";
    return {
      fees: status("fees", c.enabled, `fee automation is off — fees change only when you set them (${leaseWords})`),
      rebalance: status("rebalance", c.rebalanceEnabled, "auto-rebalance is off — refills run only when you start one"),
      channels: status("channels", c.channelEnabled, "the channel autopilot is off — channels open only when you open them"),
      magma: status("magma", c.sellEnabled, "Selling is off — no offer is kept and no new order is taken (orders already taken on are carried to their end)"),
      maxHtlc: status("maxHtlc", c.maxHtlcEnabled, "advertising routable size is off"),
    };
  }

  private syncState(): OfferSyncStatus {
    this.state.offerSync ??= { at: null, managed: this.state.config.sellEnabled, offers: [], lastError: null };
    return this.state.offerSync;
  }

  /** One offer's sync record: what Amboss has, what is wanted, the last write
   *  — and notes on what the autopilot left as it is, and why. */
  private syncEntry(off: MyOffer, wanted: OfferFields | null, write?: OfferWrite, note?: string | string[]): OfferSyncEntry {
    const have = fieldsOf(off);
    const prev = this.state.offerSync?.offers.find((e) => e.offerId === off.id);
    const differences = offerDifferences(have, wanted);
    if (note) differences.push(...[note].flat());
    const control = this.offerControlOf(off.id);
    return {
      offerId: off.id,
      checkedAt: new Date().toISOString(),
      amboss: have,
      wanted,
      inSync: wanted !== null && differences.length === 0,
      differences,
      lastWrite: write ?? prev?.lastWrite ?? null,
      ...(Object.keys(control).length ? { control } : {}),
    };
  }

  /** What the autopilot wants for each offer vs what Amboss has (for the UI),
   *  with who owns each offer's terms as of now. */
  offerSyncStatus(): OfferSyncStatus {
    const s = this.state.offerSync ?? { at: null, managed: false, offers: [], lastError: null };
    const offers = s.offers.map((e) => {
      const control = this.offerControlOf(e.offerId);
      const { control: _old, ...rest } = e;
      return Object.keys(control).length ? { ...rest, control } : rest;
    });
    return { ...s, offers, managed: this.state.config.sellEnabled && this.amboss.hasKey() };
  }

  /** Who owns each offer's terms (for offers the sync status hasn't seen yet). */
  offerControls(): Record<string, OfferControl> {
    return { ...(this.state.offerControl ?? {}) };
  }

  /** A manual offer write (Market → Sell): kept with the sync status, so the
   *  last result of every write is visible, whoever made it. */
  recordOfferWrite(off: MyOffer | null, offerId: string, write: OfferWrite): void {
    this.forgetPageReport();
    // The operator chose new terms: those are the offer's intent now. If they
    // exceed what can be funded, the next upkeep cuts them — and remembers
    // them as what to give back.
    if (write.ok && write.action !== "enable" && write.action !== "disable") this.keepCut(offerId, null);
    const sync = this.syncState();
    const i = sync.offers.findIndex((e) => e.offerId === offerId);
    const entry: OfferSyncEntry = off
      ? { ...this.syncEntry(off, sync.offers[i]?.wanted ?? null, write) }
      : { ...(sync.offers[i] ?? { offerId, checkedAt: write.at, amboss: emptyFields(), wanted: null, inSync: false, differences: [] }), lastWrite: write };
    if (i >= 0) sync.offers[i] = entry;
    else sync.offers.push(entry);
    this.persist();
  }

  /** The Magma order lane (every 45 s, see startOrderLane): accept, open,
   *  report, settle, cancel and reject — through the order journal, never
   *  through the main run's lock. Then, apart from it, the purchases. */
  async pollSellOrders(): Promise<void> {
    if (this.shuttingDown || !this.writeLnd) return;
    let sells: AutopilotSell[] | null = null;
    try {
      sells = await this.magma.tick();
    } catch (err) {
      console.error("[autopilot] order lane failed:", err);
    }
    if (sells) this.recordLanePass(sells);
    // After the pass is on record, never inside it (see followPurchases).
    await this.guardOfferPrices();
    await this.followPurchases();
  }

  /** The order lane's accept floor, cached (saleFeeFloorSats). */
  private saleFloor: { at: number; sats: number } | null = null;
  /** Where the floor last handed out came from (saleFloorNote). */
  private saleFloorSeen: { live: boolean; at: number | null } | null = null;

  /**
   * The smallest fee the order lane accepts an order for: what opening and
   * closing its channel cost on chain right now, after the service fee — an
   * order that pays less loses money, however it came to be priced so. Not the
   * minimum profit on top: that is the engine's pricing floor, and refusing a
   * profitable order inside the offer's own window costs seller score. Live
   * from LND's fee estimate (cached ten minutes, whatever the switches say).
   * While the estimate fails, the last floor it gave (lastSaleFloor, kept
   * across restarts) — not the minimum relay fee's: at 1 sat/vB the lane
   * took orders below cost, and an offer taken off the market below cost
   * was listed again (final review 2026-10-25). Only with none ever known,
   * the minimum relay fee's — a floor no real order is below.
   */
  async saleFeeFloorSats(): Promise<number> {
    return (await this.saleFeeFloor()).sats;
  }

  /** saleFeeFloorSats, and whether LND's estimate gave it now (`live`) —
   *  else when it gave the floor it stands in for (`at`; null: none known). */
  private async saleFeeFloor(): Promise<{ sats: number; live: boolean; at: number | null }> {
    if (this.saleFloor && Date.now() - this.saleFloor.at < SALE_FLOOR_TTL_MS) {
      this.saleFloorSeen = { live: true, at: this.saleFloor.at };
      return { sats: this.saleFloor.sats, live: true, at: this.saleFloor.at };
    }
    const oc = await onchainCosts(this.readLnd);
    const share = saleFeeConfig().bps / 10_000;
    if (oc.feePerVbyte !== null) {
      const at = Date.now();
      const sats = saleAcceptFloorSats(oc.feePerVbyte, share);
      this.saleFloor = { at, sats };
      this.state.lastSaleFloor = { at: new Date(at).toISOString(), sats, feePerVbyte: oc.feePerVbyte };
      this.saleFloorSeen = { live: true, at };
      return { sats, live: true, at };
    }
    const last = this.state.lastSaleFloor;
    const floor = last ? { sats: last.sats, live: false, at: Date.parse(last.at) } : { sats: saleAcceptFloorSats(null, share), live: false, at: null };
    this.saleFloorSeen = { live: false, at: floor.at };
    return floor;
  }

  /**
   * What the order lane says with an order it turns down below its floor
   * while LND's fee estimate fails: the floor it went by — once that is
   * older than SALE_FLOOR_KEEP_MS, or with none known (the minimum relay
   * fee's). Null while the floor is the estimate's, or a recent one.
   */
  saleFloorNote(nowMs = Date.now()): string | null {
    const s = this.saleFloorSeen;
    if (!s || s.live) return null;
    if (s.at === null) return "LND's fee estimate isn't answering and none is known from before — the floor is the minimum relay fee's";
    if (nowMs - s.at <= SALE_FLOOR_KEEP_MS) return null;
    return `LND's fee estimate isn't answering — the floor is the one it last gave (${new Date(s.at).toISOString().slice(0, 16).replace("T", " ")} UTC)`;
  }

  /** The prices this node's offers ask or asked lately: as last read from
   *  Amboss, as last wanted, and the price memory (rememberPrice) — what the
   *  order lane checks an invoice billed from an order's fee parts against
   *  (fees.seller read 0). A free price (0 + 0) is none. */
  knownOfferPrices(): Array<{ feeRatePpm: number; baseFeeSats: number }> {
    const all: Array<{ feeRatePpm: number; baseFeeSats: number }> = [];
    for (const e of this.state.offerSync?.offers ?? []) {
      all.push(e.amboss);
      if (e.wanted) all.push(e.wanted);
    }
    all.push(...Object.values(this.state.offerPrices ?? {}));
    return all.filter((p) => !listedForFree(p)).map(({ feeRatePpm, baseFeeSats }) => ({ feeRatePpm, baseFeeSats }));
  }

  /** One look at the offers for their price records (offerPriceLog) — of
   *  those the engine looked at too: it says what the market pays. */
  private notePrices(
    offers: Pick<MyOffer, "id" | "status" | "feeRatePpm" | "baseFeeSats" | "minSizeSats" | "maxSizeSats" | "availableSats">[],
    recs: Map<string, MagmaSellRecommendation>,
    atMs: number,
  ): void {
    const log = { ...(this.state.offerPriceLog ?? {}) };
    for (const o of offers) {
      const rec = recs.get(o.id);
      if (!rec) continue;
      const maxSat = Math.min(o.maxSizeSats, o.availableSats);
      const forSale = o.status === "ENABLED" && maxSat >= o.minSizeSats && !listedForFree(o);
      const market = rec.clearing;
      log[o.id] = lookedAt(log[o.id] ?? [], {
        atMs,
        gapMs: feeSellableGapMs(this.state.config.intervalMinutes),
        offer: forSale ? { feeRatePpm: o.feeRatePpm, baseFeeSats: o.baseFeeSats, minSat: o.minSizeSats, maxSat } : null,
        // At the size most orders have, as far as it takes them.
        share: market && shareOfMarket({ ratePpm: o.feeRatePpm, baseSat: o.baseFeeSats }, market, Math.min(maxSat, Math.max(o.minSizeSats, market.medianSizeSat))),
      });
    }
    this.state.offerPriceLog = log;
  }

  /** An offer's price, kept while it isn't free — what goes back on when
   *  Amboss lists it for free (the upkeep and the order lane's guard). */
  private rememberPrice(o: Pick<MyOffer, "id" | "feeRatePpm" | "baseFeeSats">): void {
    if (listedForFree(o)) return;
    const prev = this.state.offerPrices?.[o.id];
    if (prev && prev.feeRatePpm === o.feeRatePpm && prev.baseFeeSats === o.baseFeeSats) return;
    this.state.offerPrices = { ...(this.state.offerPrices ?? {}), [o.id]: { feeRatePpm: o.feeRatePpm, baseFeeSats: o.baseFeeSats, at: new Date().toISOString() } };
  }

  /**
   * The price for an offer Amboss lists for free, its terms not the
   * operator's: the engine's (auto-pricing on) whether or not it calls it a
   * move — it never does for an offer it judges unlisted or not worth moving —
   * when it is for the offer's lease; else the price the offer last had.
   * Null: none known (it is taken off the market then).
   */
  private priceForFree(off: MyOffer, ctx: OfferCtx, leaseBlocks: number): { feeRatePpm: number; baseFeeSats: number; engine: boolean } | null {
    const t = ctx.target(off);
    if (t && !listedForFree({ feeRatePpm: t.fee, baseFeeSats: t.base }) && priceFitsLease(t.lease, leaseBlocks)) {
      return { feeRatePpm: t.fee, baseFeeSats: t.base, engine: true };
    }
    const last = this.state.offerPrices?.[off.id];
    return last ? { feeRatePpm: last.feeRatePpm, baseFeeSats: last.baseFeeSats, engine: false } : null;
  }

  /**
   * A disabled offer at 0 ppm + 0 sat, priced by the autopilot: the price for
   * it (priceForFree) goes on — onto everything else as Amboss has it — and is
   * read back and checked. Its listing is left as it is. Null: no price known,
   * or nothing to do any more (listed, priced or taken over meanwhile).
   */
  private async priceDisabledFree(key: string, off: MyOffer, ctx: OfferCtx, out: AutopilotSell[]): Promise<{ offer: MyOffer | null; write: OfferWrite } | null> {
    return this.withOffer(off.id, async () => {
      const fresh = await getMyOffer(key, off.id).catch(() => null);
      if (!fresh || fresh.status !== "DISABLED" || !listedForFree(fresh) || this.offerControlOf(off.id).manual || this.stopWhy("sellEnabled")) return null;
      const price = this.priceForFree(fresh, ctx, fresh.minBlockLength);
      if (!price) return null;
      const terms: OfferTerms = { ...termsOf(fresh), feeRatePpm: price.feeRatePpm, baseFeeSats: price.baseFeeSats };
      const write: OfferWrite = {
        at: new Date().toISOString(),
        by: "autopilot",
        action: "update",
        fields: ambossFields(terms),
        changed: termsChanges(fresh, { ...fieldsOf(fresh), ...terms }),
        ok: false,
        reason: `priced at ${price.engine ? "the engine's" : "its last"} ${fmtSat(price.feeRatePpm)} ppm + ${fmtSat(price.baseFeeSats)} sat while disabled (Amboss had it at 0 ppm + 0 sat) — listing it stays your click`,
      };
      const read = await this.writeTerms(key, off.id, terms, write, fresh);
      const ok = write.ok && write.verified === true;
      out.push({ orderId: off.id, action: "reprice", sizeSats: terms.maxSizeSats, ok, ...(ok ? {} : { error: write.error }) });
      if (ok) console.log(`[autopilot] offer ${off.id}: ${write.reason}`);
      return { offer: read, write };
    });
  }

  /**
   * An offer the autopilot took off the market for being free, priced by the
   * autopilot: once the autopilot has its current price for it (listingPrice
   * — not the one it last had: that may be the price it was disabled at),
   * every term is written — read back, checked — and only then is it listed
   * again, its record cleared. Null: it stays off (no price this run, a write
   * Amboss didn't keep, the flip not landing, or the switch going off);
   * "below_cost": at that price no order it can fund pays for its channel.
   */
  private async relistFree(key: string, off: MyOffer, ctx: OfferCtx, out: AutopilotSell[]): Promise<MyOffer | null | "below_cost"> {
    const price = this.listingPrice(off, ctx, ctx.lease(off) ?? off.minBlockLength);
    if ("waits" in price) return null;
    // Its sizes judged at the price it is listed at (the min that covers the
    // lane's accept floor among them) — and not listed where no order it can
    // fund pays for its channel (final review 2026-10-25: judged at
    // 0 ppm + 0 sat, the cost check never ran).
    const want = this.wantedTerms(off, ctx, false, price);
    if (want.belowCost) return "below_cost";
    return this.withOffer(off.id, async () => {
      const fresh = await getMyOffer(key, off.id).catch(() => null);
      const control = this.offerControlOf(off.id);
      if (!fresh || fresh.status !== "DISABLED" || !control.freeDisabledAt || control.manual || this.stopWhy("sellEnabled")) return null;
      const terms = fullTerms(want.fields, fresh);
      const write: OfferWrite = {
        at: new Date().toISOString(),
        by: "autopilot",
        action: "update",
        fields: ambossFields(terms),
        changed: termsChanges(fresh, want.fields),
        ok: false,
        reason: `its price, ${fmtSat(terms.feeRatePpm)} ppm + ${fmtSat(terms.baseFeeSats)} sat, back on — it was taken off the market for being listed for free`,
      };
      const read = await this.writeTerms(key, off.id, terms, write, fresh);
      const priced = write.ok && write.verified === true;
      out.push({ orderId: off.id, action: "reprice", sizeSats: terms.maxSizeSats, ok: priced, ...(priced ? {} : { error: write.error }) });
      if (want.listedMove) this.noteListedMove(off.id, want.fields, priced);
      if (!priced || this.stopWhy("sellEnabled")) return null;
      // Listed meanwhile (a click, amboss.tech): the toggle would turn it off.
      if (read?.status === "ENABLED") {
        this.setOfferControl(off.id, { ...this.offerControlOf(off.id), freeDisabledAt: undefined });
        return read;
      }
      let status: string | null;
      try {
        status = await toggleOffer(key, off.id);
      } catch (err) {
        status = (await getMyOffer(key, off.id).catch(() => null))?.status ?? null;
        if (status !== "ENABLED") out.push({ orderId: off.id, action: "enable", sizeSats: terms.totalSizeSats, ok: false, error: errText(err) });
      }
      if (status !== "ENABLED") return null;
      this.setOfferControl(off.id, { ...this.offerControlOf(off.id), freeDisabledAt: undefined });
      out.push({ orderId: off.id, action: "enable", sizeSats: terms.totalSizeSats, ok: true });
      // Selling went off while the flip was on its way: off again.
      const late = !this.state.config.sellEnabled ? this.stopWhy("sellEnabled") : null;
      if (late) {
        const undo = await this.unlistAfterSwitchOff(key, off.id, late, out);
        if (undo.write.ok) return null;
        this.recordOfferWrite(null, off.id, undo.write);
      } else {
        console.log(`[autopilot] offer ${off.id} listed again: ${write.reason}`);
      }
      return { ...(read ?? fresh), status: "ENABLED" };
    });
  }

  /**
   * Take an offer Amboss lists for free off the market — whoever owns its
   * terms: like capital safety, a change of its status, never of its terms. It
   * is not listed again by the autopilot (freeDisabledAt); the operator gives
   * it a price and enables it (an enable of a free offer is refused). Amboss's
   * toggle flips whatever the status is, so it is sent only on a fresh read
   * inside the offer's lock that still shows it listed and free.
   */
  private disableFree(key: string, off: MyOffer, out: AutopilotSell[]): Promise<{ offer: MyOffer; write: OfferWrite | null }> {
    return this.withOffer(off.id, async () => {
      const fresh = await getMyOffer(key, off.id).catch(() => null);
      if (!fresh || fresh.status !== "ENABLED" || !listedForFree(fresh)) return { offer: fresh ?? off, write: null };
      if (this.stopWhy("sellEnabled")) return { offer: fresh, write: null };
      const write: OfferWrite = {
        at: new Date().toISOString(),
        by: "autopilot",
        action: "disable",
        fields: { offer_id: off.id },
        ok: false,
        reason: FREE_DISABLE_REASON,
      };
      // The intent first: should the answer — and the read after it — be
      // lost, the record still says why it is off; a later read that shows it
      // listed clears it (settleStatusRecords).
      this.setOfferControl(off.id, { ...this.offerControlOf(off.id), freeDisabledAt: write.at });
      this.persist();
      let status: string | null;
      try {
        status = await toggleOffer(key, off.id);
      } catch (err) {
        write.error = errText(err);
        status = (await getMyOffer(key, off.id).catch(() => null))?.status ?? null;
      }
      write.ok = status === "DISABLED";
      write.verified = status === null ? undefined : write.ok;
      if (status === "ENABLED") {
        // It didn't land: no record of a disable that didn't happen.
        this.setOfferControl(off.id, { ...this.offerControlOf(off.id), freeDisabledAt: undefined });
      }
      if (write.ok) {
        write.error = undefined;
        console.warn(`[autopilot] offer ${off.id} disabled: ${FREE_DISABLE_REASON}`);
      } else if (!write.error) {
        // Another flip crossed this one: nothing more is sent now — the next
        // check reads it again.
        write.error = `Amboss reports the offer ${status ?? "unknown"}, not DISABLED`;
      }
      out.push({ orderId: off.id, action: "disable", sizeSats: fresh.totalSizeSats, ok: write.ok, error: write.ok ? FREE_DISABLE_REASON : write.error });
      this.persist();
      return { offer: { ...fresh, status: status ?? fresh.status }, write };
    });
  }

  /** When guardOfferPrices last read the listed offers (ms). */
  private offerGuardAt = 0;
  /** guardOfferPrices is reading or writing an offer (waitIdle waits for it). */
  private guarding = false;

  /**
   * Between the half-hourly runs, every couple of minutes from the order lane:
   * a listed offer of this node that Amboss shows for FREE (0 ppm + 0 sat) is
   * dealt with at once, not at the next run. (On 2026-10-23 an offer Amboss
   * held at 0 ppm stayed listed for half an hour, and an order was matched to
   * it at 0 sats.) The price it last had goes back on — onto the sizes Amboss
   * has now — unless the operator owns its terms or no price is known: then it
   * is taken off the market (disableFree). Any other change of price is left
   * to the next run, which decides as it always does — the guard never
   * rewrites a price someone chose (an edit on amboss.tech included). Not
   * while a run is under way (it writes the offers itself), with selling off
   * or all automation paused (nothing is written then — the alert says it),
   * or without a key.
   */
  private async guardOfferPrices(): Promise<void> {
    if (this.guarding || this.shuttingDown || this.running || this.offerLock.busy || !this.writeLnd || !this.amboss.hasKey()) return;
    if (Date.now() - this.offerGuardAt < OFFER_GUARD_INTERVAL_MS) return;
    if (this.stopWhy("sellEnabled")) return;
    const listed = (this.state.offerSync?.offers ?? []).filter((e) => e.amboss.status === "ENABLED");
    if (listed.length === 0) return;
    this.offerGuardAt = Date.now();
    this.guarding = true;
    try {
      // Within WORK_DEADLINES_MS.laneWork: a read that never answers frees the
      // check (and waitIdle) — the given-up one writes nothing (stopWhy).
      await withDeadline("the offer price check", WORK_DEADLINES_MS.laneWork, async () => {
        const key = this.amboss.getKey();
        for (const e of listed) {
          if (this.shuttingDown || this.running || this.offerLock.busy || givenUp()) return;
          try {
            await this.guardOfferPrice(key, e.offerId);
          } catch (err) {
            console.warn(`[autopilot] offer ${e.offerId}: price check failed: ${errText(err)}`);
          }
        }
      });
    } catch (err) {
      console.warn(`[autopilot] offer price check: ${errText(err)}`);
    } finally {
      this.guarding = false;
    }
  }

  private async guardOfferPrice(key: string, offerId: string): Promise<void> {
    const live = await getMyOffer(key, offerId);
    this.rememberPrice(live);
    this.noteOfferRead(live);
    if (live.status !== "ENABLED" || !listedForFree(live)) return;
    // The price to put back: the one wanted for it, else the one it last had
    // — never for an offer whose terms the operator owns.
    const priceOf = (): { feeRatePpm: number; baseFeeSats: number } | null => {
      if (this.offerControlOf(offerId).manual) return null;
      // The price it last had — every read and verified write refresh it, so
      // a change made since the last run (on amboss.tech, say) is the one
      // put back; the run's wish only where none is known.
      const last = this.state.offerPrices?.[offerId];
      if (last) return last;
      const wanted = this.state.offerSync?.offers.find((x) => x.offerId === offerId)?.wanted ?? null;
      return wanted && !listedForFree(wanted) ? wanted : null;
    };
    const out: AutopilotSell[] = [];
    const price = priceOf();
    if (!price) {
      const r = await this.disableFree(key, live, out);
      this.noteOfferRead(r.offer, r.write ?? undefined);
      if (out.length) this.recordLanePass(out);
      return;
    }
    let putBack = false;
    await this.withOffer(offerId, async () => {
      // Afresh, inside the lock: an edit or another write may have landed.
      const fresh = await getMyOffer(key, offerId).catch(() => null);
      if (!fresh) return;
      if (fresh.status !== "ENABLED" || !listedForFree(fresh)) {
        this.noteOfferRead(fresh);
        return;
      }
      if (this.running || this.offerLock.busy || this.stopWhy("sellEnabled")) return;
      // The autopilot's promise too, when it gives one (Amboss drops it with the price).
      const wanted = this.state.offerSync?.offers.find((x) => x.offerId === offerId)?.wanted ?? null;
      const terms: OfferTerms = {
        ...termsOf(fresh),
        feeRatePpm: price.feeRatePpm,
        baseFeeSats: price.baseFeeSats,
        feeRateCapPpm: wanted?.feeRateCapPpm ?? fresh.feeRateCapPpm,
        baseFeeCapSats: wanted?.baseFeeCapSats ?? fresh.baseFeeCapSats,
      };
      const write: OfferWrite = {
        at: new Date().toISOString(),
        by: "autopilot",
        action: "update",
        fields: ambossFields(terms),
        changed: termsChanges(fresh, { ...fieldsOf(fresh), ...terms }),
        ok: false,
        reason: `Amboss listed it for free (0 ppm + 0 sat) — its price, ${fmtSat(price.feeRatePpm)} ppm + ${fmtSat(price.baseFeeSats)} sat, put back at once`,
      };
      const read = await this.writeTerms(key, offerId, terms, write, fresh);
      this.noteOfferRead(read ?? fresh, write);
      putBack = write.ok && write.verified === true;
      out.push({ orderId: offerId, action: "reprice", sizeSats: fresh.maxSizeSats, ok: putBack, ...(putBack ? {} : { error: write.error }) });
      if (putBack) console.log(`[autopilot] offer ${offerId}: ${write.reason}`);
    });
    if (!putBack) {
      // Couldn't be put back: off the market rather than listed for free.
      const now = await getMyOffer(key, offerId).catch(() => null);
      if (now && now.status === "ENABLED" && listedForFree(now) && !this.running && !this.offerLock.busy && !this.stopWhy("sellEnabled")) {
        const r = await this.disableFree(key, now, out);
        this.noteOfferRead(r.offer, r.write ?? undefined);
      }
    }
    if (out.length) this.recordLanePass(out);
  }

  /** A fresh read of an offer (and the write that led to it) into its sync
   *  record — what the alerts and Market → Sell show — keeping what is wanted
   *  for it. Saved only when something changed. */
  private noteOfferRead(off: MyOffer, write?: OfferWrite): void {
    const sync = this.state.offerSync;
    const i = sync?.offers.findIndex((x) => x.offerId === off.id) ?? -1;
    if (!sync || i < 0) return;
    const before = sync.offers[i];
    const entry = this.syncEntry(off, before.wanted, write);
    if (!write && JSON.stringify(entry.amboss) === JSON.stringify(before.amboss)) return;
    sync.offers[i] = { ...entry, checkedAt: new Date().toISOString() };
    this.forgetPageReport();
    this.persist();
  }

  /** The lane pass's line in the run history. Skips are explained on each
   *  order (journal), not in the run history — and so is a failure that only
   *  repeats (see laneNews). */
  private recordLanePass(sells: AutopilotSell[]): void {
    const acted = this.laneNews(sells.filter((s) => s.action !== "skip"));
    if (!acted.length) return;
    const run: AutopilotRun = {
      at: new Date().toISOString(),
      attempted: acted.length,
      applied: acted.filter((s) => s.ok).length,
      failed: acted.filter((s) => !s.ok).length,
      changes: [],
      rebalances: [],
      channels: [],
      sells: acted,
    };
    // Not lastRunAt: that is the main run's, and a lane that acts every 45 s
    // would hide a main run that stopped (the lane has magmaLane.lastTickAt).
    this.state.history = withHistoryLine(this.state.history, run, HISTORY_LIMIT);
    this.persist();
  }

  /**
   * Inbound bought here, followed to its end even with the Buy tab closed or
   * after a restart: LND is asked by payment hash how each payment that
   * hasn't told its end stands (no Amboss key needed), and Amboss how each
   * paid order stands — until the record matches what both report.
   *
   * Apart from the order lane's critical path (P1b review): it runs after the
   * lane's pass is on record, has its own busy flag (a slow Amboss can't
   * stack follow-ups on the 45 s timer), reads a few at a time in parallel,
   * starts no read once shutdown began and drops answers that arrive after
   * it (nothing is lost: the next start asks again). Before, up to five
   * sequential Amboss reads ran inside the lane's pass — up to 75 s with
   * Amboss slow — before its run history was written, outside any busy flag.
   */
  async followPurchases(): Promise<void> {
    if (this.followingPurchases || this.shuttingDown) return;
    this.followingPurchases = true;
    // Within WORK_DEADLINES_MS.laneWork: a read that never answers frees the
    // follow-up for the next pass; a given-up one records nothing it reads late.
    const stop = () => this.shuttingDown || givenUp() !== null;
    try {
      await withDeadline("the purchase follow-up", WORK_DEADLINES_MS.laneWork, async () => {
        const { payments } = this.purchases.followUps();
        await eachBounded(payments, PURCHASE_FOLLOW_PARALLEL, stop, async (p) => {
          const report = await this.purchasePaymentReport(p.paymentHash);
          if (!stop()) this.purchases.paymentOutcome(p.orderId, report);
        });
        if (!this.amboss.hasKey()) return;
        const key = this.amboss.getKey();
        const { orders } = this.purchases.followUps();
        await eachBounded(orders, PURCHASE_FOLLOW_PARALLEL, stop, async (p) => {
          const order = await getOrder(key, p.orderId);
          if (!stop()) this.purchases.fromOrder(p.orderId, order);
        });
      });
    } catch (err) {
      console.warn(`[autopilot] purchase follow-up: ${errText(err)}`);
    } finally {
      this.followingPurchases = false;
    }
  }

  /**
   * Ask LND now how one purchase's payment stands, and record it — before a
   * cancel or a new payment acts on a failure only the pay call reported (a
   * dropped stream, a restart): that payment may still be in flight. LND not
   * answering changes nothing (the record stays as unclear as it was).
   */
  async checkPurchasePayment(orderId: string): Promise<MagmaPurchase | undefined> {
    const p = this.purchases.get(orderId);
    // Paying, or failed by the pay call's word only: LND has the last word.
    if (!p || !(p.state === "paying" || (p.state === "pay_failed" && !p.failureConfirmed))) return p;
    try {
      return this.purchases.paymentOutcome(orderId, await this.purchasePaymentReport(p.paymentHash));
    } catch {
      return this.purchases.get(orderId);
    }
  }

  /** How a purchase's payment stands in LND (by payment hash). */
  private async purchasePaymentReport(id: string): Promise<PaymentReport> {
    try {
      const p = await getPayment({ lnd: this.writeLnd ?? this.readLnd, id });
      if (p.is_confirmed && p.payment) return { status: "succeeded", feeSats: p.payment.safe_fee ?? p.payment.fee, at: p.payment.confirmed_at };
      if (p.is_failed) return { status: "failed", error: "LND reports the payment failed", confirmed: true };
      return { status: "in_flight" };
    } catch (err) {
      // 404 SentPaymentNotFound: LND has no payment with this hash.
      if (Array.isArray(err) && err[0] === 404) return { status: "not_found" };
      throw err;
    }
  }

  /**
   * The lane's actions worth a line in the run history: whatever moved an
   * order on, and the FIRST of a run of identical failures. A held order
   * waiting for capital, or an Amboss outage, fails the same way every 45 s;
   * before, those retries filled the 50-run history within the hour and
   * pushed out the fee runs the elasticity learner reads. Each retry stays on
   * the order's own record (the journal). Amounts in the text don't count as
   * a change ("1,949,000 sat spendable" vs "1,948,000").
   */
  private laneNews(actions: AutopilotSell[]): AutopilotSell[] {
    const news: AutopilotSell[] = [];
    for (const a of actions) {
      const sig = `${a.action}:${a.ok}:${(a.error ?? "").replace(/\d[\d,.]*/g, "#")}`;
      if (a.ok) this.laneLast.delete(a.orderId);
      else if (this.laneLast.get(a.orderId) === sig) continue;
      else this.laneLast.set(a.orderId, sig);
      news.push(a);
    }
    // Bounded: orders long finished drop out first.
    while (this.laneLast.size > 500) this.laneLast.delete(this.laneLast.keys().next().value as string);
    return news;
  }

  /**
   * "Run once now": a run — or null when one is under way already (or the
   * process is shutting down, or nothing can be written). runOnce answers an
   * empty run then, which the tab showed as "0 applied, 0 failed of 0
   * attempted" — as if a run had found nothing to do.
   */
  async runOnceNow(): Promise<AutopilotRun | null> {
    // (No await before runOnce takes its lock: nothing can slip in between.)
    if (this.running || this.shuttingDown || !this.writeLnd) return null;
    return this.runOnce();
  }

  /** Run the autopilot once: fees, then rebalances, then Magma offer upkeep,
   *  then channel opens (each if enabled). */
  async runOnce(): Promise<AutopilotRun> {
    const emptyRun: AutopilotRun = {
      at: new Date().toISOString(),
      attempted: 0,
      applied: 0,
      failed: 0,
      changes: [],
      rebalances: [],
      channels: [],
      sells: [],
    };
    // Keep Amboss's real sale history warm on every tick, even read-only, so the
    // Market page and the pricing engine always have something to price against.
    // Self-throttled to a few hours inside the service; never throws.
    if (this.shuttingDown) return emptyRun;
    void refreshMagmaHistory();
    if (this.running || !this.writeLnd) return emptyRun;
    this.running = true;
    this.runningSince = new Date().toISOString();
    // This run's own offer upkeep applies a switch-on made before it.
    this.sellSwitchedMidRun = false;
    const writeLnd = this.writeLnd;
    // Every stage that threw in this pass — and which of those failures are
    // news for the run history (the same failure again is not).
    const errors: { stage: string; error: string }[] = [];
    const news = new Set<string>();

    // After a shutdown signal no further stage starts; inside a stage, every
    // fee write, payment, channel open, max_htlc update and offer write asks
    // again before it begins — the shutdown, and the stage's switch as it is
    // NOW (stopWhy: a pause mid-run starts nothing new).
    // Each stage stands alone: one that throws is recorded and the others
    // still run (before, a failing fee stage also skipped Magma offer upkeep).
    // A stage's failure is its area's decision (D16) — and a line of the run
    // history only when it is news: the same failure again (LND down for an
    // hour) counts up on the area's status instead of filling the history.
    // Each stage within its deadline (WORK_DEADLINES_MS), in a scope of its
    // own: one whose LND or Amboss call never answers is recorded as the
    // area's error and given up — the run goes on to the next stage and ends,
    // its lock freed — and whatever the given-up stage still does when the
    // call answers late writes nothing (stopWhy, writeFees). Before, one such
    // call held the lock until a restart: no further run, no "Run once now",
    // no manual fee write (review 2026-10-25, PROBE-HANG). A stage that
    // writes routing policies (`feeLock`) takes the fee lock first and its
    // deadline runs from then: given up, it frees the fee lock too. One that
    // works on the offers (`offerLock`: the magma stage) takes the offers'
    // lock the same way — the offer capital check takes it too. (The wait
    // for a lock is bounded by its holder's own deadline.)
    const stage = async <T>(
      name: string,
      area: DecisionArea,
      on: boolean,
      run: () => Promise<T[]>,
      opts: { deadlineMs?: number; feeLock?: boolean; offerLock?: boolean; history?: LateKey } = {},
    ): Promise<T[]> => {
      if (!on || this.shuttingDown) return [];
      // The give-up's decision, for a late finish to replace (lateStageDone).
      const mark: { decisionAt?: string } = {};
      try {
        const timed = () =>
          withDeadline(`the ${name} stage`, opts.deadlineMs ?? WORK_DEADLINES_MS.stage, run, (late, lateMs) =>
            this.lateStageDone(name, area, opts.history, late, mark, lateMs),
          );
        const lock = opts.feeLock ? this.feeLock : opts.offerLock ? this.offerLock : null;
        const res = await (lock ? lock.run(`the ${name} stage`, timed) : timed());
        this.stageLast.delete(name);
        return res;
      } catch (err) {
        const error = errText(err);
        logLine("error", `[autopilot] ${name} stage failed: ${error}`);
        // (A deadline's own words say which stage, and that it was given up.)
        this.decisionNote(area, err instanceof WorkDeadlineError ? error : `the ${name} stage failed: ${error}`, "error");
        if (err instanceof WorkDeadlineError) mark.decisionAt = this.state.decisions?.[area]?.at;
        const sig = error.replace(/\d[\d,.]*/g, "#");
        if (this.stageLast.get(name) !== sig) news.add(name);
        this.stageLast.set(name, sig);
        errors.push({ stage: name, error });
        return [];
      }
    };

    try {
      // Rebalance payments we stopped waiting for: learn how they ended — on
      // EVERY run, whatever the rebalance window or switch says. (Inside the
      // rebalance stage this ran only within the window, with rebalancing on:
      // a payment left in flight could stay unreconciled, its maximum fee
      // charged to the budget, for as long as rebalancing stayed off.)
      await stage(
        "rebalance bookkeeping",
        "rebalance",
        (this.state.pendingRebalances ?? []).length > 0,
        async () => {
          await this.reconcilePendingRebalances();
          return [];
        },
        { deadlineMs: WORK_DEADLINES_MS.inflightCheck },
      );
      // The fee stages write fees: under the fee lock (a manual apply or the
      // lease-promise check under way is waited for — FIFO). So does the
      // max_htlc stage, below.
      const changes = [
        ...(await stage("fees", "fees", this.state.config.enabled, () => this.runFees(writeLnd), { feeLock: true, history: "changes" })),
        // D7 with fee automation off: the routing-fee promises of sold
        // channels are still kept — LND's default fee or a change made with
        // another tool can sit above a cap. Only a breach is touched, and only
        // lowered to the cap; every other fee stays the operator's.
        ...(await stage(
          "lease promises",
          "fees",
          !this.state.config.enabled && this.capital.leaseCaps().length > 0,
          () => this.keepLeasePromises(writeLnd),
          { feeLock: true, history: "changes" },
        )),
      ];
      // Its payments take a while each (REBALANCE_HARD_TIMEOUT_MS at most):
      // their time on top of the stage's.
      const rebalances = await stage("rebalancing", "rebalance", this.state.config.rebalanceEnabled, () => this.runRebalances(writeLnd), {
        deadlineMs: WORK_DEADLINES_MS.stage + Math.max(1, this.state.config.maxRebalancesPerRun) * WORK_DEADLINES_MS.perRefill,
        history: "rebalances",
      });
      // The offer upkeep (with selling on), then the finished leases' channels
      // (with auto-close on — selling on or off). Before the channel stage:
      // what the offers list now is what that stage leaves for Magma
      // (offersTake). The other way round, an offer sold out until this run
      // was still paused when the channel stage asked, and a routing open took
      // the coins it was listed with minutes later (2026-12-26).
      const sells = await stage("magma", "magma", true, async () => [...(await this.runSell()), ...(await this.closeEndedLeases())], {
        history: "sells",
        offerLock: true,
      });
      const channels = await stage("channels", "channels", this.state.config.channelEnabled, () => this.runChannels(writeLnd), { history: "channels" });
      // Advertised-size upkeep: only gossips when a channel's bucket moved.
      // (Its failure used to be swallowed — `.catch(() => [])` — so LND not
      // answering it left no trace; now it is the area's error.) Under the
      // fee lock too: it writes the whole policy back with the fee it read,
      // and a fee write in between (by hand, or the lease-promise check)
      // would be undone by it — as a fee write echoes the max_htlc it read.
      const maxHtlc = await stage(
        "max_htlc",
        "maxHtlc",
        this.state.config.maxHtlcEnabled,
        async () => {
          // Each update asks the live switch first (stopWhy): the pass reads
          // every channel's policy from the graph, which takes a while.
          const halted: { why: string | null } = { why: null };
          const moved = await runMaxHtlcPass(this.readLnd, writeLnd, this.maxHtlcBackoff, {
            shouldStop: () => (halted.why = this.stopWhy("maxHtlcEnabled")) !== null,
            lastWrites: this.maxHtlcLastWrites,
            lastChanged: this.maxHtlcLastChanged,
            lastUrgentRaise: this.maxHtlcLastUrgentRaise,
            // "Exclude" means the channel is left alone — its advertised size
            // too, not only its fee (review FEE-5).
            excluded: new Set(
              Object.entries(this.overrides.all())
                .filter(([, ov]) => ov.mode === "exclude")
                .map(([id]) => id),
            ),
          });
          this.explain("maxHtlc", () => maxHtlcDecision(moved, halted.why));
          return moved;
        },
        { feeLock: true, history: "maxHtlc" },
      );
      // "skip" entries are non-actions (cap/reserve) — don't count them as
      // attempts.
      const acted = sells.filter((s) => s.action !== "skip");

      // A refill still in flight is no failure (not yet): counted neither way.
      const refillsFailed = rebalances.filter((r) => !r.ok && !r.inFlight).length;
      const at = new Date().toISOString();
      type Items = { changes: AutopilotChange[]; channels: AutopilotChannelOpen[]; sells: AutopilotSell[] };
      const lineOf = (it: Items, stageErrors: { stage: string; error: string }[]): AutopilotRun => ({
        at,
        attempted: it.changes.length + rebalances.length + it.channels.length + it.sells.length + maxHtlc.length + stageErrors.length,
        applied:
          it.changes.filter((c) => c.ok).length +
          rebalances.filter((r) => r.ok).length +
          it.channels.filter((c) => c.ok).length +
          it.sells.filter((s) => s.ok).length +
          maxHtlc.filter((m) => m.ok).length,
        failed:
          it.changes.filter((c) => !c.ok).length +
          refillsFailed +
          it.channels.filter((c) => !c.ok).length +
          it.sells.filter((s) => !s.ok).length +
          maxHtlc.filter((m) => !m.ok).length +
          stageErrors.length,
        changes: it.changes,
        rebalances,
        channels: it.channels,
        sells: it.sells,
        maxHtlc,
        ...(stageErrors.length ? { errors: stageErrors } : {}),
      });
      // What THIS pass did — every item and every stage that failed in it
      // included: what "Run once now" answers and the Overview counts.
      // (Review of P7: a stage, then a fee write, an own open or an offer
      // write failing the same way again was left out of the pass's own
      // result, and the Overview read "nothing needed changing" right above
      // "Fee automation failed".) The run history gets a failure only when
      // it is news: LND down for an hour, a fee LND keeps refusing, a wallet
      // that can't fund an open, offer upkeep failing while Amboss is down —
      // each one line there, not one (or two) a run (review
      // a3-channels:history-flood; the area's status counts the repeats, and
      // the offer sync status keeps its last error either way).
      const run = lineOf({ changes, channels, sells: acted }, errors);
      const line = lineOf(
        { changes: changes.filter((c) => !c.repeat), channels: channels.filter((c) => !c.repeat), sells: this.laneNews(acted) },
        errors.filter((e) => news.has(e.stage)),
      );

      this.state.lastRunAt = run.at;
      // Every pass in numbers — the ones that did nothing too: the Overview
      // pairs this run's time with these counts (it paired it with the last
      // run that did something, days old maybe — review a6-ux:numbers-mislead).
      const tally = (xs: readonly { ok: boolean }[]) => ({ ok: xs.filter((x) => x.ok).length, failed: xs.filter((x) => !x.ok).length });
      this.state.lastRun = {
        at: run.at,
        attempted: run.attempted,
        applied: run.applied,
        failed: run.failed,
        feeChanges: tally(changes),
        rebalances: { ok: rebalances.filter((r) => r.ok).length, failed: refillsFailed, inFlight: rebalances.filter((r) => r.inFlight).length },
        opens: tally(channels),
        sells: tally(acted),
        maxHtlc: tally(maxHtlc),
        errors: errors.map((e) => e.stage),
      };
      // Only record runs that actually did something (applied or failed) — skip the
      // hourly no-op runs so the history shows changes, not "0 applied" every hour.
      if (line.attempted > 0) this.state.history = withHistoryLine(this.state.history, line, HISTORY_LIMIT);
      return run;
    } finally {
      // Also on a failed stage: whatever earlier stages recorded (fee cooldowns,
      // rebalance spend, flow anchors) must reach the disk.
      this.persist();
      this.running = false;
      this.runningSince = null;
      // selling was switched on while this run was under way, and
      // the switch-on is still to be applied: the run reschedule() kicked found
      // this one busy, and this one's offer upkeep came before the switch. One
      // more now, so the offers are listed within seconds — not at the next
      // run, half an hour later. Once: the next run starts without the flag (a
      // read that keeps failing is retried on the schedule, not back to back).
      const midRun = this.sellSwitchedMidRun;
      this.sellSwitchedMidRun = false;
      if (midRun && this.state.sellSwitchOn && this.state.config.sellEnabled && !this.shuttingDown) {
        this.kick(() => this.runOnce(), 2_000);
      }
    }
  }

  // ── node seams ─────────────────────────────────────────────────────────────
  // The planning reads and the node writes of the money-moving stages go
  // through these one-liners (as LSPS1's LND seams do), so a test can drive a
  // whole run without building a routing node with history and a network graph.

  private feeReport(elasticity: Map<string, number>, marketWaitMs?: number) {
    return getFeeRecommendations(
      this.readLnd,
      // The refills the profit floor can stand on — all of them, however
      // many failed attempts the log holds.
      this.rebalanceLog.successes(floorWindowStart()),
      this.feeCooldown(),
      this.feeV2Overrides(),
      this.overrides.all(),
      elasticity,
      this.flowAnchors(),
      this.capital.leaseCaps(),
      marketWaitMs !== undefined ? { marketWaitMs } : {},
      this.feeLog.all(),
      this.capital.soldLeases(),
    );
  }
  private feeApply(writeLnd: AuthenticatedLnd, items: FeeApplyItem[], opts: { shouldStop?: () => boolean; onResult?: (r: FeeApplyResult) => void } = {}) {
    // The last gate: a sold channel's fee never leaves its lease promise.
    return applyFees(this.readLnd, writeLnd, items, this.capital.leaseCaps(), opts);
  }
  /** The rebalance plan, from the same fee-engine inputs the fee stage
   *  uses — so the fee the gate expects after a refill is the one the
   *  autopilot will charge — and from every channel sold through Magma or
   *  LSPS1 (never a source). The one place its inputs are built: the
   *  Rebalancing tab (rebalanceRecommendations) and the stage share it. */
  private async rebalanceReport(): Promise<Pick<RebalanceRecReport, "recommendations"> & Partial<RebalanceRecReport>> {
    const [engine, opts] = await this.refillPlanInputs();
    return getRebalanceRecommendations(this.readLnd, engine, opts);
  }
  /** What the plan's rules say this minute of a refill by hand — from the
   *  plan's own inputs, without asking for a route (manualRefillRules). */
  private async refillRules(targetId: string, sourceIds: string[]): Promise<ManualRefillRules> {
    const [engine, opts] = await this.refillPlanInputs();
    return manualRefillRules(this.readLnd, engine, opts, { targetId, sourceIds });
  }
  /** The refill plan's inputs: the fee engine's, and the leases. */
  private async refillPlanInputs(): Promise<[FeeEngineInputs, RebalanceRecOptions]> {
    return [
      {
        rebalanceRecords: this.rebalanceLog.successes(floorWindowStart()),
        cooldown: this.feeCooldown(),
        configOverrides: this.feeV2Overrides(),
        channelOverrides: this.overrides.all(),
        elasticity: await this.feeElasticityModifiers(),
        flowAnchors: this.flowAnchors(),
        leaseCaps: this.capital.leaseCaps(),
        feeHistory: this.feeLog.all(),
        soldLeases: this.capital.soldLeases(),
      },
      {
        recOverrides: this.rebalanceRecOverrides(),
        soldLeases: this.capital.soldLeases(),
        // Only with fee automation on does the engine hold a refill's value.
        feeAutomation: this.state.config.enabled,
        // Bought on Magma: never a refill target while its lease runs.
        boughtLeases: this.purchases
          .list()
          .filter((p) => !!p.channelId)
          .map((p) => ({ channelId: p.channelId as string, leaseBlocks: p.leaseBlocks })),
      },
    ];
  }
  private rebalanceExec(writeLnd: AuthenticatedLnd, params: RebalanceExecParams, opts: RebalanceExecOptions = {}) {
    return executeRebalance(this.readLnd, writeLnd, params, opts);
  }
  /** How a rebalance payment we stopped waiting for has ended — with
   *  `arrival`, its paths by the channels it really arrived on. */
  private async rebalancePaymentStatus(
    id: string,
    arrival = false,
  ): Promise<{ state: "confirmed"; feeSats: number; paths?: readonly PaidPath[] } | { state: "failed" | "pending" }> {
    try {
      const lnd = this.writeLnd ?? this.readLnd;
      const p = await getPayment({ lnd, id });
      // (The paths say which channel it came back through — landedOn.)
      if (p.is_confirmed && p.payment) {
        const paths = arrival ? await arrivalPaths(lnd, id, p.payment.paths) : p.payment.paths;
        return { state: "confirmed", feeSats: p.payment.safe_fee ?? p.payment.fee, paths };
      }
      return { state: p.is_failed ? "failed" : "pending" };
    } catch (err) {
      // 404 SentPaymentNotFound: it never reached LND.
      if (Array.isArray(err) && err[0] === 404) return { state: "failed" };
      throw err;
    }
  }
  private channelSuggestions() {
    return getChannelSuggestionsV2(this.readLnd, {}, this.lnplus);
  }

  private persist(): void {
    this.store.write(this.state);
  }
}
