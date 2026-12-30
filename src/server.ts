import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ServerRequest, ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { z } from "zod";
import { GiteaClient } from "./gitea-client.js";
import { GitLabClient } from "./gitlab-client.js";
import {
  ListIssuesSchema,
  GetIssueSchema,
  CreateIssueSchema,
  UpdateIssueSchema,
  DeleteIssueSchema,
  SearchIssuesSchema,
  AddIssueAssigneesSchema,
  RemoveIssueAssigneesSchema,
  ListCommentsSchema,
  CreateCommentSchema,
  UpdateCommentSchema,
  DeleteCommentSchema,
  CreateIssueAttachmentSchema,
  ListIssueAttachmentsSchema,
  GetIssueAttachmentSchema,
  EditIssueAttachmentSchema,
  DeleteIssueAttachmentSchema,
  CreateIssueCommentAttachmentSchema,
  ListLabelsSchema,
  CreateLabelSchema,
  UpdateLabelSchema,
  DeleteLabelSchema,
  AddIssueLabelsSchema,
  RemoveIssueLabelSchema,
  ReplaceIssueLabelsSchema,
  ClearIssueLabelsSchema,
  ListIssueDependenciesSchema,
  AddIssueDependencySchema,
  RemoveIssueDependencySchema,
  ListIssueBlocksSchema,
  AddIssueBlockSchema,
  RemoveIssueBlockSchema,
  CheckIssueBlockedSchema,
  ListMilestonesSchema,
  GetMilestoneSchema,
  CreateMilestoneSchema,
  UpdateMilestoneSchema,
  DeleteMilestoneSchema,
  ResolveRepoSchema,
  ListMyReposSchema,
  ListTopicsSchema,
  ReplaceTopicsSchema,
  AddTopicSchema,
  RemoveTopicSchema,
  GiteaStatusSchema,
  ConfigureGiteaSchema,
  GitlabStatusSchema,
  ConfigureGitlabSchema,
  ListPullRequestsSchema,
  GetPullRequestSchema,
  CreatePullRequestSchema,
  UpdatePullRequestSchema,
  MergePullRequestSchema,
  IsPullMergedSchema,
  ListPullCommitsSchema,
  ListPullFilesSchema,
  ListPullReviewsSchema,
  GetPullReviewSchema,
  CreatePullReviewSchema,
  UpdatePullReviewSchema,
  ResolveReviewCommentSchema,
  ReplyReviewCommentSchema,
  ListPullReviewCommentsSchema,
  ListBranchesSchema,
  GetBranchSchema,
  CreateBranchSchema,
  DeleteBranchSchema,
  CompareCommitsSchema,
  ListActionRunsSchema,
  GetActionRunSchema,
  CancelActionRunSchema,
  RerunActionRunSchema,
  RerunActionRunFailedJobsSchema,
  ListWorkflowJobsSchema,
  GetWorkflowJobLogsSchema,
  DeleteWorkflowRunSchema,
  ListReleasesSchema,
  GetReleaseSchema,
  GetReleaseByTagSchema,
  CreateReleaseSchema,
  UpdateReleaseSchema,
  DeleteReleaseSchema,
  UpdateRepoSchema,
  ForkRepositorySchema,
  ListWikiPagesSchema,
  GetWikiPageSchema,
  CreateWikiPageSchema,
  UpdateWikiPageSchema,
  DeleteWikiPageSchema,
  ListWikiRevisionsSchema,
  ListProjectsSchema,
  GetProjectSchema,
  GetFileContentsSchema,
  SearchCodeSchema,
  CherryPickCommitSchema,
  RevertCommitSchema,
  ListMergeQueueSchema,
} from "./tools.js";
import { parseRemotes, selectRemote, resolveGitConfigPath, resolveGitRepositoryDir, discoverCredentialsForHost, discoverGitLabCredentialsForHost, stripUrlUserInfo } from "./git-config.js";
import type { DiscoverCredentialsForHostOptions, DiscoverCredentialsForHostResult } from "./git-config.js";
import type { CandidateCredential } from "./credentials.js";
import { TOOL_VERSION_GATES, isVersionBelow, formatVersionGateMessage } from "./version-gate.js";

