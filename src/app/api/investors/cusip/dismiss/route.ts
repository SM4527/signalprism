import { dismissCusip } from "@/lib/investors/admin";
import { formAction } from "@/lib/form-action";

export const dynamic = "force-dynamic";

export const POST = (req: Request) =>
  formAction(
    req,
    "/investors",
    async ({ db, form }) => {
      const cusip6 = String(form.get("cusip6") ?? "");
      dismissCusip(db, cusip6, new Date());
      return `Dismissed ${cusip6.trim().toUpperCase().slice(0, 6)} until a newer 13F period holds it.`;
    },
    "#unresolved",
  );
