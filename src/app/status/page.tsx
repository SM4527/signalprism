import Link from "next/link";
import { loadConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { TIINGO_DAILY_LIMIT, TIINGO_HOURLY_LIMIT, TIINGO_MONTHLY_TICKER_LIMIT } from "@/lib/enrich/tiingo-price-provider";
import { buildPriceProvider } from "@/lib/enrich/providers";
import { ScoreCheckCard } from "@/components/score-check-card";
import { priceCallsInHour, priceCallsOnEtDay, uniqueTickersInMonth } from "@/lib/enrich/price-calls";
import { formatEt } from "@/lib/format";
import { getPollStatus } from "@/lib/poll/poll-all";
import { catchUpGapHours, nextPollDue } from "@/lib/poll/due";
import { nextMonthlyReset } from "@/lib/notify/reset";
import { senderFor } from "@/lib/notify/runtime";
import { filerPolls, investorStatus, newFilingCounts } from "@/lib/queries/investors";
import { loadNotificationConfig } from "@/lib/queries/rules";
import { quarterLabel } from "@/lib/investors/f13-summary";
import { f13ParseWarnings, f13Wave, openFlagCount, waveRows } from "@/lib/queries/f13-changes";
import { scoreCheck } from "@/lib/returns/score-check";
import { allLiveSignals } from "@/lib/queries/signals";
import {
  filerParseErrors, enrichmentStatus, returnsStatus, notificationCounts, parseErrors, parseWarnings, pendingFetchFailures, recentNotifications, recentPollRuns, tickerMapInfo,
} from "@/lib/queries/status";
import { exposureStatus } from "@/lib/watchlist/exposure";
import { lastRefresh } from "@/lib/watchlist/refresh";

export const dynamic = "force-dynamic";

function Stat({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="rounded border border-border px-3 py-2">
      <div className="text-xs text-muted-foreground">{k}</div>
      <div className="font-mono text-lg">{v}</div>
    </div>
  );
}

/** Result of the last FolioPrism refresh; no live call on page load. */
function FolioStatus({ configured }: { configured: boolean }) {
  const s = lastRefresh();
  const text = !configured
    ? "not configured"
    : !s
      ? "no refresh yet"
      : s.ok
        ? `reachable, last refresh ${formatEt(s.at)}: ${s.direct} direct, ${s.funds} through funds, ${s.notTracked.length} not tracked, ${s.noCoverage} skipped without coverage`
        : `unreachable or unreadable (${s.error}), last attempt ${formatEt(s.at)}`;
  return (
    <p className="text-sm text-muted-foreground" data-testid="folioprism-status">
      FolioPrism: {text}
      {configured && (
        <span data-testid="exposure-status">
          {" · "}Exposure lookup: {exposureStatus() === "available" ? "available (FolioPrism 1.5.0+)" : "unavailable (needs FolioPrism 1.5.0+; Top 50 labels only)"}
        </span>
      )}
    </p>
  );
}

export default function StatusPage() {
  const config = loadConfig();
  const db = getDb(config.DB_PATH);
  const { lastRun, pausedUntil } = getPollStatus(db, new Date());
  const runs = recentPollRuns(db);
  const errors = parseErrors(db, 50, false);
  const filerErrors = filerParseErrors(db);
  const warnings = parseWarnings(db);
  const tickerMap = tickerMapInfo(db);
  const notifications = recentNotifications(db);
  const counts = notificationCounts(db);
  const usage = loadNotificationConfig(db)?.usage ?? null;
  const now = new Date();
  const enrich = enrichmentStatus(db);
  const price = buildPriceProvider(config, now, db);
  const callsToday = priceCallsOnEtDay(db, formatEt(now.toISOString()).slice(0, 10));
  const providerName = price.provider?.name ?? null;
  const callsThisHour = providerName ? priceCallsInHour(db, providerName, now) : 0;
  const tiingo = providerName === "tiingo";
  const cooldown = providerName
    ? (db.prepare("SELECT until_utc FROM price_cooldown WHERE provider = ? AND until_utc > ?").pluck().get(providerName, now.toISOString()) as string | undefined)
    : undefined;
  const returns = returnsStatus(db, config.RETURN_BENCHMARK);
  const inv = investorStatus(db);
  const wave = f13Wave(db, formatEt(now.toISOString()).slice(0, 10));
  const waveList = wave ? waveRows(db, wave.wavePeriod) : [];
  const flagsOpen = openFlagCount(db);
  const f13Warnings = f13ParseWarnings(db, undefined, 10);
  const summaryMode = loadNotificationConfig(db)?.investor13fSummaryMode ?? "digest";
  const filers = filerPolls(db);
  const newInv = newFilingCounts(db, new Date(now.getTime() - 7 * 86_400_000));
  const checkGroups = scoreCheck(allLiveSignals(db), config.RETURN_HORIZONS);
  const pushoverText =
    config.DATA_MODE === "mock"
      ? "not used on the sample stack (would-be messages are only logged)"
      : senderFor(config) === null
        ? "not configured (PUSHOVER_APP_TOKEN and PUSHOVER_USER_KEY are not set)"
        : usage
          ? `${usage.remaining} of ${usage.limit} messages left this month, resets ${formatEt(nextMonthlyReset(usage.resetAt, now))}`
          : "configured, no message sent yet";

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Status</h1>
      <p className="text-sm text-muted-foreground">
        Mode: {config.DATA_MODE}.{" "}
        {pausedUntil ? `SEC polling paused until ${formatEt(pausedUntil)}.` : "SEC polling is not paused."}
      </p>

      <section>
        <h2 className="mb-2 font-semibold">Last poll</h2>
        {lastRun ? (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5" data-testid="last-poll">
            <Stat k="Started" v={formatEt(lastRun.started_at)} />
            <Stat k="Requests" v={lastRun.requests} />
            <Stat k="New filings" v={lastRun.filings_new} />
            <Stat k="New signals" v={lastRun.signals_new} />
            <Stat k="Errors" v={lastRun.errors} />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No poll has run{config.DATA_MODE === "mock" ? " (the sample stack never polls SEC)" : " yet"}.</p>
        )}
        {config.DATA_MODE === "live" && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="next-poll">
            Next poll due {formatEt(nextPollDue(db, new Date()).toISOString())}
            {catchUpGapHours(db) !== null && ` · caught up after a gap of ${catchUpGapHours(db)} h`}
          </p>
        )}
        <p className="mt-2 text-xs text-muted-foreground">Fetches waiting for retry: {pendingFetchFailures(db)}</p>
      </section>

      {runs.length > 1 && (
        <section>
          <h2 className="mb-1 font-semibold">Recent runs</h2>
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr><th className="pr-3">Started</th><th className="pr-3 text-right">Requests</th><th className="pr-3 text-right">Filings</th><th className="pr-3 text-right">Signals</th><th className="text-right">Errors</th></tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.startedAt} className="border-t border-border font-mono">
                  <td className="pr-3">{formatEt(r.startedAt)}</td>
                  <td className="pr-3 text-right">{r.requests}</td>
                  <td className="pr-3 text-right">{r.filingsNew}</td>
                  <td className="pr-3 text-right">{r.signalsNew}</td>
                  <td className="text-right">{r.interrupted ? "interrupted" : r.errors}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section>
        <h2 className="mb-1 font-semibold">Parse errors ({errors.length})</h2>
        <p className="text-xs text-muted-foreground">Form 4 filings of watch-list companies that could not be read.</p>
        {errors.length === 0 && <p className="text-sm text-muted-foreground">None.</p>}
        <ul className="space-y-1 text-sm" data-testid="parse-errors">
          {errors.map((e) => (
            <li key={e.accession} className="font-mono">
              {e.filedAt} {e.accession} <span className="text-muted-foreground">{e.error}</span>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2 className="mb-1 font-semibold">Filer parse errors ({filerErrors.length})</h2>
        <p className="text-xs text-muted-foreground">Filings from followed investors&apos; filers (Form 4, 13D/13G, 13F) that could not be fetched or read; each is recorded once and not retried.</p>
        {filerErrors.length === 0 && <p className="text-sm text-muted-foreground">None.</p>}
        <ul className="space-y-1 text-sm" data-testid="filer-parse-errors">
          {filerErrors.map((e) => (
            <li key={e.accession} className="font-mono">
              {e.filedAt} {e.accession} <span className="font-sans">{e.investor ?? e.filerCik}</span> <span className="text-muted-foreground">{e.error}</span>
            </li>
          ))}
        </ul>
      </section>

      {warnings.length > 0 && (
        <section>
          <h2 className="mb-1 font-semibold">Parse warnings ({warnings.length})</h2>
          <ul className="space-y-1 text-sm" data-testid="parse-warnings">
            {warnings.map((e) => (
              <li key={e.accession} className="font-mono">
                {e.filedAt} {e.accession} <span className="text-muted-foreground">{e.error}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2 className="mb-1 font-semibold">Notifications</h2>
        <p className="mb-1 text-xs text-muted-foreground" data-testid="notification-counts">
          {Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ") || "none yet"}
        </p>
        <ul className="space-y-1 text-sm" data-testid="notifications">
          {notifications.map((n) => (
            <li key={`${n.createdAt}-${n.title}-${n.kind}`} className="font-mono">
              {formatEt(n.createdAt)} <span className="text-muted-foreground">{n.status} {n.kind}</span> {n.title}
              {n.error && <span className="text-muted-foreground"> ({n.error})</span>}
            </li>
          ))}
        </ul>
      </section>

      <section data-testid="enrichment-status">
        <h2 className="mb-1 font-semibold">Price and valuation</h2>
        {!config.ENRICH_ENABLED ? (
          <p className="text-sm text-muted-foreground">Turned off (ENRICH_ENABLED=false).</p>
        ) : (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Stat k="Price provider" v={<span data-testid="price-provider">{price.provider?.name ?? "none"}</span>} />
            <Stat k="API key set" v={<span data-testid="price-key">{config.PRICE_API_KEY ? "yes" : "no"}</span>} />
            <Stat k="Price API calls today" v={<span data-testid="price-calls">{callsToday}{tiingo ? ` / ${TIINGO_DAILY_LIMIT}` : ""}</span>} />
            <Stat k="Calls this hour" v={<span data-testid="price-calls-hour">{callsThisHour}{tiingo ? ` / ${TIINGO_HOURLY_LIMIT}` : ""}</span>} />
            {tiingo && (
              <Stat
                k="Unique tickers this month"
                v={<span data-testid="price-tickers-month">{uniqueTickersInMonth(db, "tiingo", now)} (free limit {TIINGO_MONTHLY_TICKER_LIMIT})</span>}
              />
            )}
            <Stat
              k="Snapshots"
              v={<span className="text-sm" data-testid="enrichment-counts">{Object.entries(enrich.counts).map(([k, v]) => `${k} ${v}`).join(", ") || "none yet"}</span>}
            />
          </div>
        )}
        {cooldown && <p className="mt-1 text-xs text-amber-300" data-testid="price-cooldown">Price requests paused until {formatEt(cooldown)} (Tiingo answered 429).</p>}
        {price.note && <p className="mt-1 text-xs text-muted-foreground" data-testid="price-note">{price.note}</p>}
        <p className="mt-1 text-xs text-muted-foreground" data-testid="enrichment-last-error">
          Last enrichment error:{" "}
          {enrich.lastError ? `${formatEt(enrich.lastError.at)} ${enrich.lastError.ticker ?? "no ticker"} ${enrich.lastError.error}` : "none"}
        </p>
      </section>

      <section data-testid="returns-status" className="space-y-2">
        <h2 className="mb-1 font-semibold">Returns after filing</h2>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {returns.horizons.map((h) => (
            <Stat key={h.days} k={`${h.days} days: ok / pending / unavailable`} v={<span data-testid={`returns-counts-${h.days}`}>{h.ok} / {h.pending} / {h.unavailable}</span>} />
          ))}
          <Stat k={`${config.RETURN_BENCHMARK} latest bar`} v={<span data-testid="returns-bench-bar" className="text-sm">{returns.benchmarkLatestBar ?? "no bars yet"}</span>} />
        </div>
        <p className="text-xs text-muted-foreground" data-testid="returns-last-run">
          Last fill run:{" "}
          {returns.lastRun
            ? `${returns.lastRun.kind}, ${formatEt(returns.lastRun.startedAt)}, ${returns.lastRun.tickers} tickers, ${returns.lastRun.calls} provider calls, ${returns.lastRun.finishedAt ? `stopped: ${returns.lastRun.stopped ?? "?"}` : "running"}${returns.lastRun.error ? `, error ${returns.lastRun.error}` : ""}`
            : "none yet"}
        </p>
        <ScoreCheckCard groups={checkGroups} benchmark={config.RETURN_BENCHMARK} />
      </section>

      <section data-testid="investors-status" className="space-y-2">
        <h2 className="mb-1 font-semibold">Followed investors</h2>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat k="Followed (enabled)" v={<span data-testid="investors-followed">{inv.followed}</span>} />
          <Stat k="New 13D/13G, 7 days" v={<span data-testid="investors-new-stakes">{newInv.stakes}</span>} />
          <Stat k="New 13F, 7 days" v={<span data-testid="investors-new-13f">{newInv.f13}</span>} />
          <Stat k="Filer parse errors" v={<span data-testid="investors-parse-errors">{inv.parseErrors}</span>} />
          <Stat k="Unresolved CUSIPs" v={<span data-testid="investors-unresolved-cusips">{inv.unresolvedCusips}</span>} />
          <Stat k="Unresolved exclusions" v={<span data-testid="investors-unresolved-exclusions">{inv.unresolvedExclusions}</span>} />
        </div>
        <div data-testid="f13-wave" className="rounded border border-border p-2">
          <h3 className="mb-1 text-sm font-semibold">13F wave</h3>
          {wave ? (
            <p className="text-xs text-muted-foreground" data-testid="f13-wave-head">
              {quarterLabel(wave.wavePeriod)} ({wave.wavePeriod}), deadline {wave.deadline}: {wave.complete} complete, {wave.waiting} waiting, {wave.filersMissing} with a filer missing
            </p>
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="f13-wave-head">No 13F wave in the last 120 days.</p>
          )}
          <table className="w-full text-sm">
            <tbody>
              {waveList.map((r) => (
                <tr key={r.slug} data-testid="f13-wave-row" data-state={r.state} className="border-t border-border">
                  <td className="pr-3">{r.investor}</td>
                  <td className={r.state === "filer_missing" ? "text-amber-300" : r.state === "waiting" ? "text-muted-foreground" : "text-emerald-300"}>{r.text}</td>
                </tr>
              ))}
              {waveList.length === 0 && <tr><td className="py-1 text-xs text-muted-foreground">No followed investor has a 13F stored.</td></tr>}
            </tbody>
          </table>
          <p className="mt-1 text-xs text-muted-foreground">
            Quarter summary: <span data-testid="f13-summary-mode">{summaryMode}</span> · open filer flags: <span data-testid="f13-open-flags">{flagsOpen}</span>
            {" "}(<Link href="/investors" className="hover:underline">Investors</Link>)
          </p>
          {f13Warnings.length > 0 && (
            <ul data-testid="f13-parse-warnings" className="mt-1 text-xs text-amber-300">
              {f13Warnings.map((w) => <li key={w.accession}>{w.investor}, 13F {w.period} filed {w.filedAt} ({w.accession}): {w.warning}</li>)}
            </ul>
          )}
        </div>
        <table className="w-full text-sm" data-testid="filer-polls">
          <thead className="text-left text-xs text-muted-foreground">
            <tr><th className="pr-3">Filer</th><th className="pr-3">Investor</th><th className="pr-3">Last polled</th><th className="pr-3">Backfill</th><th>Last error</th></tr>
          </thead>
          <tbody>
            {filers.map((f) => (
              <tr key={f.filerCik} className="border-t border-border">
                <td className="pr-3 font-mono text-xs">{f.filerCik} <span className="font-sans text-muted-foreground">{f.label}</span></td>
                <td className="pr-3">{f.investor}</td>
                <td className="pr-3 font-mono">{f.lastPolledAt ? formatEt(f.lastPolledAt) : "never"}</td>
                <td className="pr-3">{f.backfillDone ? "done" : "pending"}</td>
                <td className="text-muted-foreground">{f.lastError ?? ""}</td>
              </tr>
            ))}
            {filers.length === 0 && <tr><td colSpan={5} className="py-1 text-muted-foreground">No followed investors.</td></tr>}
          </tbody>
        </table>
      </section>

      <section>
        <h2 className="mb-1 font-semibold">Integrations</h2>
        <p className="text-sm text-muted-foreground" data-testid="pushover-status">
          Pushover: {pushoverText}
        </p>
        <FolioStatus configured={!!config.FOLIOPRISM_URL} />
        <p className="text-sm text-muted-foreground" data-testid="ticker-map-status">
          Ticker map: {tickerMap.count === 0 ? "empty" : `${tickerMap.count} tickers, loaded ${formatEt(tickerMap.loadedAt!)}`}
        </p>
      </section>
    </div>
  );
}
