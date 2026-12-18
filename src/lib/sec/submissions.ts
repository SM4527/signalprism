import { z } from "zod";

const schema = z.object({
  filings: z.object({
    recent: z.object({
      accessionNumber: z.array(z.string()),
      filingDate: z.array(z.string()),
      form: z.array(z.string()),
      primaryDocument: z.array(z.string()),
      /** The period of a periodic report (a 13F's quarter end); empty or absent for most forms. */
      reportDate: z.array(z.string()).optional(),
    }),
  }),
});

export interface Form4Entry {
  accession: string;
  /** `YYYY-MM-DD`. */
  filedAt: string;
  /** Raw XML file name (the `xslF345X05/` rendering prefix removed), or null when the entry has none. */
  doc: string | null;
}

export const submissionsUrl = (base: string, cik: string) => `${base}/submissions/CIK${cik.padStart(10, "0")}.json`;

export const form4Url = (base: string, cik: string, accession: string, doc: string) =>
  `${base}/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}/${doc}`;

/** Form 4 and 4/A entries filed on or after `since`, from a submissions JSON body. Throws on a surprise shape. */
export function form4Entries(body: string, since: string): Form4Entry[] {
  const r = schema.parse(JSON.parse(body)).filings.recent;
  return r.accessionNumber.flatMap((accession, i) => {
    const filedAt = r.filingDate[i];
    if ((r.form[i] !== "4" && r.form[i] !== "4/A") || filedAt < since) return [];
    const doc = r.primaryDocument[i].split("/").pop() ?? "";
    return [{ accession, filedAt, doc: doc.endsWith(".xml") ? doc : null }];
  });
}

/** Forms a followed investor files that are recorded in `filer_filing_deferred`: 13D/13G (10b fetches them) and 13F-HR/13F-NT (10c fetches the newest period only, B4 adds amendments and notices of stored periods). */
const DEFERRED_FORM = /^(SCHEDULE 13[DG](\/A)?|SC 13[DG](\/A)?|13F-HR(\/A)?|13F-NT(\/A)?)$/;

export interface FilerEntries {
  /** Form 4 and 4/A entries in the window, same shape as a company's. */
  form4: Form4Entry[];
  /** 13D/13G/13F entries in the window: accession, form and date only. */
  deferred: { accession: string; form: string; filedAt: string; doc: string | null; reportDate: string | null }[];
}

/**
 * What a followed filer's own submissions list holds that M10 wants, filed on or after `since`. Everything else on the
 * list (proxy material, 425, Form 3...) is ignored. Throws on a surprise shape.
 */
export function filerEntries(body: string, since: string): FilerEntries {
  const r = schema.parse(JSON.parse(body)).filings.recent;
  const out: FilerEntries = { form4: [], deferred: [] };
  r.accessionNumber.forEach((accession, i) => {
    const filedAt = r.filingDate[i];
    const form = r.form[i];
    if (filedAt < since) return;
    if (form === "4" || form === "4/A") {
      const doc = r.primaryDocument[i].split("/").pop() ?? "";
      out.form4.push({ accession, filedAt, doc: doc.endsWith(".xml") ? doc : null });
    } else if (DEFERRED_FORM.test(form)) {
      const doc = r.primaryDocument[i].split("/").pop() ?? "";
      out.deferred.push({ accession, form, filedAt, doc: doc.endsWith(".xml") ? doc : null, reportDate: r.reportDate?.[i] || null });
    }
  });
  return out;
}

const PERIODIC = /^10-[KQ](\/A)?$/;

/** The newest 10-Q, 10-K or amendment accession in a submissions body (latest filing date, then accession), or null. */
export function latestPeriodic(body: string): string | null {
  const r = schema.parse(JSON.parse(body)).filings.recent;
  let best: { accession: string; filedAt: string } | null = null;
  r.accessionNumber.forEach((accession, i) => {
    const filedAt = r.filingDate[i];
    if (!PERIODIC.test(r.form[i])) return;
    if (!best || filedAt > best.filedAt || (filedAt === best.filedAt && accession > best.accession)) best = { accession, filedAt };
  });
  return (best as { accession: string } | null)?.accession ?? null;
}
