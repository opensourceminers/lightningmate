/** The top of a chart's scale: the next 1, 2, 4, 5 or 10 × a power of ten at or
 *  above the largest value, so that its half is a round number too. */
export function niceTop(most: number): number {
  if (!(most > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(most));
  return Math.max(2, ([1, 2, 4, 5, 10].find((m) => m * p >= most) ?? 10) * p);
}

/** Income added up over the spans, from 0 at the window's start: routing
 *  alone, and with the leases sold on top (one value more than spans). */
export function runningTotals(spans: readonly { routingSats: number; leaseSats: number }[]): { routing: number[]; all: number[] } {
  const routing = [0];
  const all = [0];
  for (const s of spans) {
    routing.push(routing[routing.length - 1] + s.routingSats);
    all.push(all[all.length - 1] + s.routingSats + s.leaseSats);
  }
  return { routing, all };
}
