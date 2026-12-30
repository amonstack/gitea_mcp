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

export interface GiteaConfig {
  /**
   * Gitea instance base URL. Optional — when omitted, the client starts in an
   * unconfigured state and `configure()` is used to set it at runtime.
   */
  baseUrl?: string;
  /**
   * Legacy single-token mode. When `candidates` is omitted, this is wrapped
   * as a one-element candidate list with the `token` scheme (preserving the
   * pre-multi-credential behavior exactly).
   */
  token?: string;
  /**
   * Credential candidates in priority order. When provided, enables the
   * fault-tolerant auth state machine: each candidate × scheme is tried in
   * order until one succeeds, with 401/403 advancing to the next attempt.
   */
  candidates?: CandidateCredential[];
}

/**
 * Thrown when an API tool is invoked before the client has been configured
 * with a baseUrl. Every business tool entry point (`request()`) guards with
 * this before any fetch is attempted, so the error message always reaches the
 * MCP client as actionable guidance.
 */
export class NotConfiguredError extends Error {
  constructor() {
    super(
      "Gitea connection is not configured. Use the configure_gitea tool to set base_url/owner/repo/username, or see the gitea-configure skill for guidance.",
    );
    this.name = "NotConfiguredError";
  }
}

/**
 * HTTP error from the Gitea API. Carries `status` as a structured field so
 * callers (the retry loop, tests) can branch on it without parsing the
 * message string (AGENTS.md §2.3 forbids substring-based control flow).
 */
export class GiteaApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly statusText: string,
    public readonly body: string,
  ) {
    super(`Gitea API error (${status}): ${body || statusText}`);
    this.name = "GiteaApiError";
  }
}

/**
 * Thrown before any fetch when a request would escape the API surface
 * (audit M17-F2): a URL path segment built from user input resolved to '.'
 * or '..' (including percent-encoded variants like %2e%2e — `new URL()`
 * normalizes both), or the resolved URL escaped the configured API base
 * path. The message never echoes the rejected value, so raw and
 * percent-encoded variants of the same input produce identical text.
 */
export class PathTraversalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathTraversalError";
  }
}

/**
 * Upper bound on decodeURIComponent passes when unwrapping a path segment.
 * Each pass strips one encoding layer, so the cap bounds how deep a hidden
 * '..' is recognized ('%2e%2e', '%252e%252e', ...); a value nested deeper
 * than the cap stays percent-encoded on the wire and cannot be normalized
 * by the URL parser.
 */
const MAX_SEGMENT_DECODE_PASSES = 10;

/**
 * Repeatedly percent-decode a URL path segment until it is stable (or no
 * longer fully decodable), exposing '..' hidden behind encoding layers.
 */
export function decodeUrlPathSegment(value: string): string {
  let decoded = value;
  for (let pass = 0; pass < MAX_SEGMENT_DECODE_PASSES; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      // A value that is not fully decodable (e.g. a literal "100%") cannot
      // collapse to a dot segment either — keep it as-is.
      break;
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

/** Whether a segment is '.' or '..' once percent-encoding layers are unwrapped. */
export function isDotPathSegment(value: string): boolean {
  const decoded = decodeUrlPathSegment(value);
  return decoded === "." || decoded === "..";
}

/**
 * Validate one URL path segment built from user input, then percent-encode
 * it. `field` names the offending parameter in the error so the MCP client
 * can tell which input was rejected.
 */
export function encodePathSegment(value: string, field: string): string {
  if (isDotPathSegment(value)) {
    throw new PathTraversalError(
      `Invalid ${field}: '.' and '..' URL path segments (including percent-encoded variants like %2e%2e) are not allowed`,
    );
  }
  return encodeURIComponent(value);
}

/** Encode a user-supplied multi-segment path (e.g. a repository filepath). */
export function encodeFilePathSegments(value: string, field: string): string {
  return value
    .split("/")
    .map((segment) => encodePathSegment(segment, field))
    .join("/");
}

/**
 * Central backstop over an assembled API path: every route segment (the
 * query string is opaque and never URL-normalized) must not be a dot
 * segment. Catches any segment that skipped the per-field encodePathSegment
 * validation, including ones the URL parser would normalize out of
 * `/api/v1/...` before the request is sent.
 */
export function assertApiPathHasNoDotSegments(path: string): void {
  const queryStart = path.indexOf("?");
  const routePath = queryStart === -1 ? path : path.slice(0, queryStart);
  for (const segment of routePath.split("/")) {
    if (isDotPathSegment(segment)) {
      throw new PathTraversalError(
        "Invalid Gitea API request path: '.' and '..' URL path segments (including percent-encoded variants like %2e%2e) are not allowed",
      );
    }
  }
}

/**
 * Defense-in-depth after URL construction: the resolved pathname must still
 * sit inside the API base path (`<baseUrl path>/api/v1`). A pathname that
 * starts elsewhere means '..' segments were normalized out of the request —
 * reject instead of fetching.
 */
export function assertApiUrlWithinBase(url: URL, baseUrl: string): void {
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, "");
  const apiBase = `${basePath}/api/v1`;
  if (url.pathname !== apiBase && !url.pathname.startsWith(`${apiBase}/`)) {
    throw new PathTraversalError(
      `Gitea API request blocked: resolved URL path ${url.pathname} escapes the API base path ${apiBase}`,
    );
  }
}

/** Upper bound for a successful response body: 10 MiB (audit F5). */
const MAX_SUCCESS_BODY_BYTES = 10 * 1024 * 1024;
/** Upper bound for the error body carried in a `GiteaApiError` message: 64 KiB (audit F5). */
const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Fixed placeholder replacing an oversized error body (the HTTP status stays in the message). */
const ERROR_BODY_OVERFLOW_PLACEHOLDER = "(error body omitted: over the 64 KiB error-body cap)";

/** Upper bound for a server-reported version string (audit F4): longer values resolve to null (fail-open) so a hostile version probe can never plant a huge string in the cache, `gitea_status` output, or gate messages. */
const MAX_SERVER_VERSION_LENGTH = 64;

/**
 * Read a response body as text under a byte cap (audit F5): a hostile server
 * can stream an arbitrarily large body, and an unbounded `response.text()`
 * would materialize it in memory — and, for error bodies, echo it verbatim
 * to the MCP client through the thrown `GiteaApiError`. Real responses are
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

export interface Issue {
  id: number;
  number: number;
  title: string;
  state: string;
  body?: string;
  html_url: string;
  url: string;
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at?: string;
  labels: Label[];
  assignee?: User;
  assignees?: User[];
  milestone?: Milestone;
  repository: Repository;
  /** Optimistic-lock version of the issue content (Gitea 1.26+). */
  content_version?: number;
}

export interface Label {
  id: number;
  name: string;
  color: string;
  description?: string;
}

export interface User {
  id: number;
  login: string;
  full_name?: string;
  avatar_url: string;
  email?: string;
}

export interface Milestone {
  id: number;
  title: string;
  description?: string;
  state: string;
  open_issues: number;
  closed_issues: number;
  due_on?: string;
}

export interface Repository {
  id: number;
  full_name: string;
  name: string;
  owner: { login: string };
}

export interface Comment {
  id: number;
  body: string;
  html_url: string;
  created_at: string;
  updated_at: string;
  user: User;
}

export interface Repo {
  id: number;
  full_name: string;
  name: string;
  owner: User;
  description?: string;
  html_url: string;
  clone_url?: string;
  ssh_url?: string;
  default_branch?: string;
  created_at: string;
  updated_at: string;
}

export interface CreateIssueParams {
  owner: string;
  repo: string;
  title: string;
  body?: string;
  assignee?: string;
  assignees?: string[];
  labels?: number[];
  milestone?: number;
}

export interface UpdateIssueParams {
  owner: string;
  repo: string;
  index: number;
  title?: string;
  body?: string;
  assignee?: string;
  assignees?: string[];
  labels?: number[];
  milestone?: number;
  state?: string;
  /** Optimistic-lock version (Gitea 1.26+); a mismatch fails 409, older servers ignore it. */
  content_version?: number;
}

export interface ListIssuesParams {
  owner: string;
  repo: string;
  state?: "open" | "closed" | "all";
  labels?: string;
  page?: number;
  limit?: number;
}

export interface ListIssueDependenciesParams {
  owner: string;
  repo: string;
  index: number;
  page?: number;
  limit?: number;
}

export interface CheckIssueBlockedParams {
  owner: string;
  repo: string;
  index: number;
}

export interface IssueBlockedResult {
  index: number;
  blocked: boolean;
  blockers: Issue[];
  total_dependencies: number;
  open_blockers: number;
}

/**
 * Identifies the dependency/block relationship target. `owner` / `repo` / `index`
 * locate the issue in the request path; `depIndex` (+ optional `depOwner` /
 * `depRepo`, defaulting to the same repo) locate the `IssueMeta` body issue, so
 * cross-repository dependencies are supported when the instance allows them.
 */
export interface IssueDependencyTargetParams {
  owner: string;
  repo: string;
  index: number;
  depIndex: number;
  depOwner?: string;
  depRepo?: string;
}

export interface SearchIssuesParams {
  query?: string;
  type?: "issues" | "pulls";
  state?: "open" | "closed" | "all";
  labels?: string;
  page?: number;
  limit?: number;
}

export interface CreateLabelParams {
  owner: string;
  repo: string;
  name: string;
  color: string;
  description?: string;
}

