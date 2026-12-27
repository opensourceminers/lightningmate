import type { MarketSale } from "./types";

/** An offer's price: a rate, and a base fee per order. */
export interface AskedPrice {
  feeRatePpm: number;
  baseFeeSats: number;
}

/** What a sale brought its seller as a share of what this offer asks for a
 *  channel of the same size: 1.1 = 10 % more. */
export function saleShare(sale: MarketSale, you: AskedPrice): number {
  const asked = you.feeRatePpm + (sale.sizeSat > 0 ? (you.baseFeeSats / sale.sizeSat) * 1_000_000 : 0);
  return asked > 0 ? sale.ppm / asked : Number.POSITIVE_INFINITY;
}

/** How many of these sales were dearer than this offer, and how many cheaper. */
export function againstYou(sales: MarketSale[], you: AskedPrice): { dearer: number; cheaper: number } {
  const dearer = sales.filter((s) => saleShare(s, you) >= 1).length;
  return { dearer, cheaper: sales.length - dearer };
}
