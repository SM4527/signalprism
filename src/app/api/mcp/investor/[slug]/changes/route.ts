import { InvestorChangesQuery, buildInvestorChanges } from "@/lib/mcp/build";
import { mcpGet } from "@/lib/mcp/route";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return mcpGet(req, InvestorChangesQuery, ({ db, query }) => buildInvestorChanges(db, slug, query));
}
