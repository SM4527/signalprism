import Decimal from "decimal.js";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";

/**
 * Schedule 13D / 13G XML (EDGAR technical specification, `.notes/sched13-spec/`, and the saved fixtures). Element names:
 * 13D `coverPageHeader` + `reportingPersons/reportingPersonInfo` (`percentOfClass`, `reportingPersonCIK`) and
 * `items1To7/item4/transactionPurpose`; 13G `coverPageHeader` + repeated `coverPageHeaderReportingPersonDetails`
 * (`classPercent`, `reportingCik`). Every field goes through zod; a surprise is `{ ok: false }`, never a throw.
 */

export const STAKE_FORMS = ["SCHEDULE 13D", "SCHEDULE 13D/A", "SCHEDULE 13G", "SCHEDULE 13G/A"] as const;
export type StakeForm = (typeof STAKE_FORMS)[number];
export const isStakeForm = (f: string): f is StakeForm => (STAKE_FORMS as readonly string[]).includes(f);
export const isLegacyStakeForm = (f: string) => /^SC 13[DG](\/A)?$/.test(f);

export interface StakePerson {
  cik: string | null;
  name: string;
  aggregateShares: string | null;
  pctOfClass: string | null;
  soleVote: string | null;
  sharedVote: string | null;
  soleDisp: string | null;
  sharedDisp: string | null;
}

export interface ParsedStake {
  formType: StakeForm;
  amendmentNo: string | null;
  issuerCik: string;
  issuerName: string | null;
  /** First CUSIP listed, 9 characters, upper case; null when absent. */
  cusip: string | null;
  classTitle: string | null;
  /** `YYYY-MM-DD`; null when absent. */
  eventDate: string | null;
  persons: StakePerson[];
  /** First ~500 characters of Item 4 (13D only), whitespace collapsed. */
  item4Excerpt: string | null;
  /** CIK of the filer in the submission header (not a reporting person). */
  filerCik: string | null;
}

export type ParseStakeResult = { ok: true; stake: ParsedStake } | { ok: false; error: string };

export const ITEM4_EXCERPT_CHARS = 500;

const ARRAY_TAGS = new Set(["reportingPersonInfo", "coverPageHeaderReportingPersonDetails", "issuerCusipNumber"]);
const xml = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: true,
  removeNSPrefix: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

const text = z.string().optional();
const cusips = z.looseObject({ issuerCusipNumber: z.array(z.string()).optional() }).optional();

const header = z.looseObject({
  submissionType: z.string(),
  filerInfo: z.looseObject({ filer: z.looseObject({ filerCredentials: z.looseObject({ cik: text }).optional() }).optional() }).optional(),
});

const cover = z.looseObject({
  amendmentNo: text,
  securitiesClassTitle: text,
  dateOfEvent: text,
  eventDateRequiresFilingThisStatement: text,
  issuerInfo: z.looseObject({
    issuerCIK: text,
    issuerCik: text,
    issuerName: text,
    issuerCusips: cusips,
  }),
});

const person13d = z.looseObject({
  reportingPersonCIK: text,
  reportingPersonName: z.string(),
  soleVotingPower: text,
  sharedVotingPower: text,
  soleDispositivePower: text,
  sharedDispositivePower: text,
  aggregateAmountOwned: text,
  percentOfClass: text,
});

const person13g = z.looseObject({
  reportingCik: text,
  reportingPersonName: z.string(),
  reportingPersonBeneficiallyOwnedNumberOfShares: z
    .looseObject({ soleVotingPower: text, sharedVotingPower: text, soleDispositivePower: text, sharedDispositivePower: text })
    .optional(),
  reportingPersonBeneficiallyOwnedAggregateNumberOfShares: text,
  classPercent: text,
});

const doc = z.looseObject({
  edgarSubmission: z.looseObject({
    headerData: header,
    formData: z.looseObject({
      coverPageHeader: cover,
      reportingPersons: z.looseObject({ reportingPersonInfo: z.array(person13d).optional() }).optional(),
      coverPageHeaderReportingPersonDetails: z.array(person13g).optional(),
      items1To7: z.looseObject({ item4: z.looseObject({ transactionPurpose: text }).optional() }).optional(),
    }),
  }),
});

