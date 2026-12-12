import { removeExclusion } from "@/lib/investors/admin";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(req, "/investors", async ({ db, form }) => {
    removeExclusion(db, String(form.get("slug") ?? ""), { cik: String(form.get("cik") ?? "") || undefined, value: String(form.get("value") ?? "") || undefined });
    return "Exclusion removed.";
  }, (form) => `#investor-${String(form.get("slug") ?? "")}`);
