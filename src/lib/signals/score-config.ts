import type { Role } from "../sec/roles.ts";

/** A same-day sale of at least this share of the shares bought makes a signal a round trip (market-making or a hedge, not conviction). */
export const ROUND_TRIP_MIN_RATIO = "0.9";

/** All score weights (PLAN section 8). Thresholds for value are in dollars, for increase in percent. */
export const SCORE = {
  role: {
    CEO: 3, CFO: 3, COO: 2, PRESIDENT: 2, OTHER_OFFICER: 2, DIRECTOR: 1, HOLDER_10PCT: 0, OTHER: 0,
  } satisfies Record<Role, number>,
  valueTiers: [
    { min: "1000000", points: 3 },
    { min: "500000", points: 2 },
    { min: "100000", points: 1 },
  ],
  pctTiers: [
    { min: "25", points: 2 },
    { min: "10", points: 1 },
  ],
  newPosition: 2,
  firstBuy: 2,
  cluster: 3,
  heldDirectly: 1,
  heldViaFunds: 0,
  late: -1,
  planSuspected: -2,
  roundTrip: -3,
  /** +1 once when a followed investor held the issuer (13F within 135 days before the transaction, or an open stake of 5% or more). */
  superinvestor: 1,
} as const;
