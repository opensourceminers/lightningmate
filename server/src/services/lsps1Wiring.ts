import type { AuthenticatedLnd } from "lightning";
import type { AmbossStore } from "./ambossStore.js";
import type { Autopilot } from "./autopilot.js";
import type { CapitalLedger } from "./capital.js";
import type { EarningsLog } from "./earningsLog.js";
import { Lsps1Service } from "./lsps1.js";
import type { ServiceFeeLedger } from "./serviceFee.js";
import type { SettingsStore } from "./settings.js";

/**
 * LSP mode beside the autopilot: the same limits, prices and promises, one
 * on-chain budget, its sales in the run history — and its channels opened at
 * the fee every sold channel charges. The one place this is put together, for
 * the app (index.ts) and for the tests that drive the whole of it.
 */
export function lsps1Beside(
  autopilot: Pick<Autopilot, "sellCaps" | "magmaOverrides" | "recordExternalSell" | "soldRoutingFee">,
  d: {
    dataDir: string;
    readLnd: AuthenticatedLnd;
    writeLnd: AuthenticatedLnd | undefined;
    settings: SettingsStore;
    amboss: AmbossStore;
    earnings: EarningsLog;
    serviceFees: ServiceFeeLedger;
    capital: CapitalLedger;
  },
): Lsps1Service {
  return new Lsps1Service(
    d.dataDir,
    d.readLnd,
    d.writeLnd,
    d.settings,
    () => autopilot.sellCaps(),
    () => autopilot.magmaOverrides(),
    () => d.amboss.getKey(),
    d.earnings,
    d.serviceFees,
    (orderId, sizeSats, transactionId) => autopilot.recordExternalSell(orderId, sizeSats, transactionId),
    d.capital,
    (buyerPubkey) => autopilot.soldRoutingFee(buyerPubkey),
  );
}
