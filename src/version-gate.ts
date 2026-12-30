/**
 * Version gating for Gitea-version-dependent capabilities.
 *
 * Some MCP tools map to Gitea REST endpoints that only exist from a certain
 * Gitea release. `TOOL_VERSION_GATES` records those minimum versions so
 * `server.ts` can short-circuit a call with a friendly, actionable error
 * instead of surfacing an opaque 404 from an older instance. The registry is
 * pre-filled for the tool pipeline: registering a gated tool later is a matter
 * of wrapping its handler with `withVersionGate("<tool>", handler)`.
 *
 * Gating FAILS OPEN: when the connected server's version cannot be determined
 * (the `/api/v1/version` request failed, or the string does not parse), the
 * call passes through and the server's real API response stays the source of
 * truth. This module is a pure leaf — no I/O, no HTTP (AGENTS.md §2.5).
 */

/** Minimum-version requirement of one tool. */
export interface VersionGate {
  /**
   * Minimum Gitea version that ships the capability, as `X.Y.Z` (the scheme
   * switched from `1.x` to `x.0` after 1.27 — e.g. `29.0.0`).
   */
  minVersion: string;
  /** What the tool needs from the server — shown in the gate message. */
  capability: string;
  /** Concrete alternative path when the connected server is too old. */
  fallback?: string;
}

/**
 * Minimum Gitea version per gated tool. Keys are the snake_case tool names
 * registered (or planned) in `server.ts` — they are contract names shared
 * with the follow-up tool tasks and MUST NOT be renamed.
 *
 * Version evidence (official swagger per release tag,
 * https://raw.githubusercontent.com/go-gitea/gitea/<tag>/templates/swagger/):
 * - 1.24.0: `GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs`
 *   (absent in v1.23.x, present from v1.24.x).
 * - 1.25.0: `GET /repos/{owner}/{repo}/actions/runs/{run}/jobs` and
 *   `DELETE /repos/{owner}/{repo}/actions/runs/{run}` (absent in v1.24.x,
 *   present from v1.25.x).
 * - 28.0.0: repository projects REST API `/repos/{owner}/{repo}/projects`
 *   (absent in v1.27.x, present from v28.x).
 * - 29.0.0: merge queue (`/repos/{owner}/{repo}/pulls/{index}/merge-queue`),
 *   code search (`/search/code`, `/repos/{owner}/{repo}/code/search`),
 *   `POST /repos/{owner}/{repo}/commits/{sha}/cherry-pick`,
 *   `POST /repos/{owner}/{repo}/commits/{sha}/revert`, and
 *   `GET /repos/{owner}/{repo}/pulls/{index}/comments`
 *   (`repoListPullReviewComments` — absent in v1.27.x and v28.5.0, present
 *   from v29.0.0; no PR-wide review-comment list endpoint existed before —
 *   the only pre-29 variant was the per-review
 *   `/repos/{owner}/{repo}/pulls/{index}/reviews/{id}/comments`).
 * `get_file_contents` (`GET /repos/{owner}/{repo}/contents/{filepath}`) is
 * deliberately NOT registered — that endpoint predates 1.22, so no gate
 * applies.
 */
