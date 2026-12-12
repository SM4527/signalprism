import { addExclusion } from "@/lib/investors/admin";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(req, "/investors", async ({ db, form }) => {
    const value = String(form.get("value") ?? "");
    const outcome = addExclusion(db, String(form.get("slug") ?? ""), value, new Date());
    return outcome === "resolved" ? `Excluded ${value.trim().toUpperCase()}.` : `${value.trim().toUpperCase()} is not resolved yet; it is listed as an unresolved exclusion.`;
  }, (form) => `#investor-${String(form.get("slug") ?? "")}`);
