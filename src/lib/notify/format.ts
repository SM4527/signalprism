import Decimal from "decimal.js";
import { formatIncrease, formatShares, formatUsd } from "../format.ts";
import { isExit } from "../investors/stake-exit.ts";
import type { Role } from "../sec/roles.ts";
import { scoreText, type ScorePart } from "../signals/score.ts";

/** Pushover limits. */
export const LIMITS = { title: 250, message: 1024, url: 512 } as const;

export type PortfolioHint = "off" | "flag" | "detail";

/** What is stored in `payload_json` and sent: nothing else, never a token or key. Priority is 0 or 1, never 2. */
export interface Alert {
  title: string;
  body: string;
  url: string | null;
  priority: 0 | 1;
}

/** Scores at or above this are high priority. */
export const HIGH_PRIORITY_SCORE = 10;

export const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

const ROLE_LABEL: Record<Role, string> = {
  CEO: "CEO",
  CFO: "CFO",
  COO: "COO",
  PRESIDENT: "President",
  OTHER_OFFICER: "Officer",
  DIRECTOR: "Director",
  HOLDER_10PCT: "10% owner",
  OTHER: "Insider",
};

export interface SignalAlertInput {
  ticker: string | null;
  issuerName: string | null;
  /** All owners of a joint group, individuals first. */
  owners: string[];
  role: Role;
  titleRaw: string | null;
  shares: string;
  avgPrice: string;
  value: string;
  pctIncrease: string | null;
  newPosition: boolean;
  txnDate: string;
  filedAt: string;
  score: number;
  parts: ScorePart[];
  heldVia: "direct" | "funds" | null;
  /** Short flags such as Indirect, Amended, 10b5-1 suspected, Cluster. */
  badges: string[];
  url: string;
}

const heldText = (v: "direct" | "funds") => (v === "direct" ? "Held directly" : "Held via funds");

/** `ACME · CEO buy · $1.2M · +38.2%`, with a star after the ticker when the hint is `flag` and the stock is held. */
export function formatSignalAlert(s: SignalAlertInput, hint: PortfolioHint): Alert {
  const name = s.ticker ?? s.issuerName ?? "Unknown";
  const star = hint === "flag" && s.heldVia ? " ★" : "";
  const increase = formatIncrease(s.pctIncrease, s.newPosition);
  const title = [`${name}${star}`, `${ROLE_LABEL[s.role]} buy`, formatUsd(s.value), increase === "—" ? null : increase]
    .filter(Boolean)
    .join(" · ");

  const who = `${s.owners.join(", ")}${s.titleRaw ? ` (${s.titleRaw})` : ""}`;
  const lines = [
    who,
    `${formatShares(s.shares)} sh at $${s.avgPrice} = ${formatUsd(s.value)}`,
    `Bought ${s.txnDate}, filed ${s.filedAt}`,
    s.badges.length ? s.badges.join(", ") : null,
    scoreText(s.score, s.parts),
    hint === "detail" && s.heldVia ? heldText(s.heldVia) : null,
  ];
  return {
    title: clip(title, LIMITS.title),
    body: clip(lines.filter(Boolean).join("\n"), LIMITS.message),
    url: clip(s.url, LIMITS.url),
    priority: s.score >= HIGH_PRIORITY_SCORE ? 1 : 0,
  };
}

export interface InvestorAlertInput {
  investor: string;
  ticker: string | null;
  issuerName: string | null;
  owners: string[];
  role: Role;
  titleRaw: string | null;
  shares: string;
  avgPrice: string;
  value: string;
  pctIncrease: string | null;
  newPosition: boolean;
  txnDate: string;
  filedAt: string;
  /** Business days between the trade and the filing when it was late (more than 2), else null. */
  lateDays: number | null;
  heldVia: "direct" | "funds" | null;
  badges: string[];
  url: string;
}

/** `Icahn · buys ACME · $4.2M · Form 4`; the role goes in the title unless the investor is a plain 10% owner. Normal priority. */
export function formatInvestorAlert(s: InvestorAlertInput, hint: PortfolioHint): Alert {
  const name = s.ticker ?? s.issuerName ?? "Unknown";
  const star = hint === "flag" && s.heldVia ? " ★" : "";
  const buys = s.role === "HOLDER_10PCT" ? "buys" : `${ROLE_LABEL[s.role]} buys`;
  const title = [s.investor, `${buys} ${name}${star}`, formatUsd(s.value), "Form 4"].join(" · ");
  const increase = formatIncrease(s.pctIncrease, s.newPosition);
  const who = `${s.owners.join(", ")}${s.titleRaw ? ` (${s.titleRaw})` : ""}`;
  const lines = [
    who,
    `Role: ${ROLE_LABEL[s.role]}`,
    `${formatShares(s.shares)} sh at $${s.avgPrice} = ${formatUsd(s.value)}${increase === "—" ? "" : ` · ${increase}`}`,
    `Bought ${s.txnDate}, filed ${s.filedAt}`,
    s.lateDays !== null ? `Late (${s.lateDays} business days)` : null,
    s.badges.length ? s.badges.join(", ") : null,
    hint === "detail" && s.heldVia ? heldText(s.heldVia) : null,
  ];
  return {
    title: clip(title, LIMITS.title),
    body: clip(lines.filter(Boolean).join("\n"), LIMITS.message),
    url: clip(s.url, LIMITS.url),
    priority: 0,
  };
}

export interface ClusterAlertInput {
  ticker: string | null;
  issuerName: string | null;
  insiderCount: number;
  totalValue: string;
  windowStart: string;
  windowEnd: string;
  members: { owners: string[]; role: Role; value: string }[];
  heldVia: "direct" | "funds" | null;
  url: string;
}

