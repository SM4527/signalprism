/** Name of the cookie holding the optional Signals columns (comma-separated: pe, pebuy, dma, r30, r90). Plain module, so server and client share the string. */
export const COLUMNS_COOKIE = "sp_cols";

/** The optional Signals columns the cookie may name. */
export const OPTIONAL_COLUMNS = ["pe", "pebuy", "dma", "r30", "r90"] as const;

/** The known column names in a cookie value; anything else is ignored. */
export function parseColumns(value: string | undefined): string[] {
  return (value ?? "").split(",").filter((c) => (OPTIONAL_COLUMNS as readonly string[]).includes(c));
}
