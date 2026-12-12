import { confirmCusip } from "@/lib/investors/admin";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(req, "/investors", async ({ db, form }) => {
    confirmCusip(db, String(form.get("cusip6") ?? ""), new Date());
    return "Match confirmed.";
  }, "#name-matches");
