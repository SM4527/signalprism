import { setInvestorEnabled } from "@/lib/investors/admin";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(req, "/investors", async ({ db, form }) => {
    const slug = String(form.get("slug") ?? "");
    const enabled = form.get("enabled") === "1";
    setInvestorEnabled(db, slug, enabled);
    return `${slug} ${enabled ? "enabled" : "disabled"}.`;
  });
