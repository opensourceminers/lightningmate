import { Fragment, useEffect, useState } from "react";
import { NodeLink } from "./NodeLink";
import { api } from "../api";
import { caretButtonProps } from "../a11y";
import { sharedMagmaReport } from "../magmaReport";
import type { CloseCandidate, CloseCandidatesResponse, Eligibility, MagmaV2Report } from "../types";
import { freedCapitalMagmaHint } from "../magmaView";
import { satsCompact } from "../format";
import { leaseTag, offlineLabel } from "../closeView";
import { CloseChannelDialog, type CloseTarget } from "./CloseChannelDialog";
import { EmptyState } from "./Skeleton";
import { InfoTip } from "./InfoTip";

const scoreClass = (s: number) => (s >= 55 ? "u-high" : s >= 35 ? "u-medium" : "u-low");

export function CloseCandidatesPanel() {
  const [data, setData] = useState<CloseCandidatesResponse | null>(null);
  const [closeTarget, setCloseTarget] = useState<CloseTarget | null>(null);
  const [canWrite, setCanWrite] = useState(false);
  const [deployRoom, setDeployRoom] = useState<number | null>(null);
  const [magma, setMagma] = useState<MagmaV2Report | null>(null);
  const [elig, setElig] = useState<Eligibility | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const load = () => api.closeCandidates().then(setData).catch(() => {});

  useEffect(() => {
    void load();
    api
      .autopilotGet()
      .then((s) => {
        setCanWrite(s.canWrite);
        setDeployRoom(s.sellDeployRoomSat);
      })
      .catch(() => setCanWrite(false));
    sharedMagmaReport().then(setMagma).catch(() => {});
    api.magmaEligibility().then(setElig).catch(() => setElig(null));
  }, []);

  // Everything the dialog says before a close: the lease it would break, how
  // long the peer has been away, what a force-close locks and costs.
  const openClose = (c: CloseCandidate) =>
    setCloseTarget({
      peerAlias: c.alias,
      peerPubkey: c.peerPubkey,
      capacity: c.capacitySats,
      localBalance: c.localSats,
      initiator: c.weOpened ? "local" : "remote",
      active: c.active,
      transactionId: c.transactionId,
      transactionVout: c.transactionVout,
      lease: c.lease,
      offline: c.offline,
      csvDelayBlocks: c.csvDelayBlocks,
      commitFeeSats: c.commitFeeSats,
    });

  const rows = data?.candidates ?? [];
  const resaleSats = rows.reduce((s, c) => s + (c.resale?.netSats ?? 0), 0);
  // Only where this node can realistically sell on Magma (D8) — and never
  // for more than the deploy cap still lets it sell: less what is deployed
  // and what accepted orders hold, as the offer upkeep counts it (final
  // review 2026-10-25: the accepted orders were left out).
  const magmaHint = freedCapitalMagmaHint(magma, elig, data?.totalCapitalFreedSats ?? 0, deployRoom);

  return (
    <section className="panel feerec">
      <div className="panel-head">
        <h2>
          Channels to close
        </h2>
        {data ? (
          <span className="muted">
            {data.protectedCount} protected · ~{satsCompact(data.totalCapitalFreedSats)} freeable
          </span>
        ) : null}
      </div>

      <p className="muted lede">
        Channels that earn too little to keep. Closing one is yours to do: LightningMate never closes a channel by itself
        (only a sold channel after its lease, when Auto-close is on).
        {canWrite ? null : <> Closing is <strong>disabled</strong> (read-only).</>}
        {resaleSats > 0 ? <> Sold on Magma, the coins they free would bring about <strong>{resaleSats.toLocaleString("en-US")} sat</strong> per 30-day lease, after all costs — each time buyers take them.</> : null}
        <InfoTip label="How channels are judged">
          Judged on real flow, P&amp;L, weak-peer signals and how much unique reach they actually add. Honest about what a close{" "}
          <strong>frees</strong>: you only ever reclaim your local balance, and a channel the peer opened to you gives up free inbound.
          {magmaHint ? <span className="info-line">💡 {magmaHint}</span> : null}
        </InfoTip>
      </p>

      {rows.length === 0 ? (
        <EmptyState icon="✅">Nothing to close — every channel is earning, reachable or strategic.</EmptyState>
      ) : (
        <div className="table-scroll">
<table className="fee-table feerec-table t-close">
          <thead>
            <tr>
              <th></th>
              <th className="num">Close</th>
              <th>Peer</th>
              <th className="num">Frees</th>
              <th className="num">Inbound lost</th>
              <th className="num">P&amp;L 60d</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => {
              const isOpen = open.has(c.channelId);
              return (
                <Fragment key={c.channelId}>
                  <tr className={`feerec-row ${c.active ? "" : "inactive"}`} onClick={() => toggle(c.channelId)}>
                    <td className="feerec-caret">
                      <button {...caretButtonProps(isOpen, () => toggle(c.channelId), `Details: ${c.alias}`)}>{isOpen ? "▾" : "▸"}</button>
                    </td>
                    <td className="num strong">
                      <span className={`sug-score ${scoreClass(c.closeScore)}`}>{c.closeScore}</span>
                    </td>
                    <td>
                      <div className="sug-peer">
                        <NodeLink pubkey={c.peerPubkey} alias={c.alias} />{" "}
                        {c.active ? "" : <span className="muted">· {offlineLabel(c.offline) ?? "offline"}</span>}
                      </div>
                      <div className="sug-badges">
                        <span className="sug-badge">{c.weOpened ? "you funded" : "peer-opened"}</span>
                        {c.opportunityCandidates.length ? <span className="sug-badge swap">⇄ swap</span> : null}
                        {c.resale ? <span className="sug-badge">~{satsCompact(c.resale.netSats)} per lease if sold</span> : null}
                        {c.warnings.length ? <span className="sug-badge warn">⚠ {c.warnings.length}</span> : null}
                      </div>
                      <div className="muted reason" title={c.reasons[0]}>{c.reasons[0]?.split(" — ")[0]}</div>
                      <div className="sm-only muted small">
                        inbound lost {c.inboundLiquidityLostSats > 0 ? satsCompact(c.inboundLiquidityLostSats) : "—"} · P&amp;L 60 d {pnl60Text(c)}
                      </div>
                    </td>
                    <td className="num strong">{satsCompact(c.capitalFreedSats)}</td>
                    <td className="num">{c.inboundLiquidityLostSats > 0 ? satsCompact(c.inboundLiquidityLostSats) : "—"}</td>
                    <td
                      className={`num ${c.historyRead === false ? "" : c.pnl60dSats < 0 ? "cost" : c.pnl60dSats > 0 ? "green" : ""}`}
                      title={
                        c.historyRead === false
                          ? "the 60-day forwarding history couldn't be read"
                          : c.assisted60dSats
                            ? `incl. ${c.assisted60dSats} sat in fees of the forwards it brought in`
                            : undefined
                      }
                    >
                      {pnl60Text(c)}
                    </td>
                    <td>
                      <button
                        className="row-btn ghost danger"
                        disabled={!canWrite}
                        onClick={(e) => {
                          e.stopPropagation();
                          openClose(c);
                        }}
                        title={canWrite ? "Close this channel" : "Enable writes to close"}
                      >
                        close
                      </button>
                    </td>
                  </tr>

                  {isOpen ? (
                    <tr className="feerec-detail-row">
                      <td></td>
                      <td colSpan={6}>
                        <div className="feerec-detail">
                          <div className="feerec-reasons">
                            {c.reasons.map((r, i) => (
                              <div key={i}>• {r}</div>
                            ))}
                            {c.warnings.map((w, i) => (
                              <div key={`w${i}`} className="sug-warn">⚠ {w}</div>
                            ))}
                          </div>
                          <div className="feerec-metrics">
                            <span>
                              capacity <b>{satsCompact(c.capacitySats)}</b> · local <b>{satsCompact(c.localSats)}</b> · frees{" "}
                              <b>{satsCompact(c.capitalFreedSats)}</b> · close cost <b>~{c.closeCostSat} sat</b>
                            </span>
                            <CandidateFlow c={c} />
                            <span>
                              unique reach lost {c.uniqueReachLost} ({Math.round(c.reachContribution * 100)}%) ·{" "}
                              {c.ageDays != null ? `${c.ageDays}d old` : "age unknown"} · {c.feeV2State}
                            </span>
                          </div>
                          {c.opportunityCandidates.length ? (
                            <div className="close-redeploy">
                              <span className="muted">
                                ⇄ Swap — close this, open <strong>{c.opportunityCandidates[0].alias}</strong> with the
                                freed {satsCompact(c.capitalFreedSats)}:
                              </span>
                              {c.opportunityCandidates.map((o) => (
                                <span key={o.alias} className="sug-badge">
                                  {o.alias} ({o.score}) · ~{satsCompact(o.sizeSats)}
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
</div>
      )}

      {data?.pending.length ? (
        <>
          <h3 className="sub">Opening or closing</h3>
          <p className="muted small">
            Waiting for their transaction to confirm — never close candidates, and there is nothing to close here.
          </p>
          <ul className="close-aside">
            {data.pending.map((p) => (
              <li key={p.channelId}>
                <strong><NodeLink channelId={p.channelId} alias={p.alias} /></strong> · {satsCompact(p.capacitySats)} · {p.status === "pending_open" ? "opening" : p.timelockBlocks ? `closing — funds back in ~${p.timelockBlocks} blocks` : "closing"}
                {leaseTag(p.lease) ? <span className="tag tag-lease">{leaseTag(p.lease)}</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {data?.protected.some((p) => p.lease) ? (
        <details className="ap-customize">
          <summary>Leased — not suggested until the lease ends ({data.protected.filter((p) => p.lease).length})</summary>
          <ul className="close-aside">
            {data.protected
              .filter((p) => p.lease)
              .map((p) => (
                <li key={p.channelId}>
                  <strong><NodeLink channelId={p.channelId} alias={p.alias} /></strong> — {p.reason}
                </li>
              ))}
          </ul>
        </details>
      ) : null}

      {closeTarget ? (
        <CloseChannelDialog
          channel={closeTarget}
          onCancel={() => setCloseTarget(null)}
          onClosed={() => {
            setCloseTarget(null);
            void load();
          }}
        />
      ) : null}
    </section>
  );
}

/** A candidate's forwards and P&L — or, with the 60-day history unread, that
 *  they are not known (it read "0 forwards / 60d · 0 routed"; the review of
 *  P4, P7). */
export function CandidateFlow({ c }: { c: Pick<CloseCandidate, "historyRead" | "forwards60d" | "flow60dSats" | "pnl30dSats"> }) {
  if (c.historyRead === false) return <span>60-day forwarding history not read — forwards and P&amp;L unknown</span>;
  return (
    <span>
      {c.forwards60d} forwards / 60d · {satsCompact(c.flow60dSats)} routed · P&amp;L 30d{" "}
      {c.pnl30dSats >= 0 ? "+" : ""}
      {c.pnl30dSats}
    </span>
  );
}

/** A candidate's 60-day P&L as the table shows it — "unknown" with the
 *  history unread: what it earned is not known, so "−3000" (the refill cost
 *  alone) is no P&L (the review of P4, second round, R2-1). */
export function pnl60Text(c: Pick<CloseCandidate, "historyRead" | "pnl60dSats">): string {
  if (c.historyRead === false) return "unknown";
  return c.pnl60dSats === 0 ? "—" : `${c.pnl60dSats > 0 ? "+" : ""}${c.pnl60dSats}`;
}