/** `ACME · Cluster buy · 3 insiders · $480K`. High priority. */
export function formatClusterAlert(c: ClusterAlertInput, hint: PortfolioHint): Alert {
  const name = c.ticker ?? c.issuerName ?? "Unknown";
  const star = hint === "flag" && c.heldVia ? " ★" : "";
  const title = `${name}${star} · Cluster buy · ${c.insiderCount} insiders · ${formatUsd(c.totalValue)}`;
  const lines = [
    `${c.windowStart} to ${c.windowEnd}`,
    ...c.members.map((m) => `${m.owners.join(", ")} (${ROLE_LABEL[m.role]}) ${formatUsd(m.value)}`),
    hint === "detail" && c.heldVia ? heldText(c.heldVia) : null,
  ];
  return {
    title: clip(title, LIMITS.title),
    body: clip(lines.filter(Boolean).join("\n"), LIMITS.message),
    url: clip(c.url, LIMITS.url),
    priority: 1,
  };
}

/** One summary of held alerts: their titles, cut so the message fits with a "+N more" line. */
export function formatDigest(titles: string[]): Alert {
  const kept: string[] = [];
  let size = 0;
  for (const [i, t] of titles.entries()) {
    // Leave room for the "+N more" line unless this is the last title.
    const budget = i === titles.length - 1 ? LIMITS.message : LIMITS.message - 20;
    if (size + t.length + 1 > budget) break;
    kept.push(t);
    size += t.length + 1;
  }
  const rest = titles.length - kept.length;
  const body = [...kept, rest > 0 ? `+${rest} more` : null].filter(Boolean).join("\n");
  return {
    title: clip(`SignalPrism digest · ${titles.length} alert${titles.length === 1 ? "" : "s"}`, LIMITS.title),
    body: clip(body, LIMITS.message),
    url: null,
    priority: 0,
  };
}

export interface StakeAlertInput {
  investor: string;
  /** `SCHEDULE 13D`, `SCHEDULE 13D/A`, `SCHEDULE 13G` or `SCHEDULE 13G/A`. */
  formType: string;
  ticker: string | null;
  issuerName: string | null;
  /** Percentage strings, e.g. `9.8`. `prevPct` null: no previous structured filing (or it was legacy). */
  stakePct: string;
  prevPct: string | null;
  /** Shares of the reporting person with the highest percent. */
  shares: string | null;
  /** Reporting person names. */
  persons: string[];
  eventDate: string | null;
  filedAt: string;
  /** About 200 characters of Item 4 (13D only), else null. */
  item4: string | null;
  heldVia: "direct" | "funds" | null;
  url: string;
  priority: 0 | 1;
}

const ITEM4_BODY_CHARS = 200;

/** A 13D/A exit in words: the short phrase, and the phrase with its percentages for the title. Null for any other filing. */
function exitWords(s: StakeAlertInput): { short: string; title: string } | null {
  if (s.formType !== "SCHEDULE 13D/A" || !isExit(s.stakePct, s.prevPct)) return null;
  const zero = new Decimal(s.stakePct).isZero();
  const short = zero ? "exit, now 0%" : s.prevPct !== null ? "exit, now below 5%" : "exit, below 5%";
  if (s.prevPct !== null) return { short, title: `${short} (${s.prevPct}% → ${s.stakePct}%)` };
  const detail = zero ? "previous % not available" : `${s.stakePct}%, previous % not available`;
  return { short, title: `${short} (${detail})` };
}

/**
 * `Icahn · new 13D · ACME · 9.8%`, `Pershing Square · 13D/A · ACME · 9.8% → 12.1%`, `Abrams Capital · 13G · ACME · 5.4%`.
 * An amendment without a previous % says "previous % not available"; a 13D/A that takes the stake below 5% says "exit".
 * Portfolio info follows the hint, booleans only.
 */
export function formatStakeAlert(s: StakeAlertInput, hint: PortfolioHint): Alert {
  const name = s.ticker ?? s.issuerName ?? "Unknown";
  const star = hint === "flag" && s.heldVia ? " ★" : "";
  const amended = s.formType.endsWith("/A");
  const label = amended ? s.formType.replace("SCHEDULE ", "") : s.formType === "SCHEDULE 13D" ? "new 13D" : "13G";
  const pct = amended && s.prevPct !== null ? `${s.prevPct}% → ${s.stakePct}%` : `${s.stakePct}%`;
  const exit = exitWords(s);
  const title = [s.investor, label, `${name}${star}`, exit?.title ?? pct].join(" · ");
  const shown = s.persons.slice(0, 3).join(", ") + (s.persons.length > 3 ? ` +${s.persons.length - 3} more` : "");
  const lines = [
    shown,
    `${s.issuerName ?? name}${s.ticker ? ` (${s.ticker})` : ""}`,
    `Stake ${s.stakePct}%${amended ? (s.prevPct !== null ? ` (previous ${s.prevPct}%)` : " (previous % not available)") : ""}${exit ? ` · ${exit.short}` : ""}${s.shares ? ` · ${formatShares(s.shares)} sh` : ""}`,
    `${s.eventDate ? `Event ${s.eventDate}, ` : ""}filed ${s.filedAt}`,
    s.item4 ? `Item 4: ${s.item4.slice(0, ITEM4_BODY_CHARS)}` : null,
    hint === "detail" && s.heldVia ? heldText(s.heldVia) : null,
  ];
  return {
    title: clip(title, LIMITS.title),
    body: clip(lines.filter(Boolean).join("\n"), LIMITS.message),
    url: clip(s.url, LIMITS.url),
    priority: s.priority,
  };
}