export interface UpdateLabelParams {
  owner: string;
  repo: string;
  id: number;
  name?: string;
  color?: string;
  description?: string;
}

export interface CreateMilestoneParams {
  owner: string;
  repo: string;
  title: string;
  description?: string;
  due_on?: string;
}

export interface UpdateMilestoneParams {
  owner: string;
  repo: string;
  id: number;
  title?: string;
  description?: string;
  due_on?: string;
  state?: string;
}

export interface TopicList {
  topics: string[];
}

export interface ListTopicsParams {
  owner: string;
  repo: string;
  page?: number;
  limit?: number;
}

export interface ReplaceTopicsParams {
  owner: string;
  repo: string;
  topics: string[];
}

export interface PullRequestBranch {
  label: string;
  ref: string;
  sha: string;
  repo: Repository;
}

/**
 * Gitea 29.0 schedules a pull request to auto merge when all checks succeed
 * (`auto_merge`); older servers never return the field.
 */
export interface PullRequestAutoMerge {
  merge_method?: string;
  commit_title?: string;
  commit_message?: string;
  enabled_by?: User;
}

export interface PullRequest {
  id: number;
  number: number;
  title: string;
  body?: string;
  state: string;
  html_url: string;
  url: string;
  labels: Label[];
  assignee?: User;
  assignees?: User[];
  milestone?: Milestone;
  user: User;
  merged?: boolean;
  merged_at?: string;
  mergeable?: boolean;
  /** Present only on servers that track it (Gitea 29.0+); null when nothing is scheduled. */
  auto_merge?: PullRequestAutoMerge | null;
  draft?: boolean;
  base: PullRequestBranch;
  head: PullRequestBranch;
  created_at: string;
  updated_at: string;
  closed_at?: string;
}

export interface PullCommit {
  sha: string;
  html_url: string;
  commit: {
    message: string;
    author: { name: string; email: string; date?: string };
  };
  author?: User;
}

export interface PullFile {
  sha: string;
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  html_url: string;
}

export interface ListPullRequestsParams {
  owner: string;
  repo: string;
  state?: "open" | "closed" | "all";
  labels?: string;
  sort?: "oldest" | "recentupdate" | "leastupdate" | "mostcomment" | "leastcomment" | "priority";
  milestone?: number;
  page?: number;
  limit?: number;
}

export interface CreatePullRequestParams {
  owner: string;
  repo: string;
  title: string;
  body?: string;
  head: string;
  base: string;
  assignee?: string;
  assignees?: string[];
  labels?: number[];
  milestone?: number;
}

export interface UpdatePullRequestParams {
  owner: string;
  repo: string;
  index: number;
  title?: string;
  body?: string;
  base?: string;
  assignee?: string;
  assignees?: string[];
  labels?: number[];
  milestone?: number;
  state?: "open" | "closed";
  /** Optimistic-lock version (Gitea 1.26+); a mismatch fails 409, older servers ignore it. */
  content_version?: number;
}

export interface MergePullRequestParams {
  owner: string;
  repo: string;
  index: number;
  Do: "merge" | "squash" | "rebase" | "rebase-merge";
  /**
   * Title for the merge commit (the tool-level `merge_title` alias lands here,
   * falling back to the raw wire field `MergeTitleField` when given directly).
   */
  MergeTitleField?: string;
  /** Message body for the merge commit (`merge_message` alias — see above). */
  MergeMessageField?: string;
  /** Preferred tool-level aliases, mapped onto the wire fields above. */
  mergeTitle?: string;
  mergeMessage?: string;
  SHA?: string;
}

// ── Branches ──

/** Author/committer identity of a `PayloadCommit`. */
export interface PayloadUser {
  name?: string;
  email?: string;
  username?: string;
}

/** GPG signature info attached to a `PayloadCommit`. */
export interface PayloadCommitVerification {
  verified?: boolean;
  reason?: string;
  signature?: string;
  signer?: PayloadUser;
  payload?: string;
}

/**
 * Gitea's `PayloadCommit` — the commit attached to a `Branch`. The sha lives
 * in `id` (unlike the compare endpoint's commits, which use `sha`).
 */
export interface PayloadCommit {
  id?: string;
  message?: string;
  url?: string;
  author?: PayloadUser;
  committer?: PayloadUser;
  verification?: PayloadCommitVerification;
  timestamp?: string;
  added?: string[];
  removed?: string[];
  modified?: string[];
}

/** A repository branch as returned by the branch endpoints. */
export interface Branch {
  name: string;
  commit?: PayloadCommit;
  protected: boolean;
  required_approvals?: number;
  enable_status_check?: boolean;
  status_check_contexts?: string[];
  user_can_push?: boolean;
  user_can_merge?: boolean;
  effective_branch_protection_name?: string;
}

export interface ListBranchesParams {
  owner: string;
  repo: string;
  page?: number;
  limit?: number;
}

// ── Pull request reviews ──

/**
 * One review submitted on a pull request. `state` uses Gitea's wire
 * vocabulary (APPROVED / REQUEST_CHANGES / COMMENT / PENDING / REQUEST_REVIEW)
 * — an approving review is `APPROVED`, matching the `APPROVE` event sent at
 * creation time.
 */
export interface PullReview {
  id: number;
  user?: User;
  state: string;
  body?: string;
  commit_id?: string;
  official?: boolean;
  stale?: boolean;
  dismissed?: boolean;
  comments_count?: number;
  html_url?: string;
  pull_request_url?: string;
  submitted_at?: string;
  updated_at?: string;
}

/** One line comment inside a review. */
export interface PullReviewComment {
  id: number;
  body: string;
  user?: User;
  pull_request_review_id?: number;
  path: string;
  diff_hunk?: string;
  /** Line number in the NEW file version the comment anchors to. */
  position?: number;
  /** Line number in the OLD file version (for comments on removed lines). */
  original_position?: number;
  commit_id?: string;
  original_commit_id?: string;
  html_url?: string;
  pull_request_url?: string;
  created_at?: string;
  updated_at?: string;
  /** Last commented line in the current diff; null when the comment is outdated (Gitea 29.0+ payload). */
  line?: number | null;
  /** The line the comment was last written on (Gitea 29.0+ payload). */
  original_line?: number | null;
  /** First line of a multi-line comment (Gitea 29.0+ payload). */
  start_line?: number | null;
  /** Diff side of the anchor: LEFT (removed/old lines) or RIGHT (added/new lines) (Gitea 29.0+ payload). */
  side?: "LEFT" | "RIGHT";
  /** The comment that started the conversation — set on replies only (Gitea 29.0+ payload). */
  in_reply_to_id?: number;
  /** User who resolved the thread; absent/null while unresolved (in the payload since at least v28.0.0). */
  resolver?: User;
}

/** Params of the PR-wide review-comment list (`GET /pulls/{index}/comments`, Gitea 29.0+). */
export interface ListPullReviewCommentsParams {
  owner: string;
  repo: string;
  index: number;
  page?: number;
  limit?: number;
}

/**
 * A line comment of a review being created. `line` anchors inside the diff:
 * with `side: "new"` (the default) it is sent as Gitea's `new_position`, with
 * `side: "old"` as `old_position` (removed lines).
 */
export interface CreatePullReviewCommentParams {
  path: string;
  body: string;
  line?: number;
  side?: "new" | "old";
}

export interface CreatePullReviewParams {
  owner: string;
  repo: string;
  index: number;
  /**
   * The public review verdict. Gitea's wire value for approval is
   * `APPROVED`, so `APPROVE` is mapped at the call site; the other two
   * events are sent verbatim.
   */
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  body?: string;
  commit_id?: string;
  comments?: CreatePullReviewCommentParams[];
}

export interface ListPullReviewsParams {
  owner: string;
  repo: string;
  index: number;
  page?: number;
  limit?: number;
}

export interface UpdatePullReviewParams {
  owner: string;
  repo: string;
  index: number;
  id: number;
  body: string;
}

/**
 * `index` is not part of Gitea's resolve path (comment ids are global), but
 * GitLab addresses discussions only under a merge request, so the mirror
 * needs it — the tool schema therefore requires it on every platform.
 */
export interface ResolveReviewCommentParams {
  owner: string;
  repo: string;
  index: number;
  id: number;
  resolved: boolean;
}

export interface ReplyReviewCommentParams {
  owner: string;
  repo: string;
  index: number;
  id: number;
  body: string;
}

/**
 * Body of Gitea's create-branch endpoint. The wire field for the source ref
 * is `old_branch_name` (Gitea also accepts `old_ref_name` since 1.22, where
 * `old_branch_name` is marked deprecated — but `old_ref_name` does not exist
 * on pre-1.22 instances, while `old_branch_name` works everywhere: the 1.22+
 * handler falls back to it when `old_ref_name` is empty).
 */
export interface CreateBranchParams {
  owner: string;
  repo: string;
  new_branch_name: string;
  old_branch_name?: string;
}

/** Meta info of a parent commit reference in a compare result. */
export interface CommitMeta {
  url?: string;
  sha?: string;
  created?: string;
}

/**
 * One commit entry of a compare result (Gitea's `Commit` model, pruned to
 * the fields callers consume). Note the sha lives in `sha` here — branch
 * commits use `PayloadCommit.id`.
 */
export interface CompareCommit {
  url?: string;
  html_url?: string;
  sha?: string;
  created?: string;
  author?: User;
  committer?: User;
  parents?: CommitMeta[];
  commit?: {
    url?: string;
    message?: string;
    author?: { name: string; email: string; date?: string };
    committer?: { name: string; email: string; date?: string };
  };
}

