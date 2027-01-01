import Decimal from "decimal.js";

/** A stake below this percent of class has exited. */
const EXIT_BELOW = new Decimal(5);

/** True when a stake crosses from 5% or more to below 5%, or is below 5% with no previous % on file. */
export function isExit(stakePct: string, prevPct: string | null): boolean {
  return EXIT_BELOW.gt(stakePct) && (prevPct === null || EXIT_BELOW.lte(prevPct));
}
