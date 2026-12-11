import { buildInvestor } from "@/lib/mcp/build";
import { mcpGet } from "@/lib/mcp/route";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return mcpGet(req, null, ({ db }) => buildInvestor(db, slug, new Date()));
}