/** A decimal string, or null for an absent value; anything else throws (a surprise). */
function dec(label: string, s: string | undefined): string | null {
  if (s === undefined || s === "") return null;
  const t = s.replaceAll(",", "");
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`${label}: not a number`);
  return new Decimal(t).toString();
}

/** `MM/DD/YYYY` to `YYYY-MM-DD`; null when absent, throws on any other shape. */
function usDate(label: string, s: string | undefined): string | null {
  if (!s) return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (!m) throw new Error(`${label}: unreadable date`);
  return `${m[3]}-${m[1]}-${m[2]}`;
}

const cik = (s: string | undefined) => (s && /^\d{1,10}$/.test(s.trim()) ? s.trim().padStart(10, "0") : null);

/** Parse one Schedule 13D/13G primary document. The error is a short class string, never document text. */
export function parseSchedule13(source: string): ParseStakeResult {
  try {
    if (XMLValidator.validate(source) !== true) return { ok: false, error: "malformed_xml" };
    const parsed = doc.safeParse(xml.parse(source));
    if (!parsed.success) return { ok: false, error: "schema" };
    const { headerData, formData } = parsed.data.edgarSubmission;
    const formType = headerData.submissionType;
    if (!isStakeForm(formType)) return { ok: false, error: "form_type" };
    const is13d = formType.startsWith("SCHEDULE 13D");
    const issuer = formData.coverPageHeader.issuerInfo;
    const issuerCik = cik(issuer.issuerCIK ?? issuer.issuerCik);
    if (!issuerCik) return { ok: false, error: "issuer_cik" };

    const persons: StakePerson[] = is13d
      ? (formData.reportingPersons?.reportingPersonInfo ?? []).map((p) => ({
          cik: cik(p.reportingPersonCIK),
          name: p.reportingPersonName,
          aggregateShares: dec("aggregate", p.aggregateAmountOwned),
          pctOfClass: dec("percent", p.percentOfClass),
          soleVote: dec("vote", p.soleVotingPower),
          sharedVote: dec("vote", p.sharedVotingPower),
          soleDisp: dec("disp", p.soleDispositivePower),
          sharedDisp: dec("disp", p.sharedDispositivePower),
        }))
      : (formData.coverPageHeaderReportingPersonDetails ?? []).map((p) => {
          const n = p.reportingPersonBeneficiallyOwnedNumberOfShares;
          return {
            cik: cik(p.reportingCik),
            name: p.reportingPersonName,
            aggregateShares: dec("aggregate", p.reportingPersonBeneficiallyOwnedAggregateNumberOfShares),
            pctOfClass: dec("percent", p.classPercent),
            soleVote: dec("vote", n?.soleVotingPower),
            sharedVote: dec("vote", n?.sharedVotingPower),
            soleDisp: dec("disp", n?.soleDispositivePower),
            sharedDisp: dec("disp", n?.sharedDispositivePower),
          };
        });
    if (persons.length === 0) return { ok: false, error: "no_reporting_persons" };

    const purpose = is13d ? formData.items1To7?.item4?.transactionPurpose : undefined;
    const cover = formData.coverPageHeader;
    return {
      ok: true,
      stake: {
        formType,
        amendmentNo: cover.amendmentNo ?? null,
        issuerCik,
        issuerName: issuer.issuerName ?? null,
        cusip: issuer.issuerCusips?.issuerCusipNumber?.[0]?.trim().toUpperCase() || null,
        classTitle: cover.securitiesClassTitle ?? null,
        eventDate: usDate("event date", cover.dateOfEvent ?? cover.eventDateRequiresFilingThisStatement),
        persons,
        item4Excerpt: purpose ? purpose.replace(/\s+/g, " ").slice(0, ITEM4_EXCERPT_CHARS) : null,
        filerCik: cik(headerData.filerInfo?.filer?.filerCredentials?.cik),
      },
    };
  } catch {
    return { ok: false, error: "schema" };
  }
}