/** Result of comparing two branches/commits (`GET /repos/{o}/{r}/compare/{basehead}`). */
export interface Compare {
  total_commits: number;
  commits: CompareCommit[];
}

export interface CompareCommitsParams {
  owner: string;
  repo: string;
  base: string;
  head: string;
}

// ── Projects ──

/**
 * Repository project board (Gitea's `Project` model, live shape per the
 * v28.0.0/v29.0.0 swagger — the REST API first shipped in 28.0). Only the
 * fields callers consume are declared; unknown fields pass through as-is.
 */
export interface Project {
  id: number;
  title: string;
  description?: string;
  /** `"open"` or `"closed"`. */
  state?: string;
  /** `"individual"`, `"repository"`, or `"organization"`. */
  type?: string;
  card_type?: string;
  template_type?: string;
  html_url?: string;
  creator?: User;
  /** Deprecated upstream — prefer `creator`. */
  creator_id?: number;
  /** Deprecated upstream — prefer `state`. */
  is_closed?: boolean;
  num_issues?: number;
  num_open_issues?: number;
  num_closed_issues?: number;
  owner_id?: number;
  repo_id?: number;
  created_at?: string;
  /** null only for legacy rows that carry no update timestamp. */
  updated_at?: string | null;
  closed_at?: string | null;
}

export interface ListProjectsParams {
  owner: string;
  repo: string;
  /** Project state filter — `open`, `closed`, or `all`. */
  state?: "open" | "closed" | "all";
  page?: number;
  limit?: number;
}

export interface GetProjectParams {
  owner: string;
  repo: string;
  id: number;
}

// ── Repository contents & code search ──

export interface GetFileContentsParams {
  owner: string;
  repo: string;
  /** Path of the file, dir, symlink, or submodule inside the repo. */
  filepath: string;
  /** Commit/branch/tag to read from; defaults to the default branch. */
  ref?: string;
}

/**
 * One entry of the contents API (Gitea's `ContentsResponse`, pruned). For
 * `type: "file"` entries the client decodes the API's base64 payload, so
 * `content` is plain text and `encoding` is dropped; for `dir` entries the
 * API returns an array of metadata-only entries instead of one object.
 */
export interface ContentsEntry {
  name: string;
  path: string;
  sha: string;
  /** `"file"`, `"dir"`, `"symlink"`, or `"submodule"`. */
  type: string;
  size: number;
  /** Only for files on the raw API — `"base64"`; decoded before returning. */
  encoding?: string | null;
  /** Plain-text file body (decoded); null for dirs/symlinks/submodules. */
  content?: string | null;
  html_url?: string;
  url?: string;
  git_url?: string;
  download_url?: string | null;
  /** Symlink target, populated for `type: "symlink"`. */
  target?: string | null;
  /** Populated for `type: "submodule"`. */
  submodule_git_url?: string | null;
  last_commit_sha?: string;
  last_commit_message?: string;
  lfs_oid?: string;
  lfs_size?: number;
}

export interface SearchCodeParams {
  owner: string;
  repo: string;
  /**
   * All terms must occur in a file. Supports `"exact phrases"`, /regexp/,
   * and `path:DIR` — language and repository qualifiers are not supported.
   */
  q: string;
  /** Commit/branch/tag to search; defaults to the default branch. */
  ref?: string;
  page?: number;
  limit?: number;
}

/** One text match inside a code-search hit (Gitea's `CodeSearchTextMatch`). */
export interface CodeSearchTextMatch {
  text?: string;
}

/** One matching file (Gitea's `CodeSearchResultItem`, pruned). */
export interface CodeSearchResultItem {
  name: string;
  path: string;
  /** File URL at the searched commit. */
  html_url?: string;
  /** Contents API URL at the searched commit. */
  url?: string;
  language?: string;
  repository?: Repository;
  text_matches?: CodeSearchTextMatch[];
}

/** Result envelope of repo-scoped code search (Gitea's `CodeSearchResults`). */
export interface CodeSearchResults {
  total_count: number;
  /** Whether the search stopped early. */
  incomplete_results?: boolean;
  items: CodeSearchResultItem[];
}

// ── Commit maintenance (cherry-pick / revert / merge queue) ──

/** A person's identity on a commit (Gitea's `Identity`). */
export interface CommitIdentity {
  name?: string;
  email?: string;
}

/** Author/committer dates for a written commit (Gitea's `CommitDateOptions`). */
export interface CommitDateOptions {
  author?: string;
  committer?: string;
}

/**
 * Body of Gitea's cherry-pick endpoint; revert takes the same shape (both
 * bind Gitea's `CherryPickOptions`). Server-side API operations — no local
 * git involved.
 */
export interface CherryPickCommitParams {
  owner: string;
  repo: string;
  /** SHA of the commit to cherry-pick. */
  sha: string;
  /** Base branch for the changes; defaults to the default branch. */
  branch?: string;
  /** New branch created from `branch` to commit to instead of `branch`. */
  new_branch?: string;
  /** Commit message; a server-composed default when omitted. */
  message?: string;
  /** Check applicability only — nothing is committed (204 on success). */
  dry_run?: boolean;
  /** Force-push when the target branch already exists. */
  force_push?: boolean;
  /** Add a Signed-off-by trailer by the committer. */
  signoff?: boolean;
  author?: CommitIdentity;
  committer?: CommitIdentity;
  dates?: CommitDateOptions;
}

/** Revert shares Gitea's `CherryPickOptions` wire body with cherry-pick. */
export type RevertCommitParams = CherryPickCommitParams;

/**
 * Response of Gitea's cherry-pick / revert endpoints (its `FileResponse`):
 * the written commit plus the resulting file content. Pruned to what
 * callers consume.
 */
export interface CommitWriteResult {
  commit?: {
    sha?: string;
    html_url?: string;
    message?: string;
    author?: { name?: string; email?: string; date?: string };
    committer?: { name?: string; email?: string; date?: string };
  };
  content?: ContentsEntry;
  verification?: { verified?: boolean; reason?: string; signature?: string };
}

/** A pull request waiting in a merge queue (Gitea's `MergeQueueEntry`). */
export interface MergeQueueEntry {
  /** Index of the pull request. */
  pull_request_index: number;
  /** Branch the pull request merges into. */
  base_branch: string;
  /** `queued`, `awaiting_checks`, `mergeable`, or `unmergeable`. */
  state: string;
  /** Position in the queue, starting at 1. */
  position: number;
  enqueued_at?: string;
  enqueuer?: User;
  /** Head commit of the pull request when it was added. */
  head_sha?: string;
  /** Whether the pull request jumped to the front of the queue. */
  jump?: boolean;
  /** Queue commit testing the pull request; empty until built. */
  merge_group_head_sha?: string;
  /** Ref of the queue commit; empty until built. */
  merge_group_head_ref?: string;
}

export interface ListMergeQueueParams {
  owner: string;
  repo: string;
  /** Pull request number. */
  index: number;
}

// ── Repository ──

export interface UpdateRepoParams {
  owner: string;
  repo: string;
  name?: string;
  description?: string;
  website?: string;
  private?: boolean;
  default_branch?: string;
}

export interface ForkRepoParams {
  owner: string;
  repo: string;
  name?: string;
  organization?: string;
}

// ── Wiki ──

export interface WikiCommit {
  sha: string;
  message: string;
  author?: { name: string; email: string; date?: string };
  commiter?: { name: string; email: string; date?: string };
}

export interface WikiPageMeta {
  title: string;
  html_url: string;
  sub_url?: string;
  last_commit?: WikiCommit;
}

/**
 * Decoded wiki page as returned to MCP callers. `content` is the plain
 * Markdown text (decoded from the API's `content_base64`) so clients never
 * have to handle base64 themselves.
 */
export interface WikiPage {
  title: string;
  content: string;
  footer?: string;
  sidebar?: string;
  html_url: string;
  sub_url?: string;
  commit_count: number;
  last_commit?: WikiCommit;
}

/** Raw wiki page shape returned by the Gitea API (content is base64). */
interface WikiPageResponse {
  title: string;
  content_base64?: string;
  footer?: string;
  sidebar?: string;
  html_url: string;
  sub_url?: string;
  commit_count: number;
  last_commit?: WikiCommit;
}

export interface WikiRevisionList {
  commits: WikiCommit[];
  count: number;
}

export interface ListWikiPagesParams {
  owner: string;
  repo: string;
  page?: number;
  limit?: number;
}

export interface CreateWikiPageParams {
  owner: string;
  repo: string;
  title: string;
  content: string;
  message?: string;
}

export interface UpdateWikiPageParams {
  owner: string;
  repo: string;
  pageName: string;
  title?: string;
  content?: string;
  message?: string;
}

// ── Actions ──

export interface ActionWorkflowRun {
  id: number;
  display_title?: string;
  event?: string;
  head_branch?: string;
  head_sha?: string;
  path?: string;
  run_attempt?: number;
  run_number?: number;
  status: string;
  conclusion?: string;
  url?: string;
  html_url?: string;
  started_at?: string;
  completed_at?: string;
  actor?: User;
  trigger_actor?: User;
  repository?: Repository;
  head_repository?: Repository;
}

export interface ActionWorkflowRunsResponse {
  workflow_runs: ActionWorkflowRun[];
  count: number;
}

export interface ListActionRunsParams {
  owner: string;
  repo: string;
  branch?: string;
  event?: string;
  status?: string;
  actor?: string;
  head_sha?: string;
  page?: number;
  limit?: number;
}

