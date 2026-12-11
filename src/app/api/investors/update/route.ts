import { parseFilers, updateInvestor } from "@/lib/investors/admin";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(req, "/investors", async ({ db, form }) => {
    const slug = String(form.get("slug") ?? "");
    updateInvestor(db, { slug, displayName: String(form.get("displayName") ?? ""), style: String(form.get("style") ?? ""), filers: parseFilers(String(form.get("filers") ?? "")) });
    return `Saved ${slug}.`;
  });