import { readFile, realpath, open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { relative, sep } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

// ── Attachment upload confinement (Issue #76) ──
// The two attachment tools read a caller-supplied local path and send its
// bytes to Gitea. Tool arguments cross a trust boundary (an untrusted MCP
// client or prompt-injected content can choose the path), so the source must
// be confined before anything is read, mirroring how CVE-2026-73498 was fixed
// upstream (path confinement via validate_safe_path, not transport gating):
//   1. realpath confinement — the resolved path must stay inside the upload
//      root (process.cwd() by default, GITEA_UPLOAD_ROOT to widen/relocate);
//      traversal (`..`), absolute paths outside the root, and symlinks that
//      escape it are rejected because realpath canonicalizes them.
//   2. sensitive-location deny-list — .git dirs, .env*, credentials/keys,
//      .ssh/.aws/.gnupg homes, /proc, /sys, /dev — defense-in-depth even for
//      roots that legitimately contain them.
//   3. extension allow-list — only common attachment document/image/archive/
//      log/text types (structured config formats — .json/.yml/.yaml/.xml —
//      are deliberately excluded: they are the carrier format for credential
//      dumps such as service-account.json, hosts.yml, settings.xml,
//      auth.json), so executables and key material never enter memory.
//   4. size cap — the file is opened ONCE and size + bytes are read from the
//      same handle (stat(path) + readFile(path) would let the entry be
//      swapped between check and use — the TOCTOU class flagged for
//      git-config.ts:273-275); oversized files are rejected before their
//      bytes are materialized. The upload itself remains user-confirmed.
// Errors are generic and never echo the local path: Node embeds the full path
// in readFile/stat error messages, which would give an untrusted client an
// existence-oracle (ENOENT/EACCES/EISDIR) over arbitrary host paths.

/** Hard size cap for one uploaded file: 50 MiB (instances commonly cap at 4-32 MiB and fail 413/422). */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Filename extensions allowed for uploads (lowercase, leading dot). Structured config formats (.json/.yml/.yaml/.xml) are deliberately absent (audit F6): they are the carrier format for credential dumps (service-account.json, hosts.yml, settings.xml, auth.json) and have no business as issue attachments. */
const UPLOAD_EXTENSIONS = new Set([
  // plain text
  ".txt", ".md", ".log", ".csv", ".tsv",
  // documents
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp",
  // images
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico",
  // archives
  ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z",
  // patches / diffs (plain text)
  ".patch", ".diff",
]);

/**
 * Sensitive basenames/paths rejected even inside an allowed root. Matched on
 * the canonical realpath: a leading-dot env file, VCS/credential directories,
 * key/cert material, and the pseudo-filesystems.
 */
function isSensitiveUploadPath(canonical: string): boolean {
  const base = basename(canonical).toLowerCase();
  if (base === ".git" || base.startsWith(".env")) return true;
  if (/(^|[-_.])git[-_.]?(config|credentials|ignore|attributes|modules)$/.test(base)) return true;
  if (/(^|[-_.])(id_rsa|id_ed25519|id_ecdsa|identity|authorized_keys|known_hosts)$/.test(base)) return true;
  if (/\.(pem|key|p12|pfx|kdbx|keystore|jks)$/.test(base)) return true;
  // Credential-carrier basenames (audit F6): rejected on the NAME before the
  // extension check ever runs. The wildcard patterns cover the structured
  // configs the extension allow-list no longer admits plus extensionless or
  // renamed credential dumps; the exact names are the common tool configs
  // (gh hosts.yml, maven settings.xml, container auth.json).
  if (
    base.includes("credential") ||
    base.includes("service-account") ||
    base.includes("secret") ||
    base.includes("token")
  ) {
    return true;
  }
  if (base === "hosts.yml" || base === "settings.xml" || base === "auth.json") return true;
  const lower = canonical.toLowerCase();
  // realpath returns platform separators (backslashes on win32); normalize to
  // "/" so the pseudo-filesystem prefixes and home-dir suffixes below match on
  // every platform — a backslash path must not bypass this deny-list layer.
  const norm = lower.replace(/\\/g, "/");
  // A path inside a `.git` directory (e.g. `<root>/repo.git/config`) is VCS
  // metadata — reject on the directory component, not just the basename.
  if (norm.split(/[\\/]+/).some((seg) => seg === ".git" || seg.endsWith(".git"))) return true;
  if (norm.startsWith("/proc/") || norm === "/proc") return true;
  if (norm.startsWith("/sys/") || norm === "/sys") return true;
  if (norm.startsWith("/dev/") || norm === "/dev") return true;
  const homeSuffix = ["/.ssh/", "/.aws/", "/.gnupg/", "/.docker/"];
  if (homeSuffix.some((suffix) => norm.includes(suffix))) return true;
  return false;
}

/** Compute the confining upload root: GITEA_UPLOAD_ROOT when set (canonicalized), else process.cwd(). Throws a generic (path-free) error when the configured root cannot be resolved. */
async function resolveUploadRoot(): Promise<string> {
  const configured = process.env.GITEA_UPLOAD_ROOT;
  if (configured === undefined || configured === "") return process.cwd();
  try {
    return await realpath(configured);
  } catch {
    throw new Error("Attachment upload rejected: GITEA_UPLOAD_ROOT does not resolve to an existing path.");
  }
}

/**
 * relative() that returns undefined when canonical is not under root
 * (it climbs out with a leading `..` segment — note `relative()` always
 * returns a relative path here, since canonical === root is handled above).
 */
function relativePath(root: string, canonical: string): string | undefined {
  if (canonical === root) return "";
  const rel = relative(root, canonical);
  if (rel.split(sep)[0] === "..") return undefined;
  return rel;
}

function extnameLower(path: string): string {
  const base = basename(path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return ""; // no extension, or a dotfile like ".gitignore"
  return base.slice(dot).toLowerCase();
}

/**
 * Read one attachment upload source under the confinement rules above.
 * Returns the file bytes plus the basename to store on the server. Throws a
 * generic Error (no local path, no underlying errno message) on any rejection.
 */
async function readUploadFile(filePath: string): Promise<{ data: Uint8Array<ArrayBuffer>; name: string }> {
  if (filePath !== filePath.trim() || filePath.length === 0) {
    throw new Error("file_path is empty or whitespace-only.");
  }
  // Canonicalize first: traversal segments, escaping symlinks, and absolute
  // paths outside the root all resolve to a realpath outside the root here.
  let canonical: string;
  try {
    canonical = await realpath(filePath);
  } catch {
    throw new Error("Attachment upload rejected: file not found (the path must exist inside the upload root).");
  }
  const root = await resolveUploadRoot();
  const rel = relativePath(root, canonical);
  if (rel === undefined) {
    throw new Error("Attachment upload rejected: file_path escapes the upload root. Set GITEA_UPLOAD_ROOT to the directory uploads may come from.");
  }
  if (isSensitiveUploadPath(canonical)) {
    throw new Error("Attachment upload rejected: sensitive file or location (credentials, VCS data, key material, pseudo-filesystems).");
  }
  const ext = extnameLower(canonical);
  if (!UPLOAD_EXTENSIONS.has(ext)) {
    throw new Error(`Attachment upload rejected: extension '${ext || "(none)"}' is not in the upload allow-list (plain text, documents, images, archives, patches — structured configs are rejected).`);
  }
  // Open the file once and read size + bytes from the SAME handle: stat(path)
  // followed by readFile(path) would let a symlink be swapped between the two
  // calls (the TOCTOU class CodeQL flags). The handle pins the inode, so the
  // size check bounds exactly the bytes that are then read.
  let data: Uint8Array<ArrayBuffer>;
  try {
    const handle = await open(canonical, "r");
    try {
      const size = (await handle.stat()).size;
      if (size > MAX_UPLOAD_BYTES) {
        throw new Error(`Attachment upload rejected: file is ${size} bytes, over the ${MAX_UPLOAD_BYTES} byte cap. Instances commonly fail oversized uploads with 413/422 anyway.`);
      }
      data = await readFile(handle);
    } finally {
      await handle.close();
    }
  } catch (err) {
    // The size-cap error (thrown above) is re-thrown verbatim; any other
    // failure (EISDIR on a directory, EACCES, a read error) becomes a single
    // generic path-free message — no errno, no local path.
    if (err instanceof Error && err.message.startsWith("Attachment upload rejected:")) throw err;
    throw new Error("Attachment upload rejected: file not readable.");
  }
  return { data, name: basename(canonical) };
}

/**
 * Optional dependency-injection point for hermetic unit tests. When `discoverCredentials`
 * is provided, the `configure_gitea` tool calls it instead of the real `discoverCredentialsForHost`,
 * so tests can exercise credential re-discovery without spawning git.
 */
export interface ServerDeps {
  discoverCredentials?: (
    options: DiscoverCredentialsForHostOptions,
  ) => Promise<DiscoverCredentialsForHostResult>;
}

/**
 * The hosting platform this server process serves. One process serves one
 * platform: `server.ts` wires the same 93 shared tools (91 business tools
 * plus `resolve_repo` and `list_my_repos`) onto either `GiteaClient` or
 * `GitLabClient`, plus that platform's configure/status diagnostic pair
 * (`configure_gitea`+`gitea_status` vs `configure_gitlab`+`gitlab_status`).
 * Running both platforms means running two server instances (two MCP client
 * entries).
 */
export type Platform = "gitea" | "gitlab";

/**
 * The result shape every tool handler returns. Aliased to the SDK's
 * `CallToolResult` (not a hand-rolled interface) so a gate-wrapped handler
 * type-checks against `server.registerTool`'s callback, whose return type
 * carries an index signature that plain interfaces lack (review r1 P1).
 */
export type ToolCallResult = CallToolResult;

/**
 * A registered tool's handler: parsed input in (generic — matches the type
 * `registerTool` derives from the Zod schema), the SDK's `RequestHandlerExtra`
 * through, `CallToolResult` out.
 */
export type ToolCallHandler<I = Record<string, unknown>> = (
  input: I,
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
) => Promise<CallToolResult>;

/**
 * Version-gate wrapper factory (dependency-injected twin of the
 * `withVersionGate(toolName, handler)` binding created inside `createServer`).
 * On the Gitea platform the returned wrapper checks the tool against
 * `TOOL_VERSION_GATES` before executing the handler: a tool with no registry
 * entry passes through without a version probe; a registered tool on an
 * older connected server short-circuits with a friendly `isError` message
 * (required version, detected version, capability, fallback) instead of an
 * opaque API error. A null or unparsable server version FAILS OPEN — the
 * real server response stays authoritative. On the GitLab platform the
 * handler passes through unchanged (no Gitea version applies).
 */
export function versionGateHandler<I>(
  platform: Platform,
  getServerVersion: () => Promise<string | null>,
  toolName: string,
  handler: ToolCallHandler<I>,
): ToolCallHandler<I> {
  if (platform === "gitlab") return handler;
  return async (input, extra) => {
    const gate = TOOL_VERSION_GATES[toolName];
    if (!gate) return handler(input, extra);
    const current = await getServerVersion();
    if (isVersionBelow(current, gate.minVersion)) {
      return {
        content: [{ type: "text", text: formatVersionGateMessage(toolName, gate, current) }],
        isError: true,
      };
    }
    return handler(input, extra);
  };
}

export async function createServer(
  baseUrl?: string,
  candidates?: CandidateCredential[],
  defaultOwner?: string,
  defaultRepo?: string,
  deps?: ServerDeps,
  gitAvailable?: boolean,
  platform: Platform = "gitea",
  toolAllowlist?: string[],
) {
  const client: GiteaClient | GitLabClient =
    platform === "gitlab"
      ? baseUrl
        ? Array.isArray(candidates)
          ? new GitLabClient({ baseUrl, candidates })
          : new GitLabClient({ baseUrl, token: candidates })
        : new GitLabClient({})
      : baseUrl
        ? Array.isArray(candidates)
          ? new GiteaClient({ baseUrl, candidates })
          : new GiteaClient({ baseUrl, token: candidates })
        : new GiteaClient({});

  // Session-scoped target state — lives in process memory only, never persisted.
  const session = {
    defaultOwner,
    defaultRepo,
    username: undefined as string | undefined,
    /** Whether git could be used for credential discovery (fix guidance for the status tool). */
    gitAvailable,
    /**
     * The host this process was bound to at startup (the constructor baseUrl
     * — resolved by the CLI from `<PLATFORM>_BASE_URL` / `<PLATFORM>_REPO_URL`
     * / the first git remote). Host-agnostic credentials — the env token and
     * the bare `[<section>] token` config fallback — apply only while the
     * active host is this one; `configure_gitea` / `configure_gitlab` pass it
     * to re-discovery so a base_url switch to a foreign instance never
     * carries them along.
     */
    boundBaseUrl: baseUrl as string | undefined,
  };

  const moduleDir = dirname(fileURLToPath(import.meta.url));
  let instructions: string | undefined;
  try {
    const instructionsFile = platform === "gitlab" ? "instructions-gitlab.md" : "instructions.md";
    instructions = await readFile(join(moduleDir, "assets", instructionsFile), "utf-8");
  } catch {
    // Guidance assets may be absent during a partial build or `make dev` that did
    // not run copy-assets; the server still works, just without the instructions hint.
  }

  const server = new McpServer(
    {
      name: "gitea-mcp",
      version: pkg.version,
    },
    {
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
      },
      instructions,
    },
  );

  // Per-platform wording for user-facing guidance (env var names and the
  // configure tool). The Gitea strings are byte-identical to the historical
  // resolve() message.
  const wording =
    platform === "gitlab"
      ? { envVars: "GITLAB_DEFAULT_OWNER/GITLAB_DEFAULT_REPO", configureTool: "configure_gitlab" }
      : { envVars: "GITEA_DEFAULT_OWNER/GITEA_DEFAULT_REPO", configureTool: "configure_gitea" };

  function resolve(input: { owner?: string; repo?: string }) {
    const owner = input.owner || session.defaultOwner;
    const repo = input.repo || session.defaultRepo;
    if (!owner || !repo) {
      throw new Error(
        `owner and repo are required. Provide them directly, set ${wording.envVars} env vars, use resolve_repo to detect from git, or call ${wording.configureTool} to set them at runtime.`,
      );
    }
    return { owner, repo };
  }

  /**
   * The connected Gitea server's version (cached on the client), or null when
   * unknown. Only the Gitea platform invokes this — `versionGateHandler`
   * returns GitLab handlers unwrapped without a version probe, and
   * `gitea_status` is Gitea-only — and there the client is always a
   * `GiteaClient`, the only client with this method.
   */
  const getServerVersion = (): Promise<string | null> => (client as GiteaClient).getServerVersion();

  /**
   * Version-gate wrapper for tool handlers (Gitea platform only; GitLab
   * handlers pass straight through). Before the handler runs, the tool is
   * checked against `TOOL_VERSION_GATES`: an older connected server gets a
   * friendly, actionable isError message instead of an opaque API error, and
   * an unknown server version fails open. Gated tool registrations wrap their
   * handler with `withVersionGate("<tool>", handler)` at `registerTool` time.
   */
  const withVersionGate = <I,>(toolName: string, handler: ToolCallHandler<I>): ToolCallHandler<I> =>
    versionGateHandler(platform, getServerVersion, toolName, handler);

  // ── Issue CRUD ──

  server.registerTool(
    "list_issues",
    {
      description:
        "List issues in one Gitea repository. Paginated: page is 1-based, limit <= 100; keep paging until a page returns fewer than `limit`. Filters: state (default open), labels (comma-separated NAMES). RISK: Gitea may include pull requests here; to list only issues use search_issues with type='issues'. Example: list_issues({ state: 'open', page: 1, limit: 50 })",
      inputSchema: ListIssuesSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const issues = await client.listIssues({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(issues, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_issue",
    {
      description:
        "Fetch one issue by its `index` — the number shown in the issue URL (e.g. #42), NOT the internal `id`. Use to read the full body, labels, assignee, or milestone of a single issue.",
      inputSchema: GetIssueSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.getIssue(owner, repo, input.index);
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_issue",
    {
      description:
        "Create an issue. `title` is required. `labels` takes label IDs (numbers) — call list_labels first to map names to IDs, or add labels by name after creation via add_issue_labels. `assignees` is an array of usernames. Returns the created issue including its `number`.",
      inputSchema: CreateIssueSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.createIssue({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    },
  );

  server.registerTool(
    "update_issue",
    {
      description:
        "Update one issue by `index` (PATCH: only provided fields change). RISK: passing `labels` REPLACES the entire label set (give the full desired ID list) — to change a single label use add_issue_labels/remove_issue_label instead. `state` is 'open' or 'closed'; set milestone by ID. Optional `content_version` (from get_issue) enables optimistic locking on the body edit: the edit fails with 409 when the issue changed since your read — conflict detection needs Gitea 1.26+, older servers ignore the field and apply the edit unconditionally. To bulk-add/remove assignees WITHOUT replacing them use add_issue_assignees/remove_issue_assignees (Gitea 1.27.0+); `assignees` here REPLACES the whole set.",
      inputSchema: UpdateIssueSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.updateIssue({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    },
  );

  server.registerTool(
    "delete_issue",
    {
      description:
        "PERMANENTLY delete an issue by `index`. IRREVERSIBLE (no recycle bin) and may fail if the instance disallows deletion. Confirm the index with the user first; prefer update_issue({ state: 'closed' }) to close instead of delete.",
      inputSchema: DeleteIssueSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteIssue(owner, repo, input.index);
      return {
        content: [{ type: "text", text: `Issue #${input.index} deleted.` }],
      };
    },
  );

  server.registerTool(
    "search_issues",
    {
      description:
        "Search issues (and pull requests) across ALL repositories the token can see, by keyword/type/state/labels. Use for 'find issues about X' or duplicate detection across repos; set type='issues' to exclude pull requests. For listing one repo's issues use list_issues instead.",
      inputSchema: SearchIssuesSchema.shape,
    },
    async (input) => {
      const issues = await client.searchIssues(input);
      return {
        content: [{ type: "text", text: JSON.stringify(issues, null, 2) }],
      };
    },
  );

  // ── Issue assignees (bulk add/remove; Gitea 1.27.0+) ──

  server.registerTool(
    "add_issue_assignees",
    {
      description:
        "Assign one or more users to an issue IN ADDITION to the current assignees, by `index` (a pull request number works too — PR #N == Issue #N, the endpoint is shared). `assignees` is an array of usernames with repo access; unknown or unauthorized names fail 422. Returns the updated issue. Requires Gitea 1.27.0+ (older servers return a version-gate message — as a fallback, update_issue's `assignees` field sets assignees but REPLACES the entire set).",
      inputSchema: AddIssueAssigneesSchema.shape,
    },
    withVersionGate("add_issue_assignees", async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.addIssueAssignees(owner, repo, input.index, input.assignees);
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    }),
  );

  server.registerTool(
    "remove_issue_assignees",
    {
      description:
        "Remove one or more assignees from an issue by `index` (a pull request number works too — PR #N == Issue #N). `assignees` is an array of usernames; names not currently assigned are ignored by the server. Returns the updated issue. Requires Gitea 1.27.0+ (older servers return a version-gate message — as a fallback, update_issue's `assignees` field can clear assignees by passing the survivors only).",
      inputSchema: RemoveIssueAssigneesSchema.shape,
    },
    withVersionGate("remove_issue_assignees", async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.removeIssueAssignees(owner, repo, input.index, input.assignees);
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    }),
  );

  // ── Comments ──

  server.registerTool(
    "list_comments",
    {
      description:
        "List comments on one issue by its `index`. RISK: returns only the server's DEFAULT first page (this tool exposes no pagination), so long threads may be TRUNCATED — do not assume a short list means few comments. Gitea returns oldest-first. Each comment has an `id` (used to update/delete it), `body` (Markdown), `user`, and timestamps.",
      inputSchema: ListCommentsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const comments = await client.listComments(owner, repo, input.index);
      return {
        content: [{ type: "text", text: JSON.stringify(comments, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_comment",
    {
      description:
        "Add a comment to an issue by its `index`. `body` is required and supports Markdown. Returns the comment including its `id` — retain it to later update_comment/delete_comment that exact comment.",
      inputSchema: CreateCommentSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const comment = await client.createComment(owner, repo, input.index, input.body);
      return {
        content: [{ type: "text", text: JSON.stringify(comment, null, 2) }],
      };
    },
  );

  server.registerTool(
    "update_comment",
    {
      description:
        "Edit a comment by its `id` (NOT the issue `index` — get the id from list_comments). `body` is the full replacement Markdown. Only the comment author or a repo admin may edit (403 otherwise). No optimistic locking: comment edits accept no `content_version` on any Gitea version (conflict detection exists only for update_issue bodies, Gitea 1.26+) — re-read list_comments right before editing so you do not clobber a newer edit.",
      inputSchema: UpdateCommentSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const comment = await client.updateComment(owner, repo, input.id, input.body);
      return {
        content: [{ type: "text", text: JSON.stringify(comment, null, 2) }],
      };
    },
  );

  server.registerTool(
    "delete_comment",
    {
      description:
        "Delete a comment by its `id` (NOT the issue `index` — get the id from list_comments). IRREVERSIBLE. Confirm with the user first; only the author or a repo admin may delete (403 otherwise).",
      inputSchema: DeleteCommentSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteComment(owner, repo, input.id);
      return {
        content: [{ type: "text", text: `Comment #${input.id} deleted.` }],
      };
    },
  );

  // ── Issue attachments ──

  server.registerTool(
    "create_issue_attachment",
    {
      description:
        "Upload a local file as an attachment on an issue by its `index` (multipart/form-data). `file_path` reads a LOCAL file from the machine running gitea-mcp — confirm with the user before uploading any file. The path is confined: it must resolve inside the server's working directory (or GITEA_UPLOAD_ROOT), pass a filename-extension allow-list (plain text, documents, images, archives, patches — structured configs like .json/.yml/.yaml/.xml are rejected), avoid sensitive locations (.git, .env*, keys) and credential-named files (*credential*, *service-account*, *secret*, *token*, hosts.yml, settings.xml, auth.json), and stay under a 50 MiB cap. Optional `name` overrides the stored filename (defaults to the file's basename). Returns the created attachment including its `id`. RISK: instances can disable attachments (404) and cap upload size (oversized files fail 413/422).",
      inputSchema: CreateIssueAttachmentSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const { data, name } = await readUploadFile(input.file_path);
      const attachment = await client.createIssueAttachment(
        owner,
        repo,
        input.index,
        { data, name },
        input.name,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(attachment, null, 2) }],
      };
    },
  );

  server.registerTool(
    "list_issue_attachments",
    {
      description:
        "List the attachments on one issue by its `index`. Each attachment has `id` (used by get/edit/delete_issue_attachment), `name`, `size`, `download_count`, and `browser_download_url`. RISK: instances can disable attachments (404 means the feature is off).",
      inputSchema: ListIssueAttachmentsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const attachments = await client.listIssueAttachments(owner, repo, input.index);
      return {
        content: [{ type: "text", text: JSON.stringify(attachments, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_issue_attachment",
    {
      description:
        "Fetch one issue attachment's metadata by `attachment_id` (get the id from list_issue_attachments). Returns `id`, `name`, `size`, `download_count`, `browser_download_url` — it does NOT download the file content.",
      inputSchema: GetIssueAttachmentSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const attachment = await client.getIssueAttachment(owner, repo, input.index, input.attachment_id);
      return {
        content: [{ type: "text", text: JSON.stringify(attachment, null, 2) }],
      };
    },
  );

  server.registerTool(
    "edit_issue_attachment",
    {
      description:
        "Edit one issue attachment by `attachment_id` — renames it (`name` is the new filename). Get the id from list_issue_attachments.",
      inputSchema: EditIssueAttachmentSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const attachment = await client.editIssueAttachment(owner, repo, input.index, input.attachment_id, input.name);
      return {
        content: [{ type: "text", text: JSON.stringify(attachment, null, 2) }],
      };
    },
  );

  server.registerTool(
    "delete_issue_attachment",
    {
      description:
        "Delete one issue attachment by `attachment_id` (get the id from list_issue_attachments). IRREVERSIBLE. Confirm the attachment id with the user first.",
      inputSchema: DeleteIssueAttachmentSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteIssueAttachment(owner, repo, input.index, input.attachment_id);
      return {
        content: [{ type: "text", text: `Attachment #${input.attachment_id} deleted from issue #${input.index}.` }],
      };
    },
  );

  server.registerTool(
    "create_issue_comment_attachment",
    {
      description:
        "Upload a local file as an attachment on one issue COMMENT by its `comment_id` (get the id from list_comments; multipart/form-data, same shape and rules as create_issue_attachment). `file_path` reads a LOCAL file from the machine running gitea-mcp — confirm with the user before uploading any file. The path is confined the same way (upload root, extension allow-list without structured configs, sensitive locations and credential-named files rejected, 50 MiB cap). Optional `name` overrides the stored filename (defaults to the file's basename). Returns the created attachment including its `id`. RISK: instances can disable attachments (404) and cap upload size (oversized files fail 413/422).",
      inputSchema: CreateIssueCommentAttachmentSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const { data, name } = await readUploadFile(input.file_path);
      const attachment = await client.createIssueCommentAttachment(
        owner,
        repo,
        input.comment_id,
        { data, name },
        input.name,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(attachment, null, 2) }],
      };
    },
  );

  // ── Labels ──

  server.registerTool(
    "list_labels",
    {
      description:
        "List labels in a repo. Paginated (page 1-based, limit <= 100); page until a page returns fewer than `limit`. Each label has `id` (number), `name`, `color` (hex), `description`. ALWAYS call this before any label mutation — label endpoints mix names and ids (add/replace use NAMES, remove/update/delete use IDS).",
      inputSchema: ListLabelsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const labels = await client.listLabels(owner, repo, input.page, input.limit);
      return {
        content: [{ type: "text", text: JSON.stringify(labels, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_label",
    {
      description:
        "Create a label. `name` required and MUST be unique in the repo (a duplicate -> conflict error). `color` is 6-digit hex, with or without a leading '#' (e.g. '#ff0000' or 'ff0000'). `description` optional. Returns the label with its `id`.",
      inputSchema: CreateLabelSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const label = await client.createLabel({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(label, null, 2) }],
      };
    },
  );

  server.registerTool(
    "update_label",
    {
      description:
        "Update a label by `id` (number — NOT the name). Provide any of name/color/description (PATCH semantics). `color` is 6-digit hex. Get the id from list_labels.",
      inputSchema: UpdateLabelSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const label = await client.updateLabel({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(label, null, 2) }],
      };
    },
  );

  server.registerTool(
    "delete_label",
    {
      description:
        "Permanently delete a label by `id` (number — NOT the name). IRREVERSIBLE and also removes it from EVERY issue that currently has it. Get the id from list_labels and confirm with the user before deleting.",
      inputSchema: DeleteLabelSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteLabel(owner, repo, input.id);
      return {
        content: [{ type: "text", text: `Label #${input.id} deleted.` }],
      };
    },
  );

  server.registerTool(
    "add_issue_labels",
    {
      description:
        "Add labels to an issue by its `index`. `labels` is an array of label NAMES (strings) — NOT ids. Get valid names from list_labels; a name that does not exist errors (404). ADDITIVE: existing labels are kept. Duplicate names (both within the input and against labels already on the issue) are filtered out automatically — only labels not yet present are added.",
      inputSchema: AddIssueLabelsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const labels = await client.addIssueLabels(owner, repo, input.index, input.labels);
      return {
        content: [{ type: "text", text: JSON.stringify(labels, null, 2) }],
      };
    },
  );

  server.registerTool(
    "remove_issue_label",
    {
      description:
        "Remove ONE label from an issue. Takes the label `id` (number) — NOT the name. Get the id from list_labels (issue labels carry their id). Errors if the label is not currently on the issue.",
      inputSchema: RemoveIssueLabelSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.removeIssueLabel(owner, repo, input.index, input.id);
      return {
        content: [{ type: "text", text: `Label #${input.id} removed from issue #${input.index}.` }],
      };
    },
  );

  server.registerTool(
    "replace_issue_labels",
    {
      description:
        "REPLACE the issue's ENTIRE label set. `labels` is an array of label NAMES. Every existing label is removed and ONLY the listed ones remain. Read current labels first if any must survive; confirm with the user before replacing.",
      inputSchema: ReplaceIssueLabelsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const labels = await client.replaceIssueLabels(owner, repo, input.index, input.labels);
      return {
        content: [{ type: "text", text: JSON.stringify(labels, null, 2) }],
      };
    },
  );

  server.registerTool(
    "clear_issue_labels",
    {
      description:
        "Remove ALL labels from an issue by its `index`. Destructive for that issue's labels. Confirm with the user first; if a known subset must remain, use replace_issue_labels with that subset instead.",
      inputSchema: ClearIssueLabelsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.clearIssueLabels(owner, repo, input.index);
      return {
        content: [{ type: "text", text: `All labels cleared from issue #${input.index}.` }],
      };
    },
  );

  // ── Issue Dependencies ──

  server.registerTool(
    "list_issue_dependencies",
    {
      description:
        "List the issues that BLOCK this issue (its 'blocked by' dependencies). Paginated: page is 1-based, limit <= 100; keep paging until a page returns fewer than `limit`. Returns 404 if the repo has not enabled issue dependencies (`enable_issue_dependencies`). Use list_issue_blocks for the reverse direction (issues this issue blocks).",
      inputSchema: ListIssueDependenciesSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const deps = await client.listIssueDependencies({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(deps, null, 2) }],
      };
    },
  );

  server.registerTool(
    "add_issue_dependency",
    {
      description:
        "Make an issue depend on (be blocked by) another issue. `index` is the issue that gains the dependency; `dep_index` is the blocker. `dep_owner`/`dep_repo` default to the same repo but may point at another repo (requires the instance to enable AllowCrossRepositoryDependencies; on recent Gitea versions cross-repo dependencies are additionally restricted to the same owner by default). Returns the target issue (the dependent one).",
      inputSchema: AddIssueDependencySchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.addIssueDependency({
        owner,
        repo,
        index: input.index,
        depIndex: input.dep_index,
        depOwner: input.dep_owner,
        depRepo: input.dep_repo,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    },
  );

  server.registerTool(
    "remove_issue_dependency",
    {
      description:
        "Remove a dependency so `index` is no longer blocked by `dep_index`. `dep_owner`/`dep_repo` default to the same repo. Returns the target issue (the formerly dependent one). 404 if dependencies are not enabled on the repo.",
      inputSchema: RemoveIssueDependencySchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.removeIssueDependency({
        owner,
        repo,
        index: input.index,
        depIndex: input.dep_index,
        depOwner: input.dep_owner,
        depRepo: input.dep_repo,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    },
  );

  server.registerTool(
    "list_issue_blocks",
    {
      description:
        "List the issues that are BLOCKED BY this issue (its 'blocking' dependents). Paginated: page is 1-based, limit <= 100; keep paging until a page returns fewer than `limit`. Reverse direction of list_issue_dependencies (which lists the issues that block this one).",
      inputSchema: ListIssueBlocksSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const blocks = await client.listIssueBlocks({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(blocks, null, 2) }],
      };
    },
  );

  server.registerTool(
    "add_issue_block",
    {
      description:
        "Make an issue block another issue. `index` is the blocker; `dep_index` becomes blocked by (dependent on) `index`. `dep_owner`/`dep_repo` default to the same repo but may point at another repo (requires AllowCrossRepositoryDependencies; on recent Gitea versions cross-repo blocks are additionally restricted to the same owner by default). Returns the blocker issue.",
      inputSchema: AddIssueBlockSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.addIssueBlock({
        owner,
        repo,
        index: input.index,
        depIndex: input.dep_index,
        depOwner: input.dep_owner,
        depRepo: input.dep_repo,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    },
  );

  server.registerTool(
    "remove_issue_block",
    {
      description:
        "Remove a block so `index` no longer blocks `dep_index`. `dep_owner`/`dep_repo` default to the same repo. Returns the blocker issue. 404 if dependencies are not enabled on the repo.",
      inputSchema: RemoveIssueBlockSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const issue = await client.removeIssueBlock({
        owner,
        repo,
        index: input.index,
        depIndex: input.dep_index,
        depOwner: input.dep_owner,
        depRepo: input.dep_repo,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(issue, null, 2) }],
      };
    },
  );

  server.registerTool(
    "check_issue_blocked",
    {
      description:
        "Check whether an issue is blocked — i.e. has at least one dependency that is not yet closed (`state !== \"closed\"`). Returns a single structured verdict: `blocked`, `blockers` (the open dependency issues), `total_dependencies`, and `open_blockers`. A convenience aggregator over `list_issue_dependencies` that paginates internally (no page/limit input). Returns 404 if the repo has not enabled issue dependencies (`enable_issue_dependencies`).",
      inputSchema: CheckIssueBlockedSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const verdict = await client.checkIssueBlocked({ owner, repo, index: input.index });
      return {
        content: [{ type: "text", text: JSON.stringify(verdict, null, 2) }],
      };
    },
  );

  // ── Milestones ──

  server.registerTool(
    "list_milestones",
    {
      description:
        "List milestones in a repo. Paginated (page 1-based, limit <= 100). RISK: Gitea's DEFAULT returns only OPEN milestones — pass state='all' or 'closed' if you need closed/completed ones. Each milestone has `id`, `title`, `state`, `open_issues`, `closed_issues`, `due_on`.",
      inputSchema: ListMilestonesSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const milestones = await client.listMilestones(owner, repo, input.state, input.page, input.limit);
      return {
        content: [{ type: "text", text: JSON.stringify(milestones, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_milestone",
    {
      description:
        "Fetch one milestone by `id` (the internal id from list_milestones, NOT the title). Returns progress counts (open_issues / closed_issues), description, state, and due_on.",
      inputSchema: GetMilestoneSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const milestone = await client.getMilestone(owner, repo, input.id);
      return {
        content: [{ type: "text", text: JSON.stringify(milestone, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_milestone",
    {
      description:
        "Create a milestone. `title` required. `description` optional. `due_on` optional ISO 8601 (e.g. '2025-12-31T23:59:59Z'). New milestones start in state 'open'. Returns the milestone with its `id`.",
      inputSchema: CreateMilestoneSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const milestone = await client.createMilestone({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(milestone, null, 2) }],
      };
    },
  );

  server.registerTool(
    "update_milestone",
    {
      description:
        "Update a milestone by `id` (PATCH: only provided fields change). Provide any of title/description/due_on/state. `state` is 'open' or 'closed'. NOTE: closing a milestone does NOT close its open issues (they stay open, merely ungrouped) — close the issues separately if required.",
      inputSchema: UpdateMilestoneSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const milestone = await client.updateMilestone({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(milestone, null, 2) }],
      };
    },
  );

  server.registerTool(
    "delete_milestone",
    {
      description:
        "Permanently delete a milestone by `id`. IRREVERSIBLE. Issues assigned to it are NOT deleted — they keep existing but lose the milestone assignment (milestone becomes null). Confirm with the user first; prefer update_milestone({ state: 'closed' }) to preserve history.",
      inputSchema: DeleteMilestoneSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteMilestone(owner, repo, input.id);
      return {
        content: [{ type: "text", text: `Milestone #${input.id} deleted.` }],
      };
    },
  );

  // ── Topics ──

  server.registerTool(
    "list_topics",
    {
      description:
        "List a repository's topics (tags). Returns the topic name list for the repo — useful to inspect classification before editing. Topic names are lowercase letters, digits, and hyphens. Paginated (page 1-based, limit <= 100).",
      inputSchema: ListTopicsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const topics = await client.listTopics({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(topics, null, 2) }],
      };
    },
  );

  server.registerTool(
    "replace_topics",
    {
      description:
        "REPLACE a repository's ENTIRE topic set. `topics` is the full list of topic names that should remain after the call — every existing topic not listed is removed. Pass an empty array to clear all topics. Topic names: lowercase letters, digits, and hyphens, starting with a letter/digit. Read current topics with list_topics first if any must survive; confirm with the user before replacing.",
      inputSchema: ReplaceTopicsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const topics = await client.replaceTopics({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(topics, null, 2) }],
      };
    },
  );

  server.registerTool(
    "add_topic",
    {
      description:
        "Add ONE topic to a repository by name. Idempotent: adding an existing topic does not error. Topic name: lowercase letters, digits, and hyphens, starting with a letter/digit. To add several topics at once or to set the exact desired set, prefer replace_topics.",
      inputSchema: AddTopicSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.addTopic(owner, repo, input.topic);
      return {
        content: [{ type: "text", text: `Topic '${input.topic}' added to ${owner}/${repo}.` }],
      };
    },
  );

  server.registerTool(
    "remove_topic",
    {
      description:
        "Remove ONE topic from a repository by name. No error if the topic is not currently on the repo (idempotent delete). Topic name: lowercase letters, digits, and hyphens, starting with a letter/digit. Confirm with the user first.",
      inputSchema: RemoveTopicSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.removeTopic(owner, repo, input.topic);
      return {
        content: [{ type: "text", text: `Topic '${input.topic}' removed from ${owner}/${repo}.` }],
      };
    },
  );

  // ── Pull Requests ──

  server.registerTool(
    "list_pull_requests",
    {
      description:
        "List pull requests in one Gitea repository. Paginated: page is 1-based, limit <= 100; keep paging until a page returns fewer than `limit`. Filters: labels (comma-separated NAMES), sort, milestone. `state` is ALWAYS sent explicitly and defaults to 'open' — Gitea 29.0 changed the server-side default from all to open (go-gitea/gitea#40078), so the explicit default keeps the result set identical on every version; pass state='all' (or 'closed') for closed/merged PRs. Example: list_pull_requests({ state: 'open', page: 1, limit: 50 }). Cross-repo PR search uses search_issues({ type: 'pulls' }).",
      inputSchema: ListPullRequestsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const pulls = await client.listPullRequests({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(pulls, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_pull_request",
    {
      description:
        "Fetch one pull request by its `index` — the number shown in the PR URL (e.g. #42), NOT the internal `id`. Returns the full PR including base/head branches, mergeable status, merged flag, labels, and milestone.",
      inputSchema: GetPullRequestSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const pull = await client.getPullRequest(owner, repo, input.index);
      return {
        content: [{ type: "text", text: JSON.stringify(pull, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_pull_request",
    {
      description:
        "Create a pull request. `title`, `head` (source branch), and `base` (target branch) are required. For cross-fork PRs use 'owner:branch' in `head`. `labels` takes label IDs (numbers) — call list_labels first. Prefix the title with `WIP:` or `[WIP]` to prevent accidental merge while work is in progress. Returns the created PR including its `number`.",
      inputSchema: CreatePullRequestSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const pull = await client.createPullRequest({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(pull, null, 2) }],
      };
    },
  );

  server.registerTool(
    "update_pull_request",
    {
      description:
        "Update one pull request by `index` (PATCH: only provided fields change). Set `state` to 'closed' to close a PR WITHOUT merging (reopens with 'open'). Optional `content_version` (from get_pull_request) enables optimistic locking on the body edit — a mismatch fails 409; requires Gitea 1.26+, older servers ignore it and the edit applies unconditionally. RISK: passing `labels` REPLACES the entire label set (give the full desired ID list); `base` retargets the PR and is rarely reversible. To change a single label use add_issue_labels/remove_issue_label (PR #N == Issue #N — label endpoints are shared).",
      inputSchema: UpdatePullRequestSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const pull = await client.updatePullRequest({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(pull, null, 2) }],
      };
    },
  );

  server.registerTool(
    "merge_pull_request",
    {
      description:
        "Merge a pull request by `index`. `Do` selects the strategy: 'merge' (merge commit), 'squash' (single commit), 'rebase' (rebase + fast-forward), 'rebase-merge' (rebase + merge commit). Optional `merge_title`/`merge_message` (preferred aliases of the wire-level `MergeTitleField`/`MergeMessageField`) customize the merge commit's title/body; when omitted the message is composed by the SERVER, and its default changed in Gitea 29.0 for squash merges (go-gitea/gitea#39816) — set both explicitly when the exact commit message matters. `SHA` guards against branch drift. IRREVERSIBLE — confirm the index, strategy, and that the PR is mergeable (get_pull_request `mergeable: true`) with the user BEFORE merging. Check is_pull_merged first if unsure.",
      inputSchema: MergePullRequestSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.mergePullRequest({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: `Pull request #${input.index} merged (${input.Do}).` }],
      };
    },
  );

  server.registerTool(
    "is_pull_merged",
    {
      description:
        "Check whether a pull request has been merged. Returns a boolean (`true` = merged, `false` = not merged). Call before merge_pull_request to avoid a redundant attempt, or to confirm a PR's final state.",
      inputSchema: IsPullMergedSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const merged = await client.isPullMerged(owner, repo, input.index);
      return {
        content: [{ type: "text", text: JSON.stringify({ merged }, null, 2) }],
      };
    },
  );

  server.registerTool(
    "list_pull_commits",
    {
      description:
        "List the commits in one pull request by its `index`. Paginated (page 1-based, limit <= 100). Each entry has `sha`, `html_url`, the commit `message`, and an optional `author`. Useful for reviewing what a PR changes before merging.",
      inputSchema: ListPullCommitsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const commits = await client.listPullCommits(owner, repo, input.index, input.page, input.limit);
      return {
        content: [{ type: "text", text: JSON.stringify(commits, null, 2) }],
      };
    },
  );

  server.registerTool(
    "list_pull_files",
    {
      description:
        "List the files changed in one pull request by its `index`. Paginated (page 1-based, limit <= 100). Each entry has `filename`, `status` (added/modified/deleted/renamed), `additions`, `deletions`, `changes`, and `html_url`. Use to understand a PR's diff scope before reviewing or merging — create_pull_review line comments need these exact filenames.",
      inputSchema: ListPullFilesSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const files = await client.listPullFiles(owner, repo, input.index, input.page, input.limit);
      return {
        content: [{ type: "text", text: JSON.stringify(files, null, 2) }],
      };
    },
  );

  // ── Branches ──

  server.registerTool(
    "list_branches",
    {
      description:
        "List branches in one Gitea repository. Paginated: page is 1-based, limit <= 100. Each entry has `name`, the head `commit`, and protection flags (`protected`, `user_can_push`, `user_can_merge`). Use to discover branch names before PR creation or comparison.",
      inputSchema: ListBranchesSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const branches = await client.listBranches({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(branches, null, 2) }],
      };
    },
  );

  server.registerTool(
    "list_pull_reviews",
    {
      description:
        "List the reviews submitted on one pull request by its `index`. Paginated (page 1-based, limit <= 100). Each review has `id`, `user`, `state` (APPROVED, REQUEST_CHANGES, COMMENT), `body` (the summary text), and `official`. Use to see who approved or requested changes before merging. On GitLab this is an approximation: APPROVED entries come from the approvals API (their `id` is the approver's user ID) and review comments appear as COMMENT entries built from the merge request's notes — system notes are excluded.",
      inputSchema: ListPullReviewsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const reviews = await client.listPullReviews({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(reviews, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_branch",
    {
      description:
        "Fetch one branch by `branch` name — slashes are fine (e.g. 'feature/login-flow'), names are URL-encoded for you. Returns the name, the head `commit` (sha in `commit.id`), and protection info. 404 when the branch does not exist.",
      inputSchema: GetBranchSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const branch = await client.getBranch(owner, repo, input.branch);
      return {
        content: [{ type: "text", text: JSON.stringify(branch, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_pull_review",
    {
      description:
        "Fetch one review on a pull request by `index` + review `id` (the id comes from list_pull_reviews). Returns the review with its `state`, summary `body`, reviewer, and official flag. On GitLab the id addresses a merge-request NOTE (comment reviews only — approvals have no review object), so fetching an approval-derived id (a user ID) returns 404.",
      inputSchema: GetPullReviewSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const review = await client.getPullReview(owner, repo, input.index, input.id);
      return {
        content: [{ type: "text", text: JSON.stringify(review, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_branch",
    {
      description:
        "Create a new branch. `new_branch_name` is required; `old_branch_name` selects the source branch (must be an existing branch — tags and commit SHAs are rejected; defaults to the repository's default branch when omitted). The server rejects a duplicate name with 409 — call list_branches or get_branch first to pick a free name.",
      inputSchema: CreateBranchSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const branch = await client.createBranch({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(branch, null, 2) }],
      };
    },
  );

  server.registerTool(
    "delete_branch",
    {
      description:
        "Delete a branch by `branch` name (slashes are fine). IRREVERSIBLE unless the branch is merged — confirm the name with the user before deleting. The default branch and protected branches are rejected by the server (403/400).",
      inputSchema: DeleteBranchSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteBranch(owner, repo, input.branch);
      return {
        content: [{ type: "text", text: `Branch '${input.branch}' deleted from ${owner}/${repo}.` }],
      };
    },
  );

  server.registerTool(
    "compare_commits",
    {
      description:
        "Compare two branches or commits: returns `total_commits` and the commits `head` is ahead of `base` (direction is base...head, like git log base..head). `base` and `head` accept branch names (slashes are fine) or commit SHAs. Useful to review what merging head into base would bring. On GitLab the response keeps GitLab's native field names (no `total_commits`).",
      inputSchema: CompareCommitsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const compare = await client.compareCommits({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(compare, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_pull_review",
    {
      description:
        "Submit a review on a pull request by its `index`. `event` picks the verdict: 'APPROVE' (approval — sent to Gitea as its wire value 'APPROVED', so returned reviews show state 'APPROVED'), 'REQUEST_CHANGES' (blocking change request), or 'COMMENT' (feedback without a verdict). `body` is the review summary (Markdown). `comments` anchors line comments inside the diff: each entry needs `path` — the exact filename from list_pull_files — plus a line number that exists IN THE DIFF (a line the PR adds or removes; outside-diff lines fail), and optional `side: 'old'` to anchor removed lines instead of new ones (default 'new'). On GitLab: APPROVE calls the approve API, REQUEST_CHANGES posts the body as a note then unapproves, COMMENT posts a plain note, and line comments become discussions pinned via the MR's diff refs; a body-less COMMENT with no line comments fails. Confirm the event and index with the user — approvals are visible to everyone.",
      inputSchema: CreatePullReviewSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const review = await client.createPullReview({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(review, null, 2) }],
      };
    },
  );

  server.registerTool(
    "update_pull_review",
    {
      description:
        "Update the summary body of an already-submitted review by `index` + review `id` (from list_pull_reviews). Returns the updated review. Editing does not change the verdict, the reviewer, or the official flag — submit a fresh review with create_pull_review to change those. Requires Gitea 29.0.0+ (older servers reject the endpoint; the gate answers with guidance instead of a 404). On GitLab the id addresses a merge-request NOTE (comment reviews only — approval-derived ids usually return 404).",
      inputSchema: UpdatePullReviewSchema.shape,
    },
    withVersionGate("update_pull_review", async (input: z.infer<typeof UpdatePullReviewSchema>) => {
      const { owner, repo } = resolve(input);
      const review = await client.updatePullReview({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(review, null, 2) }],
      };
    }),
  );

  server.registerTool(
    "resolve_review_comment",
    {
      description:
        "Resolve or un-resolve a pull request review comment thread by comment `id`. `resolved: true` marks the thread resolved (concluded — the concern it raised is addressed), `resolved: false` reopens it. Requires Gitea 1.26.0+ (older servers have no resolve endpoint; the gate answers with guidance instead of a 404). On GitLab the comment id addresses a merge-request note and the wrapping discussion is resolved; threads that GitLab does not consider resolvable are rejected by the server.",
      inputSchema: ResolveReviewCommentSchema.shape,
    },
    withVersionGate(
      "resolve_review_comment",
      async (input: z.infer<typeof ResolveReviewCommentSchema>) => {
        const { owner, repo } = resolve(input);
        await client.resolveReviewComment({ ...input, owner, repo });
        return {
          content: [
            {
              type: "text",
              text: `Comment #${input.id} ${input.resolved ? "resolved" : "un-resolved"}.`,
            },
          ],
        };
      },
    ),
  );

  server.registerTool(
    "reply_review_comment",
    {
      description:
        "Reply inside a pull request review comment thread by comment `id`. `body` is the reply text (Markdown); the reply stays anchored to the original diff line. Use to answer review feedback without opening a new thread. Requires Gitea 1.27.0+ (older servers have no reply endpoint; the gate answers with guidance instead of a 404). On GitLab the comment id addresses a merge-request note and the reply is posted into the wrapping discussion.",
      inputSchema: ReplyReviewCommentSchema.shape,
    },
    withVersionGate(
      "reply_review_comment",
      async (input: z.infer<typeof ReplyReviewCommentSchema>) => {
        const { owner, repo } = resolve(input);
        const comment = await client.replyReviewComment({ ...input, owner, repo });
        return {
          content: [{ type: "text", text: JSON.stringify(comment, null, 2) }],
        };
      },
    ),
  );

  server.registerTool(
    "list_pull_review_comments",
    {
      description:
        "List all review (line) comments of one pull request by its `index`, with their comment `id`s — the id-discovery entry for resolve_review_comment and reply_review_comment, which address threads by `id` and have no other id listing. Paginated (page 1-based, limit <= 100): on Gitea `page` is an exact page; on GitLab `page` is the start page and everything from there through the first short page is collected, so paging from 1 returns the full set. Each comment carries `id`, `body`, `path`, `line`/`side` (the diff anchor), `pull_request_review_id`, `in_reply_to_id` (set on replies), and `resolver` (set once the thread is resolved — use resolve_review_comment to flip it). Requires Gitea 29.0.0+ (the PR-wide list endpoint is new there; the gate answers with guidance instead of a 404). On GitLab the comments are the merge request's discussion notes (flattened; system notes excluded — resolution state is not part of the payload).",
      inputSchema: ListPullReviewCommentsSchema.shape,
    },
    withVersionGate(
      "list_pull_review_comments",
      async (input: z.infer<typeof ListPullReviewCommentsSchema>) => {
        const { owner, repo } = resolve(input);
        const comments = await client.listPullReviewComments({ ...input, owner, repo });
        return {
          content: [{ type: "text", text: JSON.stringify(comments, null, 2) }],
        };
      },
    ),
  );

  // ── Actions ──

  server.registerTool(
    "list_action_runs",
    {
      description:
        "List Gitea Actions workflow runs in one repository. Paginated: page is 1-based, limit <= 100; keep paging until a page returns fewer than `limit`. Filters: branch, event (push, pull_request, schedule, etc.), status (pending, queued, waiting, in_progress, running, success, failure, skipped, cancelled), actor (username that triggered the run), head_sha. The response is a wrapper object { workflow_runs: [...], count: number } — the runs live under the `workflow_runs` key, NOT at the top level. Use this to find a run's `id` before calling get_action_run, cancel_action_run, or rerun_action_run.",
      inputSchema: ListActionRunsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const runs = await client.listActionRuns({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(runs, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_action_run",
    {
      description:
        "Fetch one Actions workflow run by its `runId` (the numeric run ID from list_action_runs or the Gitea web UI — NOT the workflow name or index). Returns the full run including status, conclusion, head_branch, head_sha, event, started_at, completed_at, and actor. Call this BEFORE cancel_action_run (to verify the run is still active) or rerun_action_run (to verify it has completed and is rerunnable).",
      inputSchema: GetActionRunSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const run = await client.getActionRun(owner, repo, input.runId);
      return {
        content: [{ type: "text", text: JSON.stringify(run, null, 2) }],
      };
    },
  );

  server.registerTool(
    "cancel_action_run",
    {
      description:
        "Cancel one Actions workflow run by `runId`. Only valid on runs that are still ACTIVE (status: queued, waiting, in_progress, running, pending) — cancelling an already-completed run returns an error. PARTIALLY DESTRUCTIVE: active jobs are killed and their partial results are discarded. ALWAYS call get_action_run first to confirm the run is still active, and confirm the runId with the user before cancelling. The run's conclusion becomes 'cancelled' after a successful cancel.",
      inputSchema: CancelActionRunSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.cancelActionRun(owner, repo, input.runId);
      return {
        content: [{ type: "text", text: `Action run #${input.runId} cancelled.` }],
      };
    },
  );

  server.registerTool(
    "rerun_action_run",
    {
      description:
        "Rerun an entire Actions workflow run by `runId`. Only valid on runs that have COMPLETED (status: success, failure, cancelled, skipped) — rerunning an active run returns an error. Requires Gitea 1.26.0+. Creates a NEW run (incrementing run_attempt); the original run is not modified. ALWAYS call get_action_run first to confirm the run has completed, and confirm the runId with the user before rerunning. To rerun ONLY the failed jobs instead of the whole run, use rerun_action_run_failed_jobs.",
      inputSchema: RerunActionRunSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const run = await client.rerunActionRun(owner, repo, input.runId);
      return {
        content: [{ type: "text", text: run ? JSON.stringify(run, null, 2) : `Action run #${input.runId} rerun started.` }],
      };
    },
  );

  server.registerTool(
    "rerun_action_run_failed_jobs",
    {
      description:
        "Rerun ONLY the failed jobs of an Actions workflow run by `runId`. More efficient than rerun_action_run when most jobs succeeded and only a subset failed. Only valid on completed runs. Requires Gitea 1.26.0+. ALWAYS call get_action_run first to confirm the run has completed and has failed jobs (conclusion: failure), and confirm the runId with the user before rerunning.",
      inputSchema: RerunActionRunFailedJobsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.rerunActionRunFailedJobs(owner, repo, input.runId);
      return {
        content: [{ type: "text", text: `Failed jobs rerun started for action run #${input.runId}.` }],
      };
    },
  );

  server.registerTool(
    "list_workflow_jobs",
    {
      description:
        "List the jobs of ONE Actions workflow run by `runId` (the run ID from list_action_runs). Paginated: page is 1-based, limit <= 100. Each job carries `id` (feed it into get_workflow_job_logs), `name`, `status`/`conclusion`, `started_at`/`completed_at`, `runner_name`, and per-`steps` states — the per-job breakdown run-level get_action_run does not show. Requires Gitea 1.25.0+ (older servers return a version-gate message — use get_action_run for run-level status only).",
      inputSchema: ListWorkflowJobsSchema.shape,
    },
    withVersionGate("list_workflow_jobs", async (input) => {
      const { owner, repo } = resolve(input);
      const jobs = await client.listWorkflowJobs({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(jobs, null, 2) }],
      };
    }),
  );

  server.registerTool(
    "get_workflow_job_logs",
    {
      description:
        "Fetch one Actions job's raw log text by `jobId` (the job ID from list_workflow_jobs — NOT the run ID). Returns the log as PLAIN TEXT (not JSON). Requires Gitea 1.24.0+ (older servers return a version-gate message — open the run's `html_url` from get_action_run to read logs in the web UI).",
      inputSchema: GetWorkflowJobLogsSchema.shape,
    },
    withVersionGate("get_workflow_job_logs", async (input) => {
      const { owner, repo } = resolve(input);
      const logs = await client.getWorkflowJobLogs(owner, repo, input.jobId);
      return {
        // A job with no output yet answers 200 with an EMPTY body (the client
        // resolves undefined) — an absent `text` field would be an invalid
        // TextContent, so serialize the empty string instead.
        content: [{ type: "text", text: logs ?? "" }],
      };
    }),
  );

  server.registerTool(
    "delete_workflow_run",
    {
      description:
        "PERMANENTLY delete one Actions workflow run by `runId` — the run, its jobs, and its logs are all removed. IRREVERSIBLE (unlike cancel, a deleted run cannot even be rerun). Confirm the runId with the user first; prefer cancel_action_run for an ACTIVE run you merely want to stop. Requires Gitea 1.25.0+ (older servers return a version-gate message; completed runs simply cannot be removed there).",
      inputSchema: DeleteWorkflowRunSchema.shape,
    },
    withVersionGate("delete_workflow_run", async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteWorkflowRun(owner, repo, input.runId);
      return {
        content: [{ type: "text", text: `Action run #${input.runId} deleted.` }],
      };
    }),
  );

  // ── Releases ──

  server.registerTool(
    "list_releases",
    {
      description:
        "List releases in one Gitea repository. Paginated: page is 1-based, limit <= 100; keep paging until a page returns fewer than `limit`. Optional filters: draft (true = drafts only, false = published only) and prerelease (true = prereleases only, false = stable only). Each release carries `id` (used by get_release/update_release/delete_release), `tag_name`, `name` (title), `body` (release notes), `draft`, `prerelease`, and `attachments`. Example: list_releases({ page: 1, limit: 50 })",
      inputSchema: ListReleasesSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const releases = await client.listReleases({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(releases, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_release",
    {
      description:
        "Fetch one release by its numeric `id` (NOT the tag name — get the id from list_releases). Returns the full release including the title (`name`), release notes (`body`), `tag_name`, `draft`/`prerelease` flags, `target_commitish`, and `attachments`. Use get_release_by_tag to look up a release when you only know the tag name.",
      inputSchema: GetReleaseSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const release = await client.getRelease(owner, repo, input.id);
      return {
        content: [{ type: "text", text: JSON.stringify(release, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_release_by_tag",
    {
      description:
        "Fetch one release by its `tag` name (e.g. 'v1.2.0'). Useful when you only know the Git tag, not the numeric release `id`. Returns the same release shape as get_release; the response includes the `id` needed for update_release/delete_release. NOTE: tag lookup is CASE-SENSITIVE on Gitea 29.0+ (earlier versions matched case-insensitively) — use the tag's exact spelling, confirmed via list_releases.",
      inputSchema: GetReleaseByTagSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const release = await client.getReleaseByTag(owner, repo, input.tag);
      return {
        content: [{ type: "text", text: JSON.stringify(release, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_release",
    {
      description:
        "Create a release. `tag_name` is required (the Git tag, e.g. 'v1.2.0'); the tag is created if it does not exist. `name` is the human-readable title; `body` is the release notes (Markdown). `target_commitish` (branch or SHA) controls where the tag points (defaults to the repo's default branch). `draft` and `prerelease` are optional booleans. Returns the created release including its numeric `id`.",
      inputSchema: CreateReleaseSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const release = await client.createRelease({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(release, null, 2) }],
      };
    },
  );

  server.registerTool(
    "update_release",
    {
      description:
        "Update one release by numeric `id` (PATCH: only provided fields change). Edit `name` (title), `body` (release notes), toggle `draft`/`prerelease`, retarget via `target_commitish`, or rename the tag via `tag_name`. `tag_name` renames the underlying Git tag — use with care. Publish a draft by setting draft=false. Get the id from list_releases or get_release_by_tag first.",
      inputSchema: UpdateReleaseSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const release = await client.updateRelease({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(release, null, 2) }],
      };
    },
  );

  server.registerTool(
    "delete_release",
    {
      description:
        "PERMANENTLY delete a release by its numeric `id` (NOT the tag name). IRREVERSIBLE. Depending on Gitea configuration the underlying Git tag may or may not be deleted too. Confirm the id with the user first; prefer update_release({ draft: true }) to unpublish without deleting.",
      inputSchema: DeleteReleaseSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteRelease(owner, repo, input.id);
      return {
        content: [{ type: "text", text: `Release #${input.id} deleted.` }],
      };
    },
  );

  // ── Repository ──

  server.registerTool(
    "update_repo",
    {
      description:
        "Edit ONE repository's metadata (PATCH: only provided fields change). Provide any of name/description/website/private/default_branch. Use `description` to change the repo description (pass an empty string to clear it). NOTE: `name` RENAMES the repo and changes its URL — confirm with the user first. Returns the updated repository.",
      inputSchema: UpdateRepoSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const updated = await client.updateRepo({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.registerTool(
    "fork_repository",
    {
      description:
        "Fork a repository into the authenticated user's namespace (or into `organization` when given), optionally renaming the fork with `name`. IDEMPOTENT: when the fork already exists, the existing fork is returned instead of an API conflict error. Returns the forked repo JSON — owner/name plus the clone URLs (`clone_url` HTTPS and `ssh_url` on Gitea; `http_url_to_repo`/`ssh_url_to_repo` on GitLab, whose `name` renames only the display name, not the URL path).",
      inputSchema: ForkRepositorySchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const fork = await client.forkRepository({
        owner,
        repo,
        name: input.name,
        organization: input.organization,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(fork, null, 2) }],
      };
    },
  );

  // ── Wiki ──

  server.registerTool(
    "list_wiki_pages",
    {
      description:
        "List all wiki pages in one Gitea repository (metadata only: title, html_url, sub_url, last_commit — no page content). Paginated: page is 1-based, limit <= 100; keep paging until a page returns fewer than `limit`. Requires the repo's wiki feature to be enabled (404 otherwise). Example: list_wiki_pages({ page: 1, limit: 50 })",
      inputSchema: ListWikiPagesSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const pages = await client.listWikiPages({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(pages, null, 2) }],
      };
    },
  );

  server.registerTool(
    "get_wiki_page",
    {
      description:
        "Fetch one wiki page by its `pageName` — the page title as it appears in the wiki URL (e.g. 'Home', 'Getting-Started'). Returns the full page with `content` DECODED to plain Markdown (the API's base64 is handled for you), plus `footer`, `sidebar`, `commit_count`, and `last_commit`. Use list_wiki_pages first if you are unsure of the exact page name.",
      inputSchema: GetWikiPageSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const page = await client.getWikiPage(owner, repo, input.pageName);
      return {
        content: [{ type: "text", text: JSON.stringify(page, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_wiki_page",
    {
      description:
        "Create a wiki page. `title` is required ('Home' is the wiki landing page; '_Sidebar' / '_Footer' are the layout pages). `content` is plain Markdown — base64 encoding is handled for you. `message` is an optional commit message. RISK: fails if a page with that title already exists — call list_wiki_pages or get_wiki_page first and use update_wiki_page for existing pages. Returns the created page with decoded content.",
      inputSchema: CreateWikiPageSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const page = await client.createWikiPage({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(page, null, 2) }],
      };
    },
  );

  server.registerTool(
    "update_wiki_page",
    {
      description:
        "Edit an existing wiki page by `pageName` (PATCH: only provided fields change). `content` is plain Markdown (base64 handled for you); omit it to keep the current content. RISK: passing `title` RENAMES the page, which breaks existing links to the old name. Read the page with get_wiki_page first if it may have changed since your last read. Returns the updated page with decoded content.",
      inputSchema: UpdateWikiPageSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const page = await client.updateWikiPage({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(page, null, 2) }],
      };
    },
  );

  server.registerTool(
    "delete_wiki_page",
    {
      description:
        "PERMANENTLY delete a wiki page by `pageName`. The page is removed from the wiki; its history survives only in the wiki git repository (clone <repo>.wiki.git to recover), so treat this as IRREVERSIBLE from the API. Confirm the pageName with the user first; prefer update_wiki_page to blank or redirect a page instead of deleting it.",
      inputSchema: DeleteWikiPageSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      await client.deleteWikiPage(owner, repo, input.pageName);
      return {
        content: [{ type: "text", text: `Wiki page '${input.pageName}' deleted.` }],
      };
    },
  );

  server.registerTool(
    "list_wiki_revisions",
    {
      description:
        "List the revision history of one wiki page by `pageName` (newest first). Returns { commits: [{ sha, message, author, commiter }], count }. Paginated: page is 1-based; keep paging while a page returns a full page of commits. Use to audit who changed a page and when, before reverting or summarizing changes.",
      inputSchema: ListWikiRevisionsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const revisions = await client.listWikiRevisions(owner, repo, input.pageName, input.page);
      return {
        content: [{ type: "text", text: JSON.stringify(revisions, null, 2) }],
      };
    },
  );

  // ── Projects ──

  server.registerTool(
    "list_projects",
    {
      description:
        "List a repository's project boards (kanban). Filter by `state` (open/closed/all); paginated (page/limit). Requires Gitea >= 28.0.0 — older servers get a version-gate error; check `serverVersion` with gitea_status first. Example: list_projects({ state: 'open' })",
      inputSchema: ListProjectsSchema.shape,
    },
    withVersionGate("list_projects", async (input) => {
      const { owner, repo } = resolve(input);
      const projects = await client.listProjects({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(projects, null, 2) }],
      };
    }),
  );

  server.registerTool(
    "get_project",
    {
      description:
        "Fetch one repository project board (kanban) by `id` (from list_projects), including its issue counts and template type. Requires Gitea >= 28.0.0 — older servers get a version-gate error; check `serverVersion` with gitea_status first.",
      inputSchema: GetProjectSchema.shape,
    },
    withVersionGate("get_project", async (input) => {
      const { owner, repo } = resolve(input);
      const project = await client.getProject({ owner, repo, id: input.id });
      return {
        content: [{ type: "text", text: JSON.stringify(project, null, 2) }],
      };
    }),
  );

  // ── Repository contents & code search ──

  server.registerTool(
    "get_file_contents",
    {
      description:
        "Read a file, directory listing, symlink, or submodule entry from a repository at `ref` (defaults to the default branch). Files return `content` as PLAIN TEXT (base64 decoded); a directory path returns the metadata-only entry list — use it to explore a repo before reading files. Available on every supported Gitea version. Example: get_file_contents({ filepath: 'src/index.ts' })",
      inputSchema: GetFileContentsSchema.shape,
    },
    async (input) => {
      const { owner, repo } = resolve(input);
      const contents = await client.getFileContents({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(contents, null, 2) }],
      };
    },
  );

  server.registerTool(
    "search_code",
    {
      description:
        "Search ONE repository's code: `q` — all terms must occur in a file, supports \"exact phrases\", /regexp/, and path:DIR (no language/repo qualifiers). Search the default branch or `ref`. Requires Gitea >= 29.0.0 — older servers get a version-gate error; check `serverVersion` with gitea_status first. Example: search_code({ q: 'registerTool' })",
      inputSchema: SearchCodeSchema.shape,
    },
    withVersionGate("search_code", async (input) => {
      const { owner, repo } = resolve(input);
      const results = await client.searchCode({ ...input, owner, repo });
      return {
        content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
      };
    }),
  );

  // ── Commit maintenance (cherry-pick / revert / merge queue) ──
  // Server-side API operations — no local git involved.

  server.registerTool(
    "cherry_pick_commit",
    {
      description:
        "Cherry-pick a commit by `sha` onto `branch` (defaults to the default branch) — a SERVER-SIDE API operation, no local git. Optionally commit to a new branch (`new_branch`), override `message`, `dry_run` to test applicability first, or `force_push` an existing target branch. Requires Gitea >= 29.0.0. Confirm with the user before writing to a branch others build on.",
      inputSchema: CherryPickCommitSchema.shape,
    },
    withVersionGate("cherry_pick_commit", async (input) => {
      const { owner, repo } = resolve(input);
      const result = await client.cherryPickCommit({ ...input, owner, repo });
      // Gitea answers a passing dry run with 204 No Content → undefined result;
      // JSON.stringify(undefined) would produce an invalid MCP result, so the
      // empty body becomes an explicit confirmation (void-tool pattern).
      if (result === undefined) {
        return {
          content: [{
            type: "text",
            text: `Dry run OK: commit ${input.sha} applies to ${input.branch ?? "the default branch"}; nothing was committed.`,
          }],
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }),
  );

  server.registerTool(
    "revert_commit",
    {
      description:
        "Revert a commit by `sha` on `branch` (defaults to the default branch) — the server-side inverse of cherry_pick_commit, same options (`new_branch`, `message`, `dry_run`, `force_push`, `signoff`). A SERVER-SIDE API operation, no local git. Requires Gitea >= 29.0.0. Confirm with the user before reverting — the revert is a new commit pushed to the branch.",
      inputSchema: RevertCommitSchema.shape,
    },
    withVersionGate("revert_commit", async (input) => {
      const { owner, repo } = resolve(input);
      const result = await client.revertCommit({ ...input, owner, repo });
      // Gitea answers a passing dry run with 204 No Content → undefined result;
      // JSON.stringify(undefined) would produce an invalid MCP result, so the
      // empty body becomes an explicit confirmation (void-tool pattern).
      if (result === undefined) {
        return {
          content: [{
            type: "text",
            text: `Dry run OK: commit ${input.sha} reverts cleanly on ${input.branch ?? "the default branch"}; nothing was committed.`,
          }],
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }),
  );

  server.registerTool(
    "list_merge_queue",
    {
      description:
        "Get the merge queue entry of a pull request (`index` = PR number): queue `position`, `state` (queued / awaiting_checks / mergeable / unmergeable), `base_branch`, `enqueued_at`, and the queue commit testing it. Requires Gitea >= 29.0.0. A 404 means the PR currently has NO queue entry — not enqueued, merge queues disabled on the repo, or the PR does not exist; the API does not distinguish the three. Read-only — queue updates happen through the PR tools.",
      inputSchema: ListMergeQueueSchema.shape,
    },
    withVersionGate("list_merge_queue", async (input) => {
      const { owner, repo } = resolve(input);
      const entry = await client.listMergeQueue({ owner, repo, index: input.index });
      return {
        content: [{ type: "text", text: JSON.stringify(entry, null, 2) }],
      };
    }),
  );

  // ── Helpers ──

  server.registerTool(
    "resolve_repo",
    {
      description:
        "Detect baseUrl/owner/repo from a git repository's remotes (SSH or HTTPS). Reads `upstream` first, then `origin`, then any other remote; all discovered remotes are returned, with userinfo stripped from every echoed URL so a credentialed remote never leaks its secret. `path` defaults to the current directory; when given, it must be an existing directory containing a `.git` entry (a normal checkout or a linked worktree) — a missing, non-directory, or non-git path fails with a hint instead of a raw fs error. Call ONCE at the start of a session to establish owner/repo for later calls instead of guessing. Errors if no parseable remote is found.",
      inputSchema: ResolveRepoSchema.shape,
    },
    async (input) => {
      // An explicit `path` is validated and canonicalized (realpath, existing
      // directory, contains .git) before it reaches the config resolver; the
      // default keeps the historical process.cwd() flow, where a missing
      // config is handled by the friendly error below.
      const dir = input.path
        ? await resolveGitRepositoryDir(input.path)
        : process.cwd();
      const gitConfigPath = await resolveGitConfigPath(dir);
      let content: string;
      try {
        content = await readFile(gitConfigPath, "utf-8");
      } catch (err) {
        // The resolved path is host-derived (cwd, worktree pointers), and Node
        // embeds it in every fs error message — a raw error here would hand the
        // MCP client the full local path (the leak an unreadable worktree
        // pointer produces, e.g. a `D:/...` gitdir read under POSIX). Branch on
        // err.code only; the thrown message never contains the path. ENOENT
        // (no config) and ENOTDIR (a `.git` file component blocks the
        // conventional path — what Linux actually reports here) both mean
        // "no readable config in this directory"; anything else is a genuine
        // read failure.
        const code = (err as NodeJS.ErrnoException).code;
        throw new Error(
          code === "ENOENT" || code === "ENOTDIR"
            ? "No readable git config found: pass the repository path, or run resolve_repo from inside a git repository."
            : "The git config for this directory is unreadable, so its remotes cannot be resolved.",
        );
      }
      const parsed = parseRemotes(content);
      if (parsed.length === 0) {
        throw new Error(`No parseable git remotes found in ${gitConfigPath}`);
      }
      // parseRemotes yields only successfully parsed remotes and the empty
      // case threw above, so selectRemote's null return (its empty-input
      // case) is impossible here.
      const selected = selectRemote(parsed)!;
      const remotes: Record<string, { baseUrl: string; owner: string; repo: string; url: string }> = {};
      for (const r of parsed) {
        // Redaction: a remote URL may embed `user:token@` credentials — echo
        // it with the userinfo stripped so the secret never reaches tool output.
        remotes[r.remote] = { baseUrl: r.baseUrl, owner: r.owner, repo: r.repo, url: stripUrlUserInfo(r.url) };
      }
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            baseUrl: selected.baseUrl,
            owner: selected.owner,
            repo: selected.repo,
            remote: selected.remote,
            remote_url: stripUrlUserInfo(selected.url),
            remotes,
          }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "list_my_repos",
    {
      description:
        "List repositories the authenticated token's user can access (across ALL owners/orgs). Paginated (page 1-based, limit <= 100). Each repo object is large — keep `limit` modest. Use to DISCOVER owner/repo values or find where to work, not to list one repo's issues.",
      inputSchema: ListMyReposSchema.shape,
    },
    async (input) => {
      const repos = await client.listMyRepos(input.page, input.limit);
      return {
        content: [{ type: "text", text: JSON.stringify(repos, null, 2) }],
      };
    },
  );

  // ── Configure + status (one diagnostic pair per platform) ──

  /**
   * Shared body of the configure tool (identical flow for both platforms):
   * re-discovery → atomic `client.configure()` → session scalar updates →
   * redacted summary. `defaultDiscover` selects the platform's three-source
   * discovery; the `deps.discoverCredentials` injection point (used by
   * hermetic tests) overrides it.
   */
  const configureConnection = async (
    input: { base_url?: string; owner?: string; repo?: string; username?: string },
    defaultDiscover: (
      options: DiscoverCredentialsForHostOptions,
    ) => Promise<DiscoverCredentialsForHostResult>,
    toolName: string,
  ) => {
    if (!input.base_url && !input.owner && !input.repo && !input.username) {
      throw new Error("At least one of base_url, owner, repo, or username must be provided.");
    }

    const discover = deps?.discoverCredentials ?? defaultDiscover;

    // 1) Compute the target baseUrl (input.base_url ?? current).
    const currentBaseUrl = client.getBaseUrl();
    const targetBaseUrl = input.base_url ?? currentBaseUrl;

    // Re-discovery is triggered by providing base_url or username.
    const needsRediscovery = input.base_url !== undefined || input.username !== undefined;

    let newCandidates: CandidateCredential[] | undefined;

    if (needsRediscovery) {
      // If re-discovery is needed but no baseUrl exists → error.
      if (!targetBaseUrl) {
        throw new Error(
          `Cannot trigger credential re-discovery without a base_url. Provide base_url first (e.g. call ${toolName} with base_url set).`,
        );
      }
      // 2) Call discoverCredentials — on throw, abort entirely with zero state change.
      const repoPath =
        session.defaultOwner && session.defaultRepo
          ? `${session.defaultOwner}/${session.defaultRepo}`
          : undefined;
      const discovered = await discover({
        baseUrl: targetBaseUrl,
        // Host-agnostic sources (env token, bare config token) follow the
        // startup host: re-discovery for a foreign host drops them, so a
        // base_url switch can never send them to another instance.
        boundBaseUrl: session.boundBaseUrl,
        username: input.username ?? session.username,
        repoPath,
      });
      newCandidates = discovered.candidates;
      session.gitAvailable = discovered.gitAvailable;
    }

    // 3) client.configure({ baseUrl, candidates }) — atomic replacement.
    client.configure({
      baseUrl: targetBaseUrl ?? undefined,
      candidates: newCandidates,
    });

    // 4) Update session scalar fields.
    if (input.owner !== undefined) session.defaultOwner = input.owner;
    if (input.repo !== undefined) session.defaultRepo = input.repo;
    if (input.username !== undefined) session.username = input.username;

    // 5) Return a redacted summary — secrets never appear in tool output.
    const status = client.getCredentialStatus();
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              configured: status.configured,
              baseUrl: status.baseUrl,
              owner: session.defaultOwner,
              repo: session.defaultRepo,
              username: session.username,
              candidates: status.candidates,
            },
            null,
            2,
          ),
        },
      ],
    };
  };

  const statusPayload = () => {
    const status = client.getCredentialStatus();
    return {
      ...status,
      ...(session.gitAvailable !== undefined ? { gitAvailable: session.gitAvailable } : {}),
      owner: session.defaultOwner,
      repo: session.defaultRepo,
      username: session.username,
    };
  };

  if (platform === "gitlab") {
    server.registerTool(
      "configure_gitlab",
      {
        description:
          "Configure the GitLab connection at runtime (session-scoped, never persisted). Accepts base_url, owner, repo, and/or username — at least one is required. Providing base_url or username triggers credential re-discovery from the local sources (GITLAB_REPO_URL repo URL, git config [gitlab] token, GITLAB_TOKEN env, git credential helpers). Tokens never pass through this tool; they are always read from the local credential sources. Host-agnostic credentials — GITLAB_TOKEN and a bare [gitlab] token config section — apply only to the host the server was bound to at startup (GITLAB_BASE_URL / GITLAB_REPO_URL / first git remote): switching base_url to a different host keeps only host-scoped credentials (a URL-scoped [gitlab \"<url>\"] token, GITLAB_REPO_URL, git credential helpers), and switching back restores them. username strictly narrows the git credential lookup to that identity (no fallback to other identities). Use this when the server started unconfigured or when you need to switch instances/identities mid-session.",
        inputSchema: ConfigureGitlabSchema.shape,
      },
      (input) => configureConnection(input, discoverGitLabCredentialsForHost, "configure_gitlab"),
    );

    server.registerTool(
      "gitlab_status",
      {
        description:
          "Report the resolved GitLab connection and credential state: whether the server is configured, the current baseUrl, every discovered credential candidate (source, schemes, status, masked username, secretPresent boolean), whether the git binary could be used for credential discovery (gitAvailable — false means only GITLAB_REPO_URL / GITLAB_TOKEN env or anonymous mode remain: install git or set GITLAB_REPO_URL / GITLAB_TOKEN), and the session-scoped target (owner, repo, username). Secrets are NEVER returned. Use this when a tool returns 401/403 or GitLabNotConfiguredError to diagnose the connection state. Takes no input.",
        inputSchema: GitlabStatusSchema.shape,
      },
      async () => ({
        content: [{ type: "text" as const, text: JSON.stringify(statusPayload(), null, 2) }],
      }),
    );
  } else {
    server.registerTool(
      "configure_gitea",
      {
        description:
          "Configure the Gitea connection at runtime (session-scoped, never persisted). Accepts base_url, owner, repo, and/or username — at least one is required. Providing base_url or username triggers credential re-discovery from the local sources (GITEA_REPO_URL repo URL, git config [gitea] token, GITEA_TOKEN env, git credential helpers). Tokens never pass through this tool; they are always read from the local credential sources. Host-agnostic credentials — GITEA_TOKEN and a bare [gitea] token config section — apply only to the host the server was bound to at startup (GITEA_BASE_URL / GITEA_REPO_URL / first git remote): switching base_url to a different host keeps only host-scoped credentials (a URL-scoped [gitea \"<url>\"] token, GITEA_REPO_URL, git credential helpers), and switching back restores them. username strictly narrows the git credential lookup to that identity (no fallback to other identities). Use this when the server started unconfigured or when you need to switch instances/identities mid-session.",
        inputSchema: ConfigureGiteaSchema.shape,
      },
      (input) => configureConnection(input, discoverCredentialsForHost, "configure_gitea"),
    );

    server.registerTool(
      "gitea_status",
      {
        description:
          "Report the resolved connection and credential state: whether the server is configured, the current baseUrl, every discovered credential candidate (source, schemes, status, masked username, secretPresent boolean), whether the git binary could be used for credential discovery (gitAvailable — false means only GITEA_REPO_URL / GITEA_TOKEN env or anonymous mode remain: install git or set GITEA_REPO_URL / GITEA_TOKEN), and the session-scoped target (owner, repo, username). Also reports `serverVersion` — the version string the connected Gitea instance returned from GET /api/v1/version (null when unknown or unreachable). Some tools require a minimum Gitea version: check serverVersion here before assuming a capability exists, and re-run this after configure_gitea switches instances. Secrets are NEVER returned. Use this when a tool returns 401/403, NotConfiguredError, or a version-gate message to diagnose the connection state. Takes no input.",
        inputSchema: GiteaStatusSchema.shape,
      },
      async () => ({
        content: [{
          type: "text" as const,
          text: JSON.stringify({ ...statusPayload(), serverVersion: await getServerVersion() }, null, 2),
        }],
      }),
    );
  }

  // ── Resources (on-demand reference docs for clients that surface them) ──

  const registerDocResource = (
    name: string,
    file: string,
    description: string,
  ): void => {
    const uri = `gitea-mcp://guide/${name}`;
    server.registerResource(
      name,
      uri,
      { mimeType: "text/markdown", description },
      async () => {
        let text: string;
        try {
          text = await readFile(join(moduleDir, "assets", "resources", file), "utf-8");
        } catch {
          text = `# ${name}\n\nThis reference is unavailable in the current build.`;
        }
        return {
          contents: [{ uri, mimeType: "text/markdown", text }],
        };
      },
    );
  };

  // The three guide resources document Gitea-API-specific object shapes;
  // serving them on a GitLab-mode server would be misleading, so they are
  // registered on the Gitea platform only (GitLab guidance ships via
  // assets/instructions-gitlab.md instead).
  if (platform !== "gitlab") {
    registerDocResource(
      "field-reference",
      "field-reference.md",
      "Gitea object field reference (Issue, Label, Milestone, Comment, Repo, User)",
    );
    registerDocResource(
      "label-guide",
      "label-guide.md",
      "Label management guide: name-vs-id matrix, conventions, safe/unsafe operations",
    );
    registerDocResource(
      "tool-cookbook",
      "tool-cookbook.md",
      "Task-to-tool recipes: discover, read, create, edit, destructive ops, pagination, errors",
    );
  }

  // ── Prompts (multi-tool workflow triggers; the model runs the tools) ──

  server.registerPrompt(
    "triage_issues",
    {
      title: "Triage issues",
      description:
        "List open issues in a repo, read context on ambiguous ones, and propose priority labels + next actions. Returns an instruction the model executes via the tools.",
      argsSchema: {
        owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
        repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
        state: z
          .enum(["open", "closed", "all"])
          .optional()
          .describe("Which issues to triage (default open)"),
      },
    },
    async ({ owner, repo, state }) => {
      const target = `${owner ?? "<GITEA_DEFAULT_OWNER>"}/${repo ?? "<GITEA_DEFAULT_REPO>"}`;
      const st = state ?? "open";
      const text = [
        `Triage ${st} issues in the Gitea repository ${target}.`,
        "",
        "Steps:",
        `1. Call list_issues({ state: "${st}", page: 1, limit: 50 }). Page forward while a page returns exactly 50.`,
        "   NOTE: list_issues may include pull requests — use search_issues({ type: 'issues' }) if you must exclude PRs.",
        "2. For stale, ambiguous, or high-activity issues, call get_issue + list_comments to read context.",
        "3. Propose for each issue: a priority/severity label, an assignee if obvious, and a one-line next action.",
        "4. Apply labels with add_issue_labels (label NAMES) — confirm with the user first if the change is large.",
        "5. Summarize: total triaged, how many need a human response, how many look stale.",
        "",
        "Do NOT delete issues. To resolve, use update_issue({ state: 'closed' }) after confirmation.",
      ].join("\n");
      return {
        description: `Triage ${st} issues in ${target}`,
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );

  server.registerPrompt(
    "summarize_issue",
    {
      title: "Summarize an issue",
      description:
        "Read one issue plus its comment thread and produce a concise status: decisions, open questions, and a recommended next action.",
      argsSchema: {
        owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
        repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
        index: z.number().int().min(1).describe("Issue number (the # shown in the URL)"),
      },
    },
    async ({ owner, repo, index }) => {
      const target = `${owner ?? "<GITEA_DEFAULT_OWNER>"}/${repo ?? "<GITEA_DEFAULT_REPO>"}#${index}`;
      const text = [
        `Summarize Gitea issue ${target}.`,
        "",
        "Steps:",
        "1. get_issue to read the title, body, labels, assignee(s), milestone, and state.",
        "2. list_comments to read the discussion (oldest-first).",
        "   CAVEAT: list_comments returns only the server's default page and has no pagination here — if the count looks capped, say so.",
        "3. Produce a summary with: a 2-3 sentence status, the key DECISIONS made, unresolved QUESTIONS/blockers, and one recommended NEXT ACTION.",
        "4. Attribute statements to their author (user.login); never invent quotes.",
        "5. Distinguish the reporter from maintainers/assignees.",
        "",
        "Do not edit or delete anything. This is read-only analysis.",
      ].join("\n");
      return {
        description: `Summarize issue ${target}`,
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );

  server.registerPrompt(
    "audit_labels",
    {
      title: "Audit label taxonomy",
      description:
        "List every label in a repo and report duplicates, inconsistent colors, missing descriptions, and a proposed cleanup. Read-only analysis; applies nothing.",
      argsSchema: {
        owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
        repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
      },
    },
    async ({ owner, repo }) => {
      const target = `${owner ?? "<GITEA_DEFAULT_OWNER>"}/${repo ?? "<GITEA_DEFAULT_REPO>"}`;
      const text = [
        `Audit the label taxonomy of Gitea repository ${target}.`,
        "",
        "Steps:",
        "1. list_labels with page 1, limit 100; page forward while a page returns exactly 100 so the audit is complete.",
        "2. Report: duplicate or near-duplicate NAMES (case/spelling), inconsistent or clashing COLORS, labels missing a description, and any obvious scope/name conventions (e.g. 'scope/name').",
        "3. Propose a concrete cleanup per problem: rename via update_label (by id), recolor, or delete_label (by id).",
        "4. DO NOT apply any change. delete_label removes the label from EVERY issue — only propose it; the user decides.",
        "",
        "Keep the name-vs-id matrix in mind: add/replace use NAMES, remove/update/delete use IDS.",
      ].join("\n");
      return {
        description: `Audit labels in ${target}`,
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );

  server.registerPrompt(
    "milestone_report",
    {
      title: "Milestone progress report",
      description:
        "List all milestones in a repo, compute completion % for each, and flag overdue milestones that still have open issues. Read-only.",
      argsSchema: {
        owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
        repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
      },
    },
    async ({ owner, repo }) => {
      const target = `${owner ?? "<GITEA_DEFAULT_OWNER>"}/${repo ?? "<GITEA_DEFAULT_REPO>"}`;
      const text = [
        `Produce a milestone progress report for Gitea repository ${target}.`,
        "",
        "Steps:",
        "1. list_milestones with state='all' (the default returns ONLY open milestones — you would miss completed ones otherwise). Page through if needed.",
        "2. For each milestone compute completion = closed_issues / (open_issues + closed_issues).",
        "3. Flag any milestone whose due_on is in the past AND open_issues > 0 as AT RISK.",
        "4. Summarize as a table: title, state, open/closed counts, % complete, due_on, and an AT RISK marker.",
        "5. Recommend where to focus effort next.",
        "",
        "Do not edit or delete anything. Read-only analysis.",
      ].join("\n");
      return {
        description: `Milestone report for ${target}`,
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );

  server.registerPrompt(
    "triage_pull_requests",
    {
      title: "Triage pull requests",
      description:
        "List open pull requests in a repo, inspect high-priority ones (commits, files, mergeability), and propose review/merge/close actions. Returns an instruction the model executes via the tools.",
      argsSchema: {
        owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
        repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
        state: z
          .enum(["open", "closed", "all"])
          .optional()
          .describe("Which pull requests to triage (default open)"),
      },
    },
    async ({ owner, repo, state }) => {
      const target = `${owner ?? "<GITEA_DEFAULT_OWNER>"}/${repo ?? "<GITEA_DEFAULT_REPO>"}`;
      const st = state ?? "open";
      const text = [
        `Triage ${st} pull requests in the Gitea repository ${target}.`,
        "",
        "Steps:",
        `1. Call list_pull_requests({ state: "${st}", page: 1, limit: 50 }). Page forward while a page returns exactly 50.`,
        "2. For each PR, note: title, author, head/base branches, draft/WIP status, and whether it is mergeable.",
        "3. For PRs needing deeper review, call get_pull_request + list_pull_commits + list_pull_files to assess scope.",
        "4. Propose for each PR one of: READY TO MERGE (after confirmation), NEEDS REVIEW (leave a comment), NEEDS CHANGES, or STALE (close with update_pull_request state='closed' — do NOT delete).",
        "5. Summarize: total triaged, how many are mergeable, how many need changes, how many are stale.",
        "",
        "Do NOT merge or close without explicit user confirmation. Use is_pull_merged to verify a PR's state when uncertain.",
      ].join("\n");
      return {
        description: `Triage ${st} pull requests in ${target}`,
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );

  server.registerPrompt(
    "summarize_pull_request",
    {
      title: "Summarize a pull request",
      description:
        "Read one pull request (body, commits, changed files, comment thread) and produce a concise review summary: what it changes, mergeability, open questions, and a recommended action (merge / request changes / close).",
      argsSchema: {
        owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
        repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
        index: z.number().int().min(1).describe("Pull request number (the # shown in the URL)"),
      },
    },
    async ({ owner, repo, index }) => {
      const target = `${owner ?? "<GITEA_DEFAULT_OWNER>"}/${repo ?? "<GITEA_DEFAULT_REPO>"}#${index}`;
      const text = [
        `Summarize Gitea pull request ${target}.`,
        "",
        "Steps:",
        "1. get_pull_request to read the title, body, base/head branches, mergeable status, merged state, labels, and milestone.",
        "2. list_pull_commits to see the commit history (page if needed).",
        "3. list_pull_files to understand the diff scope (files changed, additions/deletions).",
        "4. list_comments to read the review discussion (PR #N == Issue #N — comments are shared).",
        "   CAVEAT: list_comments returns only the server's default page — note if it looks truncated.",
        "5. Produce a summary: a 2-3 sentence overview of WHAT the PR changes, the mergeability/conflict status, key FEEDBACK in the discussion, unresolved QUESTIONS, and one recommended NEXT ACTION (merge / request changes / close).",
        "6. Attribute statements to their author (user.login); never invent quotes.",
        "",
        "Do not merge, edit, or close anything. This is read-only analysis.",
      ].join("\n");
      return {
        description: `Summarize pull request ${target}`,
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );

  server.registerPrompt(
    "triage_action_runs",
    {
      title: "Triage Actions runs",
      description:
        "List recent Gitea Actions workflow runs in a repo, identify stuck/failed/running ones, and propose cancel or rerun actions. Returns an instruction the model executes via the tools.",
      argsSchema: {
        owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
        repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
        status: z
          .string()
          .optional()
          .describe("Filter by run status (default: no filter, lists all recent runs)"),
      },
    },
    async ({ owner, repo, status }) => {
      const target = `${owner ?? "<GITEA_DEFAULT_OWNER>"}/${repo ?? "<GITEA_DEFAULT_REPO>"}`;
      const st = status ?? "all";
      const text = [
        `Triage Gitea Actions workflow runs in repository ${target}.`,
        "",
        "Steps:",
        `1. Call list_action_runs({ ${status ? `status: "${st}"` : ""} page: 1, limit: 50 }). Page forward while a page returns exactly 50.`,
        "2. For each run, note: id, display_title, event, head_branch, status, conclusion, started_at, actor.login.",
        "3. Categorize runs: RUNNING (in_progress/queued/waiting — active), FAILED (conclusion: failure), SUCCEEDED (conclusion: success), CANCELLED (conclusion: cancelled).",
        "4. For RUNNING runs that look stuck (started long ago, no progress), propose cancel_action_run — confirm the runId with the user first.",
        "5. For FAILED runs, propose either rerun_action_run (entire run) or rerun_action_run_failed_jobs (only failed jobs) — confirm the runId and the rerun strategy with the user first.",
        "6. Summarize: total runs, how many running, how many failed, how many succeeded, and a recommended action for each problematic run.",
        "",
        "Do NOT cancel or rerun without explicit user confirmation. Always call get_action_run to verify the current status before any cancel/rerun.",
      ].join("\n");
      return {
        description: `Triage Actions runs in ${target}`,
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );

  // ── Startup tool allowlist (MCP_TOOL_ALLOWLIST, enforced at registration) ──
  //
  // With an allowlist, non-whitelisted tools are disabled on their
  // RegisteredTool handles: the SDK filters `enabled === false` tools out of
  // `tools/list` and rejects their invocation with a tool-level error result,
  // while registration itself (schemas, descriptions) stays intact. Entries
  // are matched exactly and case-sensitively against the registered names on
  // the active platform; an entry naming no such tool is a fatal startup
  // error (surfaced by cli.ts as `Fatal error:` + exit 1). This runs before
  // runServer calls connect(), so the per-disable tools/list_changed
  // notifications never fire on a live session.
  if (toolAllowlist !== undefined) {
    const registeredTools = (
      server as unknown as { _registeredTools: Record<string, RegisteredTool> }
    )._registeredTools;
    // Entries are trimmed again here so direct programmatic callers get the
    // same tolerance the CLI parser applies to the raw env value.
    const entries = toolAllowlist.map((name) => name.trim());
    // Object.hasOwn, not `in`: _registeredTools is a plain object, so `in`
    // also matches prototype-chain keys — an allowlist entry like
    // `constructor` or `toString` would pass validation as if it named a
    // registered tool and then silently disable every registered tool.
    const unknown = entries.filter((name) => !Object.hasOwn(registeredTools, name));
    if (unknown.length > 0) {
      throw new Error(
        `Invalid MCP_TOOL_ALLOWLIST entry '${unknown[0]}': not a tool on the ${platform} platform.`,
      );
    }
    const allowSet = new Set(entries);
    for (const [name, tool] of Object.entries(registeredTools)) {
      if (!allowSet.has(name)) tool.disable();
    }
  }

  return server;
}

export async function runServer(
  baseUrl?: string,
  candidates?: CandidateCredential[],
  defaultOwner?: string,
  defaultRepo?: string,
  deps?: ServerDeps,
  gitAvailable?: boolean,
  platform: Platform = "gitea",
  toolAllowlist?: string[],
) {
  const server = await createServer(
    baseUrl,
    candidates,
    defaultOwner,
    defaultRepo,
    deps,
    gitAvailable,
    platform,
    toolAllowlist,
  );
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
