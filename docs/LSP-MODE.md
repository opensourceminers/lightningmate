# LSP Mode — selling channels via LSPS1 (bLIP-51)

> Design and status. Goal: LightningMate nodes can SELL inbound channels
> directly to wallets and nodes speaking the open LSP standard — a second demand
> source beside Amboss Magma, with no marketplace dependency. Verified in the
> 2026-07 liquidity-market research: LSPS1/bLIP-51 is finalized ("For
> Implementation"), actively implemented by ZEUS, Breez, Megalithic and others.
> Status (2026-10): built and hardened (P1–P4 below, and the 2026-10 review's
> fixes); **experimental and off by default** — few buyers can reach a Tor-only
> node this way ("Reach" below).

## Protocol summary (to re-verify against the spec at build time)

- **Transport (LSPS0):** JSON-RPC 2.0 over BOLT8 **custom peer messages**
  (message type 37913). The buyer connects as a peer and talks JSON-RPC to us.
  LND supports this via `SubscribeCustomMessages` / `SendCustomMessage`
  (ln-service: `subscribeToPeerMessages` / `sendMessageToPeer`).
- **Methods (LSPS1):**
  - `lsps1.get_info` → our offer LIMITS only: min/max channel size, max lease
    blocks, min onchain confs. (Spec-checked at P1 build: there is NO fee
    schedule in `get_info` — the price is quoted per-order in the
    `create_order` response. All sat amounts are JSON strings; fields are
    top-level in `result`, no `options` wrapper.)
  - `lsps1.create_order` → buyer picks size/duration; we respond with an order
    id + payment options (BOLT11 invoice; optionally on-chain address).
  - `lsps1.get_order` → order status polling (created → paid → channel opening
    → opened / failed+refunded).
- **Flow:** order created → buyer pays the invoice → we open the channel to the
  buyer (they're already our peer) → order complete. Payment MUST be refundable
  until the channel is irrevocably opening → use a **HODL invoice**, settle only
  once the funding tx is broadcast, cancel on any failure. This is the critical
  fund-safety piece.

## What we reuse (the reason this fits us well)

| Piece | Source |
|---|---|
| Pricing (what a 30-day lease of the order's size sells for on Magma, at the pricing mode's own level — not at your offer's price, which its search moves — times the lease's length in 30 days; never below the profit floor: routing opportunity + open and close cost + 500 sat, net of the service fee; a channel whose floor is above the 50,000 ppm price cap is refused, not sold below cost) | `magmaRecommend` profit floor + Amboss's completed orders (`magmaHistory.marketPrice`) |
| Capital guards (the effective on-chain reserve, the coins promised to orders not opened yet, the shared deploy cap, the per-channel limit) | the capital ledger and the one on-chain mutex in `capital.ts`, shared with the Magma order lane (`magmaDesk.ts`) and the channel autopilot |
| Channel opening | `channelOps.connectForOpen` (dial, outside the on-chain mutex) + `channelOps.fundChannel` (the open, inside it) |
| Earnings/P&L recording | `earningsLog` (new `via: "lsps1"`) |
| Fast reaction | the Magma order lane (45 s poll, its own lane) → here: event-driven |

## Architecture

- `server/src/services/lsps1.ts` — peer-message router (JSON-RPC parse/dispatch,
  per-peer rate limiting), order state machine, `JsonStore("lsps1-orders.json")`.
- Settings card **"LSP mode (experimental)"** — OFF by default. Caps shared with the
  Magma sell caps: one capital budget across both demand sources and the
  channel autopilot (`capital.ts` — one on-chain mutex for every open, and
  the coins promised to unopened orders reserved from both order files). A
  manual open or on-chain send may not spend those promised coins unless the
  operator confirms it.
- Orders appear in Market → Orders alongside Magma orders; digest item on fills.

## Phases

1. **P1 — skeleton (read-only):** LSPS0 transport + `lsps1.get_info` from live
   pricing. No orders yet. Verifiable with a ZEUS wallet pointing at the node.
   ✅ **Built 2026-07-03** (`server/src/services/lsps1.ts`, Settings card "LSP
   mode (experimental)", `GET /api/lsp/status`). Offer limits come from chain balance
   minus the shared Magma sell reserve, capped by `sellMaxChannelSats`;
   `create_order`/`get_order` answer `-32601` until P2.
2. **P2 — orders:** `create_order` + HODL invoice + open on payment +
   `get_order` states. Caps + earnings + UI.
   ✅ **Built 2026-07-03.** Pricing = what the Magma market pays for a 30-day
   lease of the order's size, scaled to the requested lease duration (until
   0.10.1: the sell recommendation's rate a year), floored by the profit floor (routing benchmark + live on-chain costs + min
   net profit, net of the service fee); local-floor fallback when Amboss is
   unreachable. Fund safety: an "opening" mark is saved before the open and
   the funding outpoint before settling; settle only after broadcast; every
   failure path cancels the HODL invoice → auto-refund. A crash between the
   broadcast and the outpoint's save (LND broadcasts before it reports the
   channel) is covered by the "opening" mark: the restart looks for the
   channel in LND before any new open (see below) — the outpoint alone could
   not promise that. Service fee: same
   transparent `LM_SELL_FEE_BPS` (1%) as Magma sales, paid on completion,
   disclosed with the same fee-note in the Settings card. Earnings →
   `earningsLog` `via:"lsps1"` (flows into P&L); fills appear in the run
   history/digest (`lsps1:<order>`); orders in Market → Orders ("Direct
   sales"). Shared capital: every PAID LSPS1 order without a channel is a
   reservation in the shared capital ledger (`capital.ts`) — with its funding
   fee and its step of LND's anchor reserve. Unpaid quotes count only against
   LSPS1's own next quotes and deploy headroom (any connected peer can ask for
   one, so they never take capital from a Magma buyer). `create_order` checks
   the capital fresh, inside the shared on-chain mutex — after a first look
   at LND's balance as last read (at most 30 s old), which turns away what
   that can't fund without a turn of the mutex — and each open runs
   under that mutex too (the held payment is settled once the mutex is
   released, so settle retries never hold up a Magma accept); an "opening"
   mark is saved before the open, so a restart — or an open whose outcome LND
   left unclear — finds the channel in LND instead of opening twice, and never
   adopts a channel that a Magma sale to the same buyer has claimed (the search
   runs under the on-chain mutex, so a channel another sale has just broadcast
   but not yet recorded is never taken; and LND not answering is never read as
   "no channel"). Each open names its order in the channel's description
   (`lsps1:<order id>`, kept by LND ≥ 0.17), so the search takes this order's
   own channel and never one another order's open tagged. Basic P3 items
   already in: per-peer rate limit, pending-order caps (2/peer, 10 total —
   a buyer at its cap that asks for something else replaces its oldest
   unpaid quote, at most once a minute and six orders an hour, replaced ones
   included; the same request again within ten minutes is answered with the
   quote already made — no new invoice, no LND read, no turn of the on-chain
   mutex; a request refused for the pace reads nothing from LND),
   invoice expiry (1 h), restart recovery of in-flight orders (resume held →
   open/settle, re-watch unpaid, expire dead), retried with backoff (30 s →
   5 min) until LND answers, and after every reconnect of the peer-message
   stream. The same recovery, while the app runs, retries a refund LND
   refused until it confirms, and a settle LND refused after the channel was
   opened until LND claims the payment (five tries at once, then the
   backoff; the channel on record blocks any second open). Held orders are
   resumed side by side: a buyer still offline holds up no other order. If
   LND releases a payment before it could be claimed, the channel was given
   away: that is logged CRITICAL and raised as an alert until acknowledged,
   not filed as a refund. Orders that cross are counted inside the on-chain
   mutex, so the per-buyer and total caps hold, and an order that ended while
   its open waited for the mutex is never opened.
3. **P3 — hardening:** invoice expiry, refund paths, per-peer rate limits,
   abuse caps (max pending orders), restart recovery of in-flight orders.
4. **P4 — reach:** list the node in LSP directories; feature-bit/announcement
   per spec; docs for wallet users.
   ✅ **Built 2026-07-03** (see "Reach" below). Feature bit 729 is announced
   while the mode is on and withdrawn on disable; the Settings card shows the
   announcement state, a copyable node URI and a ready-to-share buyer guide.

## Open decisions

- ~~Service fee~~ **Decided (P2):** same transparent 1% (`LM_SELL_FEE_BPS`),
  disclosed like the Magma fee (fee-note in the card, env-driven, never hidden).
- ~~Default pricing mode~~ **Decided (P2):** same engine level as Magma (the
  autopilot's configured mode), duration-scaled, profit-floored.
- Release gating: experimental, off by default — community store only at first? (decide at release time)

## Reach — how buyers find a LightningMate LSP (P4)

Every LightningMate node is its own independent LSP; there is no central
LightningMate directory. Discovery works through:

1. **Feature bit 729 (`option_supports_lsps`, bLIP-50).** Set in the node
   announcement via LND `peersrpc.UpdateNodeAnnouncement` whenever LSP mode is
   enabled; withdrawn when disabled. Graph explorers (Amboss, mempool.space)
   and LSPS-aware wallets can filter for it. Caveats: LND must include the
   `peersrpc` subserver (official release builds do); a node **without public
   channels has no node announcement** and can't set the bit — the card then
   says so and direct sharing still works. The spec's optional init-message
   feature bit can't be set through the LND API — node_announcement only.
2. **Directly shared URI** (the practical channel). The Settings card offers
   "copy buyer guide": node URI + wallet steps, ready to paste into a chat or
   forum post. Buyer steps in ZEUS: Settings → Lightning Service Provider →
   set the node as custom LSPS1 provider (pubkey@host), then Channels →
   "Purchase Inbound". The BTCPay Server LSP plugin (2.2+) also speaks LSPS1
   with a custom provider option.
3. **Curated LSP lists.** The bLIP/LSPS ecosystem list
   (github.com/BitcoinAndLightningLayerSpecs/lsp) accepts PRs; realistic for
   committed operators, not every node. Not automated by the app on purpose.

Reachability notes (checked against ZEUS v13.2.3, 2026-10): LightningMate
answers LSPS1 over BOLT8 peer messages only. ZEUS uses that transport only
with its embedded LND node; on a remote LND or LNC it orders over LSPS1 REST
(HTTPS), which LightningMate does not serve. A Tor-only node (the Umbrel
default, and this project's own choice) can then only be reached by ZEUS's
embedded node with ZEUS's embedded Tor switched on (off by default), the
buyer typing the node's key and .onion address in by hand. So the reachable
market is close to nil: LSP mode stays **experimental** and off by default,
and no further work goes into reach. The Settings card says so. Since 0.8.5
the mode is Tor-only: the optional clearnet announcement (which took a port
forwarded on the router and published the home IP in the gossip graph for
good) is gone, an address 0.8.4 announced is withdrawn once at start, and the
URI and buyer guide give the .onion address. Offer size is capped by deployable on-chain capital, so a
thin wallet advertises (and sells) little.

Wallet compatibility (package P5 of the 2026-10 review):
- ZEUS sends an informational `client_info` with every `create_order`.
  bLIP-50 wants `-32602` for an unknown parameter; LightningMate accepts and
  ignores unknown parameters instead (their names logged and counted in the
  Settings card) and validates every known one strictly — otherwise no ZEUS
  order could ever complete. Every error carries a human `data.message`: it
  is the only part of an error ZEUS displays.
- Leases up to 13,140 blocks (ZEUS's "3 months" preset; 6 and 12 months are
  refused with a message naming the range).
- A buyer offline after paying is waited for (bLIP-51: the LSP MUST wait for
  the peer connection) for **six hours at most** after the payment arrived —
  or less, should the held payment's HTLC near its expiry first (the invoice
  asks for a 144-block CLTV) — and the open follows the buyer's next message
  at once. Then the payment is refunded. While it waits the order's size is
  reserved in the capital Magma selling and the channel autopilot share; the
  six hours keep a buyer that pays and stays away from holding it for a day.
- The channel opens with a routing fee of its own: at least what other nodes
  charge into the buyer, and at least Protect ppm, never above what the order
  promised ("What a sold channel charges" in AUTOPILOT-STRATEGY.md). Before, it
  opened at LND's default (1 sat + 1 ppm) until the fee autopilot's next run —
  for good with fee automation off.
- The funding fee rate is read when the channel is opened, not when it was
  paid. Should opening and closing the channel then cost more than the order
  brings, the open waits for lower fees (inside the same six hours) and the
  order says so; after them the buyer is refunded.
- An open LND does not finish within two minutes (the buyer's node not
  answering open_channel) gives the on-chain mutex back, and the buyer is
  disconnected (LND drops a peer's pending reservations when it goes). LND's
  own answer is still waited for: a channel it funds after all is the
  order's, its payment claimed — or, should the order have ended meanwhile,
  on the order's record with an alert that the buyer has it unpaid. Until
  that answer (30 minutes at most) nothing else is opened for the order, and
  the open counts against the deploy cap; it is never refunded while LND may
  still fund it.
- Switching LSP mode off withdraws the quotes handed out and not paid: their
  invoices are cancelled — an order being made at that moment too, and, at a
  start with the mode off, quotes left from before. A payment already held
  is still served.
- A buyer's unpaid quotes count only against its own further quotes — never
  against another buyer's. Should two buyers be quoted the same coins and
  both pay, the second open finds them gone and is refunded. At the cap of
  ten open orders, an unpaid quote that has stood ten minutes gives way to
  a new buyer's order (its invoice cancelled, its order says why). That
  keeps fewer than ten free pubkeys from holding the cap; ten that renew
  each quote the moment it turns ten minutes old still can.
- A `token` is refused with error 102: this LSP issues none (an empty one is
  none).
- With write mode off (LM_ENABLE_WRITE) the app can neither open nor refund
  an order paid before: the start says so, in the log and on the LSP card;
  LND returns each payment itself near its HTLC's expiry.
- Pricing never runs in the request path while a price is cached (ZEUS gives
  `create_order` 7 s); the first order after a start waits at most 4 s for
  the market, then quotes from the sales on disk — the local profit floor
  where there are none.
- A write macaroon without `peers:read` (see SECURITY.md) can open no
  channel: LND won't list its peers to it, and every open checks its peer's
  connection that way. LSP mode then takes no order (`create_order` answers
  "this LSP can't open channels right now", no invoice made), a paid order
  that runs into it is refunded at once naming the cause, and the Settings
  card says "New orders are turned away: …" — while it listens, too (the
  macaroon still reads peer messages). Checked at start and at each order.
- Still open: an end-to-end buy with a real ZEUS embedded node over Tor has
  not been run (no live calls in development). The manual procedure is in
  [E2E-TESTING.md](E2E-TESTING.md), part B — run it before relying on LSP mode.

## Risks

- **Refund correctness** (HODL settle/cancel) is fund-adjacent — needs the most
  careful review + restart-recovery tests.
- Order spam / DoS → rate limit per pubkey (30 answered messages a minute — the
  window slides, so a wallet polling faster is answered 30 times a minute, never
  shut out), cap open
  orders (2 per buyer, 10 in all), and pace new ones: each is a hold invoice
  in LND and a turn of the on-chain mutex every Magma accept and open waits
  on, so a buyer gets at most one replaced quote a minute and six orders an
  hour, and the same request again is answered with its quote. A request
  the wallet can't fund is turned away before the mutex too: get_info's
  maximum is clamped up to the 1M minimum (min ≤ max), so with less than
  that to spend every 1M request would otherwise take a turn and an LND read
  — and, making no order, never count against the pace.
- Spec drift → re-read bLIP-51 at build start; don't code from memory.
