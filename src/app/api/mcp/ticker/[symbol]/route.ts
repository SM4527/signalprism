import { TickerQuery, buildTicker } from "@/lib/mcp/build";
import { mcpGet } from "@/lib/mcp/route";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await params;
  return mcpGet(req, TickerQuery, ({ db, query }) => buildTicker(db, symbol, new Date(), query.source));
}
