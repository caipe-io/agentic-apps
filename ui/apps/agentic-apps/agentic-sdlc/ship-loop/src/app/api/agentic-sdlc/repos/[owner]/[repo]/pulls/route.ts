import { withAgenticSdlcGate } from "@/lib/agentic-sdlc/guard";
import { getPrDashboard } from "@/lib/agentic-sdlc/pr-dashboard";
import { pullNumber } from "@/lib/agentic-sdlc/review-target.mjs";

async function handle(
  req: Request,
  ctx: { params: Promise<{ owner: string; repo: string }> },
) {
  const { owner, repo } = await ctx.params;
  const params = new URL(req.url).searchParams;
  const number = pullNumber(params);
  if (number === 0)
    return Response.json({ error: "invalid_pull_number" }, { status: 400 });
  const value = params.get("state") || "open";
  if (!["open", "closed", "all"].includes(value))
    return Response.json({ error: "invalid_state" }, { status: 400 });
  return Response.json(
    await getPrDashboard(req, owner, repo, value as "open" | "closed" | "all", number),
  );
}
export const GET = withAgenticSdlcGate(handle);