/** One job of an Actions workflow run (the ActionWorkflowJob swagger model). */
export interface ActionWorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion?: string;
  head_branch?: string;
  head_sha?: string;
  run_id?: number;
  run_attempt?: number;
  workflow_id?: number;
  number?: number;
  started_at?: string;
  completed_at?: string;
  created_at?: string;
  url?: string;
  html_url?: string;
  run_url?: string;
  job_url?: string;
  runner_id?: number;
  runner_name?: string;
  labels?: string[];
  steps?: { name?: string; number?: number; status?: string; conclusion?: string }[];
}

/** GET /repos/{owner}/{repo}/actions/runs/{run}/jobs response envelope. */
export interface ActionWorkflowJobsResponse {
  total_count: number;
  jobs: ActionWorkflowJob[];
}

export interface ListWorkflowJobsParams {
  owner: string;
  repo: string;
  runId: number;
  status?: string;
  page?: number;
  limit?: number;
}

// ── Releases ──

/**
 * A request body: JSON-serializable data or a multipart upload form. The
 * union keeps the multipart branch of `doRequest` a type-narrowing (`typeof`
 * / `instanceof`) instead of an `unknown`-typed free-for-all, so static
 * analysis (CodeQL taint tracking) sees one explicit sink per branch.
 */
export type RequestBody = FormData | Record<string, unknown>;

// Gitea's generic Attachment model — shared by the issue, issue-comment, and
// release asset endpoints (field-identical across all three).
export interface Attachment {
  id: number;
  name: string;
  size: number;
  download_count: number;
  created_at: string;
  uuid: string;
  browser_download_url: string;
}

export interface Release {
  id: number;
  tag_name: string;
  target_commitish: string;
  name?: string;
  body?: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at?: string;
  html_url: string;
  url: string;
  tag_commit?: { sha: string; url: string };
  author?: User;
  attachments?: Attachment[];
}

export interface ListReleasesParams {
  owner: string;
  repo: string;
  draft?: boolean;
  prerelease?: boolean;
  page?: number;
  limit?: number;
}

export interface CreateReleaseParams {
  owner: string;
  repo: string;
  tag_name: string;
  name?: string;
  body?: string;
  target_commitish?: string;
  draft?: boolean;
  prerelease?: boolean;
}

export interface UpdateReleaseParams {
  owner: string;
  repo: string;
  id: number;
  tag_name?: string;
  name?: string;
  body?: string;
  target_commitish?: string;
  draft?: boolean;
  prerelease?: boolean;
}

export class GiteaClient {
  private baseUrl: string | null;
  private candidates: CandidateCredential[];
  /**
   * Instance-level server-version cache. `undefined` = never fetched; a
   * non-undefined value (version string OR null from a failed attempt) is
   * the cached outcome — both successes and failures are cached so the
   * version probe runs at most once per connection.
   */
  private cachedServerVersion: string | null | undefined;

  constructor(config: GiteaConfig = {}) {
    this.baseUrl = config.baseUrl ? GiteaClient.normalizeBaseUrl(config.baseUrl) : null;
    this.candidates = GiteaClient.initCandidates(config);
  }

  /**
   * Parse, validate, and normalize a raw baseUrl string. Shared by the
   * constructor and `configure()` so tool-supplied URLs go through the same
   * protocol allowlist + URL reconstruction pipeline as git-file-derived values.
   */
  private static normalizeBaseUrl(raw: string): string {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid Gitea baseUrl: ${raw}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Gitea baseUrl must use http or https, got: ${parsed.protocol}`);
    }
    let path = parsed.pathname;
    while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    return `${parsed.protocol}//${parsed.host}${path === "/" ? "" : path}`;
  }

  /**
   * Build the initial candidate list from config — shared extraction so the
   * constructor stays focused on assignment.
   */
  private static initCandidates(config: GiteaConfig): CandidateCredential[] {
    if (config.candidates && config.candidates.length > 0) {
      // Defensive copy so external mutation cannot desync the state machine.
      return config.candidates.map((c) => ({ ...c }));
    }
    if (config.token) {
      return [
        {
          source: "env",
          secret: config.token,
          schemes: ["token"],
          status: "pending",
          nextSchemeIndex: 0,
        },
      ];
    }
    return [];
  }

