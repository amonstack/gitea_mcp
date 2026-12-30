/**
 * GitLabClient — REST client wrapping the GitLab API v4 (`/api/v4`),
 * parallel to `GiteaClient` (issue #84).
 *
 * Design contract:
 * - Same public method surface as `GiteaClient` (identical names, parameter
 *   lists, and declared return types) so `server.ts` can hold either client
 *   behind one union type. Response bodies are passed through in GitLab's
 *   native JSON shape — handlers serialize whole responses — while the
 *   declared types carry the shared tool contract; field-level differences
 *   (GitLab `iid`/`web_url` vs Gitea `number`/`html_url`) are documented in
 *   the README instead of being silently rewritten.
 * - Per-resource addressing follows the GitLab REST API v4 rules: projects
 *   are addressed by URL-encoded path (`owner%2Frepo`), issues and merge
 *   requests by project-scoped `iid`, milestones and pipelines by ID,
 *   releases by `tag_name`, and wiki pages by URL-encoded `slug`.
 * - Reuses the platform-independent candidate state machine from
 *   `credentials.ts` (pick/mark/summarize), with GitLab candidates carrying
 *   the documented `bearer` scheme (`Authorization: Bearer <token>`).
 * - Tier-gated operations (issue blocking/dependency link types require
 *   GitLab Premium/Ultimate) fail through `requestTierGated`: a runtime 403
 *   on such an endpoint while a credential is already active becomes a typed
 *   `GitLabTierError` — never a raw API error, and never an auth retry that
 *   would burn a working candidate.
 * - Operations without any GitLab REST API v4 counterpart fail with a typed
 *   `GitLabUnsupportedError` instead of a raw API error. There is also
 *   deliberately NO multipart-upload path (unlike `GiteaClient`): GitLab has
 *   no attachment API, so request bodies are always JSON and no file data
 *   can ever enter a request.
 *
 * SECURITY (AGENTS.md §4): the secret is confined to `CandidateCredential`
 * and rides only inside the `Authorization` header — never in a query string
 * (`?private_token=` is forbidden), never logged, never interpolated into
 * error messages. Diagnostics go through `getCredentialStatus()` →
 * `summarizeCandidates` (redacted).
 */

import {
  type CandidateCredential,
  type CandidateSummary,
  buildAuthHeader,
  pickNextAttempt,
  markAttemptFailed,
  markAttemptSucceeded,
  findActiveCandidateIndex,
  summarizeCandidates,
} from "./credentials.js";
import type {
  ActionWorkflowJob,
  ActionWorkflowJobsResponse,
  ActionWorkflowRun,
  ActionWorkflowRunsResponse,
  Attachment,
  Branch,
  CheckIssueBlockedParams,
  CherryPickCommitParams,
  CodeSearchResults,
  Comment,
  CommitWriteResult,
  Compare,
  CompareCommitsParams,
  ContentsEntry,
  CreateBranchParams,
  CreateIssueParams,
  CreateLabelParams,
  CreateMilestoneParams,
  CreatePullRequestParams,
  CreatePullReviewParams,
  CreateReleaseParams,
  CreateWikiPageParams,
  ForkRepoParams,
  GetFileContentsParams,
  GetProjectParams,
  Issue,
  IssueBlockedResult,
  IssueDependencyTargetParams,
  Label,
  ListActionRunsParams,
  ListBranchesParams,
  ListIssueDependenciesParams,
  ListIssuesParams,
  ListMergeQueueParams,
  ListPullRequestsParams,
  ListPullReviewsParams,
  ListPullReviewCommentsParams,
  ListProjectsParams,
  ListReleasesParams,
  ListTopicsParams,
  ListWikiPagesParams,
  ListWorkflowJobsParams,
  MergePullRequestParams,
  MergeQueueEntry,
  Milestone,
  Project,
  PullCommit,
  PullFile,
  PullRequest,
  PullReview,
  PullReviewComment,
  Release,
  ReplaceTopicsParams,
  RevertCommitParams,
  Repo,
  ResolveReviewCommentParams,
  ReplyReviewCommentParams,
  SearchCodeParams,
  SearchIssuesParams,
  TopicList,
  UpdateIssueParams,
  UpdateLabelParams,
  UpdateMilestoneParams,
  UpdatePullRequestParams,
  UpdatePullReviewParams,
  UpdateReleaseParams,
  UpdateRepoParams,
  UpdateWikiPageParams,
  User,
  WikiPage,
  WikiPageMeta,
  WikiRevisionList,
} from "./gitea-client.js";

/**
 * Thrown before any fetch when no baseUrl is configured — the GitLab-worded
 * counterpart of `NotConfiguredError` (whose message names the Gitea tool).
 */
export class GitLabNotConfiguredError extends Error {
  constructor() {
    super(
      "GitLab connection is not configured. Use the configure_gitlab tool to set base_url/owner/repo/username, or set GITLAB_BASE_URL / GITLAB_TOKEN and restart.",
    );
    this.name = "GitLabNotConfiguredError";
  }
}

/**
 * GitLab API failure with typed `status`/`body` so callers can branch on
 * `err.status` without substring-matching the message (AGENTS.md §2.3).
 */
export class GitLabApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly statusText: string,
    public readonly body: string,
  ) {
    super(`GitLab API error (${status}): ${body || statusText}`);
    this.name = "GitLabApiError";
  }
}

/**
 * The operation requires GitLab Premium/Ultimate and the instance rejected
 * it — the blocking issue link types (`blocks`, `is_blocked_by`) are not
 * available on GitLab Free.
 */
export class GitLabTierError extends Error {
  constructor(operation: string) {
    super(
      `${operation} requires GitLab Premium or Ultimate (tier-gated): the issue blocking/dependency link types (blocks, is_blocked_by) are not available on GitLab Free, and this instance rejected the operation.`,
    );
    this.name = "GitLabTierError";
  }
}

/** The operation has no GitLab REST API v4 counterpart. */
export class GitLabUnsupportedError extends Error {
  constructor(operation: string, reason: string) {
    super(`${operation} is not supported on GitLab: ${reason}`);
    this.name = "GitLabUnsupportedError";
  }
}

export interface GitLabConfig {
  baseUrl?: string;
  token?: string;
  candidates?: CandidateCredential[];
}

/** GitLab member record (subset) — used for username → ID resolution. */
interface GitLabMember {
  id: number;
  username: string;
}

/** GitLab project record (subset) — topics/default_branch/name/description. */
interface GitLabProject {
  id: number;
  name?: string;
  description?: string;
  default_branch?: string;
  topics?: string[];
}

/** GitLab issue-link record — the linked issue plus the relationship fields. */
interface GitLabIssueLink {
  issue_link_id?: number;
  link_type?: string;
  iid?: number;
  project_id?: number;
  state?: string;
}

/**
 * GitLab merge-request approvals payload (subset) — returned by
 * GET/POST `.../merge_requests/:iid/approvals` and POST `.../approve`.
 * Each `approved_by` entry carries the approver's user record.
 */
interface GitLabApprovals {
  approved?: boolean;
  approvals_required?: number;
  approvals_left?: number;
  approved_by?: { user: User }[];
}

/** GitLab merge-request note (subset). `system: true` notes are GitLab's audit trail, not user reviews. */
interface GitLabMrNote {
  id: number;
  body: string;
  author: User;
  system?: boolean;
  /** Diff-anchored notes carry the file path; plain notes have none. */
  path?: string;
  created_at?: string;
  updated_at?: string;
}

/** GitLab merge-request `diff_refs` — the three SHAs a line-comment position requires. */
interface GitLabDiffRefs {
  base_sha: string;
  start_sha: string;
  head_sha: string;
}

/** GitLab discussion record (subset) — the wrapper around MR line comments. */
interface GitLabDiscussion {
  id?: string | number;
  notes?: GitLabMrNote[];
}

/** GitLab repository file record — `GET /projects/:id/repository/files/:file_path`. */
interface GitLabFileContents {
  file_name?: string;
  file_path?: string;
  size?: number;
  encoding?: string;
  content?: string;
  content_sha256?: string;
  ref?: string;
  blob_id?: string;
  commit_id?: string;
  last_commit_id?: string;
}

/** GitLab `scope=blobs` search hit — `GET /projects/:id/search`. */
interface GitLabBlobSearchHit {
  basename?: string;
  data?: string;
  path?: string;
  filename?: string;
  id?: string;
  ref?: string;
  startline?: number;
  project_id?: number;
}

/** GitLab commit record (subset) — response of the cherry-pick/revert endpoints. */
interface GitLabCommit {
  id?: string;
  web_url?: string;
  title?: string;
  message?: string;
  author_name?: string;
  author_email?: string;
  authored_date?: string;
  committer_name?: string;
  committer_email?: string;
  committed_date?: string;
}

/**
 * Upper bound for the client-side pagination loop in `checkIssueBlocked` —
 * the loop MUST terminate even if the server keeps returning full pages.
 */
const MAX_LINK_PAGES = 100;

/** Upper bound for a successful response body: 10 MiB (audit F5). */
const MAX_SUCCESS_BODY_BYTES = 10 * 1024 * 1024;
/** Upper bound for the error body carried in a `GitLabApiError` message: 64 KiB (audit F5). */
const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Fixed placeholder replacing an oversized error body (the HTTP status stays in the message). */
const ERROR_BODY_OVERFLOW_PLACEHOLDER = "(error body omitted: over the 64 KiB error-body cap)";

