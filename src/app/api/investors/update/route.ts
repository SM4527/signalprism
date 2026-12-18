import { parseFilers } from "@/lib/investors/admin";
import { saveInvestorEdit } from "@/lib/investors/f13-resolve";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(
    req,
    "/investors",
    async ({ db, form }) => {
      const slug = String(form.get("slug") ?? "");
      const { resolved } = saveInvestorEdit(db, { slug, displayName: String(form.get("displayName") ?? ""), style: String(form.get("style") ?? ""), filers: parseFilers(String(form.get("filers") ?? "")) }, new Date());
      return `Saved ${slug}.${resolved ? " The flag that named the new filer is closed; its 13F backfills on the next poll." : ""}`;
    },
    (form) => `#investor-${String(form.get("slug") ?? "")}`,
  );