  /**
   * Atomically replace the connection state. When `baseUrl` is provided it is
   * normalized and set; when `candidates` is provided they replace the current
   * list with defensive copies whose state machine is fully reset (all back to
   * `pending`). This prevents an old host's active candidate from sending its
   * old token to a new host.
   */
  configure(params: { baseUrl?: string; candidates?: CandidateCredential[] }): void {
    if (params.baseUrl !== undefined) {
      this.baseUrl = GiteaClient.normalizeBaseUrl(params.baseUrl);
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
    // The version belongs to the previous connection — drop the cache so the
    // next getServerVersion() probes the (possibly new) instance.
    this.cachedServerVersion = undefined;
  }

  /** Whether the client has a baseUrl and can make API calls. */
  isConfigured(): boolean {
    return this.baseUrl !== null;
  }

  /** The current normalized baseUrl, or null when unconfigured. */
  getBaseUrl(): string | null {
    return this.baseUrl;
  }

  /**
   * The connected Gitea server's version string, from
   * `GET {baseUrl}/api/v1/version` (response `{ version }`). The outcome is
   * cached per instance — successes AND failures alike — so the probe runs at
   * most once per connection (`configure()` clears the cache). Any failure
   * (unconfigured client, HTTP error, network error, missing `version` field)
   * resolves to `null` and never throws; `null` means "unknown version",
   * which the version gate treats as fail-open.
   */
  async getServerVersion(): Promise<string | null> {
    if (this.cachedServerVersion !== undefined) return this.cachedServerVersion;
    try {
      const data = await this.request<{ version?: string }>("GET", "/version");
      // Length guard (audit F4): a hostile version string longer than the
      // gate's parse cap resolves to null (fail-open) — it must never ride
      // into the cache, `gitea_status` output, or version-gate messages.
      this.cachedServerVersion =
        typeof data?.version === "string" &&
        data.version.length > 0 &&
        data.version.length <= MAX_SERVER_VERSION_LENGTH
          ? data.version
          : null;
    } catch {
      this.cachedServerVersion = null;
    }
    return this.cachedServerVersion;
  }

  /**
   * Snapshot of the credential state machine — for the `gitea_status` tool.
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

  /**
   * Single HTTP call. Throws `GiteaApiError` on non-2xx so the retry loop can
   * branch on `status` (never on the message string). The `authHeader` is
   * pre-built by the caller from the active candidate + scheme.
   *
   * SECURITY (CodeQL `js/file-access-to-http`): one designed file → HTTP
   * data flow reaches the fetch sink below — the attachment-upload flow.
   * Its bytes were read through the `readUploadFile` confinement choke point
   * in `server.ts` (realpath upload-root confinement, sensitive-location
   * deny-list, extension allow-list, size cap, path-free errors), per issue
   * #76; uploading that file is the entire point of the attachment tools.
   * The flow carries a justified line-scoped suppression where the taint
   * enters the request, and the rule stays globally enabled as a guardrail
   * against real backdoor injection.
   *
   * The former credential flow (alert #8) no longer exists as a file-read
   * flow: since issue #79, credential retrieval goes through git's own
   * machinery (`git config get --url=...` / `git credential fill` in
   * `git-config.ts`), so the secret enters this process via subprocess
   * stdout, which the query's `FileSystemReadAccess` source does not match.
   */
  private async doRequest<T>(
    method: string,
    path: string,
    body: RequestBody | undefined,
    authHeader: string | null,
    responseKind: "json" | "text" = "json",
  ): Promise<T> {
    // Guard: every API tool enters here through request(), which already checks
    // for the unconfigured state. This assertion exists solely for TypeScript
    // narrowing (this.baseUrl is string | null); it is never reached at runtime
    // unless doRequest is called directly (which never happens).
    if (this.baseUrl === null) throw new NotConfiguredError();
    // Path traversal guard (audit M17-F2): reject '.'/'..' segments (raw or
    // percent-encoded) before URL construction, then confirm the normalized
    // URL still resolves inside the API base path — a surviving '..' must
    // never move the request out of /api/v1.
    assertApiPathHasNoDotSegments(path);
    const parsedUrl = new URL(`${this.baseUrl}/api/v1${path}`);
    assertApiUrlWithinBase(parsedUrl, this.baseUrl);
    const url = parsedUrl.href;
    const headers: Record<string, string> = {
      Accept: responseKind === "text" ? "text/plain" : "application/json",
    };
    if (authHeader) headers["Authorization"] = authHeader;

    // Multipart uploads take a dedicated path: the FormData body goes straight
    // into its own RequestInit and fetch call, so the file-derived bytes enter
    // exactly one sink below (see the doRequest doc comment for the designed
    // attachment-upload flow and its #76 confinement).
    if (body instanceof FormData) {
      // Intentional (attachment upload): the file bytes in `body` enter the
      // request on the init line below — they were read through the
      // `readUploadFile` confinement choke point in `server.ts`
      // (upload-root realpath confinement, sensitive-location deny-list,
      // extension allow-list, size cap) per issue #76 — uploading the
      // confined file is the designed behavior. See the doRequest doc
      // comment. The rule stays globally enabled.
      const init: RequestInit = { method, headers, body }; // lgtm[js/file-access-to-http]
      const response = await fetch(url, init);
      return this.parseResponse<T>(response, responseKind);
    }

    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const response = await fetch(url, init);
    return this.parseResponse<T>(response, responseKind);
  }

  /** Shared non-2xx / 204 / JSON handling for both doRequest paths. */
  private async parseResponse<T>(response: Response, responseKind: "json" | "text" = "json"): Promise<T> {
    if (!response.ok) {
      const errorText = await readBodyText(
        response,
        MAX_ERROR_BODY_BYTES,
        "placeholder",
        ERROR_BODY_OVERFLOW_PLACEHOLDER,
      ).catch(() => "");
      throw new GiteaApiError(response.status, response.statusText, errorText);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await readBodyText(
      response,
      MAX_SUCCESS_BODY_BYTES,
      "throw",
      `Gitea API response too large: the body exceeds the ${MAX_SUCCESS_BODY_BYTES} byte cap (status ${response.status}).`,
    );
    if (!text) {
      return undefined as T;
    }
    // Text-mode endpoints (Actions job logs return a plain log blob, not JSON)
    // hand the body back verbatim — no JSON.parse, no envelope.
    if (responseKind === "text") {
      return text as T;
    }
    return JSON.parse(text) as T;
  }

  /**
   * Auth-aware request entry point. Three modes:
   *
   * 1. Active candidate exists (a prior attempt succeeded): reuse its locked
   *    scheme directly, no iteration.
   * 2. No candidates at all: anonymous request (no Authorization header).
   * 3. Otherwise: iterate (candidate, scheme) pairs in priority order, trying
   *    each until one succeeds. On 401/403 the current attempt is marked
   *    failed and the next is tried; non-auth errors propagate immediately
   *    (we do NOT mask 5xx / network errors as auth failures). When every
   *    candidate × scheme is exhausted, the most recent `GiteaApiError` is
   *    re-thrown so the caller sees the underlying status/body; the
   *    `gitea_status` tool surfaces the full attempt history.
   */
  private async request<T>(
    method: string,
    path: string,
    body?: RequestBody,
    options?: { responseKind?: "json" | "text" },
  ): Promise<T> {
    const responseKind = options?.responseKind ?? "json";
    // Single guard point: when unconfigured, throw before any fetch. This
    // covers every API tool including search_issues / list_my_repos which
    // bypass resolve() but still enter request().
    if (this.baseUrl === null) throw new NotConfiguredError();

    const activeIdx = findActiveCandidateIndex(this.candidates);
    if (activeIdx !== null) {
      const active = this.candidates[activeIdx];
      const scheme = active.activeScheme ?? active.schemes[0];
      return this.doRequest<T>(method, path, body, buildAuthHeader(active, scheme), responseKind);
    }

    if (this.candidates.length === 0) {
      return this.doRequest<T>(method, path, body, null, responseKind);
    }

    let lastError: GiteaApiError | null = null;
    while (true) {
      const attempt = pickNextAttempt(this.candidates);
      if (!attempt) {
        // Exhausted. Re-throw the underlying API error so the status/body
        // format is preserved. The gitea_status tool reveals the full
        // candidate × scheme attempt history.
        if (lastError) throw lastError;
        throw new GiteaApiError(0, "", "all credential candidates exhausted");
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
        if (err instanceof GiteaApiError && (err.status === 401 || err.status === 403)) {
          markAttemptFailed(this.candidates, attempt.candidateIndex, `${err.status}`);
          lastError = err;
          continue;
        }
        throw err;
      }
    }
  }

  async listIssues(
    params: ListIssuesParams,
  ): Promise<Issue[]> {
    const searchParams = new URLSearchParams();
    if (params.state) searchParams.set("state", params.state);
    if (params.labels) searchParams.set("labels", params.labels);
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues${query ? `?${query}` : ""}`;
    return this.request<Issue[]>("GET", path);
  }

  async getIssue(owner: string, repo: string, index: number): Promise<Issue> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}`;
    return this.request<Issue>("GET", path);
  }

  async createIssue(params: CreateIssueParams): Promise<Issue> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues`;
    return this.request<Issue>("POST", path, {
      title: params.title,
      body: params.body,
      assignee: params.assignee,
      assignees: params.assignees,
      labels: params.labels,
      milestone: params.milestone,
    });
  }

  async updateIssue(params: UpdateIssueParams): Promise<Issue> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues/${params.index}`;
    return this.request<Issue>("PATCH", path, {
      title: params.title,
      body: params.body,
      assignee: params.assignee,
      assignees: params.assignees,
      labels: params.labels,
      milestone: params.milestone,
      state: params.state,
      // Gitea 1.26+ optimistic lock: a stale version fails 409. Older servers
      // ignore the unknown field, so no version gate applies here.
      content_version: params.content_version,
    });
  }

  async deleteIssue(owner: string, repo: string, index: number): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}`;
    return this.request<void>("DELETE", path);
  }

  async searchIssues(params: SearchIssuesParams): Promise<Issue[]> {
    const searchParams = new URLSearchParams();
    if (params.query) searchParams.set("q", params.query);
    if (params.type) searchParams.set("type", params.type);
    if (params.state) searchParams.set("state", params.state);
    if (params.labels) searchParams.set("labels", params.labels);
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/issues/search${query ? `?${query}` : ""}`;
    return this.request<Issue[]>("GET", path);
  }

  // ── Issue assignees (bulk add/remove, Gitea 1.27.0+) ──

  /**
   * Bulk-assign users to an issue (POST /issues/{index}/assignees). The
   * endpoint is shared with pull requests (PR #N == Issue #N). Both methods
   * return the updated issue JSON.
   */
  async addIssueAssignees(owner: string, repo: string, index: number, assignees: string[]): Promise<Issue> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/assignees`;
    return this.request<Issue>("POST", path, { assignees });
  }

  /** Bulk-unassign users from an issue (DELETE /issues/{index}/assignees). */
  async removeIssueAssignees(owner: string, repo: string, index: number, assignees: string[]): Promise<Issue> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/assignees`;
    return this.request<Issue>("DELETE", path, { assignees });
  }

  // ── Issue Dependencies ──

  /**
   * Builds the `IssueMeta` body for a dependency/block mutation. The body issue
   * (`depIndex`) defaults to the same repo as the path issue when its owner/repo
   * are not provided — the common same-repo case — but keeps cross-repo support.
   */
  private issueMetaBody(params: IssueDependencyTargetParams): { index: number; owner: string; repo: string } {
    return {
      index: params.depIndex,
      owner: params.depOwner ?? params.owner,
      repo: params.depRepo ?? params.repo,
    };
  }

  /** List the issues that BLOCK this issue (its "blocked by" dependencies). */
  async listIssueDependencies(params: ListIssueDependenciesParams): Promise<Issue[]> {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues/${params.index}/dependencies${query ? `?${query}` : ""}`;
    return this.request<Issue[]>("GET", path);
  }

  /** Make `index` depend on (be blocked by) `depIndex`. Returns the target issue. */
  async addIssueDependency(params: IssueDependencyTargetParams): Promise<Issue> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues/${params.index}/dependencies`;
    return this.request<Issue>("POST", path, this.issueMetaBody(params));
  }

  /** Remove the dependency where `index` is blocked by `depIndex`. Returns the target issue. */
  async removeIssueDependency(params: IssueDependencyTargetParams): Promise<Issue> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues/${params.index}/dependencies`;
    return this.request<Issue>("DELETE", path, this.issueMetaBody(params));
  }

  /** List the issues that are BLOCKED BY this issue (its "blocking" dependents). */
  async listIssueBlocks(params: ListIssueDependenciesParams): Promise<Issue[]> {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues/${params.index}/blocks${query ? `?${query}` : ""}`;
    return this.request<Issue[]>("GET", path);
  }

  /** Make `depIndex` be blocked by `index`. Returns the path (blocker) issue. */
  async addIssueBlock(params: IssueDependencyTargetParams): Promise<Issue> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues/${params.index}/blocks`;
    return this.request<Issue>("POST", path, this.issueMetaBody(params));
  }

  /** Unblock `depIndex` from being blocked by `index`. Returns the path (blocker) issue. */
  async removeIssueBlock(params: IssueDependencyTargetParams): Promise<Issue> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/issues/${params.index}/blocks`;
    return this.request<Issue>("DELETE", path, this.issueMetaBody(params));
  }

  /**
   * Determine whether `index` is blocked: it has at least one dependency whose
   * `state` is not `"closed"`. Paginates `listIssueDependencies` internally until
   * all dependencies are collected, then assembles the verdict in a single result.
   */
  async checkIssueBlocked(params: CheckIssueBlockedParams): Promise<IssueBlockedResult> {
    const pageSize = 100;
    const dependencies: Issue[] = [];

    for (let page = 1; ; page++) {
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

  async listComments(
    owner: string,
    repo: string,
    index: number,
  ): Promise<Comment[]> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/comments`;
    return this.request<Comment[]>("GET", path);
  }

  async createComment(
    owner: string,
    repo: string,
    index: number,
    body: string,
  ): Promise<Comment> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/comments`;
    return this.request<Comment>("POST", path, { body });
  }

  async updateComment(
    owner: string,
    repo: string,
    id: number,
    body: string,
  ): Promise<Comment> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/comments/${id}`;
    return this.request<Comment>("PATCH", path, { body });
  }

  async deleteComment(
    owner: string,
    repo: string,
    id: number,
  ): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/comments/${id}`;
    return this.request<void>("DELETE", path);
  }

  // ── Issue attachments ──

  /**
   * Upload a file as an issue attachment (multipart/form-data). The caller
   * (server.ts handler) reads the local file; this method stays pure HTTP:
   * it wraps the given bytes + filename into a FormData with the required
   * `attachment` field. `name` optionally overrides the stored filename.
   */
  async createIssueAttachment(
    owner: string,
    repo: string,
    index: number,
    file: { data: Uint8Array<ArrayBuffer>; name: string },
    name?: string,
  ): Promise<Attachment> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/assets`;
    const query = new URLSearchParams();
    if (name) query.set("name", name);
    const form = new FormData();
    form.append("attachment", new Blob([file.data]), file.name);
    const qs = query.toString();
    return this.request<Attachment>("POST", qs ? `${path}?${qs}` : path, form);
  }

  async listIssueAttachments(
    owner: string,
    repo: string,
    index: number,
  ): Promise<Attachment[]> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/assets`;
    return this.request<Attachment[]>("GET", path);
  }

  async getIssueAttachment(
    owner: string,
    repo: string,
    index: number,
    attachmentId: number,
  ): Promise<Attachment> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/assets/${attachmentId}`;
    return this.request<Attachment>("GET", path);
  }

  async editIssueAttachment(
    owner: string,
    repo: string,
    index: number,
    attachmentId: number,
    name: string,
  ): Promise<Attachment> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/assets/${attachmentId}`;
    return this.request<Attachment>("PATCH", path, { name });
  }

  async deleteIssueAttachment(
    owner: string,
    repo: string,
    index: number,
    attachmentId: number,
  ): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/assets/${attachmentId}`;
    return this.request<void>("DELETE", path);
  }

  /**
   * Upload a file as an attachment on one issue comment (multipart/form-data,
   * same shape as createIssueAttachment but targeting the comment by id).
   */
  async createIssueCommentAttachment(
    owner: string,
    repo: string,
    commentId: number,
    file: { data: Uint8Array<ArrayBuffer>; name: string },
    name?: string,
  ): Promise<Attachment> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/comments/${commentId}/assets`;
    const query = new URLSearchParams();
    if (name) query.set("name", name);
    const form = new FormData();
    form.append("attachment", new Blob([file.data]), file.name);
    const qs = query.toString();
    return this.request<Attachment>("POST", qs ? `${path}?${qs}` : path, form);
  }

  async listLabels(
    owner: string,
    repo: string,
    page?: number,
    limit?: number,
  ): Promise<Label[]> {
    const searchParams = new URLSearchParams();
    if (page) searchParams.set("page", String(page));
    if (limit) searchParams.set("limit", String(limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/labels${query ? `?${query}` : ""}`;
    return this.request<Label[]>("GET", path);
  }

  async createLabel(params: CreateLabelParams): Promise<Label> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/labels`;
    return this.request<Label>("POST", path, {
      name: params.name,
      color: params.color,
      description: params.description,
    });
  }

  async updateLabel(params: UpdateLabelParams): Promise<Label> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/labels/${params.id}`;
    return this.request<Label>("PATCH", path, {
      name: params.name,
      color: params.color,
      description: params.description,
    });
  }

  async deleteLabel(owner: string, repo: string, id: number): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/labels/${id}`;
    return this.request<void>("DELETE", path);
  }

  async addIssueLabels(
    owner: string,
    repo: string,
    index: number,
    labels: string[],
  ): Promise<Label[]> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/labels`;

    const current = await this.request<Label[]>("GET", path);
    const existingNames = new Set(current.map((l) => l.name));

    const toAdd: string[] = [];
    const seen = new Set<string>();
    for (const name of labels) {
      if (!existingNames.has(name) && !seen.has(name)) {
        toAdd.push(name);
        seen.add(name);
      }
    }

    if (toAdd.length === 0) {
      return current;
    }

    return this.request<Label[]>("POST", path, { labels: toAdd });
  }

  async removeIssueLabel(
    owner: string,
    repo: string,
    index: number,
    id: number,
  ): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/labels/${id}`;
    return this.request<void>("DELETE", path);
  }

  async replaceIssueLabels(
    owner: string,
    repo: string,
    index: number,
    labels: string[],
  ): Promise<Label[]> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/labels`;
    return this.request<Label[]>("PUT", path, { labels });
  }

  async clearIssueLabels(
    owner: string,
    repo: string,
    index: number,
  ): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/issues/${index}/labels`;
    return this.request<void>("DELETE", path);
  }

  async listMilestones(
    owner: string,
    repo: string,
    state?: string,
    page?: number,
    limit?: number,
  ): Promise<Milestone[]> {
    const searchParams = new URLSearchParams();
    if (state) searchParams.set("state", state);
    if (page) searchParams.set("page", String(page));
    if (limit) searchParams.set("limit", String(limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/milestones${query ? `?${query}` : ""}`;
    return this.request<Milestone[]>("GET", path);
  }

  async getMilestone(
    owner: string,
    repo: string,
    id: number,
  ): Promise<Milestone> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/milestones/${id}`;
    return this.request<Milestone>("GET", path);
  }

  async createMilestone(params: CreateMilestoneParams): Promise<Milestone> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/milestones`;
    return this.request<Milestone>("POST", path, {
      title: params.title,
      description: params.description,
      due_on: params.due_on,
    });
  }

  async updateMilestone(params: UpdateMilestoneParams): Promise<Milestone> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/milestones/${params.id}`;
    return this.request<Milestone>("PATCH", path, {
      title: params.title,
      description: params.description,
      due_on: params.due_on,
      state: params.state,
    });
  }

  async deleteMilestone(
    owner: string,
    repo: string,
    id: number,
  ): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/milestones/${id}`;
    return this.request<void>("DELETE", path);
  }

  async listMyRepos(page?: number, limit?: number): Promise<Repo[]> {
    const searchParams = new URLSearchParams();
    if (page) searchParams.set("page", String(page));
    if (limit) searchParams.set("limit", String(limit));

    const query = searchParams.toString();
    const path = `/user/repos${query ? `?${query}` : ""}`;
    return this.request<Repo[]>("GET", path);
  }

  async listTopics(params: ListTopicsParams): Promise<TopicList> {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/topics${query ? `?${query}` : ""}`;
    return this.request<TopicList>("GET", path);
  }

  async replaceTopics(params: ReplaceTopicsParams): Promise<TopicList> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/topics`;
    return this.request<TopicList>("PUT", path, { topics: params.topics });
  }

  async addTopic(owner: string, repo: string, topic: string): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/topics/${encodePathSegment(topic, "topic")}`;
    return this.request<void>("PUT", path);
  }

  async removeTopic(owner: string, repo: string, topic: string): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/topics/${encodePathSegment(topic, "topic")}`;
    return this.request<void>("DELETE", path);
  }

  async listPullRequests(params: ListPullRequestsParams): Promise<PullRequest[]> {
    const searchParams = new URLSearchParams();
    // State is ALWAYS sent explicitly: Gitea 29.0 changed the server-side
    // default from "all" to "open" when state is omitted
    // (go-gitea/gitea#40078), so an omitted state would return different sets
    // across versions. "open" matches the schema default on every version.
    searchParams.set("state", params.state ?? "open");
    if (params.labels) searchParams.set("labels", params.labels);
    if (params.sort) searchParams.set("sort", params.sort);
    if (params.milestone) searchParams.set("milestone", String(params.milestone));
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    // `state` above is always set, so the query string is never empty.
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls?${searchParams.toString()}`;
    return this.request<PullRequest[]>("GET", path);
  }

  async getPullRequest(owner: string, repo: string, index: number): Promise<PullRequest> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/pulls/${index}`;
    return this.request<PullRequest>("GET", path);
  }

  async createPullRequest(params: CreatePullRequestParams): Promise<PullRequest> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls`;
    return this.request<PullRequest>("POST", path, {
      title: params.title,
      body: params.body,
      head: params.head,
      base: params.base,
      assignee: params.assignee,
      assignees: params.assignees,
      labels: params.labels,
      milestone: params.milestone,
    });
  }

  async updatePullRequest(params: UpdatePullRequestParams): Promise<PullRequest> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/${params.index}`;
    return this.request<PullRequest>("PATCH", path, {
      title: params.title,
      body: params.body,
      base: params.base,
      assignee: params.assignee,
      assignees: params.assignees,
      labels: params.labels,
      milestone: params.milestone,
      state: params.state,
      content_version: params.content_version,
    });
  }

  async isPullMerged(owner: string, repo: string, index: number): Promise<boolean> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/pulls/${index}/merge`;
    try {
      await this.request<void>("GET", path);
      return true;
    } catch (err) {
      // Gitea returns 404 when the pull request has not been merged; any other
      // status propagates. Status-based branching (not message substring) per §2.3.
      if (err instanceof GiteaApiError && err.status === 404) return false;
      throw err;
    }
  }

  async mergePullRequest(params: MergePullRequestParams): Promise<void> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/${params.index}/merge`;
    return this.request<void>("POST", path, {
      Do: params.Do,
      MergeTitleField: params.mergeTitle ?? params.MergeTitleField,
      MergeMessageField: params.mergeMessage ?? params.MergeMessageField,
      SHA: params.SHA,
    });
  }

  async listPullCommits(
    owner: string,
    repo: string,
    index: number,
    page?: number,
    limit?: number,
  ): Promise<PullCommit[]> {
    const searchParams = new URLSearchParams();
    if (page) searchParams.set("page", String(page));
    if (limit) searchParams.set("limit", String(limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/pulls/${index}/commits${query ? `?${query}` : ""}`;
    return this.request<PullCommit[]>("GET", path);
  }

  async listPullFiles(
    owner: string,
    repo: string,
    index: number,
    page?: number,
    limit?: number,
  ): Promise<PullFile[]> {
    const searchParams = new URLSearchParams();
    if (page) searchParams.set("page", String(page));
    if (limit) searchParams.set("limit", String(limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/pulls/${index}/files${query ? `?${query}` : ""}`;
    return this.request<PullFile[]>("GET", path);
  }

  // ── Branches ──

  async listBranches(params: ListBranchesParams): Promise<Branch[]> {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/branches${query ? `?${query}` : ""}`;
    return this.request<Branch[]>("GET", path);
  }

  async getBranch(owner: string, repo: string, branch: string): Promise<Branch> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/branches/${encodePathSegment(branch, "branch")}`;
    return this.request<Branch>("GET", path);
  }

  async createBranch(params: CreateBranchParams): Promise<Branch> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/branches`;
    return this.request<Branch>("POST", path, {
      new_branch_name: params.new_branch_name,
      old_branch_name: params.old_branch_name,
    });
  }

  async deleteBranch(owner: string, repo: string, branch: string): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/branches/${encodePathSegment(branch, "branch")}`;
    return this.request<void>("DELETE", path);
  }

  async compareCommits(params: CompareCommitsParams): Promise<Compare> {
    // The basehead is ONE path segment: base...head joined by a literal
    // `...`. Each side is percent-encoded separately so slash-containing
    // branch names stay inside their own side of the separator.
    const basehead = `${encodePathSegment(params.base, "base")}...${encodePathSegment(params.head, "head")}`;
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/compare/${basehead}`;
    return this.request<Compare>("GET", path);
  }

  // ── Pull request reviews ──

  /**
   * Public review event → Gitea wire value. Gitea's CreatePullReview API
   * spells approval `APPROVED` (the same word as the review STATE it later
   * reports), while the tool surface follows GitHub convention with
   * `APPROVE`; the other two events already match the wire vocabulary.
   */
  private static wireReviewEvent(event: CreatePullReviewParams["event"]): string {
    return event === "APPROVE" ? "APPROVED" : event;
  }

  /** Map a review comment's `line`/`side` onto Gitea's position fields. */
  private static wireReviewComment(comment: CreatePullReviewCommentParams): {
    path: string;
    body: string;
    new_position?: number;
    old_position?: number;
  } {
    const onOld = comment.side === "old";
    return {
      path: comment.path,
      body: comment.body,
      new_position: onOld ? undefined : comment.line,
      old_position: onOld ? comment.line : undefined,
    };
  }

  async listPullReviews(params: ListPullReviewsParams): Promise<PullReview[]> {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/${params.index}/reviews${query ? `?${query}` : ""}`;
    return this.request<PullReview[]>("GET", path);
  }

  async getPullReview(owner: string, repo: string, index: number, id: number): Promise<PullReview> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/pulls/${index}/reviews/${id}`;
    return this.request<PullReview>("GET", path);
  }

  async createPullReview(params: CreatePullReviewParams): Promise<PullReview> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/${params.index}/reviews`;
    const body: Record<string, unknown> = {
      event: GiteaClient.wireReviewEvent(params.event),
      body: params.body,
      commit_id: params.commit_id,
    };
    if (params.comments && params.comments.length > 0) {
      body.comments = params.comments.map((c) => GiteaClient.wireReviewComment(c));
    }
    return this.request<PullReview>("POST", path, body);
  }

  async updatePullReview(params: UpdatePullReviewParams): Promise<PullReview> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/${params.index}/reviews/${params.id}`;
    return this.request<PullReview>("PUT", path, { body: params.body });
  }

  /**
   * Resolve or un-resolve a review comment thread. Gitea spells the two
   * directions as sibling endpoints under the global comment id
   * (`/pulls/comments/{id}/resolve|unresolve`, Gitea >= 1.26); `index` rides
   * along for the GitLab mirror only.
   */
  async resolveReviewComment(params: ResolveReviewCommentParams): Promise<void> {
    const action = params.resolved ? "resolve" : "unresolve";
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/comments/${params.id}/${action}`;
    return this.request<void>("POST", path);
  }

  async replyReviewComment(params: ReplyReviewCommentParams): Promise<PullReviewComment> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/${params.index}/comments/${params.id}/replies`;
    return this.request<PullReviewComment>("POST", path, { body: params.body });
  }

  /**
   * List every review comment of a pull request (excluding pending reviews'
   * drafts). This PR-wide listing is the id-discovery entry for
   * `resolveReviewComment` / `replyReviewComment`, whose comment ids have no
   * other listing source. The endpoint shipped in Gitea 29.0 (`GET
   * /pulls/{index}/comments`, `repoListPullReviewComments`); older instances
   * 404 here and are answered by the version gate instead.
   */
  async listPullReviewComments(params: ListPullReviewCommentsParams): Promise<PullReviewComment[]> {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/${params.index}/comments${query ? `?${query}` : ""}`;
    return this.request<PullReviewComment[]>("GET", path);
  }

  // ── Actions ──

  async listActionRuns(params: ListActionRunsParams): Promise<ActionWorkflowRunsResponse> {
    const searchParams = new URLSearchParams();
    if (params.branch) searchParams.set("branch", params.branch);
    if (params.event) searchParams.set("event", params.event);
    if (params.status) searchParams.set("status", params.status);
    if (params.actor) searchParams.set("created_by", params.actor);
    if (params.head_sha) searchParams.set("head_sha", params.head_sha);
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/actions/runs${query ? `?${query}` : ""}`;
    return this.request<ActionWorkflowRunsResponse>("GET", path);
  }

  async getActionRun(owner: string, repo: string, runId: number): Promise<ActionWorkflowRun> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/actions/runs/${runId}`;
    return this.request<ActionWorkflowRun>("GET", path);
  }

  async cancelActionRun(owner: string, repo: string, runId: number): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/actions/runs/${runId}/cancel`;
    return this.request<void>("POST", path);
  }

  async rerunActionRun(owner: string, repo: string, runId: number): Promise<ActionWorkflowRun | undefined> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/actions/runs/${runId}/rerun`;
    return this.request<ActionWorkflowRun | undefined>("POST", path);
  }

  async rerunActionRunFailedJobs(owner: string, repo: string, runId: number): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/actions/runs/${runId}/rerun-failed-jobs`;
    return this.request<void>("POST", path);
  }

  /** List the jobs of one workflow run (Gitea 1.25.0+). */
  async listWorkflowJobs(params: ListWorkflowJobsParams): Promise<ActionWorkflowJobsResponse> {
    const searchParams = new URLSearchParams();
    if (params.status) searchParams.set("status", params.status);
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/actions/runs/${params.runId}/jobs${query ? `?${query}` : ""}`;
    return this.request<ActionWorkflowJobsResponse>("GET", path);
  }

  /**
   * Fetch one job's logs (Gitea 1.24.0+). The endpoint answers with a plain
   * text log blob — NOT JSON — so the response is requested in text mode and
   * handed back verbatim.
   */
  async getWorkflowJobLogs(owner: string, repo: string, jobId: number): Promise<string> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/actions/jobs/${jobId}/logs`;
    return this.request<string>("GET", path, undefined, { responseKind: "text" });
  }

  /** Permanently delete one workflow run and its jobs/logs (Gitea 1.25.0+, 204). */
  async deleteWorkflowRun(owner: string, repo: string, runId: number): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/actions/runs/${runId}`;
    return this.request<void>("DELETE", path);
  }

  // ── Releases ──

  async listReleases(params: ListReleasesParams): Promise<Release[]> {
    const searchParams = new URLSearchParams();
    if (params.draft !== undefined) searchParams.set("draft", String(params.draft));
    if (params.prerelease !== undefined) searchParams.set("pre-release", String(params.prerelease));
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/releases${query ? `?${query}` : ""}`;
    return this.request<Release[]>("GET", path);
  }

  async getRelease(owner: string, repo: string, id: number): Promise<Release> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/releases/${id}`;
    return this.request<Release>("GET", path);
  }

  async getReleaseByTag(owner: string, repo: string, tag: string): Promise<Release> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/releases/tags/${encodePathSegment(tag, "tag")}`;
    return this.request<Release>("GET", path);
  }

  async createRelease(params: CreateReleaseParams): Promise<Release> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/releases`;
    return this.request<Release>("POST", path, {
      tag_name: params.tag_name,
      name: params.name,
      body: params.body,
      target_commitish: params.target_commitish,
      draft: params.draft,
      prerelease: params.prerelease,
    });
  }

  async updateRelease(params: UpdateReleaseParams): Promise<Release> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/releases/${params.id}`;
    return this.request<Release>("PATCH", path, {
      tag_name: params.tag_name,
      name: params.name,
      body: params.body,
      target_commitish: params.target_commitish,
      draft: params.draft,
      prerelease: params.prerelease,
    });
  }

  async deleteRelease(owner: string, repo: string, id: number): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/releases/${id}`;
    return this.request<void>("DELETE", path);
  }

  // ── Repository ──

  async getRepo(owner: string, repo: string): Promise<Repo> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}`;
    return this.request<Repo>("GET", path);
  }

  async updateRepo(params: UpdateRepoParams): Promise<Repo> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}`;
    return this.request<Repo>("PATCH", path, {
      name: params.name,
      description: params.description,
      website: params.website,
      private: params.private,
      default_branch: params.default_branch,
    });
  }

  /**
   * Fork a repository into the authenticated user's namespace (or `organization`
   * when given), optionally renaming it with `name`. Gitea may answer 202 —
   * fork creation is asynchronous server-side — and the returned Repository
   * (possibly the placeholder body) carries the fork's owner/name and clone URLs.
   *
   * Already-forked handling: Gitea rejects a duplicate fork with 409 (or 422 on
   * some versions). Both statuses are keyed off `GiteaApiError.status` (never a
   * message substring, AGENTS.md §2.3) and fall back to a GET of the expected
   * fork (`GET /repos/{targetOwner}/{forkName}`), so the tool returns the
   * existing fork deterministically instead of an opaque API error.
   */
  async forkRepository(params: ForkRepoParams): Promise<Repo> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/forks`;
    try {
      return await this.request<Repo>("POST", path, {
        name: params.name,
        organization: params.organization,
      });
    } catch (err) {
      if (err instanceof GiteaApiError && (err.status === 409 || err.status === 422)) {
        const forkName = params.name ?? params.repo;
        const targetOwner =
          params.organization ?? (await this.request<User>("GET", "/user")).login;
        return this.getRepo(targetOwner, forkName);
      }
      throw err;
    }
  }

  // ── Wiki ──

  /** Decode the API's base64 page payload into the plain-text WikiPage shape. */
  private static decodeWikiPage(raw: WikiPageResponse): WikiPage {
    return {
      title: raw.title,
      content: Buffer.from(raw.content_base64 ?? "", "base64").toString("utf-8"),
      footer: raw.footer,
      sidebar: raw.sidebar,
      html_url: raw.html_url,
      sub_url: raw.sub_url,
      commit_count: raw.commit_count,
      last_commit: raw.last_commit,
    };
  }

  async listWikiPages(params: ListWikiPagesParams): Promise<WikiPageMeta[]> {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/wiki/pages${query ? `?${query}` : ""}`;
    return this.request<WikiPageMeta[]>("GET", path);
  }

  async getWikiPage(owner: string, repo: string, pageName: string): Promise<WikiPage> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/wiki/page/${encodePathSegment(pageName, "pageName")}`;
    const raw = await this.request<WikiPageResponse>("GET", path);
    return GiteaClient.decodeWikiPage(raw);
  }

  async createWikiPage(params: CreateWikiPageParams): Promise<WikiPage> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/wiki/new`;
    const raw = await this.request<WikiPageResponse>("POST", path, {
      title: params.title,
      content_base64: Buffer.from(params.content, "utf-8").toString("base64"),
      message: params.message,
    });
    return GiteaClient.decodeWikiPage(raw);
  }

  async updateWikiPage(params: UpdateWikiPageParams): Promise<WikiPage> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/wiki/page/${encodePathSegment(params.pageName, "pageName")}`;
    const raw = await this.request<WikiPageResponse>("PATCH", path, {
      title: params.title,
      content_base64:
        params.content === undefined
          ? undefined
          : Buffer.from(params.content, "utf-8").toString("base64"),
      message: params.message,
    });
    return GiteaClient.decodeWikiPage(raw);
  }

  async deleteWikiPage(owner: string, repo: string, pageName: string): Promise<void> {
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/wiki/page/${encodePathSegment(pageName, "pageName")}`;
    return this.request<void>("DELETE", path);
  }

  async listWikiRevisions(
    owner: string,
    repo: string,
    pageName: string,
    page?: number,
  ): Promise<WikiRevisionList> {
    const searchParams = new URLSearchParams();
    if (page) searchParams.set("page", String(page));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(owner, "owner")}/${encodePathSegment(repo, "repo")}/wiki/revisions/${encodePathSegment(pageName, "pageName")}${query ? `?${query}` : ""}`;
    return this.request<WikiRevisionList>("GET", path);
  }

  // ── Projects ──

  /**
   * List a repository's project boards (`GET /repos/{owner}/{repo}/projects`,
   * live since Gitea 28.0.0). Paginated; `state` filters open/closed/all.
   */
  async listProjects(params: ListProjectsParams): Promise<Project[]> {
    const searchParams = new URLSearchParams();
    if (params.state) searchParams.set("state", params.state);
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/projects${query ? `?${query}` : ""}`;
    return this.request<Project[]>("GET", path);
  }

  /** Get one project board by `id` (`GET /repos/{owner}/{repo}/projects/{id}`). */
  async getProject(params: GetProjectParams): Promise<Project> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/projects/${params.id}`;
    return this.request<Project>("GET", path);
  }

  // ── Repository contents & code search ──

  /**
   * Read a file, directory listing, symlink, or submodule entry
   * (`GET /repos/{owner}/{repo}/contents/{filepath}?ref=` — the endpoint
   * predates the 1.22 support floor, so no version gate applies). For file
   * entries the API's base64 payload is decoded, so `content` is plain text;
   * a `filepath` naming a directory returns the metadata-only entry array.
   *
   * Path segments are encoded separately so slashes inside `filepath` stay
   * literal separators — every Gitea version routes `/contents/a/b` the same
   * way, while a fully-encoded `%2F` only works on newer routers. Each
   * segment also rejects '.'/'..' (percent-encoded variants included), so a
   * `filepath` cannot traverse out of the contents endpoint (audit M17-F2).
   */
  async getFileContents(params: GetFileContentsParams): Promise<ContentsEntry | ContentsEntry[]> {
    const encodedPath = encodeFilePathSegments(params.filepath, "filepath");
    const searchParams = new URLSearchParams();
    if (params.ref) searchParams.set("ref", params.ref);

    const query = searchParams.toString();
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/contents/${encodedPath}${query ? `?${query}` : ""}`;
    const raw = await this.request<ContentsEntry | ContentsEntry[]>("GET", path);
    if (Array.isArray(raw)) return raw;
    return GiteaClient.decodeContentsEntry(raw);
  }

  /** Decode a file entry's base64 payload into plain text (wiki-page pattern). */
  private static decodeContentsEntry(raw: ContentsEntry): ContentsEntry {
    if (raw.encoding !== "base64" || raw.content === null || raw.content === undefined) {
      return raw;
    }
    return { ...raw, content: Buffer.from(raw.content, "base64").toString("utf-8"), encoding: undefined };
  }

  /**
   * Search one repository's code (`GET /repos/{owner}/{repo}/code/search`,
   * Gitea 29.0.0). Gitea 29.0 also ships a global `GET /search/code`, but the
   * repo-scoped endpoint is the one this tool binds: it keeps `owner`/`repo`
   * as the tool family's addressing model and needs no qualifier parsing.
   */
  async searchCode(params: SearchCodeParams): Promise<CodeSearchResults> {
    const searchParams = new URLSearchParams();
    searchParams.set("q", params.q);
    if (params.ref) searchParams.set("ref", params.ref);
    if (params.page) searchParams.set("page", String(params.page));
    if (params.limit) searchParams.set("limit", String(params.limit));

    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/code/search?${searchParams.toString()}`;
    return this.request<CodeSearchResults>("GET", path);
  }

  // ── Commit maintenance (cherry-pick / revert / merge queue) ──

  /**
   * Cherry-pick a commit onto a branch
   * (`POST /repos/{owner}/{repo}/commits/{sha}/cherry-pick`, Gitea 29.0.0) —
   * a server-side API operation, no local git involved. Returns the written
   * commit; `dry_run: true` only checks applicability (204, empty body).
   */
  async cherryPickCommit(params: CherryPickCommitParams): Promise<CommitWriteResult> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/commits/${encodePathSegment(params.sha, "sha")}/cherry-pick`;
    return this.request<CommitWriteResult>("POST", path, GiteaClient.cherryPickBody(params));
  }

  /**
   * Revert a commit on a branch
   * (`POST /repos/{owner}/{repo}/commits/{sha}/revert`, Gitea 29.0.0) — the
   * server-side counterpart of cherry-pick, sharing its options shape.
   */
  async revertCommit(params: RevertCommitParams): Promise<CommitWriteResult> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/commits/${encodePathSegment(params.sha, "sha")}/revert`;
    return this.request<CommitWriteResult>("POST", path, GiteaClient.cherryPickBody(params));
  }

  /** Map `CherryPickCommitParams` onto Gitea's `CherryPickOptions` wire body. */
  private static cherryPickBody(params: CherryPickCommitParams): Record<string, unknown> {
    return {
      branch: params.branch,
      new_branch: params.new_branch,
      message: params.message,
      dry_run: params.dry_run,
      force_push: params.force_push,
      signoff: params.signoff,
      author: params.author,
      committer: params.committer,
      dates: params.dates,
    };
  }

  /**
   * Get the merge queue entry of a pull request
   * (`GET /repos/{owner}/{repo}/pulls/{index}/merge-queue`, Gitea 29.0.0) —
   * position, state, and base branch of an enqueued pull request. A 404 also
   * results when the repo has merge queues disabled.
   */
  async listMergeQueue(params: ListMergeQueueParams): Promise<MergeQueueEntry> {
    const path = `/repos/${encodePathSegment(params.owner, "owner")}/${encodePathSegment(params.repo, "repo")}/pulls/${params.index}/merge-queue`;
    return this.request<MergeQueueEntry>("GET", path);
  }
}
