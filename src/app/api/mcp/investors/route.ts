import { InvestorsQuery, buildInvestors } from "@/lib/mcp/build";
import { mcpGet } from "@/lib/mcp/route";

export const dynamic = "force-dynamic";

export const GET = (req: Request) => mcpGet(req, InvestorsQuery, ({ db, query }) => buildInvestors(db, query, new Date()));
