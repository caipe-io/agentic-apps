import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import { getCollection } from "@/lib/mongodb";
import { reviewBindings } from "./review-bindings";
import { getAgenticSdlcReposCollection } from "./mongo-collections";
import { repositoryContext } from "./review-setup";
import { docsApprovalPilot } from "./review-approval.mjs";
import { reviewWorkspaceLink } from "./review-policy";
import { publish, repoTopic } from "./sse-bus";
import {
  ReviewConflict, reviewScope, reviewSubmission, runReview, type ReviewState,
} from "./review-runtime";

async function invoke(req: Request, input: z.infer<typeof reviewScope> | z.infer<typeof reviewSubmission>) {
  try {
    const [owner, repo] = input.repository.split("/");
    const { client, reader, meta } = await repositoryContext(req, owner, repo);
    const { data: user } = await client.users.getAuthenticated();
    const bindings = await reviewBindings();
    const filter = {
      repo_id: String(meta.id), full_name: meta.full_name,
      owner_sub: reader.user.id, task_id: input.task,
      github_user_id: user.id, github_login: user.login,
      state: "enabled" as const, runtime_version: 1 as const,
    };
    const binding = await bindings.findOne(filter);
    if (!binding?.agent_id || meta.full_name !== input.repository)
      throw new ReviewConflict("No enabled reviewer for this caller, repository and task.");
    const registered = await getAgenticSdlcReposCollection();
    const checkBinding = async () => {
      const [enabled, connected] = await Promise.all([
        bindings.findOne({ ...filter, binding_key: binding.binding_key, enabled_at: binding.enabled_at }),
        registered.findOne({ repo_id: filter.repo_id, offboarded_at: null }),
      ]);
      if (!enabled || !connected) throw new ReviewConflict("Review connection changed.");
    };
    const { repository, task, number, head } = input;
    const result = await runReview({
      scope: { repository, task, number, head }, client,
      states: await getCollection<ReviewState>("sdlc_pr_review_state"),
      bindingKey: binding.binding_key, repoId: filter.repo_id, userId: user.id,
      checkBinding,
      approvalPilot: docsApprovalPilot(meta.full_name, user.login, process.env.AGENTIC_SDLC_DOCS_APPROVAL_PILOT),
      footer: (reviewKey) => reviewWorkspaceLink(
        process.env.AGENTIC_SDLC_REVIEW_WORKSPACE_URL, meta.full_name, { number, reviewKey },
      ),
    }, "plan" in input ? input : undefined);
    if ("status" in result && result.status === "quiet")
      publish(repoTopic(filter.repo_id), { event: "review_completed", data: {} });
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
  } catch (error) {
    // Octokit errors can contain request headers, source or comment bodies.
    const reason = error instanceof ReviewConflict ? error.message : "Review operation unavailable. Refresh the plan before retrying.";
    return { isError: true, content: [{ type: "text" as const, text: reason }] };
  }
}

export function registerReviewTools(server: McpServer, req: Request) {
  server.registerTool("sdlc_review_plan", {
    description: "Select changed and reverted paths for an enabled repository review and load outstanding findings. Signals the first review with an eyes reaction.",
    inputSchema: reviewScope, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, input => invoke(req, input));
  server.registerTool("sdlc_submit_review", {
    description: "Record completed inspection and submit qualifying feedback. A deployment-approved docs pilot may approve when the runtime verifies current checks. Omit report only to reconcile a pending write.",
    inputSchema: reviewSubmission, annotations: { readOnlyHint: false, destructiveHint: true },
  }, input => invoke(req, input));
}
