import Decimal from "decimal.js";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";

/**
 * Form 13F XML: 13F-HR and 13F-HR/A (two documents) and 13F-NT / 13F-NT/A (the primary document only; B4 reads `coverPage/reportType`,
 * `form13FFileNumber`, `otherManagersInfo/otherManager/{cik, form13FFileNumber, name}` and `summaryPage/otherManagers2Info/otherManager2/otherManager`
 * per the SEC Form 13F XML spec in `.notes/form13f-spec/` and the saved Invik notice). Element names for the HR/A come from the real filings below.
 * Form 13F-HR XML (two documents of one filing). Element names come from the saved real filings in
 * `tests/fixtures/f13/` (an original 13F-HR and a 13F-HR/A NEW HOLDINGS):
 * primary doc `headerData/submissionType`, `filerInfo/periodOfReport` (MM-DD-YYYY), `formData/coverPage/{isAmendment,
 * amendmentNo, amendmentInfo/amendmentType}`, `summaryPage/{tableEntryTotal, tableValueTotal}`;
 * information table `infoTable[]/{nameOfIssuer, titleOfClass, cusip, value, shrsOrPrnAmt/{sshPrnamt, sshPrnamtType}, putCall}`.
 * `value` is in whole dollars for periods ending 2022-12-31 or later (the only ones parsed). Every field goes through
 * zod; a surprise is `{ ok: false, error }` with a short error class, never a throw and never document text.
 */

/** Periods before this used thousands for `value`: not parsed. */
export const F13_MIN_PERIOD = "2022-12-31";

export type F13Amendment = "RESTATEMENT" | "NEW HOLDINGS";

/** A manager named on a 13F cover page (a notice's other managers) or a summary page (managers included in the report). */
export interface F13Manager {
  name: string;
  /** 10 digits, or null. */
  cik: string | null;
  fileNumber: string | null;
}

export type F13ReportType = "HOLDINGS" | "NOTICE" | "COMBINATION";

export interface F13Primary {
  submissionType: "13F-HR" | "13F-HR/A" | "13F-NT" | "13F-NT/A";
  /** `coverPage/reportType`; a notice without one is NOTICE. */
  reportType: F13ReportType;
  /** The filer's own `coverPage/form13FFileNumber`. */
  filerFileNumber: string | null;
  /** `coverPage/otherManagersInfo`: for a NOTICE the managers that report its holdings; for a COMBINATION the other reports. */
  coverManagers: F13Manager[];
  /** `summaryPage/otherManagers2Info`: the managers whose holdings are included in this report's table. */
  includedManagers: F13Manager[];
  /** `YYYY-MM-DD`. */
  period: string;
  /** null for an original 13F-HR. */
  amendmentType: F13Amendment | null;
  amendmentNo: string | null;
  /** `summaryPage`: what the filing says its table holds (a cross-check, whole dollars as a decimal string). */
  tableEntryTotal: number | null;
  tableValueTotal: string | null;
  /** A holdings report (HOLDINGS/COMBINATION) whose summary totals are missing or empty: the holdings still come from the table. A notice never sets it. */
  summaryTotalsMissing: boolean;
}

export interface F13Holding {
  /** 9 characters, upper case. */
  cusip: string;
  cusip6: string;
  nameOfIssuer: string;
  titleOfClass: string | null;
  /** Whole dollars, summed over the CUSIP's SH rows. */
  valueUsd: string;
  shares: string;
}

/** One information-table row, aggregated per (cusip, putCall, sshPrnType). Every row is stored; see `isHolding`. */
export interface F13Row extends F13Holding {
  putCall: "Put" | "Call" | null;
  /** Upper case: `SH` (shares) or `PRN` (principal amount). */
  sshPrnType: string;
}

/** The one definition of a holding: an `SH` row without put/call. Everything else is stored but never counted. */
export const isHolding = (r: { putCall: string | null; sshPrnType: string }): boolean => r.sshPrnType === "SH" && r.putCall === null;

