import type { Role } from "./roles.ts";

/** Table value of a `nonDerivativeHolding` row: holdings reported without a transaction. */
export const HOLDING_TABLE = "I-holding";

/** One transaction line (or holding row). Shares, prices and holdings are decimal strings, never numbers. */
export interface Line {
  table: 1 | 2 | typeof HOLDING_TABLE;
  seq: number;
  securityTitle: string;
  code: string;
  txnDate: string;
  shares: string | null;
  price: string | null;
  acquiredDisposed: string | null;
  ownedAfter: string | null;
  ownershipForm: string | null;
  nature: string;
  footnotes: string[];
  /**
   * Table II only: the line is a purchase of an equity class that converts into another class of the issuer's common stock
   * (no conversion or exercise price, no exercise or expiration date, a class title that is not an option, warrant, note,
   * unit, right or preferred, and a footnote saying it is convertible into shares). Such a line counts as a purchase.
   */
  convertibleBuy?: boolean;
}

export interface Owner {
  cik: string | null;
  name: string;
  isOfficer: boolean;
  isDirector: boolean;
  isTenPct: boolean;
  titleRaw: string | null;
  role: Role;
  jointGroupId: string | null;
}

export interface ParsedForm4 {
  formType: "4" | "4/A";
  periodOfReport: string | null;
  /** 4/A only: the filing date of the amended original, when the XML says it. */
  originalSubmissionDate: string | null;
  issuerCik: string;
  issuerName: string | null;
  tickerRaw: string | null;
  plan10b51: boolean;
  planSuspected: boolean;
  owners: Owner[];
  lines: Line[];
  /** Problems that did not block the filing, e.g. a malformed Table II row. */
  warnings: string[];
}

export type ParseResult = { ok: true; form4: ParsedForm4 } | { ok: false; error: string };