export const TOOL_VERSION_GATES: Record<string, VersionGate> = {
  update_pull_review: {
    minVersion: "29.0.0",
    capability: "editing an existing pull request review",
    fallback: "Submit a fresh review with create_pull_review instead — earlier reviews stay unchanged.",
  },
  resolve_review_comment: {
    minVersion: "1.26.0",
    capability: "resolving a pull request review comment thread",
    fallback: "Post a regular comment recording the resolution instead.",
  },
  reply_review_comment: {
    minVersion: "1.27.0",
    capability: "replying inside a pull request review comment thread",
    fallback: "Post a regular issue comment instead (PR #N == issue #N).",
  },
  list_pull_review_comments: {
    minVersion: "29.0.0",
    capability: "listing all review comments of a pull request over the REST API",
    fallback:
      "Read the review's line comments in the web UI (or via each review's html_url from list_pull_reviews) — the PR-wide list endpoint does not exist on this Gitea version.",
  },
  list_projects: {
    minVersion: "28.0.0",
    capability: "repository project boards (kanban) over the REST API",
    fallback: "Track planning items as issues with milestones instead.",
  },
  get_project: {
    minVersion: "28.0.0",
    capability: "repository project boards (kanban) over the REST API",
    fallback: "Track planning items as issues with milestones instead.",
  },
  add_issue_assignees: {
    minVersion: "1.27.0",
    capability: "bulk-adding issue assignees over the REST API",
    fallback: "Set a single assignee through create_issue / update_issue's assignee field.",
  },
  remove_issue_assignees: {
    minVersion: "1.27.0",
    capability: "removing issue assignees over the REST API",
    fallback: "Clear the assignee through update_issue's assignee field.",
  },
  list_merge_queue: {
    minVersion: "29.0.0",
    capability: "inspecting a branch's merge queue over the REST API",
    fallback: "Merge with merge_pull_request and confirm the result with get_pull_request instead.",
  },
  list_workflow_jobs: {
    minVersion: "1.25.0",
    capability: "listing the jobs of an Actions workflow run",
    fallback: "Use get_action_run for run-level status; per-job detail is unavailable on this Gitea version.",
  },
  get_workflow_job_logs: {
    minVersion: "1.24.0",
    capability: "fetching Actions job logs",
    fallback: "Open the run's html_url from get_action_run to read job logs in the web UI.",
  },
  delete_workflow_run: {
    minVersion: "1.25.0",
    capability: "deleting an Actions workflow run",
    fallback: "cancel_action_run only stops active runs — completed runs cannot be removed on this Gitea version.",
  },
  search_code: {
    minVersion: "29.0.0",
    capability: "code search over the REST API",
    fallback: "Search issue/PR text with search_issues; read file contents from a git clone.",
  },
  cherry_pick_commit: {
    minVersion: "29.0.0",
    capability: "cherry-picking a commit over the REST API",
    fallback: "Cherry-pick locally with git, push the branch, and open a pull request.",
  },
  revert_commit: {
    minVersion: "29.0.0",
    capability: "reverting a commit over the REST API",
    fallback: "Revert locally with git revert, push the branch, and open a pull request.",
  },
};

/**
 * Upper bound for a version string before matching (audit F4): a hostile
 * `/api/v1/version` response can return a megabyte-scale string, and an
 * unanchored scan would then backtrack over it on every gated tool call,
 * blocking the event loop. Longer inputs are truncated before matching.
 */
const MAX_VERSION_LENGTH = 64;

/**
 * Parse a Gitea version string into its leading three numeric segments.
 * Anchored at the string start (`^v?`) so matching stays linear (audit F4):
 * only strings that BEGIN with the version count match — `1.25.0-rc0`,
 * `29.0.0+dev`, `v1.24.0`. A version appearing mid-string no longer matches;
 * real `/api/v1/version` responses never place it there. Returns null when
 * no leading three-segment number is present (fail-open).
 */
export function parseGiteaVersion(raw: string): [number, number, number] | null {
  const match = (raw.length > MAX_VERSION_LENGTH ? raw.slice(0, MAX_VERSION_LENGTH) : raw)
    .match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Whether `current` is strictly below the minimum version. A null,
 * undefined, or unparsable `current` FAILS OPEN (returns false) so an
 * undetectable server version never blocks a call.
 */
export function isVersionBelow(current: string | null | undefined, min: string): boolean {
  const parsedCurrent =
    current === null || current === undefined ? null : parseGiteaVersion(current);
  const parsedMin = parseGiteaVersion(min);
  if (!parsedCurrent || !parsedMin) return false;
  for (let i = 0; i < 3; i++) {
    if (parsedCurrent[i] !== parsedMin[i]) return parsedCurrent[i] < parsedMin[i];
  }
  return false;
}

/**
 * The single-line, AI-actionable message returned for a gated call. Names the
 * tool, the required minimum, the detected version, what the capability is,
 * a concrete alternative when present, and the gitea_status verification path.
 */
export function formatVersionGateMessage(
  toolName: string,
  gate: VersionGate,
  current: string | null,
): string {
  const detected =
    current === null || current === undefined || parseGiteaVersion(current) === null
      ? "an unknown version"
      : current;
  const parts = [
    `${toolName} requires Gitea >= ${gate.minVersion}, but the connected server reports ${detected} (${gate.capability}).`,
  ];
  if (gate.fallback) parts.push(gate.fallback);
  parts.push("Call gitea_status to verify the detected server version.");
  return parts.join(" ");
}
