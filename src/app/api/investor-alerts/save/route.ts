import { formAction } from "@/lib/form-action";
import { saveInvestorAlerts } from "@/lib/notify/settings";

export const dynamic = "force-dynamic";

export const POST = (req: Request) => formAction(req, "/rules", async ({ db, form }) => saveInvestorAlerts(db, form));
