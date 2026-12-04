import type { SecClient } from "./client.ts";
import { trimCompanyFacts, type TrimmedFacts } from "./companyfacts-trim.ts";

export const companyFactsUrl = (dataUrl: string, cik: string) =>
  `${dataUrl}/api/xbrl/companyfacts/CIK${cik.padStart(10, "0")}.json`;

/**
 * One request through the shared SEC client (User-Agent, 8 req/s limiter, backoff), then trimmed to the needed tags.
 * Only the trimmed result is kept; the multi-MB body is dropped. Throws on a transport error or a malformed document.
 */
export async function fetchCompanyFacts(client: SecClient, dataUrl: string, cik: string): Promise<TrimmedFacts> {
  return trimCompanyFacts(JSON.parse(await client.get(companyFactsUrl(dataUrl, cik))));
}
