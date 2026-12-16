import { XMLParser, XMLValidator } from "fast-xml-parser";
import { HOLDING_TABLE, type Line, type Owner, type ParseResult } from "./form4-types.ts";
import { derivativeTx, form4Schema, type RawHolding, type RawTx } from "./form4-schema.ts";
import Decimal from "decimal.js";
import { isNonCommon } from "../signals/signal-builder.ts";
import { normalizeRole } from "./roles.ts";

const ARRAY_TAGS = new Set([
  "reportingOwner", "nonDerivativeTransaction", "nonDerivativeHolding", "derivativeTransaction",
  "footnote", "footnoteId",
]);

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

export const SEE_REMARKS = /^\s*see\s+remarks?\.?\s*$/i;
const isTrue = (s: string | undefined) => s === "1" || s?.toLowerCase() === "true";

type ValueNode = "" | { value?: string } | undefined;
const val = (n: ValueNode): string | null => (n && n.value ? n.value : null);

/** Collect every `<footnoteId id=..>` anywhere inside a node. */
function footnoteIds(node: unknown): string[] {
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([key, child]) =>
    key === "footnoteId"
      ? (child as { "@_id": string }[]).map((f) => f["@_id"])
      : footnoteIds(child),
  );
}

function toHoldingLine(h: RawHolding, seq: number, notes: Map<string, string>): Line {
  return {
    table: HOLDING_TABLE,
    seq,
    securityTitle: val(h.securityTitle) ?? "",
    code: "",
    txnDate: "",
    shares: null,
    price: null,
    acquiredDisposed: null,
    ownedAfter: val(h.postTransactionAmounts?.sharesOwnedFollowingTransaction),
    ownershipForm: val(h.ownershipNature?.directOrIndirectOwnership),
    nature: val(h.ownershipNature?.natureOfOwnership) ?? "",
    footnotes: footnoteIds(h).flatMap((id) => notes.get(id) ?? []),
  };
}

/** Table II lines. Whatever is wrong with them becomes a warning; they never block Table I. */
function derivativeLines(table: unknown, notes: Map<string, string>, warnings: string[]): Line[] {
  const items = typeof table === "object" && table !== null ? (table as { derivativeTransaction?: unknown }).derivativeTransaction : undefined;
  if (items === undefined) return [];
  if (!Array.isArray(items)) {
    warnings.push("table II: unreadable derivative table");
    return [];
  }
  return items.flatMap((item, i) => {
    const t = derivativeTx.safeParse(item);
    if (!t.success) {
      warnings.push(`table II: unreadable derivative transaction ${i + 1}`);
      return [];
    }
    if (!t.data.transactionCoding?.transactionCode) {
      warnings.push(`table II: derivative transaction ${i + 1} has no transaction code`);
    }
    return [toLine(t.data, 2, i, notes)];
  });
}

/** A class title: "Class A Common Stock", "Common Stock", "Class B Ordinary Shares". */
const EQUITY_CLASS = /^(class\s+[a-z0-9]+\b.*\b(stock|shares)|(common|ordinary)\s+(stock|shares))/i;
const CONVERTIBLE_NOTE = /\bconvertible\b[\s\S]{0,160}\binto\b[\s\S]{0,100}\b(shares?|stock)\b/i;

/**
 * The narrow Table II exception: a code P, acquired, priced line of an equity class that is only convertible into another
 * class (no conversion or exercise price, no exercise or expiration date). Options and warrants carry those, and their
 * titles are not an equity class, so they never qualify.
 */
function isConvertibleBuy(t: RawTx, line: Line): boolean {
  return (
    line.code === "P" &&
    line.acquiredDisposed === "A" &&
    line.shares !== null && new Decimal(line.shares).gt(0) &&
    line.price !== null && new Decimal(line.price).gt(0) &&
    val(t.conversionOrExercisePrice) === null &&
    val(t.exerciseDate) === null &&
    val(t.expirationDate) === null &&
    EQUITY_CLASS.test(line.securityTitle.trim()) &&
    !isNonCommon(line.securityTitle) &&
    line.footnotes.some((n) => CONVERTIBLE_NOTE.test(n))
  );
}

