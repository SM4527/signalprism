import Link from "next/link";
import { loadConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import {
  candidateTickers, getInvestor, listInvestors, listUnconfirmedMatches, listUnresolvedCusips,
} from "@/lib/queries/investors";

export const dynamic = "force-dynamic";

const field = "rounded border border-border bg-background px-2 py-1 text-sm";
const button = "rounded bg-secondary px-3 py-1 text-sm text-secondary-foreground";
const link = "text-xs text-muted-foreground hover:underline";

export default async function InvestorsPage({ searchParams }: PageProps<"/investors">) {
  const db = getDb(loadConfig().DB_PATH);
  const { msg } = await searchParams;
  const investors = listInvestors(db);
  const unresolved = listUnresolvedCusips(db);
  const unconfirmed = listUnconfirmedMatches(db);
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Investors</h1>
      {typeof msg === "string" && (
        <p role="status" data-testid="investors-msg" className="rounded border border-border px-3 py-1 text-sm">{msg}</p>
      )}
      <p className="text-xs text-muted-foreground">
        Big investors you follow by filer CIK: 13D/13G stakes, Form 4 trades and the latest 13F. A new investor or filer is backfilled
        (12 months, oldest first) without any push. Filings are past positions, a 13F up to 45 days old, not recommendations.
      </p>
      <table className="w-full text-sm" data-testid="investors-table">
        <thead className="text-left text-xs text-muted-foreground">
          <tr>
            <th className="pr-3">Investor</th><th className="pr-3">Filer CIKs</th><th className="pr-3">On</th>
            <th className="pr-3">Latest 13F</th><th className="pr-3 text-right">Open stakes</th><th className="pr-3">Last activity</th>
          </tr>
        </thead>
        <tbody>
          {investors.map((i) => (
            <tr key={i.id} data-testid="investor-row" className="border-t border-border align-top">
              <td className="pr-3">
                <Link href={`/investors/${i.slug}`} className="font-semibold hover:underline">{i.displayName}</Link>
                {i.style && <span className="ml-2 text-xs text-muted-foreground">{i.style}</span>}
              </td>
              <td className="pr-3 font-mono text-xs">
                {i.filers.map((f) => (
                  <div key={f.cik}>{f.cik}{f.label && <span className="ml-2 font-sans text-muted-foreground">{f.label}</span>}</div>
                ))}
              </td>
              <td className="pr-3">
                <form action="/api/investors/toggle" method="post">
                  <input type="hidden" name="slug" value={i.slug} />
                  <input type="hidden" name="enabled" value={i.enabled ? "0" : "1"} />
                  <button type="submit" aria-label={`${i.enabled ? "Disable" : "Enable"} ${i.slug}`} className={i.enabled ? "text-emerald-300" : "text-muted-foreground"}>
                    {i.enabled ? "on" : "off"}
                  </button>
                </form>
              </td>
              <td className="pr-3 font-mono">{i.latest13f ? `${i.latest13f.period} (filed ${i.latest13f.filedAt.slice(0, 10)})` : "none"}</td>
              <td className="pr-3 text-right font-mono">{i.openStakes}</td>
              <td className="pr-3 font-mono">{i.lastActivity?.slice(0, 10) ?? "none"}</td>
            </tr>
          ))}
          {investors.length === 0 && <tr><td colSpan={6} className="py-2 text-muted-foreground">No investors yet.</td></tr>}
        </tbody>
      </table>

      <section className="space-y-2">
        <h2 className="font-semibold">Add an investor</h2>
        <form action="/api/investors/add" method="post" data-testid="add-investor-form" className="flex flex-wrap items-start gap-2">
          <input name="slug" required placeholder="slug, e.g. acme-capital" aria-label="Slug" className={`${field} w-44`} />
          <input name="displayName" required placeholder="Display name" aria-label="Display name" className={`${field} w-56`} />
          <input name="style" placeholder="Style, e.g. activist" aria-label="Style" className={`${field} w-40`} />
          <textarea name="filers" required rows={2} placeholder={"Filers, one per line: 10-digit CIK, then a label\n0001234567 Acme Capital LP"} aria-label="Filers" className={`${field} w-96 font-mono text-xs`} />
          <button type="submit" className={button}>Add</button>
        </form>
      </section>

      {investors.map((i) => {
        const d = getInvestor(db, i.slug);
        if (!d) return null;
        return (
          <section key={i.id} className="space-y-2 border-t border-border pt-3" data-testid="investor-admin">
            <h2 className="font-semibold">{i.displayName}</h2>
            <details>
              <summary className={`${link} cursor-pointer`}>Edit name, style and filers</summary>
              <form action="/api/investors/update" method="post" className="mt-1 flex flex-wrap items-start gap-2">
                <input type="hidden" name="slug" value={i.slug} />
                <input name="displayName" defaultValue={i.displayName} required aria-label={`Display name of ${i.slug}`} className={`${field} w-56`} />
                <input name="style" defaultValue={i.style ?? ""} aria-label={`Style of ${i.slug}`} className={`${field} w-40`} />
                <textarea name="filers" required rows={Math.max(2, i.filers.length)} defaultValue={i.filers.map((f) => `${f.cik} ${f.label ?? ""}`.trim()).join("\n")} aria-label={`Filers of ${i.slug}`} className={`${field} w-96 font-mono text-xs`} />
                <button type="submit" className={button}>Save</button>
              </form>
            </details>
            <div className="text-sm">
              <span className="text-muted-foreground">Excluded issuers </span>
              <span className="text-xs text-muted-foreground">(stored and shown, never alerted, never a badge)</span>
              <ul data-testid="exclusions" className="mt-1 space-y-0.5">
                {d.excludedIssuers.map((e) => (
                  <li key={e.issuer.cik} data-testid="exclusion" className="flex items-center gap-2">
                    <span className="font-semibold">{e.issuer.ticker ?? e.issuer.cik}</span>
                    <span className="text-muted-foreground">{e.issuer.name}</span>
                    <span className="text-xs text-muted-foreground">by {e.addedBy}{e.sourceValue ? ` ${e.sourceValue}` : ""}</span>
                    <form action="/api/investors/exclude/remove" method="post">
                      <input type="hidden" name="slug" value={i.slug} />
                      <input type="hidden" name="cik" value={e.issuer.cik ?? ""} />
                      <button type="submit" aria-label={`Remove exclusion ${e.issuer.ticker ?? e.issuer.cik} from ${i.slug}`} className={link}>Remove</button>
                    </form>
                  </li>
                ))}
                {d.unresolvedExclusions.map((v) => (
                  <li key={v} data-testid="unresolved-exclusion" className="flex items-center gap-2">
                    <span className="font-semibold">{v}</span>
                    <span className="rounded bg-amber-500/15 px-1.5 text-[11px] text-amber-300">unresolved exclusion</span>
                    <form action="/api/investors/exclude/remove" method="post">
                      <input type="hidden" name="slug" value={i.slug} />
                      <input type="hidden" name="value" value={v} />
                      <button type="submit" aria-label={`Remove unresolved exclusion ${v} from ${i.slug}`} className={link}>Remove</button>
                    </form>
                  </li>
                ))}
                {d.excludedIssuers.length + d.unresolvedExclusions.length === 0 && <li className="text-xs text-muted-foreground">None.</li>}
              </ul>
              <form action="/api/investors/exclude/add" method="post" className="mt-1 flex items-center gap-2">
                <input type="hidden" name="slug" value={i.slug} />
                <input name="value" required placeholder="Ticker or CUSIP" aria-label={`Exclude issuer for ${i.slug}`} className={`${field} w-40`} />
                <button type="submit" className={button}>Exclude</button>
              </form>
            </div>
          </section>
        );
      })}

      <section className="space-y-1 border-t border-border pt-3" data-testid="unresolved-cusips">
        <h2 className="font-semibold">Unresolved CUSIPs ({unresolved.length})</h2>
        <p className="text-xs text-muted-foreground">
          Positions in a latest 13F that are not matched to a company: they cannot give the superinvestor badge. Pick the ticker to pin it (confirmed).
        </p>
        {unresolved.map((u) => {
          const hints = candidateTickers(db, u.nameOfIssuer);
          const listId = `cands-${u.holderSlug}-${u.cusip6}`;
          return (
            <form key={`${u.holderSlug}-${u.cusip6}`} action="/api/investors/cusip/pin" method="post" data-testid="unresolved-cusip" className="flex flex-wrap items-center gap-2 text-sm">
              <input type="hidden" name="cusip" value={u.cusip} />
              <span className="w-64 truncate" title={u.nameOfIssuer}>{u.nameOfIssuer}</span>
              <span className="font-mono text-xs">{u.cusip}</span>
              <span className="text-xs text-muted-foreground">{u.holder}</span>
              <input name="ticker" required list={listId} placeholder="Ticker" aria-label={`Ticker for ${u.cusip}`} className={`${field} w-28`} />
              <datalist id={listId}>{hints.map((h) => <option key={h.ticker} value={h.ticker}>{h.name}</option>)}</datalist>
              <button type="submit" className={button}>Pin</button>
            </form>
          );
        })}
        {unresolved.length === 0 && <p className="text-xs text-muted-foreground">None.</p>}
      </section>

      <section className="space-y-1 border-t border-border pt-3" data-testid="name-matches">
        <h2 className="font-semibold">Name matches to confirm ({unconfirmed.length})</h2>
        <p className="text-xs text-muted-foreground">Matched by an exact normalized name, single match only. Confirm it, or pin another ticker to override.</p>
        {unconfirmed.map((m) => (
          <div key={m.cusip6} data-testid="name-match" className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-mono text-xs">{m.cusip6}</span>
            <span className="font-semibold">{m.ticker ?? m.issuerCik}</span>
            <span className="w-64 truncate text-muted-foreground" title={m.name ?? ""}>{m.name}</span>
            <form action="/api/investors/cusip/confirm" method="post">
              <input type="hidden" name="cusip6" value={m.cusip6} />
              <button type="submit" aria-label={`Confirm ${m.cusip6}`} className={button}>Confirm</button>
            </form>
            <form action="/api/investors/cusip/pin" method="post" className="flex items-center gap-1">
              <input type="hidden" name="cusip" value={m.cusip6} />
              <input name="ticker" required placeholder="Other ticker" aria-label={`Override ticker for ${m.cusip6}`} className={`${field} w-28`} />
              <button type="submit" className={button}>Override</button>
            </form>
          </div>
        ))}
        {unconfirmed.length === 0 && <p className="text-xs text-muted-foreground">None.</p>}
      </section>
    </div>
  );
}