/**
 * Read a response body as text under a byte cap (audit F5): a hostile server
 * can stream an arbitrarily large body, and an unbounded `response.text()`
 * would materialize it in memory — and, for error bodies, echo it verbatim
 * to the MCP client through the thrown `GitLabApiError`. Real responses are
 * read incrementally and abandoned as soon as the cap would be exceeded;
 * request mocks that only implement `text()` are capped after the read. On
 * overflow the caller picks the behavior: success bodies throw the fixed
 * overflow error; error bodies degrade to the fixed placeholder so the HTTP
 * status stays informative.
 */
async function readBodyText(
  response: Pick<Response, "body" | "text">,
  maxBytes: number,
  overflowBehavior: "throw" | "placeholder",
  overflowMessage: string,
): Promise<string> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) {
      if (overflowBehavior === "throw") throw new Error(overflowMessage);
      return overflowMessage;
    }
    return text;
  }
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (received + value.byteLength > maxBytes) {
      // Release the connection — never pull the remaining oversized body.
      try {
        await reader.cancel();
      } catch {
        // Best-effort cleanup while discarding an oversized body.
      }
      if (overflowBehavior === "throw") throw new Error(overflowMessage);
      return overflowMessage;
    }
    received += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text;
}

export class GitLabClient {
  private baseUrl: string | null;
  private candidates: CandidateCredential[];

  constructor(config: GitLabConfig = {}) {
    this.baseUrl = config.baseUrl ? GitLabClient.normalizeBaseUrl(config.baseUrl) : null;
    this.candidates = GitLabClient.initCandidates(config);
  }

  // ── Connection management ──

  /**
   * Atomically replace the connection state. Candidates are defensive-copied
   * and their state machine fully reset (back to `pending`) so an old host's
   * active candidate can never send its old token to a new host.
   */
  configure(params: { baseUrl?: string; candidates?: CandidateCredential[] }): void {
    if (params.baseUrl !== undefined) {
      this.baseUrl = GitLabClient.normalizeBaseUrl(params.baseUrl);
    }
    if (params.candidates !== undefined) {
      this.candidates = params.candidates.map((c) => ({
        ...c,
        status: "pending" as const,
        nextSchemeIndex: 0,
        activeScheme: undefined,
        lastError: undefined,
        lastTriedScheme: undefined,
      }));
    }
  }

  isConfigured(): boolean {
    return this.baseUrl !== null;
  }

  getBaseUrl(): string | null {
    return this.baseUrl;
  }

  /**
   * Snapshot of the credential state machine — for the `gitlab_status` tool.
   * Secrets are never included; only `secretPresent: boolean` and a masked
   * `username`. See `summarizeCandidates` in `credentials.ts`.
   */
  getCredentialStatus(): {
    configured: boolean;
    baseUrl: string | null;
    candidates: CandidateSummary[];
    activeIndex: number | null;
    totalCandidates: number;
  } {
    return {
      configured: this.baseUrl !== null,
      baseUrl: this.baseUrl,
      candidates: summarizeCandidates(this.candidates),
      activeIndex: findActiveCandidateIndex(this.candidates),
      totalCandidates: this.candidates.length,
    };
  }

  // ── Request core ──

  private static normalizeBaseUrl(raw: string): string {
    // Parse-and-rebuild, mirroring GiteaClient.normalizeBaseUrl (audit F3):
    // an http/https allowlist plus a rebuild from protocol//host/path strips
    // any `user:password@` userinfo, so a credentialed value pasted into
    // GITLAB_BASE_URL can never surface its secret through `gitlab_status` /
    // `configure_gitlab` output — tokens belong in GITLAB_REPO_URL or the
    // credential chain. Unlike the Gitea twin, the parse-failure message
    // never echoes the raw value: an unparseable URL cannot be sanitized,
    // and it may carry embedded credentials.
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("Invalid GitLab baseUrl: expected an absolute http(s) URL.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`GitLab baseUrl must use http or https, got: ${parsed.protocol}`);
    }
    let path = parsed.pathname;
    while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    return `${parsed.protocol}//${parsed.host}${path === "/" ? "" : path}`;
  }

  private static initCandidates(config: GitLabConfig): CandidateCredential[] {
    if (config.candidates && config.candidates.length > 0) {
      // Defensive copy so external mutation cannot desync the state machine.
      return config.candidates.map((c) => ({ ...c }));
    }
    if (config.token) {
      return [
        {
          source: "env",
          secret: config.token,
          schemes: ["bearer"],
          status: "pending",
          nextSchemeIndex: 0,
        },
      ];
    }
    return [];
  }

  private async doRequest<T>(
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
    authHeader: string | null,
    responseKind: "json" | "text" = "json",
  ): Promise<T> {
    if (this.baseUrl === null) throw new GitLabNotConfiguredError();
    const url = new URL(`${this.baseUrl}/api/v4${path}`).href;
    const headers: Record<string, string> = {
      Accept: responseKind === "text" ? "text/plain" : "application/json",
    };
    if (authHeader) headers["Authorization"] = authHeader;

    // Unlike GiteaClient there is deliberately NO multipart branch: GitLab
    // has no attachment API, the attachment tools fail with a typed error
    // before any request, and request bodies are always JSON — so no file
    // data can ever enter a request here.
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const response = await fetch(url, init);
    return this.parseResponse<T>(response, responseKind);
  }

