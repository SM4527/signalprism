import { undismissCusip } from "@/lib/investors/admin";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(
    req,
    "/investors",
    async ({ db, form }) => {
      undismissCusip(db, String(form.get("cusip6") ?? ""));
      return "Dismissal removed.";
    },
    "#unresolved",
  );
