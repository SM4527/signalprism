// Moved out of cusip.ts so the 13F diff can use it without an import cycle (cusip.ts refreshes the diff after a pin).
/** Trailing tokens dropped from an issuer name, repeatedly (INC, CORP, CO, LTD, PLC, HOLDINGS, COM, NEW + long forms). */
const SUFFIXES = new Set([
  "INC", "INCORPORATED", "CORP", "CORPORATION", "CO", "LTD", "LIMITED", "PLC", "HOLDINGS", "HLDGS", "COM", "NEW",
]);

/** Uppercase, `&` to AND, punctuation to spaces, then trailing suffix tokens and a trailing `CL A` / `CLASS A` dropped. */
export function normalizeIssuerName(name: string): string {
  const t = name.toUpperCase().replaceAll("&", " AND ").replace(/[^A-Z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  for (;;) {
    const last = t.at(-1);
    const prev = t.at(-2);
    if (last !== undefined && t.length > 1 && SUFFIXES.has(last)) t.pop();
    else if (last !== undefined && last.length === 1 && (prev === "CL" || prev === "CLASS") && t.length > 2) t.length -= 2;
    else break;
  }
  return t.join(" ");
}