  private async parseResponse<T>(response: Response, responseKind: "json" | "text" = "json"): Promise<T> {
    if (!response.ok) {
      const errorText = await readBodyText(
        response,
        MAX_ERROR_BODY_BYTES,
        "placeholder",
        ERROR_BODY_OVERFLOW_PLACEHOLDER,
      ).catch(() => "");
      throw new GitLabApiError(response.status, response.statusText, errorText);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await readBodyText(
      response,
      MAX_SUCCESS_BODY_BYTES,
      "throw",
      `GitLab API response too large: the body exceeds the ${MAX_SUCCESS_BODY_BYTES} byte cap (status ${response.status}).`,
    );
    if (!text) {
      return undefined as T;
    }
    // Text-mode endpoints (the job trace is a plain log blob, not JSON) hand
    // the body back verbatim — no JSON.parse, no envelope.
    if (responseKind === "text") {
      return text as T;
    }
    return JSON.parse(text) as T;
  }

  /**
   * Send one request, iterating the candidate × scheme list on 401/403 the
   * same way `GiteaClient.request` does: an active candidate is reused
   * without probing, anonymous requests go out header-less, non-auth errors
   * propagate immediately, and on total exhaustion the last `GitLabApiError`
   * is re-thrown so the caller sees the underlying status/body.
   */
  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    options?: { responseKind?: "json" | "text" },
  ): Promise<T> {
    const responseKind = options?.responseKind ?? "json";
    // The unconfigured guard lives in `doRequest` (single choke point) —
    // `request` immediately delegates into it.

    const activeIdx = findActiveCandidateIndex(this.candidates);
    if (activeIdx !== null) {
      const active = this.candidates[activeIdx];
      const scheme = active.activeScheme ?? active.schemes[0];
      return this.doRequest<T>(method, path, body, buildAuthHeader(active, scheme), responseKind);
    }

    if (this.candidates.length === 0) {
      return this.doRequest<T>(method, path, body, null, responseKind);
    }

    let lastError: GitLabApiError | null = null;
    while (true) {
      const attempt = pickNextAttempt(this.candidates);
      if (!attempt) {
        if (lastError) throw lastError;
        throw new GitLabApiError(0, "", "all credential candidates exhausted");
      }
      const candidate = this.candidates[attempt.candidateIndex];
      try {
        const result = await this.doRequest<T>(
          method,
          path,
          body,
          buildAuthHeader(candidate, attempt.scheme),
          responseKind,
        );
        markAttemptSucceeded(this.candidates, attempt.candidateIndex, attempt.scheme);
        return result;
      } catch (err) {
        if (err instanceof GitLabApiError && (err.status === 401 || err.status === 403)) {
          markAttemptFailed(this.candidates, attempt.candidateIndex, `${err.status}`);
          lastError = err;
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Run a tier-gated issue-links request. GitLab Free rejects the blocking
   * link types at runtime; when a credential is ALREADY active (it
   * previously succeeded on this instance), such a 403 is a tier limit —
   * not an auth problem — so it becomes a typed `GitLabTierError` instead of
   * the retry loop's raw re-throw (which would also have burned the working
   * candidate list). Without a prior active credential the error propagates
   * unchanged so normal auth probing still applies.
   */
  private async requestTierGated<T>(
    operation: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const hadActive = findActiveCandidateIndex(this.candidates) !== null;
    try {
      return await this.request<T>(method, path, body);
    } catch (err) {
      if (hadActive && err instanceof GitLabApiError && err.status === 403) {
        throw new GitLabTierError(operation);
      }
      throw err;
    }
  }

  // ── Addressing helpers ──

  /** URL-encoded project path (`owner%2Frepo`) — GitLab project addressing. */
  private static projectPath(owner: string, repo: string): string {
    return encodeURIComponent(`${owner}/${repo}`);
  }

  private static p(owner: string, repo: string): string {
    return `/projects/${GitLabClient.projectPath(owner, repo)}`;
  }

  /** Serialize optional query parameters, dropping undefined values. */
  private static qs(params: Record<string, string | number | boolean | undefined>): string {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) searchParams.set(key, String(value));
    }
    const query = searchParams.toString();
    return query ? `?${query}` : "";
  }

  /** Gitea issue state vocabulary → GitLab (`open` → `opened`; `all` → no filter). */
  private static issueState(state: "open" | "closed" | "all" | undefined): string | undefined {
    if (state === "open") return "opened";
    if (state === "closed") return "closed";
    return undefined;
  }

  /** GitLab milestone dates are `YYYY-MM-DD`; Gitea's `due_on` is ISO 8601. */
  private static toDateOnly(iso: string): string {
    return iso.slice(0, 10);
  }

  /**
   * Resolve Gitea-style label IDs to GitLab label names (GitLab issue/MR
   * label parameters take comma-separated NAMES). Throws an explicit error
   * naming the unknown ID instead of letting the API reject the whole call.
   */
  private async resolveLabelNames(owner: string, repo: string, ids: number[]): Promise<string> {
    const all = await this.request<Label[]>("GET", `${GitLabClient.p(owner, repo)}/labels`);
    const byId = new Map(all.map((l) => [l.id, l.name]));
    const names = ids.map((id) => {
      const name = byId.get(id);
      if (name === undefined) {
        throw new GitLabApiError(
          400,
          "Bad Request",
          `label id ${id} not found in project ${owner}/${repo}`,
        );
      }
      return name;
    });
    return names.join(",");
  }

  /**
   * Resolve a username to a GitLab user ID through the project members API
   * (`GET /projects/:id/members/all?query=`, exact-match on `username`).
   * GitLab issue/MR assignee parameters take numeric IDs, not usernames.
   */
  private async resolveMemberId(owner: string, repo: string, username: string): Promise<number> {
    const path = `${GitLabClient.p(owner, repo)}/members/all${GitLabClient.qs({ query: username })}`;
    const members = await this.request<GitLabMember[]>("GET", path);
    const exact = members.find((m) => m.username === username);
    if (!exact) {
      throw new GitLabApiError(
        400,
        "Bad Request",
        `assignee '${username}' is not a member of project ${owner}/${repo}`,
      );
    }
    return exact.id;
  }

  private async resolveAssigneeIds(
    owner: string,
    repo: string,
    assignee?: string,
    assignees?: string[],
  ): Promise<{ assignee_id?: number; assignee_ids?: number[] }> {
    if (assignees && assignees.length > 0) {
      const ids = await Promise.all(assignees.map((u) => this.resolveMemberId(owner, repo, u)));
      return { assignee_ids: ids };
    }
    if (assignee) {
      return { assignee_id: await this.resolveMemberId(owner, repo, assignee) };
    }
    return {};
  }

  /**
   * Map the issue's current label NAMES to real project label objects
   * (`Label[]` contract of the Gitea-shaped return type) after a label
   * mutation.
   */
  private async currentIssueLabels(
    owner: string,
    repo: string,
    index: number,
  ): Promise<Label[]> {
    const issue = await this.request<Issue>("GET", `${GitLabClient.p(owner, repo)}/issues/${index}`);
    const names = new Set(Array.isArray(issue.labels) ? issue.labels.map((l) => String(l)) : []);
    if (names.size === 0) return [];
    const all = await this.request<Label[]>("GET", `${GitLabClient.p(owner, repo)}/labels?per_page=100`);
    return all.filter((l) => names.has(l.name));
  }

  // ── Issues ──

  async listIssues(params: ListIssuesParams): Promise<Issue[]> {
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/issues` +
      GitLabClient.qs({
        state: GitLabClient.issueState(params.state),
        labels: params.labels,
        page: params.page,
        per_page: params.limit,
      });
    return this.request<Issue[]>("GET", path);
  }

  async getIssue(owner: string, repo: string, index: number): Promise<Issue> {
    return this.request<Issue>("GET", `${GitLabClient.p(owner, repo)}/issues/${index}`);
  }

  async createIssue(params: CreateIssueParams): Promise<Issue> {
    const assignees = await this.resolveAssigneeIds(params.owner, params.repo, params.assignee, params.assignees);
    const body: Record<string, unknown> = {
      title: params.title,
      description: params.body,
      ...assignees,
      milestone_id: params.milestone,
    };
    if (params.labels && params.labels.length > 0) {
      body.labels = await this.resolveLabelNames(params.owner, params.repo, params.labels);
    }
    return this.request<Issue>(
      "POST",
      `${GitLabClient.p(params.owner, params.repo)}/issues`,
      body,
    );
  }

  async updateIssue(params: UpdateIssueParams): Promise<Issue> {
    const assignees = await this.resolveAssigneeIds(params.owner, params.repo, params.assignee, params.assignees);
    const body: Record<string, unknown> = {
      title: params.title,
      description: params.body,
      ...assignees,
      milestone_id: params.milestone,
      state_event:
        params.state === "closed" ? "close" : params.state === "open" ? "reopen" : undefined,
    };
    if (params.labels && params.labels.length > 0) {
      body.labels = await this.resolveLabelNames(params.owner, params.repo, params.labels);
    }
    if (Object.values(body).every((v) => v === undefined)) {
      throw new GitLabApiError(
        400,
        "Bad Request",
        "GitLab issue updates require at least one field to change",
      );
    }
    return this.request<Issue>(
      "PUT",
      `${GitLabClient.p(params.owner, params.repo)}/issues/${params.index}`,
      body,
    );
  }

  async deleteIssue(owner: string, repo: string, index: number): Promise<void> {
    await this.request("DELETE", `${GitLabClient.p(owner, repo)}/issues/${index}`);
  }

  // ── Issue assignees (bulk add/remove) ──

  /**
   * Bulk-assign users to an issue. GitLab issue edits take numeric member IDs,
   * so each username resolves through the project members API first, then the
   * issue is edited with `add_assignee_ids` (additive — current assignees are
   * kept). GitLab merge requests carry their own assignees, but the tool
   * contract addresses the issue `iid` (on Gitea the endpoint covers PRs too;
   * on GitLab a PR's assignees are edited through update_pull_request).
   */
  async addIssueAssignees(owner: string, repo: string, index: number, assignees: string[]): Promise<Issue> {
    const ids = await Promise.all(assignees.map((u) => this.resolveMemberId(owner, repo, u)));
    return this.request<Issue>(
      "PUT",
      `${GitLabClient.p(owner, repo)}/issues/${index}`,
      { add_assignee_ids: ids },
    );
  }

  /** Bulk-unassign users from an issue via `remove_assignee_ids`. */
  async removeIssueAssignees(owner: string, repo: string, index: number, assignees: string[]): Promise<Issue> {
    const ids = await Promise.all(assignees.map((u) => this.resolveMemberId(owner, repo, u)));
    return this.request<Issue>(
      "PUT",
      `${GitLabClient.p(owner, repo)}/issues/${index}`,
      { remove_assignee_ids: ids },
    );
  }

  async searchIssues(params: SearchIssuesParams): Promise<Issue[]> {
    if (params.labels !== undefined) {
      throw new GitLabUnsupportedError(
        "search_issues with a labels filter",
        "the GitLab search API (GET /search) has no labels parameter",
      );
    }
    if (!params.query) {
      throw new GitLabUnsupportedError(
        "search_issues without a query",
        "the GitLab search API requires the `search` parameter",
      );
    }
    const scope = params.type === "pulls" ? "merge_requests" : "issues";
    const path =
      "/search" +
      GitLabClient.qs({
        scope,
        search: params.query,
        state: GitLabClient.issueState(params.state),
        page: params.page,
        per_page: params.limit,
      });
    return this.request<Issue[]>("GET", path);
  }

  // ── Issue dependencies / blocks (GitLab issue links) ──
  //
  // GitLab models dependencies as two-way issue links with a `link_type`
  // (`relates_to` / `blocks` / `is_blocked_by`). The list endpoint returns
  // each linked issue with `link_type` relative to the queried issue, so
  // `is_blocked_by` entries are the dependencies (blockers) and `blocks`
  // entries are the issues this issue blocks. All blocking link types are
  // Premium/Ultimate-gated → `requestTierGated`.

  private async listIssueLinks(
    params: ListIssueDependenciesParams,
  ): Promise<GitLabIssueLink[]> {
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/issues/${params.index}/links` +
      GitLabClient.qs({ page: params.page, per_page: params.limit });
    return this.requestTierGated<GitLabIssueLink[]>(
      "Issue dependency/block operations",
      "GET",
      path,
    );
  }

  private async findLink(
    params: IssueDependencyTargetParams,
    linkType: string,
  ): Promise<GitLabIssueLink> {
    const links = await this.listIssueLinks({ owner: params.owner, repo: params.repo, index: params.index });
    let depProjectId: number | undefined;
    if (params.depOwner !== undefined || params.depRepo !== undefined) {
      const depOwner = params.depOwner ?? params.owner;
      const depRepo = params.depRepo ?? params.repo;
      const dep = await this.request<GitLabProject>(
        "GET",
        GitLabClient.p(depOwner, depRepo),
      );
      depProjectId = dep.id;
    }
    // When a cross-project target was specified, the project ID must match —
    // a lenient iid-only fallback could delete a different project's link.
    const match = links.find(
      (l) =>
        l.link_type === linkType &&
        l.iid === params.depIndex &&
        (depProjectId === undefined || l.project_id === depProjectId),
    );
    if (!match?.issue_link_id) {
      throw new GitLabApiError(
        404,
        "Not Found",
        `no '${linkType}' link to issue #${params.depIndex} on issue ${params.owner}/${params.repo}#${params.index}`,
      );
    }
    return match;
  }

  private async addIssueLink(
    params: IssueDependencyTargetParams,
    linkType: string,
  ): Promise<Issue> {
    const depOwner = params.depOwner ?? params.owner;
    const depRepo = params.depRepo ?? params.repo;
    await this.requestTierGated<Issue>(
      "Issue dependency/block operations",
      "POST",
      `${GitLabClient.p(params.owner, params.repo)}/issues/${params.index}/links`,
      {
        target_project_id: GitLabClient.projectPath(depOwner, depRepo),
        target_issue_iid: params.depIndex,
        link_type: linkType,
      },
    );
    // Keep the documented contract: return the issue on which the
    // relationship was created (the dependent for dependencies, the blocker
    // for blocks).
    return this.getIssue(params.owner, params.repo, params.index);
  }

  private async removeIssueLink(params: IssueDependencyTargetParams, linkType: string): Promise<Issue> {
    const link = await this.findLink(params, linkType);
    await this.requestTierGated(
      "Issue dependency/block operations",
      "DELETE",
      `${GitLabClient.p(params.owner, params.repo)}/issues/${params.index}/links/${encodeURIComponent(String(link.issue_link_id))}`,
    );
    return this.getIssue(params.owner, params.repo, params.index);
  }

  async listIssueDependencies(params: ListIssueDependenciesParams): Promise<Issue[]> {
    const links = await this.listIssueLinks(params);
    return links.filter((l) => l.link_type === "is_blocked_by") as unknown as Issue[];
  }

  async addIssueDependency(params: IssueDependencyTargetParams): Promise<Issue> {
    return this.addIssueLink(params, "is_blocked_by");
  }

  async removeIssueDependency(params: IssueDependencyTargetParams): Promise<Issue> {
    return this.removeIssueLink(params, "is_blocked_by");
  }

  async listIssueBlocks(params: ListIssueDependenciesParams): Promise<Issue[]> {
    const links = await this.listIssueLinks(params);
    return links.filter((l) => l.link_type === "blocks") as unknown as Issue[];
  }

  async addIssueBlock(params: IssueDependencyTargetParams): Promise<Issue> {
    return this.addIssueLink(params, "blocks");
  }

  async removeIssueBlock(params: IssueDependencyTargetParams): Promise<Issue> {
    return this.removeIssueLink(params, "blocks");
  }

  async checkIssueBlocked(params: CheckIssueBlockedParams): Promise<IssueBlockedResult> {
    const pageSize = 100;
    const dependencies: Issue[] = [];

    for (let page = 1; page <= MAX_LINK_PAGES; page++) {
      const deps = await this.listIssueDependencies({ ...params, page, limit: pageSize });
      dependencies.push(...deps);
      if (deps.length < pageSize) break;
    }

    const blockers = dependencies.filter((dep) => dep.state !== "closed");
    return {
      index: params.index,
      blocked: blockers.length > 0,
      blockers,
      total_dependencies: dependencies.length,
      open_blockers: blockers.length,
    };
  }

  // ── Comments (GitLab issue notes) ──

  async listComments(owner: string, repo: string, index: number): Promise<Comment[]> {
    // GitLab defaults to newest-first; Gitea returns oldest-first — keep the
    // documented ordering contract with explicit sort parameters.
    const path =
      `${GitLabClient.p(owner, repo)}/issues/${index}/notes` +
      GitLabClient.qs({ sort: "asc", order_by: "created_at" });
    return this.request<Comment[]>("GET", path);
  }

  async createComment(owner: string, repo: string, index: number, body: string): Promise<Comment> {
    return this.request<Comment>(
      "POST",
      `${GitLabClient.p(owner, repo)}/issues/${index}/notes`,
      { body },
    );
  }

  async updateComment(owner: string, repo: string, id: number, _body: string): Promise<Comment> {
    void _body;
    throw new GitLabUnsupportedError(
      "update_comment",
      "GitLab notes are addressed per-issue (/projects/:id/issues/:issue_iid/notes/:note_id) and this tool carries no issue number, so a note cannot be modified by global ID",
    );
  }

  async deleteComment(owner: string, repo: string, id: number): Promise<void> {
    void owner;
    void repo;
    void id;
    throw new GitLabUnsupportedError(
      "delete_comment",
      "GitLab notes are addressed per-issue (/projects/:id/issues/:issue_iid/notes/:note_id) and this tool carries no issue number, so a note cannot be deleted by global ID",
    );
  }

  // ── Issue attachments (no GitLab counterpart) ──

  async createIssueAttachment(
    owner: string,
    repo: string,
    index: number,
    file: { data: Uint8Array<ArrayBuffer>; name: string },
    name?: string,
  ): Promise<Attachment> {
    void owner;
    void repo;
    void index;
    void file;
    void name;
    throw new GitLabUnsupportedError(
      "create_issue_attachment",
      "GitLab has no REST API for issue attachments",
    );
  }

  async listIssueAttachments(owner: string, repo: string, index: number): Promise<Attachment[]> {
    void owner;
    void repo;
    void index;
    throw new GitLabUnsupportedError(
      "list_issue_attachments",
      "GitLab has no REST API for issue attachments",
    );
  }

  async getIssueAttachment(
    owner: string,
    repo: string,
    index: number,
    attachmentId: number,
  ): Promise<Attachment> {
    void owner;
    void repo;
    void index;
    void attachmentId;
    throw new GitLabUnsupportedError(
      "get_issue_attachment",
      "GitLab has no REST API for issue attachments",
    );
  }

  async editIssueAttachment(
    owner: string,
    repo: string,
    index: number,
    attachmentId: number,
    name: string,
  ): Promise<Attachment> {
    void owner;
    void repo;
    void index;
    void attachmentId;
    void name;
    throw new GitLabUnsupportedError(
      "edit_issue_attachment",
      "GitLab has no REST API for issue attachments",
    );
  }

  async deleteIssueAttachment(
    owner: string,
    repo: string,
    index: number,
    attachmentId: number,
  ): Promise<void> {
    void owner;
    void repo;
    void index;
    void attachmentId;
    throw new GitLabUnsupportedError(
      "delete_issue_attachment",
      "GitLab has no REST API for issue attachments",
    );
  }

  async createIssueCommentAttachment(
    owner: string,
    repo: string,
    commentId: number,
    file: { data: Uint8Array<ArrayBuffer>; name: string },
    name?: string,
  ): Promise<Attachment> {
    void owner;
    void repo;
    void commentId;
    void file;
    void name;
    throw new GitLabUnsupportedError(
      "create_issue_comment_attachment",
      "GitLab has no REST API for issue attachments",
    );
  }

  // ── Labels ──

  async listLabels(owner: string, repo: string, page?: number, limit?: number): Promise<Label[]> {
    const path =
      `${GitLabClient.p(owner, repo)}/labels` +
      GitLabClient.qs({ page, per_page: limit });
    return this.request<Label[]>("GET", path);
  }

  async createLabel(params: CreateLabelParams): Promise<Label> {
    return this.request<Label>("POST", `${GitLabClient.p(params.owner, params.repo)}/labels`, {
      name: params.name,
      color: params.color,
      description: params.description,
    });
  }

  async updateLabel(params: UpdateLabelParams): Promise<Label> {
    if (!params.name && !params.color) {
      throw new GitLabApiError(
        400,
        "Bad Request",
        "GitLab label updates require at least a new name or a color",
      );
    }
    // GitLab renames via `new_name` (PUT /projects/:id/labels/:label_id).
    return this.request<Label>(
      "PUT",
      `${GitLabClient.p(params.owner, params.repo)}/labels/${params.id}`,
      {
        new_name: params.name,
        color: params.color,
        description: params.description,
      },
    );
  }

  async deleteLabel(owner: string, repo: string, id: number): Promise<void> {
    await this.request("DELETE", `${GitLabClient.p(owner, repo)}/labels/${id}`);
  }

  async addIssueLabels(owner: string, repo: string, index: number, labels: string[]): Promise<Label[]> {
    const current = await this.getIssue(owner, repo, index);
    const existing = new Set(
      Array.isArray(current.labels) ? current.labels.map((l) => String(l)) : [],
    );
    const additions = labels.filter((name) => !existing.has(name));
    if (additions.length === 0) {
      return this.currentIssueLabels(owner, repo, index);
    }
    await this.request<Issue>(
      "PUT",
      `${GitLabClient.p(owner, repo)}/issues/${index}`,
      { add_labels: additions.join(",") },
    );
    return this.currentIssueLabels(owner, repo, index);
  }

  async removeIssueLabel(owner: string, repo: string, index: number, id: number): Promise<void> {
    // GitLab removes issue labels by NAME; translate the Gitea-style label ID.
    const all = await this.listLabels(owner, repo);
    const label = all.find((l) => l.id === id);
    if (!label) {
      throw new GitLabApiError(404, "Not Found", `label id ${id} not found in project ${owner}/${repo}`);
    }
    await this.request(
      "PUT",
      `${GitLabClient.p(owner, repo)}/issues/${index}`,
      { remove_labels: label.name },
    );
  }

  async replaceIssueLabels(owner: string, repo: string, index: number, labels: string[]): Promise<Label[]> {
    // `labels` (comma-separated) REPLACES the entire set; empty string clears.
    await this.request<Issue>(
      "PUT",
      `${GitLabClient.p(owner, repo)}/issues/${index}`,
      { labels: labels.join(",") },
    );
    return this.currentIssueLabels(owner, repo, index);
  }

  async clearIssueLabels(owner: string, repo: string, index: number): Promise<void> {
    await this.request("PUT", `${GitLabClient.p(owner, repo)}/issues/${index}`, { labels: "" });
  }

  // ── Milestones ──

  async listMilestones(
    owner: string,
    repo: string,
    state?: string,
    page?: number,
    limit?: number,
  ): Promise<Milestone[]> {
    // GitLab milestone state vocabulary: `active` / `closed`.
    const gitlabState = state === "open" ? "active" : state === "closed" ? "closed" : undefined;
    const path =
      `${GitLabClient.p(owner, repo)}/milestones` +
      GitLabClient.qs({ state: gitlabState, page, per_page: limit });
    return this.request<Milestone[]>("GET", path);
  }

  async getMilestone(owner: string, repo: string, id: number): Promise<Milestone> {
    return this.request<Milestone>("GET", `${GitLabClient.p(owner, repo)}/milestones/${id}`);
  }

  async createMilestone(params: CreateMilestoneParams): Promise<Milestone> {
    return this.request<Milestone>("POST", `${GitLabClient.p(params.owner, params.repo)}/milestones`, {
      title: params.title,
      description: params.description,
      due_date: params.due_on !== undefined ? GitLabClient.toDateOnly(params.due_on) : undefined,
    });
  }

  async updateMilestone(params: UpdateMilestoneParams): Promise<Milestone> {
    const body = {
      title: params.title,
      description: params.description,
      due_date: params.due_on !== undefined ? GitLabClient.toDateOnly(params.due_on) : undefined,
      state_event:
        params.state === "closed" ? "close" : params.state === "open" ? "activate" : undefined,
    };
    if (Object.values(body).every((v) => v === undefined)) {
      throw new GitLabApiError(
        400,
        "Bad Request",
        "GitLab milestone updates require at least one field to change",
      );
    }
    return this.request<Milestone>(
      "PUT",
      `${GitLabClient.p(params.owner, params.repo)}/milestones/${params.id}`,
      body,
    );
  }

  async deleteMilestone(owner: string, repo: string, id: number): Promise<void> {
    await this.request("DELETE", `${GitLabClient.p(owner, repo)}/milestones/${id}`);
  }

  // ── Repository / topics ──

  async listMyRepos(page?: number, limit?: number): Promise<Repo[]> {
    // GET /projects returns the projects the token can access (all owners).
    const path = `/projects${GitLabClient.qs({ page, per_page: limit })}`;
    return this.request<Repo[]>("GET", path);
  }

  async listTopics(_params: ListTopicsParams): Promise<TopicList> {
    const project = await this.request<GitLabProject>(
      "GET",
      GitLabClient.p(_params.owner, _params.repo),
    );
    return { topics: project.topics ?? [] };
  }

  async replaceTopics(params: ReplaceTopicsParams): Promise<TopicList> {
    const project = await this.request<GitLabProject>(
      "PUT",
      GitLabClient.p(params.owner, params.repo),
      { topics: params.topics },
    );
    return { topics: project.topics ?? [] };
  }

  async addTopic(owner: string, repo: string, topic: string): Promise<void> {
    const project = await this.request<GitLabProject>("GET", GitLabClient.p(owner, repo));
    const topics = project.topics ?? [];
    if (topics.includes(topic)) return;
    await this.request("PUT", GitLabClient.p(owner, repo), { topics: [...topics, topic] });
  }

  async removeTopic(owner: string, repo: string, topic: string): Promise<void> {
    const project = await this.request<GitLabProject>("GET", GitLabClient.p(owner, repo));
    const topics = (project.topics ?? []).filter((t) => t !== topic);
    await this.request("PUT", GitLabClient.p(owner, repo), { topics });
  }

  async getRepo(owner: string, repo: string): Promise<Repo> {
    return this.request<Repo>("GET", GitLabClient.p(owner, repo));
  }

  async updateRepo(params: UpdateRepoParams): Promise<Repo> {
    if (params.website !== undefined) {
      throw new GitLabUnsupportedError(
        "update_repo with website",
        "GitLab projects have no homepage/website attribute",
      );
    }
    if (params.private !== undefined) {
      throw new GitLabUnsupportedError(
        "update_repo with private",
        "GitLab visibility is a tri-state `visibility` attribute (private/internal/public), not a boolean",
      );
    }
    return this.request<Repo>("PUT", GitLabClient.p(params.owner, params.repo), {
      name: params.name,
      description: params.description,
      default_branch: params.default_branch,
    });
  }

  /**
   * Fork a project — the mirror of `GiteaClient.forkRepository` (issue #98).
   * `name` renames the fork (display name only — the project path stays the
   * source project's path); `organization` maps to `namespace_path`.
   *
   * Already-forked handling: GitLab answers 409 Conflict when the user already
   * forked the project ("Fork cannot be created as it already exists."). The
   * status is keyed off `GitLabApiError.status` (never a message substring,
   * AGENTS.md §2.3) and falls back to a GET of the expected fork
   * (`GET /projects/{namespace}%2F{sourcePath}`), so the tool returns the
   * existing fork deterministically instead of an opaque API error.
   */
  async forkRepository(params: ForkRepoParams): Promise<Repo> {
    const body: Record<string, unknown> = {
      name: params.name,
      namespace_path: params.organization,
    };
    try {
      return await this.request<Repo>(
        "POST",
        `${GitLabClient.p(params.owner, params.repo)}/fork`,
        body,
      );
    } catch (err) {
      if (err instanceof GitLabApiError && err.status === 409) {
        const namespace =
          params.organization ??
          (await this.request<{ username?: string }>("GET", "/user")).username;
        if (!namespace) {
          throw err;
        }
        return this.request<Repo>(
          "GET",
          `/projects/${encodeURIComponent(`${namespace}/${params.repo}`)}`,
        );
      }
      throw err;
    }
  }

  // ── Merge requests (the pull-request group) ──

  async listPullRequests(params: ListPullRequestsParams): Promise<PullRequest[]> {
    if (params.milestone !== undefined) {
      throw new GitLabUnsupportedError(
        "list_pull_requests with a milestone filter",
        "the GitLab merge request list API has no verifiable milestone-ID filter (its `milestone` parameter is title-based)",
      );
    }
    let orderBy: string | undefined;
    let sort: string | undefined;
    switch (params.sort) {
      case "oldest":
        orderBy = "created_at";
        sort = "asc";
        break;
      case "recentupdate":
        orderBy = "updated_at";
        sort = "desc";
        break;
      case "leastupdate":
        orderBy = "updated_at";
        sort = "asc";
        break;
      case "mostcomment":
      case "leastcomment":
      case "priority":
        throw new GitLabUnsupportedError(
          `list_pull_requests with sort=${params.sort}`,
          "GitLab supports created_at/updated_at ordering here; use oldest, recentupdate, or leastupdate",
        );
      case undefined:
        break;
    }
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/merge_requests` +
      GitLabClient.qs({
        // State is ALWAYS sent explicitly (defaults to "open"), matching the
        // Gitea client: Gitea 29.0 changed its list default from all to open
        // (go-gitea/gitea#40078), so both platforms filter identically.
        state: GitLabClient.issueState(params.state ?? "open"),
        labels: params.labels,
        order_by: orderBy,
        sort,
        page: params.page,
        per_page: params.limit,
      });
    return this.request<PullRequest[]>("GET", path);
  }

  async getPullRequest(owner: string, repo: string, index: number): Promise<PullRequest> {
    return this.request<PullRequest>("GET", `${GitLabClient.p(owner, repo)}/merge_requests/${index}`);
  }

  async createPullRequest(params: CreatePullRequestParams): Promise<PullRequest> {
    const assignees = await this.resolveAssigneeIds(params.owner, params.repo, params.assignee, params.assignees);
    const body: Record<string, unknown> = {
      source_branch: params.head,
      target_branch: params.base,
      title: params.title,
      description: params.body,
      ...assignees,
      milestone_id: params.milestone,
    };
    if (params.labels && params.labels.length > 0) {
      body.labels = await this.resolveLabelNames(params.owner, params.repo, params.labels);
    }
    return this.request<PullRequest>(
      "POST",
      `${GitLabClient.p(params.owner, params.repo)}/merge_requests`,
      body,
    );
  }

  async updatePullRequest(params: UpdatePullRequestParams): Promise<PullRequest> {
    const assignees = await this.resolveAssigneeIds(params.owner, params.repo, params.assignee, params.assignees);
    const body: Record<string, unknown> = {
      title: params.title,
      description: params.body,
      target_branch: params.base,
      ...assignees,
      milestone_id: params.milestone,
      state_event:
        params.state === "closed" ? "close" : params.state === "open" ? "reopen" : undefined,
    };
    if (params.labels && params.labels.length > 0) {
      body.labels = await this.resolveLabelNames(params.owner, params.repo, params.labels);
    }
    if (Object.values(body).every((v) => v === undefined)) {
      throw new GitLabApiError(
        400,
        "Bad Request",
        "GitLab merge request updates require at least one field to change",
      );
    }
    return this.request<PullRequest>(
      "PUT",
      `${GitLabClient.p(params.owner, params.repo)}/merge_requests/${params.index}`,
      body,
    );
  }

  async isPullMerged(owner: string, repo: string, index: number): Promise<boolean> {
    const mr = await this.getPullRequest(owner, repo, index);
    return mr.state === "merged";
  }

  async mergePullRequest(params: MergePullRequestParams): Promise<void> {
    if (params.Do === "rebase" || params.Do === "rebase-merge") {
      throw new GitLabUnsupportedError(
        `merge_pull_request with Do=${params.Do}`,
        "GitLab merges via PUT /projects/:id/merge_requests/:iid/merge; its rebase is a separate asynchronous endpoint that cannot be combined atomically with a merge",
      );
    }
    const body: Record<string, unknown> = {
      squash: params.Do === "squash" ? true : undefined,
      // GitLab has a single custom merge-commit message field; prefer the
      // `merge_message` / `MergeMessageField` message body, falling back to
      // the title field (merge_title / MergeTitleField).
      merge_commit_message:
        params.mergeMessage ?? params.MergeMessageField ?? params.mergeTitle ?? params.MergeTitleField,
      squash_commit_message:
        params.Do === "squash"
          ? (params.mergeMessage ?? params.MergeMessageField ?? undefined)
          : undefined,
      sha: params.SHA,
    };
    await this.request(
      "PUT",
      `${GitLabClient.p(params.owner, params.repo)}/merge_requests/${params.index}/merge`,
      body,
    );
  }

  async listPullCommits(
    owner: string,
    repo: string,
    index: number,
    page?: number,
    limit?: number,
  ): Promise<PullCommit[]> {
    const path =
      `${GitLabClient.p(owner, repo)}/merge_requests/${index}/commits` +
      GitLabClient.qs({ page, per_page: limit });
    return this.request<PullCommit[]>("GET", path);
  }

  async listPullFiles(
    owner: string,
    repo: string,
    index: number,
    page?: number,
    limit?: number,
  ): Promise<PullFile[]> {
    const path =
      `${GitLabClient.p(owner, repo)}/merge_requests/${index}/diffs` +
      GitLabClient.qs({ page, per_page: limit });
    return this.request<PullFile[]>("GET", path);
  }

  // ── Branches ──

  async listBranches(params: ListBranchesParams): Promise<Branch[]> {
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/repository/branches` +
      GitLabClient.qs({ page: params.page, per_page: params.limit });
    return this.request<Branch[]>("GET", path);
  }

  async getBranch(owner: string, repo: string, branch: string): Promise<Branch> {
    return this.request<Branch>(
      "GET",
      `${GitLabClient.p(owner, repo)}/repository/branches/${encodeURIComponent(branch)}`,
    );
  }

  async createBranch(params: CreateBranchParams): Promise<Branch> {
    let ref = params.old_branch_name;
    if (ref === undefined) {
      // Gitea falls back to the repo default branch server-side; GitLab's
      // `ref` is a required parameter with no such default, so resolve it.
      const repoInfo = await this.getRepo(params.owner, params.repo);
      ref = repoInfo.default_branch;
    }
    return this.request<Branch>(
      "POST",
      `${GitLabClient.p(params.owner, params.repo)}/repository/branches`,
      { branch: params.new_branch_name, ref },
    );
  }

  async deleteBranch(owner: string, repo: string, branch: string): Promise<void> {
    await this.request(
      "DELETE",
      `${GitLabClient.p(owner, repo)}/repository/branches/${encodeURIComponent(branch)}`,
    );
  }

  async compareCommits(params: CompareCommitsParams): Promise<Compare> {
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/repository/compare` +
      GitLabClient.qs({ from: params.base, to: params.head });
    return this.request<Compare>("GET", path);
  }

  // ── Pull request reviews (GitLab approximation) ──
  //
  // GitLab has no review object, so the review tools are approximated:
  //   list_pull_reviews <- the MR approvals API (APPROVED entries, keyed by
  //     the approver's user ID) plus the MR's own notes (COMMENT entries;
  //     `system` notes are GitLab's audit trail and are excluded).
  //   get_pull_review <- the MR note with that id (comment reviews only).
  //   create_pull_review <- APPROVE: POST approve (plus the body as a note
  //     when given); REQUEST_CHANGES: the body as a note plus POST
  //     unapprove (a 403/404 — nothing to withdraw, or the endpoint is
  //     withheld — is tolerated so the note still records the change
  //     request); COMMENT: a plain note. Line comments go through POST
  //     discussions with a `position` built from the MR's diff_refs
  //     (side 'old' → old_line, default 'new' → new_line).
  //   list_pull_review_comments <- the MR's discussions flattened into their
  //     notes (system notes excluded) — the id source for resolve/reply.

  /** Post one merge-request note — GitLab's stand-in for a review body. */
  private async postMergeRequestNote(
    owner: string,
    repo: string,
    index: number,
    body: string,
  ): Promise<GitLabMrNote> {
    return this.request<GitLabMrNote>(
      "POST",
      `${GitLabClient.p(owner, repo)}/merge_requests/${index}/notes`,
      { body },
    );
  }

  /**
   * Anchor every line comment as a GitLab discussion. The position payload
   * requires the MR's three diff SHAs, so the merge request itself is read
   * first; a diff-less merge request cannot anchor line comments and fails
   * with a typed 400 before any discussion is posted.
   */
  private async postMergeRequestDiscussions(
    owner: string,
    repo: string,
    index: number,
    comments: CreatePullReviewParams["comments"],
  ): Promise<number> {
    const toPost = comments ?? [];
    if (toPost.length === 0) return 0;
    const mr = await this.request<{ diff_refs?: GitLabDiffRefs }>(
      "GET",
      `${GitLabClient.p(owner, repo)}/merge_requests/${index}`,
    );
    if (!mr.diff_refs) {
      throw new GitLabApiError(
        400,
        "Bad Request",
        "the merge request has no diff_refs — line comments cannot be anchored without the base/head SHAs",
      );
    }
    for (const c of toPost) {
      await this.request<GitLabDiscussion>(
        "POST",
        `${GitLabClient.p(owner, repo)}/merge_requests/${index}/discussions`,
        {
          body: c.body,
          position: {
            position_type: "text",
            base_sha: mr.diff_refs.base_sha,
            start_sha: mr.diff_refs.start_sha,
            head_sha: mr.diff_refs.head_sha,
            old_path: c.path,
            new_path: c.path,
            old_line: c.side === "old" ? c.line : undefined,
            new_line: c.side === "old" ? undefined : c.line,
          },
        },
      );
    }
    return toPost.length;
  }

  async listPullReviews(params: ListPullReviewsParams): Promise<PullReview[]> {
    const p = GitLabClient.p(params.owner, params.repo);
    const [approvals, notes] = await Promise.all([
      this.request<GitLabApprovals>("GET", `${p}/merge_requests/${params.index}/approvals`),
      this.request<GitLabMrNote[]>(
        "GET",
        `${p}/merge_requests/${params.index}/notes` +
          GitLabClient.qs({
            sort: "asc",
            order_by: "created_at",
            page: params.page,
            per_page: params.limit,
          }),
      ),
    ]);
    const approvalReviews: PullReview[] = (approvals.approved_by ?? []).map(({ user }) => ({
      id: user.id,
      user,
      state: "APPROVED",
      body: "",
      official: true,
      comments_count: 0,
    }));
    const commentReviews: PullReview[] = notes
      .filter((n) => n.system !== true)
      .map((n) => ({
        id: n.id,
        user: n.author,
        state: "COMMENT",
        body: n.body,
        comments_count: 0,
        submitted_at: n.created_at,
      }));
    return [...approvalReviews, ...commentReviews];
  }

  async getPullReview(owner: string, repo: string, index: number, id: number): Promise<PullReview> {
    // GitLab has no review object; a review is fetched as the MR note with
    // the requested id (comment reviews only — a 404 propagates unchanged).
    const note = await this.request<GitLabMrNote>(
      "GET",
      `${GitLabClient.p(owner, repo)}/merge_requests/${index}/notes/${id}`,
    );
    return {
      id: note.id,
      user: note.author,
      state: "COMMENT",
      body: note.body,
      submitted_at: note.created_at,
    };
  }

  async createPullReview(params: CreatePullReviewParams): Promise<PullReview> {
    const { owner, repo, index } = params;
    const lineComments = await this.postMergeRequestDiscussions(owner, repo, index, params.comments);

    if (params.event === "APPROVE") {
      const approvals = await this.request<GitLabApprovals>(
        "POST",
        `${GitLabClient.p(owner, repo)}/merge_requests/${index}/approve`,
      );
      const approver = approvals.approved_by?.[approvals.approved_by.length - 1]?.user;
      const note = params.body
        ? await this.postMergeRequestNote(owner, repo, index, params.body)
        : undefined;
      return {
        id: approver?.id ?? 0,
        user: approver,
        state: "APPROVED",
        body: note?.body ?? "",
        official: true,
        comments_count: lineComments,
      };
    }

    if (params.event === "REQUEST_CHANGES") {
      // The note goes out first: it records the change request even when the
      // approval withdrawal below turns out to be a no-op.
      const note = params.body
        ? await this.postMergeRequestNote(owner, repo, index, params.body)
        : undefined;
      try {
        await this.request(
          "POST",
          `${GitLabClient.p(owner, repo)}/merge_requests/${index}/unapprove`,
        );
      } catch (err) {
        // Structured-status tolerance only: a merge request that currently
        // carries no approval (or an endpoint the instance withholds) is
        // already in the desired "not approved" state, and the note above
        // records the change request. Every other status propagates.
        if (!(err instanceof GitLabApiError && (err.status === 403 || err.status === 404))) throw err;
      }
      return {
        id: note?.id ?? 0,
        user: note?.author,
        state: "REQUEST_CHANGES",
        body: note?.body ?? "",
        comments_count: lineComments,
      };
    }

    // COMMENT — a plain note; with only line comments there is no summary
    // note to return.
    if (!params.body && lineComments === 0) {
      throw new GitLabApiError(
        400,
        "Bad Request",
        "a COMMENT review on GitLab needs at least a body or a line comment",
      );
    }
    const note = params.body
      ? await this.postMergeRequestNote(owner, repo, index, params.body)
      : undefined;
    return {
      id: note?.id ?? 0,
      user: note?.author,
      state: "COMMENT",
      body: note?.body ?? "",
      comments_count: lineComments,
    };
  }

  async updatePullReview(params: UpdatePullReviewParams): Promise<PullReview> {
    // GitLab has no review object; comment reviews are MR notes, so an update
    // edits the note body in place. Approval-derived ids (user IDs) are not
    // note ids and 404 here, the same way they do in getPullReview.
    const note = await this.request<GitLabMrNote>(
      "PUT",
      `${GitLabClient.p(params.owner, params.repo)}/merge_requests/${params.index}/notes/${params.id}`,
      { body: params.body },
    );
    return {
      id: note.id,
      user: note.author,
      state: "COMMENT",
      body: note.body,
      submitted_at: note.created_at,
    };
  }

  async resolveReviewComment(params: ResolveReviewCommentParams): Promise<void> {
    // GitLab resolves whole discussions, not individual notes: locate the
    // discussion wrapping the note first, then flip its `resolved` flag.
    const discussion = await this.findDiscussionByNoteId(
      params.owner,
      params.repo,
      params.index,
      params.id,
    );
    await this.request(
      "PUT",
      `${GitLabClient.p(params.owner, params.repo)}/merge_requests/${params.index}/discussions/${encodeURIComponent(String(discussion.id))}` +
        GitLabClient.qs({ resolved: params.resolved }),
    );
  }

  async replyReviewComment(params: ReplyReviewCommentParams): Promise<PullReviewComment> {
    const discussion = await this.findDiscussionByNoteId(
      params.owner,
      params.repo,
      params.index,
      params.id,
    );
    const raw = await this.request<GitLabMrNote | GitLabDiscussion>(
      "POST",
      `${GitLabClient.p(params.owner, params.repo)}/merge_requests/${params.index}/discussions/${encodeURIComponent(String(discussion.id))}/notes`,
      { body: params.body },
    );
    // The endpoint is documented to answer 201 with the new note, but some
    // GitLab versions answer with the discussion — accept either. A missing
    // body (204/empty) or a note-less discussion fails typed here instead of
    // surfacing a native TypeError downstream.
    const note =
      raw && "notes" in raw && Array.isArray(raw.notes)
        ? (raw.notes[raw.notes.length - 1] as GitLabMrNote | undefined)
        : (raw as GitLabMrNote | undefined);
    if (!note) {
      throw new GitLabApiError(
        500,
        "Internal Server Error",
        `the reply to review comment ${params.id} in merge request ${params.index} produced no note (empty response or discussion without notes)`,
      );
    }
    return {
      id: note.id,
      body: note.body,
      user: note.author,
      path: note.path ?? "",
      created_at: note.created_at,
    };
  }

  /**
   * List every review comment of a merge request by flattening its
   * discussions into their notes — the id-discovery entry for
   * resolve_review_comment / reply_review_comment, which address notes by id.
   * Each note maps onto the shared PullReviewComment contract; system notes
   * (GitLab's audit trail) are excluded, matching list_pull_reviews. A
   * discussion-level `resolved` flag has no shared-shape equivalent, so it is
   * not surfaced here — flip it with resolve_review_comment to change it.
   */
  async listPullReviewComments(params: ListPullReviewCommentsParams): Promise<PullReviewComment[]> {
    const comments: PullReviewComment[] = [];
    const pageSize = params.limit ?? 100;
    for (let page = params.page ?? 1; page <= MAX_LINK_PAGES; page++) {
      const discussions = await this.request<GitLabDiscussion[]>(
        "GET",
        `${GitLabClient.p(params.owner, params.repo)}/merge_requests/${params.index}/discussions` +
          GitLabClient.qs({ per_page: pageSize, page }),
      );
      for (const discussion of discussions) {
        for (const note of discussion.notes ?? []) {
          if (note.system === true) continue;
          comments.push({
            id: note.id,
            body: note.body,
            user: note.author,
            path: note.path ?? "",
            created_at: note.created_at,
            updated_at: note.updated_at,
          });
        }
      }
      if (discussions.length < pageSize) break;
    }
    return comments;
  }

  /**
   * Find the GitLab discussion that wraps a given note id. This surface
   * addresses review comments by note id (the ids list_pull_reviews and
   * get_pull_review hand out), while resolve and reply only exist at the
   * discussion level. Plain notes sit in single-note discussions too, so
   * every note resolves to exactly one discussion; a note GitLab never
   * returns fails with a typed 404 before any write is attempted.
   */
  private async findDiscussionByNoteId(
    owner: string,
    repo: string,
    index: number,
    noteId: number,
  ): Promise<GitLabDiscussion> {
    const pageSize = 100;
    for (let page = 1; page <= MAX_LINK_PAGES; page++) {
      const discussions = await this.request<GitLabDiscussion[]>(
        "GET",
        `${GitLabClient.p(owner, repo)}/merge_requests/${index}/discussions` +
          GitLabClient.qs({ per_page: pageSize, page }),
      );
      const hit = discussions.find((d) => (d.notes ?? []).some((n) => n.id === noteId));
      if (hit) return hit;
      if (discussions.length < pageSize) break;
    }
    throw new GitLabApiError(
      404,
      "Not Found",
      `no merge request discussion contains note ${noteId}`,
    );
  }

  // ── Pipelines (the Actions group) ──

  async listActionRuns(params: ListActionRunsParams): Promise<ActionWorkflowRunsResponse> {
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/pipelines` +
      GitLabClient.qs({
        ref: params.branch,
        // Pass-through value-level filters: GitLab's `status`/`source`
        // vocabularies partially overlap the Gitea ones; documented in README.
        source: params.event,
        status: params.status,
        username: params.actor,
        sha: params.head_sha,
        page: params.page,
        per_page: params.limit,
      });
    const runs = await this.request<ActionWorkflowRun[]>("GET", path);
    return { workflow_runs: runs, count: runs.length };
  }

  async getActionRun(owner: string, repo: string, runId: number): Promise<ActionWorkflowRun> {
    return this.request<ActionWorkflowRun>(
      "GET",
      `${GitLabClient.p(owner, repo)}/pipelines/${runId}`,
    );
  }

  async cancelActionRun(owner: string, repo: string, runId: number): Promise<void> {
    await this.request(
      "POST",
      `${GitLabClient.p(owner, repo)}/pipelines/${runId}/cancel`,
    );
  }

  async rerunActionRun(owner: string, repo: string, runId: number): Promise<ActionWorkflowRun | undefined> {
    return this.request<ActionWorkflowRun>(
      "POST",
      `${GitLabClient.p(owner, repo)}/pipelines/${runId}/retry`,
    );
  }

  async rerunActionRunFailedJobs(owner: string, repo: string, runId: number): Promise<void> {
    void owner;
    void repo;
    void runId;
    throw new GitLabUnsupportedError(
      "rerun_action_run_failed_jobs",
      "GitLab retries whole pipelines (POST /projects/:id/pipelines/:pipeline_id/retry), not only their failed jobs — use rerun_action_run",
    );
  }

  /** List the jobs of one pipeline (GitLab's counterpart of a workflow run). */
  async listWorkflowJobs(params: ListWorkflowJobsParams): Promise<ActionWorkflowJobsResponse> {
    // GitLab's job list filters by `scope[]` (repeated array parameter); a
    // single Gitea-style status maps to one scope value. Job status words
    // partially overlap (canceled vs cancelled) — pass-through, documented in
    // the README.
    const searchParams = new URLSearchParams();
    if (params.status) searchParams.set("scope[]", params.status);
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("per_page", String(params.limit));
    const query = searchParams.toString();
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/pipelines/${params.runId}/jobs` +
      (query ? `?${query}` : "");
    const jobs = await this.request<ActionWorkflowJob[]>("GET", path);
    return { total_count: jobs.length, jobs };
  }

  /** Fetch one job's trace. GitLab answers with a plain text log blob, not JSON. */
  async getWorkflowJobLogs(owner: string, repo: string, jobId: number): Promise<string> {
    const path = `${GitLabClient.p(owner, repo)}/jobs/${jobId}/trace`;
    return this.request<string>("GET", path, undefined, { responseKind: "text" });
  }

  /** Permanently delete one pipeline (the Actions-run analogue) and its jobs. */
  async deleteWorkflowRun(owner: string, repo: string, runId: number): Promise<void> {
    await this.request(
      "DELETE",
      `${GitLabClient.p(owner, repo)}/pipelines/${runId}`,
    );
  }

  // ── Releases ──
  //
  // GitLab releases are addressed by tag name only — there is no numeric
  // release ID, so the Gitea id-addressed tools have no counterpart.

  async listReleases(params: ListReleasesParams): Promise<Release[]> {
    if (params.draft !== undefined || params.prerelease !== undefined) {
      throw new GitLabUnsupportedError(
        "list_releases with draft/prerelease filters",
        "the GitLab release list API has no draft/prerelease filter",
      );
    }
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/releases` +
      GitLabClient.qs({ page: params.page, per_page: params.limit });
    return this.request<Release[]>("GET", path);
  }

  async getRelease(owner: string, repo: string, id: number): Promise<Release> {
    void owner;
    void repo;
    void id;
    throw new GitLabUnsupportedError(
      "get_release by numeric ID",
      "GitLab releases are addressed by tag name (they carry no numeric ID) — use get_release_by_tag",
    );
  }

  async getReleaseByTag(owner: string, repo: string, tag: string): Promise<Release> {
    return this.request<Release>(
      "GET",
      `${GitLabClient.p(owner, repo)}/releases/${encodeURIComponent(tag)}`,
    );
  }

  async createRelease(params: CreateReleaseParams): Promise<Release> {
    if (params.draft !== undefined || params.prerelease !== undefined) {
      throw new GitLabUnsupportedError(
        "create_release with draft/prerelease",
        "GitLab releases have no draft/prerelease concepts",
      );
    }
    return this.request<Release>("POST", `${GitLabClient.p(params.owner, params.repo)}/releases`, {
      tag_name: params.tag_name,
      name: params.name,
      description: params.body,
      ref: params.target_commitish,
    });
  }

  async updateRelease(params: UpdateReleaseParams): Promise<Release> {
    void params;
    throw new GitLabUnsupportedError(
      "update_release by numeric ID",
      "GitLab releases are addressed by tag name (they carry no numeric ID)",
    );
  }

  async deleteRelease(owner: string, repo: string, id: number): Promise<void> {
    void owner;
    void repo;
    void id;
    throw new GitLabUnsupportedError(
      "delete_release by numeric ID",
      "GitLab releases are addressed by tag name (they carry no numeric ID)",
    );
  }

  // ── Wiki ──
  //
  // GitLab wiki pages are addressed by URL-encoded slug; content is plain
  // text (Markdown by default), so no base64 decoding is needed.

  async listWikiPages(params: ListWikiPagesParams): Promise<WikiPageMeta[]> {
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/wikis` +
      GitLabClient.qs({ page: params.page, per_page: params.limit });
    return this.request<WikiPageMeta[]>("GET", path);
  }

  async getWikiPage(owner: string, repo: string, pageName: string): Promise<WikiPage> {
    return this.request<WikiPage>(
      "GET",
      `${GitLabClient.p(owner, repo)}/wikis/${encodeURIComponent(pageName)}`,
    );
  }

  async createWikiPage(params: CreateWikiPageParams): Promise<WikiPage> {
    if (params.message !== undefined) {
      throw new GitLabUnsupportedError(
        "create_wiki_page with message",
        "the GitLab wikis API does not accept a commit message",
      );
    }
    return this.request<WikiPage>("POST", `${GitLabClient.p(params.owner, params.repo)}/wikis`, {
      title: params.title,
      content: params.content,
    });
  }

  async updateWikiPage(params: UpdateWikiPageParams): Promise<WikiPage> {
    if (params.message !== undefined) {
      throw new GitLabUnsupportedError(
        "update_wiki_page with message",
        "the GitLab wikis API does not accept a commit message",
      );
    }
    if (params.title === undefined && params.content === undefined) {
      throw new GitLabApiError(
        400,
        "Bad Request",
        "GitLab wiki updates require at least a new title or new content",
      );
    }
    return this.request<WikiPage>(
      "PUT",
      `${GitLabClient.p(params.owner, params.repo)}/wikis/${encodeURIComponent(params.pageName)}`,
      { title: params.title, content: params.content },
    );
  }

  async deleteWikiPage(owner: string, repo: string, pageName: string): Promise<void> {
    await this.request(
      "DELETE",
      `${GitLabClient.p(owner, repo)}/wikis/${encodeURIComponent(pageName)}`,
    );
  }

  async listWikiRevisions(
    owner: string,
    repo: string,
    pageName: string,
    page?: number,
  ): Promise<WikiRevisionList> {
    void owner;
    void repo;
    void pageName;
    void page;
    throw new GitLabUnsupportedError(
      "list_wiki_revisions",
      "the GitLab wikis API has no revisions endpoint",
    );
  }

  // ── Repository contents & code search ──

  /**
   * Read one file (`GET /projects/:id/repository/files/:file_path?ref=`),
   * mapped onto the shared `ContentsEntry` contract with the base64 payload
   * decoded. GitLab's files API serves files only — a directory path 404s
   * (use the repository tree API in a client). `ref` is required by GitLab;
   * when omitted the project's default branch is resolved first, matching
   * the Gitea semantics.
   */
  async getFileContents(params: GetFileContentsParams): Promise<ContentsEntry | ContentsEntry[]> {
    let ref = params.ref;
    if (ref === undefined) {
      const project = await this.request<GitLabProject>(
        "GET",
        GitLabClient.p(params.owner, params.repo),
      );
      ref = project.default_branch;
    }
    // GitLab documents the file path fully URL-encoded (slashes as %2F).
    const encodedPath = encodeURIComponent(params.filepath);
    const raw = await this.request<GitLabFileContents>(
      "GET",
      `${GitLabClient.p(params.owner, params.repo)}/repository/files/${encodedPath}${GitLabClient.qs({ ref })}`,
    );
    return GitLabClient.toContentsEntry(raw);
  }

  /** GitLab repository file record (files API response). */
  private static toContentsEntry(raw: GitLabFileContents): ContentsEntry {
    let content = raw.content ?? null;
    let encoding: string | undefined = raw.encoding;
    if (raw.encoding === "base64" && content !== null) {
      content = Buffer.from(content, "base64").toString("utf-8");
      encoding = undefined;
    }
    return {
      name: raw.file_name ?? raw.file_path ?? "",
      path: raw.file_path ?? "",
      sha: raw.blob_id ?? "",
      type: "file",
      size: raw.size ?? 0,
      encoding,
      content,
      download_url: null,
      last_commit_sha: raw.last_commit_id,
    };
  }

  /**
   * Search one project's code blobs (`GET /projects/:id/search?scope=blobs`),
   * mapped onto the shared `CodeSearchResults` contract. Basic (non-Elastic)
   * GitLab instances without Advanced Search reject the `blobs` scope — that
   * surfaces as the API's own error. An explicit `ref` is passed through;
   * without one GitLab searches the default branch.
   */
  async searchCode(params: SearchCodeParams): Promise<CodeSearchResults> {
    const path =
      `${GitLabClient.p(params.owner, params.repo)}/search` +
      GitLabClient.qs({
        scope: "blobs",
        search: params.q,
        ref: params.ref,
        page: params.page,
        per_page: params.limit,
      });
    const blobs = await this.request<GitLabBlobSearchHit[]>("GET", path);
    return GitLabClient.toCodeSearchResults(blobs);
  }

  /** Map `scope=blobs` hits onto the shared code-search envelope. */
  private static toCodeSearchResults(blobs: GitLabBlobSearchHit[]): CodeSearchResults {
    return {
      total_count: blobs.length,
      items: blobs.map((blob) => ({
        name: blob.basename ?? blob.filename ?? "",
        path: blob.path ?? "",
        language: undefined,
        text_matches: blob.data === undefined ? undefined : [{ text: blob.data }],
      })),
    };
  }

  // ── Commit maintenance (cherry-pick / revert) ──

  /**
   * Cherry-pick a commit (`POST /projects/:id/repository/commits/:sha/cherry_pick`),
   * mapped onto the shared `CommitWriteResult` contract. GitLab commits the
   * result to `branch` (required) and honors `dry_run` and `message`; the
   * remaining Gitea options (`new_branch`, `force_push`, `signoff`, the
   * author/committer identities and dates) are parameter-level gaps per the
   * established precedent.
   */
  async cherryPickCommit(params: CherryPickCommitParams): Promise<CommitWriteResult> {
    return this.commitWrite("cherry_pick", params);
  }

  /**
   * Revert a commit (`POST /projects/:id/repository/commits/:sha/revert`) —
   * same contract as the cherry-pick mirror, except GitLab's revert endpoint
   * accepts no `message` (it composes "Revert ..." itself).
   */
  async revertCommit(params: RevertCommitParams): Promise<CommitWriteResult> {
    return this.commitWrite("revert", params);
  }

  /** Shared body of the GitLab commit-write mirrors. */
  private async commitWrite(
    endpoint: string,
    params: CherryPickCommitParams,
  ): Promise<CommitWriteResult> {
    const unsupported = GitLabClient.commitWriteUnsupported(endpoint, params);
    if (unsupported !== null) {
      throw new GitLabUnsupportedError(`${endpoint} with ${unsupported}`, GitLabClient.COMMIT_WRITE_GAP);
    }
    let branch = params.branch;
    if (branch === undefined) {
      const project = await this.request<GitLabProject>(
        "GET",
        GitLabClient.p(params.owner, params.repo),
      );
      branch = project.default_branch;
    }
    const raw = await this.request<GitLabCommit>(
      "POST",
      `${GitLabClient.p(params.owner, params.repo)}/repository/commits/${encodeURIComponent(params.sha)}/${endpoint}`,
      {
        branch,
        // GitLab's commits API honors `message` on cherry-pick only; revert
        // composes its own message. `dry_run` is accepted on both.
        message: endpoint === "cherry_pick" ? params.message : undefined,
        dry_run: params.dry_run,
      },
    );
    return GitLabClient.toCommitWriteResult(raw);
  }

  /** Options Gitea's cherry-pick/revert accept that GitLab's API does not. */
  private static COMMIT_WRITE_GAP =
    "GitLab has no new_branch/force_push/signoff/identity/date options, and its revert endpoint accepts no message";

  /** The first unsupported option in the params, or null when all map. */
  private static commitWriteUnsupported(
    endpoint: string,
    params: CherryPickCommitParams,
  ): string | null {
    if (params.new_branch !== undefined) return "new_branch";
    if (params.force_push !== undefined) return "force_push";
    if (params.signoff !== undefined) return "signoff";
    if (params.author !== undefined) return "author";
    if (params.committer !== undefined) return "committer";
    if (params.dates !== undefined) return "dates";
    if (endpoint === "revert" && params.message !== undefined) return "message";
    return null;
  }

  /** Map a GitLab commit record onto the shared commit-write contract. */
  private static toCommitWriteResult(raw: GitLabCommit): CommitWriteResult {
    return {
      commit: {
        sha: raw.id,
        html_url: raw.web_url,
        message: raw.message ?? raw.title,
        author: { name: raw.author_name, email: raw.author_email, date: raw.authored_date },
        committer: { name: raw.committer_name, email: raw.committer_email, date: raw.committed_date },
      },
    };
  }

  // ── Projects & merge queue (no GitLab counterpart) ──

  async listProjects(_params: ListProjectsParams): Promise<Project[]> {
    void _params;
    throw new GitLabUnsupportedError(
      "list_projects",
      "GitLab has no project-board REST API (its Premium issue boards are a different object from Gitea projects)",
    );
  }

  async getProject(_params: GetProjectParams): Promise<Project> {
    void _params;
    throw new GitLabUnsupportedError(
      "get_project",
      "GitLab has no project-board REST API (its Premium issue boards are a different object from Gitea projects)",
    );
  }

  async listMergeQueue(_params: ListMergeQueueParams): Promise<MergeQueueEntry> {
    void _params;
    throw new GitLabUnsupportedError(
      "list_merge_queue",
      "GitLab has no merge-queue REST API (merge trains are Premium-only and expose no read endpoint)",
    );
  }
}