/** The same definition for SQL on `f13_holding` (column names; prefix them with an alias when joining). */
export const HOLDING_SQL = "ssh_prn_type = 'SH' AND put_call IS NULL";

export interface F13Table {
  /** Every row, aggregated per (cusip, putCall, sshPrnType). */
  rows: F13Row[];
  /** The holdings (`isHolding` rows). */
  holdings: F13Holding[];
  /** Rows kept (SH, no putCall), before aggregation. */
  shRows: number;
  /** Rows that are not holdings: a put/call row, a PRN (or other) amount type, or a row skipped for an unknown putCall. */
  skippedRows: number;
  /** Rows skipped because `putCall` was neither Put nor Call: not stored, never a holding (a warning on the filing). */
  unknownPutCallRows: number;
}

export type ParseF13PrimaryResult = { ok: true; primary: F13Primary } | { ok: false; error: string };
export type ParseF13TableResult = { ok: true; table: F13Table } | { ok: false; error: string };

const ARRAY_TAGS = new Set(["infoTable", "otherManager", "otherManager2"]);
const xml = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: true,
  removeNSPrefix: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

const text = z.string().optional();

/** An empty element (`<x/>`, or only whitespace) is the same as an absent one: fast-xml-parser reads it as "". */
const absentIfEmpty = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), schema.optional());

const managerRow = z.looseObject({ name: text, cik: text, form13FFileNumber: text });
const managerList = z.looseObject({ otherManager: z.array(managerRow).optional() });

const primaryDoc = z.looseObject({
  edgarSubmission: z.looseObject({
    headerData: z.looseObject({
      submissionType: z.string(),
      filerInfo: z.looseObject({ periodOfReport: z.string() }),
    }),
    formData: z.looseObject({
      coverPage: z.looseObject({
        isAmendment: text,
        amendmentNo: text,
        amendmentInfo: absentIfEmpty(z.looseObject({ amendmentType: text })),
        reportType: text,
        form13FFileNumber: text,
        otherManagersInfo: absentIfEmpty(managerList),
      }),
      summaryPage: absentIfEmpty(
        z.looseObject({
          tableEntryTotal: text,
          tableValueTotal: text,
          otherManagers2Info: absentIfEmpty(z.looseObject({ otherManager2: z.array(z.looseObject({ otherManager: z.array(managerRow).optional() })).optional() })),
        }),
      ),
    }),
  }),
});

const infoRow = z.looseObject({
  nameOfIssuer: z.string().min(1),
  titleOfClass: text,
  cusip: z.string(),
  value: z.string(),
  shrsOrPrnAmt: z.looseObject({ sshPrnamt: z.string(), sshPrnamtType: z.string() }),
  putCall: text,
});

const tableDoc = z.looseObject({
  informationTable: z.looseObject({ infoTable: z.array(infoRow).optional() }),
});

const digits = (s: string) => /^\d+$/.test(s.trim());

