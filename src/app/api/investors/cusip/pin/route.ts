import { pinCusip } from "@/lib/investors/admin";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(req, "/investors", async ({ db, form }) => {
    const cusip = String(form.get("cusip") ?? "");
    const ticker = String(form.get("ticker") ?? "");
    pinCusip(db, cusip, ticker, new Date());
    return `Pinned ${cusip.trim().toUpperCase().slice(0, 6)} to ${ticker.trim().toUpperCase()}.`;
  });
