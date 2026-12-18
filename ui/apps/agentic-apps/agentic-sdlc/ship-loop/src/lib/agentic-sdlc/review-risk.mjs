import { docsOnly } from "./review-approval.mjs";

const riskAreas = [
  { label: "CI or deployment", pattern: /(?:^\.github\/workflows\/|(?:^|\/)(?:charts?|helm|k8s|kubernetes|deployments?|terraform)\/|(?:^|\/)Dockerfile(?:\.|$)|\.tf(?:\.json)?$)/i },
  { label: "access control", pattern: /(?:^|\/)(?:auth|authn|authz|authentication|authorization|rbac|permissions|policies)(?:[/.]|$)/i },
  { label: "data migration", pattern: /(?:^|\/)migrations?\//i },
  { label: "dependencies", pattern: /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|requirements(?:-[^/]+)?\.txt|uv\.lock|poetry\.lock|go\.(?:mod|sum)|Cargo\.(?:toml|lock))$/i },
];

/** @type {Record<import("./review-ci.mjs").ReviewCi | "required-passing", string>} */
const ciLabels = {
  passing: "no failures in reported CI",
  "required-passing": "required CI checks passed",
  failing: "CI reports a failure on this commit",
  pending: "CI checks are pending",
  unreported: "no successful CI results reported",
  unavailable: "CI evidence unavailable",
};

const grades = [
  ["🟢", "Minimal"], ["🟢", "Low"], ["🟡", "Moderate"], ["🟠", "High"], ["🔴", "Very high"],
];

/**
 * @param {Awaited<ReturnType<import("@octokit/rest").Octokit["pulls"]["listFiles"]>>["data"]} files
 * @param {"complete" | "incomplete"} verification
 * @param {number} openFindings
 * @param {import("./review-ci.mjs").ReviewCi | "required-passing"} ci
 */
export function mergeRiskSummary(files, verification, openFindings, ci) {
  const documentation = docsOnly(files);
  // Both names matter when a rename moves configuration out of a protected
  // location. Publish only the category names, never untrusted paths.
  const paths = files.flatMap(file => [file.filename, file.previous_filename ?? ""]);
  const areas = documentation ? [] : riskAreas.filter(area => paths.some(path => area.pattern.test(path)));
  const changedLines = files.reduce((total, file) => total + (Number.isSafeInteger(file.changes) ? file.changes : 0), 0);
  const broad = files.length >= 15 || changedLines >= 500;
  const evidence = [
    openFindings > 0 ? `${openFindings} unresolved finding${openFindings === 1 ? "" : "s"}` : "",
    areas.length ? areas.map(area => area.label).join(", ") + " changes" :
      documentation ? "documentation-only changes" : "",
    broad ? `${files.length} changed files and ${changedLines} changed lines` : "",
    ciLabels[ci],
  ].filter(Boolean).join(" · ");
  if (verification === "incomplete") return `**⚪ Merge risk · Unrated** · ${evidence}`;

  const score = Math.min(5, 1 + Number(!documentation) + Number(areas.length > 0) + Number(broad) +
    2 * Number(openFindings > 0) + 2 * Number(ci === "failing"));
  const [icon, label] = grades[score - 1];
  return `**${icon} Merge risk ${score}/5 · ${label}** · ${evidence}`;
}
