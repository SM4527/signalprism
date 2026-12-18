import { z } from "zod";
import { DEFAULT_PUSHOVER_URL } from "./notify/hosts.ts";
import { DEFAULT_SEC_ARCHIVES_URL, DEFAULT_SEC_DATA_URL } from "./sec/hosts.ts";

export const DEFAULT_DB_PATH = "data/signalprism.db";

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]", "host.docker.internal"];

/** True when the URL parses and its host is local, `host.docker.internal`, or listed in `PRISM_NET_HOSTS` (comma separated). */
export function folioPrismHostAllowed(url: string, prismNetHosts = ""): boolean {
  const extra = prismNetHosts.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  const host = URL.canParse(url) ? new URL(url).hostname.toLowerCase() : null;
  return host !== null && [...LOCAL_HOSTS, ...extra].includes(host);
}

const base = z.object({
    DATA_MODE: z.enum(["mock", "live"]).default("mock"),
    DB_PATH: z.string().default(DEFAULT_DB_PATH),
    SEC_USER_AGENT: z.string().optional(),
    SEC_DATA_URL: z.string().default(DEFAULT_SEC_DATA_URL),
    SEC_ARCHIVES_URL: z.string().default(DEFAULT_SEC_ARCHIVES_URL),
    FOLIOPRISM_URL: z.string().optional(),
    PRISM_NET_HOSTS: z.string().optional(),
    /** Percent of portfolio (through funds) at which a watch-list stock beyond FolioPrism's Top 50 counts as held via funds. */
    FUND_EXPOSURE_MIN_PCT: z
      .string()
      .default("0.01")
      .refine((v) => /^\d+(\.\d+)?$/.test(v.trim()), { message: "FUND_EXPOSURE_MIN_PCT must be a non-negative decimal" })
      .transform((v) => v.trim()),
    /** Read only by the Pushover client and never logged or stored. */
    PUSHOVER_APP_TOKEN: z.string().optional(),
    PUSHOVER_USER_KEY: z.string().optional(),
    PUSHOVER_URL: z.string().default(DEFAULT_PUSHOVER_URL),
    /** Seeds the Rules page setting on first start. */
    PUSH_PORTFOLIO_HINT: z.enum(["off", "flag", "detail"]).default("off"),
    /** Seeds the followed-investor Form 4 threshold (USD) on first start; later changes live in `notification_config`. */
    INVESTOR_F4_MIN_VALUE: z
      .string()
      .default("1000000")
      .refine((v) => /^\d+(\.\d+)?$/.test(v.trim()), { message: "INVESTOR_F4_MIN_VALUE must be a non-negative decimal" })
      .transform((v) => v.trim()),
    /** Seeds the followed-investor 13G / 13G/A mode on first start (nothing, a digest entry, or a push); later changes live in `notification_config`. */
    INVESTOR_13G_MODE: z.enum(["off", "digest", "push"]).default("digest"),
    /** Seeds the 13F quarter summary mode on first start (nothing, a digest entry, or a push); later changes live in `notification_config`. */
    INVESTOR_13F_SUMMARY_MODE: z.enum(["off", "digest", "push"]).default("digest"),
    /** A signal whose filing is older than this many days at ingest is historical and never alerted. */
    ALERT_MAX_AGE_DAYS: z.coerce.number().int().min(0).default(3),
    /** Price and valuation snapshot per signal (PLAN 20). Never a reason to refuse to start. */
    ENRICH_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
    ENRICH_TIMEOUT_MS: z.coerce.number().int().min(1).default(10_000),
    /** Cap on the total time one poll spends waiting for enrichment fetches. */
    ENRICH_POLL_BUDGET_MS: z.coerce.number().int().min(0).default(30_000),
    /** Signals filed more than this many days before enrichment get no price half (first-run history). */
    ENRICH_PRICE_WINDOW_DAYS: z.coerce.number().int().min(0).default(7),
    /** `mock` (sample stack only), `none`, or a live provider's name. Default: mock in mock mode, none in live mode. */
    PRICE_PROVIDER: z.string().optional(),
    /** Read only by a live price provider and never logged or stored. */
    PRICE_API_KEY: z.string().optional(),
    /** Returns after filing (v0.5.0): horizons in calendar days after the base date; only 30 and 90 are tested and shown. */
    RETURN_HORIZONS: z
      .string()
      .default("30,90")
      .transform((v) => v.split(",").map((x) => x.trim()))
      .refine((a) => a.length > 0 && a.every((x) => /^[1-9]\d{0,3}$/.test(x)), { message: "RETURN_HORIZONS must be comma-separated whole days, e.g. 30,90" })
      .transform((a) => [...new Set(a.map(Number))].sort((x, y) => x - y)),
    /** The benchmark ticker for returns; priced through the same provider as the stocks. */
    RETURN_BENCHMARK: z.string().default("SPY").transform((v) => v.trim().toUpperCase()),
    /** Time budget of one daily returns run (05:30 ET), checked between tickers. */
    RETURNS_JOB_BUDGET_MS: z.coerce.number().int().min(1000).default(120_000),
    RETENTION_POLL_RUN_DAYS: z.coerce.number().int().min(1).default(90),
    RETENTION_NOTIFICATION_DAYS: z.coerce.number().int().min(1).default(365),
    RETENTION_AUDIT_DAYS: z.coerce.number().int().min(1).default(1095),
    RETENTION_INACTIVE_DAYS: z.coerce.number().int().min(1).default(90),
  });

/** Every environment variable the app reads through `loadConfig` (tests stub all of them). */
export const CONFIG_KEYS = Object.keys(base.shape);

const schema = base
  .refine((e) => e.DATA_MODE !== "live" || !!e.SEC_USER_AGENT, {
    message: "SEC_USER_AGENT is required when DATA_MODE=live",
    path: ["SEC_USER_AGENT"],
  })
  .refine((e) => !e.FOLIOPRISM_URL || folioPrismHostAllowed(e.FOLIOPRISM_URL, e.PRISM_NET_HOSTS), {
    message: "FOLIOPRISM_URL host must be local, host.docker.internal or listed in PRISM_NET_HOSTS",
    path: ["FOLIOPRISM_URL"],
  });

export type Config = z.infer<typeof schema>;

/** Parse and validate the environment. Throws, so a bad live setup refuses to start. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return schema.parse(env);
}
