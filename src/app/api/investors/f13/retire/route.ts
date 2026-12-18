import { FormError, formAction } from "@/lib/form-action";
import { ResolveError, retireFiler } from "@/lib/investors/f13-resolve";

export const dynamic = "force-dynamic";

/** The flag button of the Investors page: resolves one open "13F missing" flag, then goes back to the investor's section. */
export const POST = (req: Request) =>
  formAction(
    req,
    "/investors",
    async ({ db, form }) => {
      const filerCik = String(form.get("filerCik") ?? "");
      const period = String(form.get("period") ?? "");
      try {
        retireFiler(db, String(form.get("slug") ?? ""), String(form.get("filerCik") ?? ""), String(form.get("period") ?? ""), new Date());
      } catch (e) {
        if (e instanceof ResolveError) throw new FormError(e.message);
        throw e;
      }
      return `Retired ${filerCik} for 13F from ${period}.`;
    },
    (form) => `#investor-${String(form.get("slug") ?? "")}`,
  );
