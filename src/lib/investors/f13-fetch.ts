import type { SecClient } from "../sec/client.ts";
import { indexFileNames, infoTableCandidates, isF13InfoTable, parseF13Primary } from "../sec/f13-parser.ts";
import type { SecUrls } from "../poll/poll-company.ts";

/** The Archives directory of a filing. */
export const archiveDir = (base: string, cik: string, accession: string) => `${base}/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}`;

export interface F13Docs {
  primaryXml: string;
  /** Null for a 13F-NT / NT/A (a notice has no table), or when no information table could be found (recorded as `no_info_table`; a NEW HOLDINGS stays unapplied). */
  infoTableXml: string | null;
}

/**
 * Fetch one 13F filing's documents: the primary document, and for anything but a notice (13F-NT) the filing's
 * `index.json` and the first candidate XML that is an information table (a NEW HOLDINGS amendment's rows are applied, B4). Shared by the poll (`pollF13s`) and
 * `backfill:13f`, so both read a filing the same way. Throws what the client throws (SecPaused included); the callers decide
 * what a failure means.
 */
export async function fetchF13Docs(client: SecClient, urls: SecUrls, filerCik: string, accession: string, doc: string | null): Promise<F13Docs> {
  const dir = archiveDir(urls.archivesUrl, filerCik, accession);
  if (!doc) throw new Error("no XML document");
  const primaryXml = await client.get(`${dir}/${doc}`);
  let infoTableXml: string | null = null;
  const primary = parseF13Primary(primaryXml);
  if (primary.ok && primary.primary.reportType !== "NOTICE") {
    let names: string[] = [];
    const listing = await client.get(`${dir}/index.json`);
    try {
      names = indexFileNames(listing);
    } catch {
      // Surprise shape: no candidates, recorded as no_info_table.
    }
    for (const name of infoTableCandidates(names)) {
      const body = await client.get(`${dir}/${name}`);
      if (isF13InfoTable(body)) {
        infoTableXml = body;
        break;
      }
    }
  }
  return { primaryXml, infoTableXml };
}
