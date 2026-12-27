import { useEffect, useRef, useState } from "react";
import { ConnectAmbossButton, SettingsLink } from "./SettingsLink";
import { copyText } from "../clipboard";
import { goTo } from "../nav";
import { api } from "../api";
import {
  EMPTY_REPORT_VIEW,
  forgetMagmaReport,
  reportErrorText,
  reportLoaded,
  reportRefreshFailed,
  sharedMagmaReport,
  type ReportView,
} from "../magmaReport";
import { useVisibleInterval } from "../usePolledData";
import type {
  AmbossKeyCheck,
  AutopilotConfig,
  Eligibility,
  MagmaSellOfferState,
  MagmaV2Report,
  MyOffer,
  OfferControl,
  OfferSyncStatus,
  PricePoint,
  SellDiagnostics,
} from "../types";
import { sats, satsCompact } from "../format";
import { ppmText } from "../nodeView";
import { EmptyState } from "./Skeleton";
import { useUi } from "./Overlay";
import { WRITE_MODE_HINT, failedOfferWrite } from "../statusNotes";
import { EligibilityCard, HowAmbossPicks, OfferPromiseNote, SellDiagnosticsCard } from "./MagmaSellInfo";
import { InfoTip } from "./InfoTip";
import { MarketChart } from "./MarketChart";
import { LastOrders } from "./LastOrders";
import {
  STANDARD_LEASE_BLOCKS,
  keepDisabledAction,
  leaseToKeep,
  leaseWarning,
  offerDraftDefaults,
  offerOwner,
  offerSizeWarning,
  pendingOrdersBanner,
  priceDraft,
  marketPriceLine,
  priceHoldNote,
  priceSearchLine,
  pricedLeaseWarning,
  freeOfferNote,
  sellSummary,
  turnedDownLine,
  type OfferDraft,
} from "../magmaView";

const FIELDS: { key: keyof OfferDraft; label: string; hint: string }[] = [
  { key: "totalSizeSats", label: "Total (sat)", hint: "total liquidity you'll sell across orders" },
  { key: "minSizeSats", label: "Min channel (sat)", hint: "smallest channel a buyer can order" },
  { key: "maxSizeSats", label: "Max channel (sat)", hint: "largest channel a buyer can order" },
  { key: "feeRatePpm", label: "Fee rate (ppm)", hint: "lease fee per sat of channel size" },
  { key: "baseFeeSats", label: "Base fee (sat)", hint: "flat fee added per order" },
  { key: "minBlockLength", label: "Min lease (blocks)", hint: "how long the channel must stay open at least (~144 blocks/day; 4320 = 30 days, the standard)" },
];

const SELL_STATE_LABEL: Record<MagmaSellOfferState, string> = {
  well_priced: "well priced",
  underpriced: "underpriced",
  overpriced: "overpriced",
  below_profit_floor: "below profit floor",
  do_not_list_unprofitable: "unprofitable to list",
  do_not_list_uncompetitive: "floor above market",
  exhausted: "exhausted — relist",
  market_unknown: "market unknown — price held",
  inactive: "inactive",
};
const SELL_STATE_CLASS: Record<MagmaSellOfferState, string> = {
  well_priced: "s-good",
  underpriced: "s-explore",
  overpriced: "s-cost",
  below_profit_floor: "s-protect",
  do_not_list_unprofitable: "s-close",
  do_not_list_uncompetitive: "s-protect",
  exhausted: "s-cost",
  market_unknown: "s-normal",
  inactive: "s-normal",
};
const asPct = (ppmPerYear: number) => `${(ppmPerYear / 10_000).toFixed(2)}%`;
const NO_NEW_OFFER = "For a new offer — not possible until your offers are read from Amboss and write mode is on";