function toLine(t: RawTx, table: 1 | 2, seq: number, notes: Map<string, string>): Line {
  const line = toRawLine(t, table, seq, notes);
  if (table === 2) {
    try {
      if (isConvertibleBuy(t, line)) line.convertibleBuy = true;
    } catch {
      // A number that is not a number: the line is simply not a purchase.
    }
  }
  return line;
}

function toRawLine(t: RawTx, table: 1 | 2, seq: number, notes: Map<string, string>): Line {
  return {
    table,
    seq,
    securityTitle: val(t.securityTitle) ?? "",
    code: t.transactionCoding?.transactionCode ?? "",
    txnDate: (val(t.transactionDate) ?? "").slice(0, 10),
    shares: val(t.transactionAmounts?.transactionShares),
    price: val(t.transactionAmounts?.transactionPricePerShare),
    acquiredDisposed: val(t.transactionAmounts?.transactionAcquiredDisposedCode),
    ownedAfter: val(t.postTransactionAmounts?.sharesOwnedFollowingTransaction),
    ownershipForm: val(t.ownershipNature?.directOrIndirectOwnership),
    nature: val(t.ownershipNature?.natureOfOwnership) ?? "",
    footnotes: footnoteIds(t).flatMap((id) => notes.get(id) ?? []),
  };
}

/** Parse a Form 4 or 4/A XML document. Never throws: a surprise becomes `{ ok: false }`. */
export function parseForm4(source: string): ParseResult {
  const valid = XMLValidator.validate(source);
  if (valid !== true) return { ok: false, error: `malformed xml: ${valid.err.msg}` };

  const parsed = form4Schema.safeParse(xml.parse(source));
  if (!parsed.success) return { ok: false, error: parsed.error.message };
  const doc = parsed.data.ownershipDocument;

  const notes = new Map<string, string>();
  if (doc.footnotes) for (const f of doc.footnotes.footnote) notes.set(f["@_id"], f["#text"] ?? "");

  const warnings: string[] = [];
  const table1 = doc.nonDerivativeTable === "" ? undefined : doc.nonDerivativeTable;
  const lines = [
    ...(table1?.nonDerivativeTransaction ?? []).map((t, i) => toLine(t, 1, i, notes)),
    ...(table1?.nonDerivativeHolding ?? []).map((h, i) => toHoldingLine(h, i, notes)),
    ...derivativeLines(doc.derivativeTable, notes, warnings),
  ];

  const joint = doc.reportingOwner.length > 1;
  const owners: Owner[] = doc.reportingOwner.map((o) => {
    const rel = o.reportingOwnerRelationship;
    const flags = {
      isOfficer: isTrue(rel?.isOfficer),
      isDirector: isTrue(rel?.isDirector),
      isTenPct: isTrue(rel?.isTenPercentOwner),
    };
    const titleRaw = rel?.officerTitle || null;
    // "See Remarks": the real title is in <remarks>; the raw title stays as filed, only the role reads the remarks.
    const roleTitle = titleRaw && SEE_REMARKS.test(titleRaw) && doc.remarks ? doc.remarks : titleRaw;
    return {
      cik: o.reportingOwnerId.rptOwnerCik || null,
      name: o.reportingOwnerId.rptOwnerName,
      ...flags,
      titleRaw,
      role: normalizeRole(roleTitle, flags),
      jointGroupId: null,
    };
  });
  if (joint) {
    const id = `joint:${owners.map((o) => o.cik ?? o.name).sort().join("+")}`;
    for (const o of owners) o.jointGroupId = id;
  }

  const plan10b51 = isTrue(doc.aff10b5One);
  const mentions10b5 = [...notes.values()].some((n) => /10b5-1/i.test(n));

  return {
    ok: true,
    form4: {
      formType: doc.documentType,
      periodOfReport: doc.periodOfReport ?? null,
      originalSubmissionDate: doc.dateOfOriginalSubmission?.slice(0, 10) ?? null,
      issuerCik: doc.issuer.issuerCik,
      issuerName: doc.issuer.issuerName ?? null,
      tickerRaw: doc.issuer.issuerTradingSymbol ?? null,
      plan10b51,
      planSuspected: !plan10b51 && mentions10b5,
      owners,
      lines,
      warnings,
    },
  };
}
