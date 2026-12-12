import { PinMismatch, pinCusip } from "@/lib/investors/admin";
import { FormRedirect, anchorOf, formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

/**
 * Pin (Unresolved list) and Override (Name matches) share this route; `return` says which section to land on. A pin whose
 * SEC company name differs from the 13F name saves nothing and sends the user to a confirmation panel ("Save anyway").
 */
export const POST = (req: Request) =>
  formAction(
    req,
    "/investors",
    async ({ db, form }) => {
      const cusip = String(form.get("cusip") ?? "");
      const ticker = String(form.get("ticker") ?? "");
      try {
        const p = pinCusip(db, cusip, ticker, new Date(), { confirm: form.get("confirm") === "1" });
        return `Pinned ${cusip.trim().toUpperCase().slice(0, 6)} to ${p.ticker} (${p.secName ?? "no SEC name"}, CIK ${p.cik}).`;
      } catch (e) {
        if (e instanceof PinMismatch) {
          const back = anchorOf(form, "#unresolved").slice(1);
          throw new FormRedirect(`/investors?pin=${encodeURIComponent(cusip.trim())}&ticker=${encodeURIComponent(ticker.trim().toUpperCase())}&return=${encodeURIComponent(back)}#pin-confirm`);
        }
        throw e;
      }
    },
    (form) => anchorOf(form, "#unresolved"),
  );
