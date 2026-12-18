import { AllChangesQuery, buildAllChanges } from "@/lib/mcp/build";
import { mcpGet } from "@/lib/mcp/route";

export const dynamic = "force-dynamic";

export const GET = (req: Request) => mcpGet(req, AllChangesQuery, ({ db, query }) => buildAllChanges(db, query));