export function MarketSell() {
  const ui = useUi();
  const [connected, setConnected] = useState<boolean | null>(null);
  const [keyValid, setKeyValid] = useState<boolean | null | undefined>(undefined);
  const [keyCheck, setKeyCheck] = useState<AmbossKeyCheck>("unknown");
  const [sync, setSync] = useState<OfferSyncStatus | null>(null);
  const [controls, setControls] = useState<Record<string, OfferControl>>({});
  const [feeCaps, setFeeCaps] = useState<{ feeRateCapPpm: number; baseFeeCapSats: number } | null>(null);
  const [feeBps, setFeeBps] = useState(0);
  const [offers, setOffers] = useState<MyOffer[]>([]);
  // Whether this node's offers were read at all, and why the last read
  // failed. (Review 2026-11-10, WEB-1: a failed read — or one still under way
  // — left the empty list it started with, which the page showed as "No offer
  // yet — create one below" with the create form open. A click then listed a
  // SECOND offer beside the one the autopilot keeps. Not read is not "none":
  // the page says which it is, and offers the form only for a list it read.)
  const [offersRead, setOffersRead] = useState(false);
  const [offersError, setOffersError] = useState<string | null>(null);
  /** The list is the one Amboss has now: a new offer may be created from it. */
  const offersFresh = offersRead && offersError === null;
  const [cfg, setCfg] = useState<AutopilotConfig | null>(null);
  /** Write mode (null: not known). Off: nothing here may list, create or
   *  change an offer — the server refuses it (ENG-1) and the page says so. */
  const [canWrite, setCanWrite] = useState<boolean | null>(null);
  const writeOff = canWrite === false;
  const [draft, setDraft] = useState<OfferDraft | null>(null);
  /** The lease the draft's price was worked out for (a price button), or null. */
  const [pricedFor, setPricedFor] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  /** "Create another offer" pressed: the form for a second offer is open. */
  const [showForm, setShowForm] = useState(false);
  // The report, when it was read (its "as of" — the server's and the views'
  // shared copies make that up to ~2 min before this view got it), and why
  // the last refresh failed — a failure keeps the report it had (the engine
  // fails rather than read 0 sat on chain).
  const [recView, setRecView] = useState<ReportView>(EMPTY_REPORT_VIEW);
  const rec = recView.report;
  const recAt = recView.at;
  const takeReport = (r: MagmaV2Report) => setRecView(reportLoaded(r));
  const reportFailed = (e: unknown) => setRecView((v) => reportRefreshFailed(v, e));
  const [elig, setElig] = useState<Eligibility | null>(null);
  const [eligBusy, setEligBusy] = useState(false);
  const [diag, setDiag] = useState<SellDiagnostics | null>(null);

  const loadEligibility = (refresh = false) => {
    setEligBusy(true);
    api
      .magmaEligibility(refresh)
      .then(setElig)
      .catch(() => setElig(null))
      .finally(() => setEligBusy(false));
  };

  // Each load has a number, and only the latest one's answers are taken: an
  // older offers read that answers late (two Retry clicks, a reload after a
  // write while the first read is still under way) put its list over the
  // newer one — an empty one made the page say "No offer yet" and open the
  // New-offer form beside an offer that exists (review of P2 of the 2026-11
  // programme, R2-8).
  const loadSeq = useRef(0);
  const load = async () => {
    const seq = ++loadSeq.current;
    const latest = () => seq === loadSeq.current;
    let conn = false;
    try {
      const s = await api.ambossStatus();
      if (!latest()) return;
      conn = s.connected;
      setConnected(s.connected);
      setKeyValid(s.keyValid);
      setKeyCheck(s.keyCheck);
      setFeeBps(s.saleFeeBps ?? 0);
    } catch (e) {
      if (!latest()) return;
      setError(e instanceof Error ? e.message : String(e));
      setConnected(false);
      return;
    }
    // The market picture and the selling check need no key: the user deciding
    // whether to sell at all — or whose key just expired — needs them most.
    sharedMagmaReport().then(takeReport).catch(reportFailed);
    loadEligibility();
    api.sellDiagnostics().then(setDiag).catch(() => setDiag(null));
    api
      .autopilotGet()
      .then((s) => {
        if (!latest()) return;
        setCfg(s.config);
        setCanWrite(s.canWrite);
      })
      .catch(() => {
        if (latest()) setCfg(null);
      });
    if (!conn) return;
    // A flaky offers call (an expired key, Amboss down) doesn't blank the tab:
    // the offers read before stay, marked as not refreshed — and a list never
    // read is shown as not read, not as empty.
    api
      .ambossMyOffers()
      .then((r) => {
        if (!latest()) return;
        setOffers(r.offers);
        setSync(r.sync);
        setControls(r.controls ?? {});
        setFeeCaps(r.feeCaps ?? null);
        setOffersRead(true);
        setOffersError(null);
      })
      .catch((e: unknown) => {
        if (latest()) setOffersError(e instanceof Error ? e.message : String(e));
      });
  };

  useEffect(() => {
    void load();
  }, []);
  // The report again every minute while the page is visible: its "orders
  // waiting on you" banner went stale — the tab never refreshed it.
  useVisibleInterval(() => void sharedMagmaReport().then(takeReport).catch(reportFailed), 60_000);
  /** After a write here: the next read is fresh, not the shared copy. */
  const reload = async () => {
    forgetMagmaReport();
    await load();
  };

  const defaults = offerDraftDefaults(rec, cfg);
  const form = draft ?? defaults;
  const setNum = (k: keyof OfferDraft, v: number) => setDraft({ ...form, [k]: Math.max(0, Math.floor(v) || 0) });

  const ownerOf = (o: MyOffer) => offerOwner(controls[o.id], !!cfg?.sellEnabled);
  /** The autopilot sets this offer's price: manual price buttons would be
   *  overwritten — so they say so instead. */
  const autoPriced = (o: MyOffer | undefined) => !!o && !!cfg?.sellEnabled && !!cfg?.sellAutoReprice && !ownerOf(o).yours;

  /** Edit an offer — with a price button, its price applied with the lease
   *  it is for (a lease buyers use; "Apply recommended" also the engine's
   *  window: see priceDraft — saving makes the offer yours, so nothing odd
   *  is frozen in). */
  const startEdit = (o: MyOffer, price?: PricePoint, leaseBlocks?: number, full = false) => {
    setEditingId(o.id);
    setError(null);
    setPricedFor(price && leaseBlocks ? leaseBlocks : null);
    setDraft(
      price && leaseBlocks
        ? priceDraft(o, price, leaseBlocks, rec, cfg, full)
        : {
            totalSizeSats: o.totalSizeSats,
            minSizeSats: o.minSizeSats,
            maxSizeSats: o.maxSizeSats,
            feeRatePpm: o.feeRatePpm,
            baseFeeSats: o.baseFeeSats,
            minBlockLength: o.minBlockLength,
          },
    );
  };
  const cancelEdit = () => {
    setEditingId(null);
    setDraft(null);
    setPricedFor(null);
    setError(null);
  };
  /** A price button: onto YOUR offer (its edit form), not a new one — with
   *  the lease the engine priced it for. Only with no offer at all does it
   *  fill the form for a new one. */
  const applyPrice = (p: PricePoint, leaseBlocks: number, full = false) => {
    const mine = offers[0];
    if (mine) startEdit(mine, p, leaseBlocks, full);
    else if (offersFresh) {
      // (Only for a list that was read and is empty: with the offers unread
      // this would open a NEW offer's form beside one that may exist.)
      setPricedFor(leaseBlocks);
      setDraft({ ...form, feeRatePpm: p.feeRatePpm, baseFeeSats: p.baseFeeSat, minBlockLength: leaseBlocks });
    }
  };

  const submit = async () => {
    setError(null);
    const d = form;
    if (!(d.minSizeSats > 0 && d.maxSizeSats >= d.minSizeSats && d.totalSizeSats >= d.maxSizeSats)) {
      setError("Sizes must satisfy 0 < min ≤ max ≤ total.");
      return;
    }
    if (d.feeRatePpm <= 0 && d.baseFeeSats <= 0) {
      setError("Set a price: a fee rate, a base fee or both — at 0 ppm + 0 sat buyers would get a channel for free.");
      return;
    }
    const editing = editingId;
    const another = !editing && offers.length > 0;
    const promise = feeCaps ? ` It promises buyers a routing fee of at most ${feeCaps.feeRateCapPpm} ppm + ${feeCaps.baseFeeCapSats} sat for the lease.` : "";
    const lease =
      (leaseWarning(d.minBlockLength, rec?.sell.standardLeaseBlocks ?? STANDARD_LEASE_BLOCKS) ?? "") + (pricedLeaseWarning(d.minBlockLength, pricedFor) ?? "");
    const ok = await ui.confirm({
      title: editing ? "Update offer" : another ? "Create ANOTHER offer" : "Create sell offer",
      message: editing
        ? `Update your offer to channels ${satsCompact(d.minSizeSats)}–${satsCompact(d.maxSizeSats)} at ${d.feeRatePpm} ppm + ${d.baseFeeSats} sat base, ${d.minBlockLength} blocks?${promise} The offer becomes yours: the autopilot leaves its terms alone until you hand it back.${lease}`
        : `${another ? "You already have an offer — this lists a SECOND one. " : ""}List ${satsCompact(d.totalSizeSats)} of liquidity (channels ${satsCompact(d.minSizeSats)}–${satsCompact(d.maxSizeSats)} at ${d.feeRatePpm} ppm, ${d.minBlockLength} blocks)?${promise} When someone buys, the channel must be opened in time or your seller score drops.${lease}`,
      confirmLabel: editing ? "Save changes" : another ? "Create another offer" : "Create offer",
    });
    if (!ok) return;
    setBusy(true);
    try {
      if (editing) {
        const res = await api.ambossUpdateOffer(editing, d);
        ui.toast(res.verified === false ? "Amboss answered OK, but the offer reads back different — check it." : "Offer updated.", res.verified === false ? "error" : "success");
      } else {
        // `another`: the second offer is meant — said in the dialog above.
        // Without it the server refuses a create while an offer exists.
        await api.ambossCreateOffer(d, another);
        ui.toast("Offer created.", "success");
        // The list on the page is the one from before the create: until the
        // reload's read answers it is not what Amboss has. Shown as being
        // read — not as "No offer yet" with the New-offer form open and its
        // button live beside the offer just made, which a second click sent
        // a second create from (second review of P2 of the 2026-11
        // programme, M2).
        setOffersRead(false);
        setOffersError(null);
      }
      setEditingId(null);
      setDraft(null);
      setPricedFor(null);
      // "Create another offer" was a one-time ask: with the offer made the
      // form closes, instead of standing open for a third (review of P2 of
      // the 2026-11 programme, R2-12).
      setShowForm(false);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (o: MyOffer) => {
    if (o.status === "ENABLED" && cfg?.sellEnabled) {
      const ok = await ui.confirm({
        title: "Disable offer",
        message:
          "Disable this offer? While selling stays on it stays disabled until you enable it again — switching selling " +
          "off and on lists your disabled offers again. Its terms stay with whoever sets them now.",
        confirmLabel: "Disable",
      });
      if (!ok) return;
    }
    setTogglingId(o.id);
    try {
      // By state, not by flip: if the autopilot changed it since this page
      // loaded, a flip would do the opposite of what the button says.
      await api.ambossToggleOffer(o.id, o.status === "ENABLED" ? "DISABLED" : "ENABLED");
      await reload();
    } catch (e) {
      ui.toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setTogglingId(null);
    }
  };

  // "keep disabled" (keepDisabledAction): an offer a switch-on is to list
  // stays off. By state — it is disabled, so nothing is flipped; the click is
  // recorded as a disable by hand, which ends what the switch-on had to list.
  const keepDisabled = async (o: MyOffer) => {
    setTogglingId(o.id);
    try {
      await api.ambossToggleOffer(o.id, "DISABLED");
      ui.toast("Kept disabled: the autopilot leaves it off until you enable it.", "success");
      await reload();
    } catch (e) {
      ui.toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setTogglingId(null);
    }
  };

  const handBack = async (o: MyOffer, managed: boolean) => {
    try {
      await api.ambossOfferAutomation(o.id, managed);
      ui.toast(managed ? "The autopilot manages this offer again from its next run." : "Taken over: the autopilot leaves this offer's terms to you.", "success");
      await reload();
    } catch (e) {
      ui.toast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const copyId = (id: string) => {
    void copyText(id).then((copied) =>
      copied ? ui.toast("Offer id copied — a buyer can order from it directly (market.order.create).", "success") : ui.toast(id, "info"),
    );
  };

  // Below the price: what "edit" or a price button opened has to come into view.
  const formRef = useRef<HTMLElement>(null);
  const formAsked = editingId ?? (draft !== null || showForm ? "new" : null);
  useEffect(() => {
    if (formAsked !== null) formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [formAsked]);

  if (connected === false) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>Sell liquidity</h2>
        </div>
        <div className="dryrun-banner connect-banner">
          <span>To create offers, connect your Amboss key — three steps, all in Settings.</span>
          <ConnectAmbossButton />
        </div>
        <EligibilityCard e={elig} busy={eligBusy} onRefresh={() => loadEligibility(true)} />
        <HowAmbossPicks usdOrderSat={elig?.usdOrders?.minOrderSat ?? null} usdAtOwnPriceSat={elig?.usdOrders?.atOwnPriceSat ?? null} feeTiers={elig?.feeTiers ?? null} feeBps={feeBps} />
      </section>
    );
  }

  const mine = offers[0];
  // The recommendation for the offer the price buttons edit (your first one).
  const r0 = (mine && rec?.sell.recommendations.find((r) => r.offerId === mine.id)) || rec?.sell.recommendations[0] || null;
  const summary = rec ? sellSummary(rec, elig) : null;
  const a = rec?.analytics;
  const clearing = r0?.clearing ?? null;
  const sales = rec?.sell.recentSales ?? [];
  // Against your offer's price; without one, against the recommended.
  const asked = mine ?? (r0 ? { feeRatePpm: r0.recommended.feeRatePpm, baseFeeSats: r0.recommended.baseFeeSat } : null);
  const leaseDays = r0 ? Math.round(r0.recommended.minBlockLength / 144) : null;
  const managedPrice = autoPriced(mine);
  /** The engine has a price for this offer (what the autopilot would give it). */
  const enginePriced = (o: MyOffer) => !!rec?.sell.recommendations.some((r) => r.offerId === o.id && (r.recommended.feeRatePpm > 0 || r.recommended.baseFeeSat > 0));
  const sizeWarning = offerSizeWarning(form, cfg, rec?.sell.effectiveMaxOrderSat ?? null);
  // Expected value, not the margin of one sale (m4: the per-sale view made a
  // ≈0-sales feature look profitable): sales a year × what one nets.
  const evPerYear = r0 && elig?.expectedSalesPerYear != null ? Math.round(elig.expectedSalesPerYear * r0.economics.netLeaseProfitSat) : null;
  // The offer form only when it is wanted: editing, a price button pressed,
  // no offer yet, or "Create another offer" (it sat open under everything,
  // with a paragraph of fine print, on every visit).
  // A NEW offer's form only for a list of offers that was read: unread (the
  // read failed, or is under way) there may be one already (WEB-1).
  const formOpen = editingId !== null || (offersFresh && (draft !== null || showForm || offers.length === 0));
  /** Why Save / Create / enable is disabled, or undefined. */
  const writeOffTitle = writeOff ? `Not possible here — ${WRITE_MODE_HINT}` : undefined;

  const holdNote = r0 ? priceHoldNote(r0, mine, managedPrice) : null;
  const searchLine = r0 && mine ? priceSearchLine(r0, managedPrice) : null;
  /** A price button with no offer to apply it to would open a new one's form
   *  — not while the offers aren't read, or nothing may be created. */
  const noNewOffer = !mine && (!offersFresh || writeOff);

  return (
    <div className="sell">
      {keyCheck === "unreachable" ? (
        <p className="banner">
          Amboss is unreachable right now — retrying. Your key stays connected; selling resumes when Amboss answers again.
        </p>
      ) : keyValid === false ? (
        <p className="banner error">
          Amboss rejects your key (expired or revoked) — Magma selling <strong>does nothing</strong> (no offers managed, no
          orders fulfilled). <SettingsLink section="amboss">Connect a fresh key</SettingsLink>.
        </p>
      ) : null}
      {writeOff ? (
        <p className="banner">
          Creating, changing and listing an offer are <strong>disabled</strong> — {WRITE_MODE_HINT}. Without it LightningMate can't answer
          the orders an offer draws, and an order left unanswered counts against your seller score. You can still disable an offer.
        </p>
      ) : null}
      {cfg?.sellEnabled && failedOfferWrite(sync) ? (
        <p className="banner error">The autopilot could not update your offer on Amboss: {failedOfferWrite(sync)}</p>
      ) : null}
      {rec && pendingOrdersBanner(rec.sell) ? <div className="magma-warn-banner">⚠ {pendingOrdersBanner(rec.sell)}</div> : null}

      <p className="sell-lede muted">
        {cfg ? (
          <>
            Selling is <strong>{cfg.sellEnabled ? "on" : "off"}</strong>
            {" · "}
            <button className="linklike" onClick={() => goTo("autopilot", "magma")}>
              settings under Autopilot → Selling
            </button>
            {" · "}
          </>
        ) : null}
        Amboss decides who gets an order.
        <InfoTip label="About selling">
          Mostly sellers with a track record. LightningMate makes selling correct and reliable; it can't make Amboss pick you.
          {feeBps > 0 ? ` A ${feeBps / 100}% service fee on completed sales supports Lightning Mate’s development.` : ""}
        </InfoTip>
      </p>

      {a || r0 ? (
        <div className="strip sell-strip">
          {a ? (
            <>
              <div>
                <span className="an-card-label">Sold so far</span>
                <div className="an-card-val">
                  {sats(a.netProfitSat)} <span className="offer-unit">sat net</span>
                </div>
                <div className="an-card-sub">
                  {a.filledOrdersAllTime} {a.filledOrdersAllTime === 1 ? "channel" : "channels"} · {a.filledOrders30d} in 30 days
                </div>
              </div>
              <div>
                <span className="an-card-label">Seller score</span>
                <div className="an-card-val">{a.mySellerScore != null ? a.mySellerScore.toFixed(1) : "—"}</div>
                <div className="an-card-sub">Amboss’s rating of this node</div>
              </div>
            </>
          ) : null}
          {evPerYear !== null ? (
            <div title="Expected sales a year (offers like yours) × what one sale nets at the recommended price">
              <span className="an-card-label">Expected a year</span>
              <div className="an-card-val">
                ≈ {sats(evPerYear)} <span className="offer-unit">sat</span>
              </div>
              <div className="an-card-sub">{elig?.expectedSalesPerYear != null ? `about ${Math.round(elig.expectedSalesPerYear)} sales, offers like yours` : ""}</div>
            </div>
          ) : null}
          {r0 ? (
            <div>
              <span className="an-card-label">One sale nets</span>
              <div className="an-card-val">
                {sats(r0.economics.netLeaseProfitSat)} <span className="offer-unit">sat</span>
              </div>
              <div className="an-card-sub">after costs, at the recommended price</div>
            </div>
          ) : null}
          {rec ? (
            <div>
              <span className="an-card-label">Selling or routing</span>
              <div className="an-card-val">
                {r0 ? `${r0.economics.leaseApy}%` : "—"} <span className="offer-unit">against {asPct(rec.sell.adjustedRoutingPpmPerYear)}</span>
              </div>
              <div className="an-card-sub">a year on the coins used</div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="sell-cols">
        <div className="sell-col">
        <section className="panel sell-offers">
          <h2>{offers.length > 1 ? "Your offers" : "Your offer"}</h2>
          {offersRead && offersError ? (
            <p className="sug-warn offers-stale">
              ⚠ Couldn't refresh your offers from Amboss ({offersError}) — shown as last read.{" "}
              <button className="linklike" onClick={() => void load()}>
                Retry
              </button>
            </p>
          ) : null}
          {connected === null || (!offersRead && !offersError) ? (
            <p className="muted">Reading your offers from Amboss…</p>
          ) : !offersRead ? (
            <div className="banner error offers-unread">
              Couldn't read your offers from Amboss: {offersError}. Whether this node has an offer isn't known, so none can be created
              from here now.{" "}
              <button className="linklike" onClick={() => void load()}>
                Retry
              </button>
            </div>
          ) : offers.length === 0 ? (
            <EmptyState icon="🏷️">{writeOff ? "No offer yet." : offersError ? "No offer when last read." : "No offer yet — create one below."}</EmptyState>
          ) : (
            offers.map((o) => {
              const active = o.status === "ENABLED";
              const owner = ownerOf(o);
              const oddLease = leaseToKeep(o.minBlockLength, rec?.sell.standardLeaseBlocks ?? STANDARD_LEASE_BLOCKS) !== o.minBlockLength;
              const free = o.feeRatePpm <= 0 && o.baseFeeSats <= 0;
              const keep = keepDisabledAction(o, controls[o.id]);
              return (
                <div key={o.id} className={`offer-card ${active ? "" : "inactive"}`}>
                  <div className="offer-card-head">
                    <span className={`offer-state ${active ? "on" : ""}`}>{active ? "active" : o.status.toLowerCase()}</span>
                    <span className="muted small" title={owner.title}>
                      terms: {owner.label}
                    </span>
                  </div>
                  <div className={`offer-price ${free ? "delta-up" : ""}`} title={free ? "No price: buyers would get a channel for free" : ppmText(o.feeRatePpm)}>
                    {o.feeRatePpm.toLocaleString("en-US")} <span className="offer-unit">ppm</span>
                    <span className="offer-base">
                      {" "}
                      + {o.baseFeeSats} <span className="offer-unit">sat</span>
                    </span>
                    {free ? " ⚠" : ""}
                  </div>
                  <dl className="node-facts">
                    <dt>Order size</dt>
                    <dd>
                      {satsCompact(o.minSizeSats)} – {satsCompact(o.maxSizeSats)}
                    </dd>
                    <dt>Listed</dt>
                    <dd>{satsCompact(o.totalSizeSats)} sat</dd>
                    <dt>Lease</dt>
                    <dd className={oddLease ? "delta-up" : ""} title={`${o.minBlockLength} blocks${oddLease ? " — not the standard lease buyers use" : ""}`}>
                      {Math.round(o.minBlockLength / 144)} days{oddLease ? " ⚠" : ""}
                    </dd>
                    <dt title="The routing fee promised to buyers for the lease">Fee promise</dt>
                    <dd>{o.feeRateCapPpm ? `≤ ${o.feeRateCapPpm} ppm + ${o.baseFeeCapSats ?? 0} sat` : "none"}</dd>
                  </dl>
                  <div className="offer-actions">
                    <button className="row-btn ghost" disabled={busy} onClick={() => startEdit(o)}>
                      edit
                    </button>
                    <button
                      className="row-btn ghost"
                      disabled={togglingId !== null || (!active && (free || writeOff))}
                      title={
                        !active && writeOff
                          ? writeOffTitle
                          : !active && free
                          ? autoPriced(o) && enginePriced(o)
                            ? freeOfferNote(controls[o.id], true, true)
                            : "Set a price first (edit): listed like this, buyers would get a channel for free"
                          : undefined
                      }
                      onClick={() => void toggle(o)}
                    >
                      {togglingId === o.id ? "…" : active ? "disable" : "enable"}
                    </button>
                    {keep ? (
                      <button className="row-btn ghost" disabled={togglingId !== null} title={keep.title} onClick={() => void keepDisabled(o)}>
                        {keep.label}
                      </button>
                    ) : null}
                    {owner.yours && cfg?.sellEnabled ? (
                      <button className="row-btn ghost" title="Let the autopilot manage this offer's terms again" onClick={() => void handBack(o, true)}>
                        hand to autopilot
                      </button>
                    ) : null}
                    {!owner.yours && cfg?.sellEnabled ? (
                      <button className="row-btn ghost" title="Keep this offer's terms as they are: the autopilot only keeps it fundable" onClick={() => void handBack(o, false)}>
                        take over
                      </button>
                    ) : null}
                    <button className="row-btn ghost" title="Copy the offer id: a buyer can order from this offer directly" onClick={() => copyId(o.id)}>
                      copy id
                    </button>
                  </div>
                </div>
              );
            })
          )}

          {offers
            .filter((o) => o.status !== "ENABLED" && o.feeRatePpm <= 0 && o.baseFeeSats <= 0)
            .slice(0, 1)
            .map((o) => (
              <p key={`free-${o.id}`} className="sug-warn">
                ⚠ {freeOfferNote(controls[o.id], autoPriced(o), enginePriced(o))}
              </p>
            ))}
          {(sync?.offers ?? [])
            // While selling is on: with it off, nothing turns them down.
            .filter((e) => !!cfg?.sellEnabled && e.amboss.status === "ENABLED" && e.turnedDownUnderSat !== undefined)
            .map((e) => (
              <p key={`under-${e.offerId}`} className="sug-warn">
                ⚠ {turnedDownLine(e, !!controls[e.offerId]?.manual)}
              </p>
            ))}
          {!formOpen && offers.length > 0 && offersFresh && !writeOff ? (
            <button className="row-btn ghost add-offer" onClick={() => setShowForm(true)}>
              + Create another offer
            </button>
          ) : null}
        </section>
      <section className="panel sell-check">
        <EligibilityCard e={elig} busy={eligBusy} onRefresh={() => loadEligibility(true)} />
        <SellDiagnosticsCard d={diag} onFix={(tab, sub) => goTo(tab, sub)} />
        <HowAmbossPicks usdOrderSat={elig?.usdOrders?.minOrderSat ?? null} usdAtOwnPriceSat={elig?.usdOrders?.atOwnPriceSat ?? null} feeTiers={elig?.feeTiers ?? null} feeBps={feeBps} />
      </section>
        </div>

        <div className="sell-col">
        {rec && r0 ? (
          <section className="panel sell-price">
            <div className="sell-head">
              <h2>Price</h2>
              <span className={`feerec-state ${SELL_STATE_CLASS[r0.state]}`}>{SELL_STATE_LABEL[r0.state]}</span>
            </div>
            <div className="sell-price-figures">
              {r0.current ? (
                <div>
                  <span className="an-card-label">Yours</span>
                  <b>
                    {r0.current.effectiveFeePpm.toLocaleString("en-US")} <span className="offer-unit">ppm</span>
                  </b>
                </div>
              ) : null}
              <div>
                <span className="an-card-label">Recommended</span>
                <b className={r0.current ? (r0.recommended.effectiveFeePpm > r0.current.effectiveFeePpm ? "delta-up" : r0.recommended.effectiveFeePpm < r0.current.effectiveFeePpm ? "delta-down" : "") : ""}>
                  {r0.recommended.effectiveFeePpm.toLocaleString("en-US")} <span className="offer-unit">ppm</span>
                </b>
                {r0.current ? null : (
                  <span className="muted small">
                    {r0.recommended.feeRatePpm} + {r0.recommended.baseFeeSat} base
                  </span>
                )}
              </div>
              <div>
                <span className="an-card-label">Market</span>
                <b title="What leases like this one sold for, at this offer's typical size — what their sellers got, Amboss's own fee not in it">
                  {clearing ? clearing.medianPpm.toLocaleString("en-US") : "—"} {clearing ? <span className="offer-unit">ppm</span> : null}
                </b>
              </div>
            </div>
            {sales.length >= 5 && asked ? <MarketChart sales={sales} you={asked} days={clearing?.windowDays ?? 30} /> : (() => {
              // What leases sold for; only without any sales what is listed.
              const m = clearing
                ? { p10: clearing.p25Ppm, p25: clearing.p25Ppm, median: clearing.medianPpm, p75: clearing.p75Ppm }
                : r0.market;
              const what = clearing ? "sold for" : "listed at";
              const cur = r0.current?.effectiveFeePpm ?? null;
              const recv = r0.recommended.effectiveFeePpm;
              const floor = r0.economics.profitFloorEffectivePpm;
              const lo = Math.min(m.p10, floor, cur ?? recv) * 0.95;
              const hi = Math.max(m.p75, recv, cur ?? 0) * 1.05;
              const span = Math.max(1, hi - lo);
              const pos = (v: number) => Math.min(100, Math.max(0, ((v - lo) / span) * 100));
              return (
                <div className="magma-slider">
                  <div className="magma-slider-track" title={`half of the leases ${what} ${m.p25}–${m.p75} ppm, the middle one ${m.median}`}>
                    <div className="magma-slider-band" style={{ left: `${pos(m.p25)}%`, width: `${Math.max(1, pos(m.p75) - pos(m.p25))}%` }} />
                    <i className="magma-tick floor" style={{ left: `${pos(floor)}%` }} title={`profit floor ${floor} ppm`} />
                    <i className="magma-tick median" style={{ left: `${pos(m.median)}%` }} title={`${what} ${m.median} ppm`} />
                    {cur != null ? <i className="magma-pin cur" style={{ left: `${pos(cur)}%` }} title={`your current ${cur} ppm`} /> : null}
                    <i className="magma-pin rec" style={{ left: `${pos(recv)}%` }} title={`recommended ${recv} ppm`} />
                  </div>
                  <div className="magma-slider-legend">
                    <span className="magma-leg"><i className="magma-dot band" />market</span>
                    <span className="magma-leg"><i className="magma-dot median" />{what} {m.median}</span>
                    {cur != null ? <span className="magma-leg"><i className="magma-dot cur" />you {cur}</span> : null}
                    <span className="magma-leg"><i className="magma-dot rec" />rec {recv}</span>
                  </div>
                </div>
              );
            })()}
            <div className="price-points">
              {(
                [
                  ["Lowest", r0.pricing.profitFloor, "60% of the market's price, or your profit floor where that is higher: the autopilot never asks less"],
                  ["Low", r0.pricing.fast, "the low quarter of what leases sold for, at least 5% under the market"],
                  ["Near market", r0.pricing.balanced, "just under the market's price (2%)"],
                  ["Premium", r0.pricing.premium, "what the dearest quarter of leases sold for"],
                ] as [string, PricePoint, string][]
              ).map(([label, p, title]) => (
                <button
                  key={label}
                  type="button"
                  className="price-point"
                  disabled={managedPrice || noNewOffer}
                  title={noNewOffer ? NO_NEW_OFFER : `${title} — for a ${leaseDays}-day lease`}
                  onClick={() => applyPrice(p, r0.recommended.minBlockLength)}
                >
                  <span>{label}</span>
                  <b>{p.effectiveFeePpm.toLocaleString("en-US")} ppm</b>
                </button>
              ))}
              <button
                type="button"
                className="price-point rec"
                disabled={managedPrice || noNewOffer}
                title={
                  mine
                    ? `The recommended price, the ${leaseDays}-day lease it is for and the engine's window (within what can be funded) — into your offer's edit form`
                    : noNewOffer
                      ? NO_NEW_OFFER
                      : undefined
                }
                onClick={() => applyPrice(r0.recommended, r0.recommended.minBlockLength, true)}
              >
                <span>{managedPrice ? "Recommended" : "Use recommended"}</span>
                <b>{r0.recommended.effectiveFeePpm.toLocaleString("en-US")} ppm</b>
              </button>
            </div>
            <ul className="sell-notes">
              {searchLine ? <li>{searchLine}</li> : null}
              {holdNote ? <li>{holdNote}</li> : null}
              <li>
                {clearing
                  ? marketPriceLine(clearing, leaseDays)
                  : r0.state === "market_unknown"
                    ? "too few sales and too few comparable offers to know the market: the price is held"
                    : `too few sales to price from: priced against comparable listed offers (median ${r0.market.median} ppm)`}
              </li>
              {managedPrice && !failedOfferWrite(sync) ? (
                <li>
                  The autopilot sets this price. To set it by hand,{" "}
                  <button className="linklike" onClick={() => goTo("autopilot", "magma")}>
                    untick Auto-price
                  </button>{" "}
                  or edit the offer.
                </li>
              ) : null}
            </ul>
            {r0.warnings.length ? (
              <div className="magma-warns">
                {r0.warnings.map((w, i) => (
                  <div key={`w${i}`} className="sug-warn">⚠ {w}</div>
                ))}
              </div>
            ) : null}
            <details className="price-more">
              <summary>Why this price</summary>
              {summary ? (
                <div className="sug-need">
                  <span
                    className={`sug-need-tag ${
                      summary.good
                        ? "need-balanced"
                        : rec.sell.state === "insufficient_capital" || rec.sell.state === "market_too_cheap" || rec.sell.state === "market_unknown"
                          ? "need-need_inbound"
                          : ""
                    }`}
                    title="Whether a sale at today's prices would beat routing this capital — per sale, not whether a sale will come"
                  >
                    {summary.label}
                  </span>
                  <span className="muted">{summary.line}</span>
                </div>
              ) : null}
              <div className="magma-warns">
                <div className="muted">
                  <span className="info-line">
                    • {r0.market.sizeBand} band · lease {leaseDays} days · profit floor {r0.economics.profitFloorEffectivePpm} ppm
                    {r0.recommended.feeRateCapPpm !== null ? ` · fee promise ≤ ${r0.recommended.feeRateCapPpm} ppm + ${r0.recommended.baseFeeCapSats} sat` : ""}
                    {r0.market.myRank ? ` · your rank #${r0.market.myRank} of ${r0.market.segmentCount}` : ""}
                  </span>
                  <span className="info-line">
                    • {rec.sell.medianOrderSat ? `median real order ${satsCompact(rec.sell.medianOrderSat)} · ` : ""}standard lease {rec.sell.standardLeaseBlocks} blocks
                    {rec.sell.popularLeaseBlocks !== rec.sell.standardLeaseBlocks ? ` (most leases sold lately: ${rec.sell.popularLeaseBlocks} blocks)` : ""} · ~
                    {rec.sell.onchainOpenCostSat} sat to open on-chain
                    {rec.sell.projectedMonthlySat > 0 ? ` · ≈ ${sats(rec.sell.projectedMonthlySat)} sat/mo from your own sales of the last 30 days` : ""}
                    {recAt ? ` · as of ${new Date(recAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
                  </span>
                  {[...rec.sell.reasons.slice(1), ...r0.reasons].map((w, i) => (
                    <span key={`r${i}`} className="info-line">• {w}</span>
                  ))}
                </div>
                {rec.sell.warnings.map((w, i) => (
                  <div key={`sw${i}`} className="sug-warn">⚠ {w}</div>
                ))}
              </div>
            </details>
          </section>
        ) : rec && summary ? (
          <section className="panel sell-price">
            <div className="sug-need">
              <span className="sug-need-tag">{summary.label}</span>
              <span className="muted">{summary.line}</span>
            </div>
          </section>
        ) : null}
        {offersRead ? <LastOrders onAll={() => goTo("market", "orders")} /> : null}
        </div>
      </div>

      {formOpen ? (
        <section className="panel offer-form" ref={formRef}>
          <h2>{editingId ? "Edit your offer" : offers.length ? "Another offer (it lists a second one)" : "New offer"}</h2>
          <div className="policy-controls">
            {FIELDS.map((f) => (
              <label key={f.key} className="policy-field">
                <span>{f.label}</span>
                <input type="number" min={0} value={form[f.key]} onChange={(e) => setNum(f.key, Number(e.target.value))} />
                {/* On the page, not only in a tooltip (touch screens have none). */}
                <span className="field-hint">{f.hint}</span>
              </label>
            ))}
          </div>
          <div className="apply-row">
            <button className="primary-btn" disabled={busy || writeOff} title={writeOffTitle} onClick={() => void submit()}>
              {busy ? (editingId ? "Saving…" : "Creating…") : editingId ? "Save changes" : offers.length ? "Create another offer" : "Create offer"}
            </button>
            {editingId || draft || showForm ? (
              <button
                className="reset"
                disabled={busy}
                onClick={() => {
                  cancelEdit();
                  setShowForm(false);
                }}
              >
                Cancel
              </button>
            ) : null}
          </div>
          {feeCaps ? <OfferPromiseNote caps={feeCaps} leaseBlocks={form.minBlockLength} standardLeaseBlocks={STANDARD_LEASE_BLOCKS} /> : null}
          {sizeWarning ? <p className="sug-warn">⚠ {sizeWarning}</p> : null}
        </section>
      ) : null}
      {error ? <p className="banner error">{error}</p> : null}
      {recView.error ? <p className="banner error">{reportErrorText(recView)}</p> : null}
    </div>
  );
}
