import { api } from "../api";
import { sats, satsCompact, timeAgo } from "../format";
import { usePolledData } from "../usePolledData";
import { orderStatusLabel } from "../magmaView";
import { NodeLink } from "./NodeLink";

const ROWS = 5;

/** The newest orders on your offers, beside the price; all of them, with
 *  what can be done about each, are under Orders. */
export function LastOrders({ onAll }: { onAll: () => void }) {
  const { data, error } = usePolledData(api.ambossMyOrders, 60_000);
  const orders = data?.orders ?? [];
  return (
    <section className="panel sell-last">
      <div className="sell-head">
        <h2>Last orders</h2>
        <button className="linklike" onClick={onAll}>
          {orders.length > ROWS ? `All ${orders.length} orders` : "Open Orders"}
        </button>
      </div>
      {!data ? (
        <p className="muted">{error ? `Couldn't read your orders from Amboss: ${error}` : "Reading your orders…"}</p>
      ) : orders.length === 0 ? (
        <p className="muted">No orders yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="fee-table">
            <thead>
              <tr>
                <th>Buyer</th>
                <th className="num">Size</th>
                <th className="num">Paid</th>
                <th>Status</th>
                <th className="num hide-sm">When</th>
              </tr>
            </thead>
            <tbody>
              {orders.slice(0, ROWS).map((o) => {
                const key = o.destination.split("@")[0].toLowerCase();
                return (
                  <tr key={o.id}>
                    <td>
                      <NodeLink pubkey={/^[0-9a-f]{66}$/.test(key) ? key : null} alias={o.buyerAlias} />
                    </td>
                    <td className="num">{satsCompact(o.sizeSats)}</td>
                    <td className="num">{o.feeSats > 0 ? `${sats(o.feeSats)} sat` : "—"}</td>
                    <td>{orderStatusLabel(o.status, o.side, o.opensItself)}</td>
                    <td className="num muted hide-sm">{timeAgo(o.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