/** `MM-DD-YYYY` to `YYYY-MM-DD`, or null for any other shape or an impossible date. */
function usDashDate(s: string): string | null {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const iso = `${m[3]}-${m[1]}-${m[2]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** Parse the primary document: period, form and amendment type. */
export function parseF13Primary(source: string): ParseF13PrimaryResult {
  try {
    if (XMLValidator.validate(source) !== true) return { ok: false, error: "malformed_xml" };
    const parsed = primaryDoc.safeParse(xml.parse(source));
    if (!parsed.success) return { ok: false, error: "schema" };
    const { headerData, formData } = parsed.data.edgarSubmission;
    const submissionType = headerData.submissionType;
    if (submissionType !== "13F-HR" && submissionType !== "13F-HR/A" && submissionType !== "13F-NT" && submissionType !== "13F-NT/A") return { ok: false, error: "form_type" };
    const notice = submissionType === "13F-NT" || submissionType === "13F-NT/A";
    const period = usDashDate(headerData.filerInfo.periodOfReport);
    if (!period) return { ok: false, error: "period" };
    if (period < F13_MIN_PERIOD) return { ok: false, error: "period_too_old" };

    const cover = formData.coverPage;
    const rawType = cover.amendmentInfo?.amendmentType?.trim().toUpperCase();
    let amendmentType: F13Amendment | null = null;
    if (submissionType === "13F-HR/A") {
      if (rawType !== "RESTATEMENT" && rawType !== "NEW HOLDINGS") return { ok: false, error: "amendment_type" };
      amendmentType = rawType;
    } else if (submissionType === "13F-NT/A") {
      // A notice amendment carries no holdings: the type is kept when it is one we know, never an error.
      if (rawType === "RESTATEMENT" || rawType === "NEW HOLDINGS") amendmentType = rawType;
    } else if (rawType) return { ok: false, error: "amendment_type" };

    const rawReport = cover.reportType?.trim().toUpperCase();
    let reportType: F13ReportType = notice ? "NOTICE" : "HOLDINGS";
    if (rawReport) {
      if (rawReport === "13F HOLDINGS REPORT") reportType = "HOLDINGS";
      else if (rawReport === "13F NOTICE") reportType = "NOTICE";
      else if (rawReport === "13F COMBINATION REPORT") reportType = "COMBINATION";
      else return { ok: false, error: "report_type" };
      // A notice form states a notice and a holdings form never states one.
      if ((notice && reportType !== "NOTICE") || (!notice && reportType === "NOTICE")) return { ok: false, error: "report_type" };
    }

    const summary = formData.summaryPage;
    // An empty total (`<tableEntryTotal/>`) is a missing one, for every report type.
    const entries = summary?.tableEntryTotal?.trim() || undefined;
    const total = summary?.tableValueTotal?.trim() || undefined;
    if ((entries !== undefined && !digits(entries)) || (total !== undefined && !digits(total))) return { ok: false, error: "summary" };
    const manager = (m: z.infer<typeof managerRow>): F13Manager | null => {
      const name = m.name?.trim() ?? "";
      const cik = m.cik?.trim() ?? "";
      if (cik && !/^\d{1,10}$/.test(cik)) return null;
      return { name, cik: cik ? cik.padStart(10, "0") : null, fileNumber: m.form13FFileNumber?.trim() || null };
    };
    const list = (rows: z.infer<typeof managerRow>[] | undefined): F13Manager[] | null => {
      const out: F13Manager[] = [];
      for (const r of rows ?? []) {
        const m = manager(r);
        if (!m) return null;
        out.push(m);
      }
      return out;
    };
    const coverManagers = list(cover.otherManagersInfo?.otherManager);
    const includedManagers = list(summary?.otherManagers2Info?.otherManager2?.flatMap((o) => o.otherManager ?? []));
    if (!coverManagers || !includedManagers) return { ok: false, error: "manager" };
    return {
      ok: true,
      primary: {
        submissionType,
        reportType,
        filerFileNumber: cover.form13FFileNumber?.trim() || null,
        coverManagers,
        includedManagers,
        period,
        amendmentType,
        amendmentNo: cover.amendmentNo?.trim() || null,
        tableEntryTotal: entries === undefined ? null : Number(entries),
        tableValueTotal: total === undefined ? null : new Decimal(total).toString(),
        summaryTotalsMissing: !notice && (entries === undefined || total === undefined),
      },
    };
  } catch {
    return { ok: false, error: "schema" };
  }
}

/** True when the document root is an information table (used to pick it from a filing's files). */
export function isF13InfoTable(source: string): boolean {
  try {
    return XMLValidator.validate(source) === true && "informationTable" in (xml.parse(source) as object);
  } catch {
    return false;
  }
}

/**
 * Parse the information table. Every row is kept, aggregated per (9-character CUSIP, put/call, SH/PRN) (several
 * sub-managers or discretion types); holdings = the `SH` rows without `putCall` (`isHolding`). One malformed row fails
 * the whole table, except a row whose `putCall` is neither Put nor Call: it is skipped (not stored) and counted.
 */
export function parseF13InfoTable(source: string): ParseF13TableResult {
  try {
    if (XMLValidator.validate(source) !== true) return { ok: false, error: "malformed_xml" };
    const parsed = tableDoc.safeParse(xml.parse(source));
    if (!parsed.success) return { ok: false, error: "schema" };
    const byKey = new Map<string, F13Row & { _v: Decimal; _s: Decimal }>();
    let shRows = 0;
    let skippedRows = 0;
    let unknownPutCallRows = 0;
    for (const r of parsed.data.informationTable.infoTable ?? []) {
      const cusip = r.cusip.trim().toUpperCase();
      if (!/^[0-9A-Z]{9}$/.test(cusip)) return { ok: false, error: "cusip" };
      if (!digits(r.value) || !digits(r.shrsOrPrnAmt.sshPrnamt)) return { ok: false, error: "number" };
      const rawPutCall = r.putCall?.trim().toUpperCase();
      if (rawPutCall && rawPutCall !== "PUT" && rawPutCall !== "CALL") {
        unknownPutCallRows++;
        skippedRows++;
        continue;
      }
      const putCall = rawPutCall ? (rawPutCall === "PUT" ? "Put" : "Call") : null;
      const sshPrnType = r.shrsOrPrnAmt.sshPrnamtType.trim().toUpperCase();
      if (!sshPrnType) return { ok: false, error: "number" };
      if (isHolding({ putCall, sshPrnType })) shRows++;
      else skippedRows++;
      const key = `${cusip}|${putCall ?? ""}|${sshPrnType}`;
      const cur = byKey.get(key);
      const value = new Decimal(r.value.trim());
      const shares = new Decimal(r.shrsOrPrnAmt.sshPrnamt.trim());
      if (cur) {
        cur._v = cur._v.plus(value);
        cur._s = cur._s.plus(shares);
      } else {
        byKey.set(key, {
          cusip, cusip6: cusip.slice(0, 6), nameOfIssuer: r.nameOfIssuer, titleOfClass: r.titleOfClass?.trim() || null,
          valueUsd: "", shares: "", putCall, sshPrnType, _v: value, _s: shares,
        });
      }
    }
    const rows = [...byKey.values()]
      .map(({ _v, _s, ...h }) => ({ ...h, valueUsd: _v.toFixed(0), shares: _s.toFixed(0) }))
      .sort((a, b) => new Decimal(b.valueUsd).cmp(a.valueUsd) || a.cusip.localeCompare(b.cusip) || (a.putCall ?? "").localeCompare(b.putCall ?? "") || a.sshPrnType.localeCompare(b.sshPrnType));
    const holdings = rows.filter(isHolding).map((r) => ({
      cusip: r.cusip, cusip6: r.cusip6, nameOfIssuer: r.nameOfIssuer, titleOfClass: r.titleOfClass, valueUsd: r.valueUsd, shares: r.shares,
    }));
    return { ok: true, table: { rows, holdings, shRows, skippedRows, unknownPutCallRows } };
  } catch {
    return { ok: false, error: "schema" };
  }
}

/** Names of the files in a filing's `index.json` directory listing. Throws on a surprise shape. */
const indexSchema = z.object({ directory: z.object({ item: z.array(z.object({ name: z.string() })) }) });
export function indexFileNames(body: string): string[] {
  return indexSchema.parse(JSON.parse(body)).directory.item.map((i) => i.name);
}

/** The XML files of a filing that may be its information table: not the primary doc, not a rendering. Name order. */
export function infoTableCandidates(names: string[]): string[] {
  return names
    .filter((n) => /^[A-Za-z0-9._-]+\.xml$/.test(n) && n.toLowerCase() !== "primary_doc.xml")
    .sort()
    .slice(0, 3);
}
