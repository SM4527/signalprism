import { loadConfig } from "./config.ts";
import { getDb } from "./db.ts";
import { rejectUnlessLoopback } from "./loopback.ts";

/** Bad input from a form: its message goes back to the page, nothing is saved. */
export class FormError extends Error {}

/** A form action that wants to send the user to another place than `path?msg=…` (for example a confirmation panel). */
export class FormRedirect extends Error {
  readonly location: string;
  constructor(location: string) {
    super("redirect");
    this.location = location;
  }
}

/** Section anchors the Investors page redirects back to. Anything else is dropped, never echoed into a Location header. */
const ANCHOR = /^#(unresolved|name-matches|investor-[a-z0-9][a-z0-9-]{0,39})$/;

/** True for one of the page's own anchors (with the `#`). */
export const isAnchor = (s: string) => ANCHOR.test(s);

/** The `return` field of a form, if it is one of the page's own anchors; otherwise the fallback (also checked). */
export function anchorOf(form: FormData, fallback = ""): string {
  const v = String(form.get("return") ?? "");
  return ANCHOR.test(v) ? v : ANCHOR.test(fallback) ? fallback : "";
}

/** Redirect to a page with a one-line result (303, relative, so the Host header never matters), back to an anchor if given. */
export const redirectWithMessage = (path: string, msg: string, hash = "") =>
  new Response(null, { status: 303, headers: { location: `${path}?msg=${encodeURIComponent(msg)}${ANCHOR.test(hash) ? hash : ""}` } });

/** Run a form POST for a loopback request, then redirect to `path` with the returned message. Anything else gets a 403. */
export async function formAction(
  req: Request,
  path: string,
  act: (ctx: { config: ReturnType<typeof loadConfig>; db: ReturnType<typeof getDb>; form: FormData }) => Promise<string>,
  /** Where to land on the page: an anchor, or a function of the form (see `anchorOf`). */
  hash: string | ((form: FormData) => string) = "",
): Promise<Response> {
  const denied = rejectUnlessLoopback(req);
  if (denied) return denied;
  const config = loadConfig();
  const form = await req.formData();
  const anchor = typeof hash === "function" ? hash(form) : hash;
  try {
    return redirectWithMessage(path, await act({ config, db: getDb(config.DB_PATH), form }), anchor);
  } catch (e) {
    if (e instanceof FormRedirect) return new Response(null, { status: 303, headers: { location: e.location } });
    if (e instanceof FormError) return redirectWithMessage(path, `Not saved: ${e.message}`, anchor);
    throw e;
  }
}
