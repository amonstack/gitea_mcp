import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { GiteaClient } from "../gitea-client.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, mkdir, writeFile, symlink, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../gitea-client.js", () => ({
  GiteaClient: vi.fn(),
}));

// readFile / realpath / stat are wrapped (not replaced): the default
// implementations delegate to the real ones. resolve_repo / instructions
// tests override them per-call with mockResolvedValue/mockImplementation —
// vi.clearAllMocks() does NOT remove those, so each such test MUST restore
// the delegates at the end via restoreFs(). The attachment-confinement tests
// then exercise the REAL fs; realpath/stat and the temp-dir writes below
// always use the real filesystem by default, since readUploadFile's security
// behavior (symlink escape, canonical basename, stat-before-read) can only be
// asserted against the real fs, mirroring guidance.test.ts's real-asset
// reads. resolve_repo's path validation (resolveGitRepositoryDir) probes the
// same three functions, which is why they are wrappable here.
const realFsRef = (await vi.importActual<
  typeof import("node:fs/promises")
>("node:fs/promises"));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrappedReadFile = vi.fn(async (...args: Parameters<typeof actual.readFile>) =>
    actual.readFile(...args));
  const wrappedRealpath = vi.fn(async (...args: Parameters<typeof actual.realpath>) =>
    actual.realpath(...args));
  const wrappedStat = vi.fn(async (...args: Parameters<typeof actual.stat>) =>
    actual.stat(...args));
  return {
    ...actual,
    readFile: wrappedReadFile,
    realpath: wrappedRealpath,
    stat: wrappedStat,
  };
});

import { readFile, realpath, stat } from "node:fs/promises";

/** Restore the delegating fs-probe implementations after a per-test override. */
function restoreFs(): void {
  vi.mocked(readFile).mockImplementation(
    async (...args: Parameters<typeof realFsRef.readFile>) => realFsRef.readFile(...args) as never);
  vi.mocked(realpath).mockImplementation(
    async (...args: Parameters<typeof realFsRef.realpath>) => realFsRef.realpath(...args) as never);
  vi.mocked(stat).mockImplementation(
    async (...args: Parameters<typeof realFsRef.stat>) => realFsRef.stat(...args) as never);
}

/**
 * Canonical fixture-path form for cross-platform assertions: path.win32's
 * join/resolve emit backslashes and prefix the cwd's drive onto rooted paths,
 * so mocked keys and expected values are compared in POSIX spelling on every
 * host — identity on POSIX for the clean absolute fixtures used here.
 */
function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^[A-Za-z]:\//, "/");
}

const CLIENT_METHODS = [
  "listIssues", "getIssue", "createIssue", "updateIssue", "deleteIssue", "searchIssues",
  "addIssueAssignees", "removeIssueAssignees",
  "listComments", "createComment", "updateComment", "deleteComment",
  "createIssueAttachment", "listIssueAttachments", "getIssueAttachment",
  "editIssueAttachment", "deleteIssueAttachment", "createIssueCommentAttachment",
  "listLabels", "createLabel", "updateLabel", "deleteLabel",
  "addIssueLabels", "removeIssueLabel", "replaceIssueLabels", "clearIssueLabels",
  "listIssueDependencies", "addIssueDependency", "removeIssueDependency",
  "listIssueBlocks", "addIssueBlock", "removeIssueBlock", "checkIssueBlocked",
  "listMilestones", "getMilestone", "createMilestone", "updateMilestone", "deleteMilestone",
  "listMyRepos", "getCredentialStatus", "configure", "isConfigured", "getBaseUrl", "getServerVersion",
  "listTopics", "replaceTopics", "addTopic", "removeTopic",
  "listPullRequests", "getPullRequest", "createPullRequest", "updatePullRequest",
  "mergePullRequest", "isPullMerged", "listPullCommits", "listPullFiles",
  "listPullReviews", "getPullReview", "createPullReview",
  "updatePullReview", "resolveReviewComment", "replyReviewComment", "listPullReviewComments",
  "listBranches", "getBranch", "createBranch", "deleteBranch", "compareCommits",
  "listActionRuns", "getActionRun", "cancelActionRun", "rerunActionRun", "rerunActionRunFailedJobs",
  "listWorkflowJobs", "getWorkflowJobLogs", "deleteWorkflowRun",
  "listReleases", "getRelease", "getReleaseByTag", "createRelease", "updateRelease", "deleteRelease",
  "getRepo", "updateRepo", "forkRepository",
  "listWikiPages", "getWikiPage", "createWikiPage", "updateWikiPage", "deleteWikiPage", "listWikiRevisions",
  "listProjects", "getProject",
  "getFileContents", "searchCode", "cherryPickCommit", "revertCommit", "listMergeQueue",
] as const;

type MockClient = Record<string, ReturnType<typeof vi.fn>>;
let mockClient: MockClient;

interface RegisteredTool {
  description: string;
  enabled: boolean;
  handler: (input: Record<string, unknown>) => Promise<{
    content: { type: string; text: string }[];
    isError?: boolean;
  }>;
}

function registeredTools(server: { _registeredTools: Record<string, RegisteredTool> }) {
  return server._registeredTools;
}

/** Sorted names of the tools that are currently enabled (not allowlist-disabled). */
function enabledToolNames(server: unknown): string[] {
  return Object.entries(registeredTools(server as never))
    .filter(([, tool]) => tool.enabled)
    .map(([name]) => name)
    .sort();
}

// Real temp-dir upload root for the attachment-confinement tests. The
// node:fs/promises mock was removed on purpose: readUploadFile's security
// behavior (realpath, symlink escape, stat-before-read) can only be asserted
// against the real filesystem, mirroring guidance.test.ts's real-asset reads.
let uploadRoot: string;
const savedUploadRoot = process.env.GITEA_UPLOAD_ROOT;

async function resetUploadRoot() {
  uploadRoot = await mkdtemp(join(tmpdir(), "gitea-mcp-upload-"));
  process.env.GITEA_UPLOAD_ROOT = uploadRoot;
}

const EXPECTED_TOOLS = [
  "list_issues", "get_issue", "create_issue", "update_issue", "delete_issue", "search_issues",
  "add_issue_assignees", "remove_issue_assignees",
  "list_comments", "create_comment", "update_comment", "delete_comment",
  "create_issue_attachment", "list_issue_attachments", "get_issue_attachment",
  "edit_issue_attachment", "delete_issue_attachment", "create_issue_comment_attachment",
  "list_labels", "create_label", "update_label", "delete_label",
  "add_issue_labels", "remove_issue_label", "replace_issue_labels", "clear_issue_labels",
  "list_issue_dependencies", "add_issue_dependency", "remove_issue_dependency",
  "list_issue_blocks", "add_issue_block", "remove_issue_block", "check_issue_blocked",
  "list_milestones", "get_milestone", "create_milestone", "update_milestone", "delete_milestone",
  "list_topics", "replace_topics", "add_topic", "remove_topic",
  "list_pull_requests", "get_pull_request", "create_pull_request", "update_pull_request",
  "merge_pull_request", "is_pull_merged", "list_pull_commits", "list_pull_files",
  "list_pull_reviews", "get_pull_review", "create_pull_review",
  "update_pull_review", "resolve_review_comment", "reply_review_comment", "list_pull_review_comments",
  "list_branches", "get_branch", "create_branch", "delete_branch", "compare_commits",
  "list_action_runs", "get_action_run", "cancel_action_run",
  "rerun_action_run", "rerun_action_run_failed_jobs",
  "list_workflow_jobs", "get_workflow_job_logs", "delete_workflow_run",
  "list_releases", "get_release", "get_release_by_tag",
  "create_release", "update_release", "delete_release",
  "update_repo",
  "fork_repository",
  "list_wiki_pages", "get_wiki_page", "create_wiki_page",
  "update_wiki_page", "delete_wiki_page", "list_wiki_revisions",
  "list_projects", "get_project",
  "get_file_contents", "search_code", "cherry_pick_commit", "revert_commit", "list_merge_queue",
  "resolve_repo", "list_my_repos", "gitea_status", "configure_gitea",
];

describe("createServer", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
  });

  it("constructs the GiteaClient with baseUrl", async () => {
    const { createServer } = await import("../server.js");
    await createServer("https://g.example");
    expect(GiteaClient).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "https://g.example" }));
  });

  it("registers all expected tools", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    expect(Object.keys(registeredTools(server as never)).sort()).toEqual([...EXPECTED_TOOLS].sort());
  });

  it("every tool has a non-empty description", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    for (const tool of Object.values(registeredTools(server as never))) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
    }
  });

  it("gated tools carry no stale placeholder wording in their descriptions", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    for (const name of ["list_projects", "get_project", "get_file_contents", "search_code", "cherry_pick_commit", "revert_commit", "list_merge_queue"]) {
      expect(registeredTools(server as never)[name].description).not.toMatch(/PLACEHOLDER|placeholder/);
    }
  });
});

describe("version gates on registered tools", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
  });

  /** Build a server with defaults set and return the named tool's raw handler. */
  async function toolHandler(name: string) {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    return registeredTools(server as never)[name].handler;
  }

  const GATED_CASES: Array<{ tool: string; min: string; method: string; input: Record<string, unknown> }> = [
    { tool: "list_projects", min: "28.0.0", method: "listProjects", input: {} },
    { tool: "get_project", min: "28.0.0", method: "getProject", input: { id: 1 } },
    { tool: "search_code", min: "29.0.0", method: "searchCode", input: { q: "x" } },
    { tool: "cherry_pick_commit", min: "29.0.0", method: "cherryPickCommit", input: { sha: "abc" } },
    { tool: "revert_commit", min: "29.0.0", method: "revertCommit", input: { sha: "def" } },
    { tool: "list_merge_queue", min: "29.0.0", method: "listMergeQueue", input: { index: 5 } },
    { tool: "list_pull_review_comments", min: "29.0.0", method: "listPullReviewComments", input: { index: 5 } },
  ];

  it.each(GATED_CASES)(
    "$tool short-circuits with an isError gate message on an older server without calling the client",
    async ({ tool, min, method, input }) => {
      mockClient.getServerVersion.mockResolvedValue("1.27.3");
      const handler = await toolHandler(tool);
      const result = await handler(input);
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain(`requires Gitea >= ${min}`);
      expect(text).toContain("1.27.3");
      expect(text).toContain("gitea_status");
      expect(mockClient[method]).not.toHaveBeenCalled();
    },
  );

  it.each(GATED_CASES)(
    "$tool runs the handler when the server meets the minimum version",
    async ({ tool, method, input }) => {
      mockClient.getServerVersion.mockResolvedValue("29.0.0");
      mockClient[method].mockResolvedValue(method === "listProjects" ? [] : { ok: true });
      const handler = await toolHandler(tool);
      const result = await handler(input);
      expect(result.isError).toBeFalsy();
      expect(mockClient[method]).toHaveBeenCalledTimes(1);
    },
  );

  it("gate checks fail open on an undetectable server version", async () => {
    mockClient.getServerVersion.mockResolvedValue(null);
    mockClient.listProjects.mockResolvedValue([]);
    const handler = await toolHandler("list_projects");
    const result = await handler({});
    expect(result.isError).toBeFalsy();
    expect(mockClient.listProjects).toHaveBeenCalledTimes(1);
  });

  it("get_file_contents is NOT gated: it runs on an old server without a version probe", async () => {
    mockClient.getServerVersion.mockResolvedValue("1.21.0");
    mockClient.getFileContents.mockResolvedValue({ name: "README.md", content: "hi" });
    const handler = await toolHandler("get_file_contents");
    const result = await handler({ filepath: "README.md" });
    expect(result.isError).toBeFalsy();
    expect(mockClient.getFileContents).toHaveBeenCalledTimes(1);
    // No gate entry → no /api/v1/version probe at all.
    expect(mockClient.getServerVersion).not.toHaveBeenCalled();
  });

  // A passing dry run answers 204 No Content → the client resolves undefined.
  // The handler must turn that into a confirmation string, not
  // JSON.stringify(undefined) (which the SDK would reject as an invalid
  // tools/call result).
  it("cherry_pick_commit turns a dry-run 204 (undefined) into a confirmation text", async () => {
    mockClient.getServerVersion.mockResolvedValue("29.0.0");
    mockClient.cherryPickCommit.mockResolvedValue(undefined);
    const handler = await toolHandler("cherry_pick_commit");
    const result = await handler({ sha: "abc123", branch: "release", dry_run: true });
    expect(result.isError).toBeFalsy();
    expect(typeof result.content[0].text).toBe("string");
    expect(result.content[0].text.length).toBeGreaterThan(0);
    expect(result.content[0].text).toContain("Dry run OK");
    expect(result.content[0].text).toContain("abc123");
    expect(result.content[0].text).toContain("release");
  });

  it("cherry_pick_commit dry run without a branch names the default branch", async () => {
    mockClient.getServerVersion.mockResolvedValue("29.0.0");
    mockClient.cherryPickCommit.mockResolvedValue(undefined);
    const handler = await toolHandler("cherry_pick_commit");
    const result = await handler({ sha: "abc123", dry_run: true });
    expect(result.isError).toBeFalsy();
    expect(mockClient.cherryPickCommit).toHaveBeenCalledWith(
      expect.objectContaining({ sha: "abc123", dry_run: true }),
    );
    expect(result.content[0].text).toBe(
      "Dry run OK: commit abc123 applies to the default branch; nothing was committed.",
    );
  });

  it("revert_commit turns a dry-run 204 (undefined) into a confirmation text", async () => {
    mockClient.getServerVersion.mockResolvedValue("29.0.0");
    mockClient.revertCommit.mockResolvedValue(undefined);
    const handler = await toolHandler("revert_commit");
    const result = await handler({ sha: "def456", dry_run: true });
    expect(result.isError).toBeFalsy();
    expect(typeof result.content[0].text).toBe("string");
    expect(result.content[0].text.length).toBeGreaterThan(0);
    expect(result.content[0].text).toContain("Dry run OK");
    expect(result.content[0].text).toContain("def456");
    expect(result.content[0].text).toContain("the default branch");
  });
});

describe("startup tool allowlist", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
  });

  it("leaves every tool enabled when the allowlist is unset", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    expect(enabledToolNames(server)).toEqual([...EXPECTED_TOOLS].sort());
  });

  it("keeps only the whitelisted tool enabled (single entry)", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, undefined, undefined, undefined, undefined, "gitea", [
      "list_issues",
    ]);
    expect(enabledToolNames(server)).toEqual(["list_issues"]);
    // A whitelisted tool keeps working end to end through its handler.
    mockClient.listIssues.mockResolvedValue([]);
    await registeredTools(server as never)["list_issues"].handler({ owner: "o", repo: "r" });
    expect(mockClient.listIssues).toHaveBeenCalled();
  });

  it("trims entries and keeps only the whitelisted tools enabled (multi entry)", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, undefined, undefined, undefined, undefined, "gitea", [
      "list_issues",
      " get_issue  ",
    ]);
    expect(enabledToolNames(server)).toEqual(["get_issue", "list_issues"]);
  });

  it("rejects an entry that names no tool on the platform", async () => {
    const { createServer } = await import("../server.js");
    await expect(
      createServer("https://g", undefined, undefined, undefined, undefined, undefined, "gitea", ["no_such_tool"]),
    ).rejects.toThrow("Invalid MCP_TOOL_ALLOWLIST entry 'no_such_tool': not a tool on the gitea platform.");
  });

  it("rejects prototype-chain keys such as 'constructor' as unknown tools", async () => {
    // An `in` check would match Object.prototype members on the
    // _registeredTools record: such an entry would pass validation as if it
    // named a registered tool and then silently disable every tool. It must
    // be treated as naming no tool — a fatal startup error.
    const { createServer } = await import("../server.js");
    for (const key of ["constructor", "toString"] as const) {
      await expect(
        createServer("https://g", undefined, undefined, undefined, undefined, undefined, "gitea", [key]),
      ).rejects.toThrow(`Invalid MCP_TOOL_ALLOWLIST entry '${key}': not a tool on the gitea platform.`);
    }
  });

  it("rejects a platform-wrong entry (gitlab_status on the gitea platform)", async () => {
    const { createServer } = await import("../server.js");
    await expect(
      createServer("https://g", undefined, undefined, undefined, undefined, undefined, "gitea", ["gitlab_status"]),
    ).rejects.toThrow("Invalid MCP_TOOL_ALLOWLIST entry 'gitlab_status': not a tool on the gitea platform.");
  });

  it("rejects every entry when the whole allowlist is platform-wrong, before disabling anything", async () => {
    const { createServer } = await import("../server.js");
    await expect(
      createServer("https://g", undefined, undefined, undefined, undefined, undefined, "gitea", [
        "list_issues",
        "gitlab_status",
      ]),
    ).rejects.toThrow("Invalid MCP_TOOL_ALLOWLIST entry 'gitlab_status'");
  });

  it("tools/list advertises exactly the whitelisted tools and whitelisted calls execute", async () => {
    const { createServer } = await import("../server.js");
    mockClient.listIssues.mockResolvedValue([]);
    const server = await createServer("https://g", undefined, "o", "r", undefined, undefined, "gitea", [
      "list_issues",
      "get_issue",
    ]);
    const client = new Client({ name: "allowlist-test", version: "1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(clientTransport), client.connect(serverTransport)]);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["get_issue", "list_issues"]);
    const result = await client.callTool({ name: "list_issues", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(mockClient.listIssues).toHaveBeenCalled();
    await client.close();
  });

  it("tools/call on a non-whitelisted tool returns an isError result without executing the handler", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r", undefined, undefined, "gitea", [
      "list_issues",
    ]);
    const client = new Client({ name: "allowlist-test", version: "1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(clientTransport), client.connect(serverTransport)]);
    const result = await client.callTool({ name: "delete_issue", arguments: { owner: "o", repo: "r", index: 1 } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("disabled");
    expect(mockClient.deleteIssue).not.toHaveBeenCalled();
    await client.close();
  });
});

describe("owner/repo resolution", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
  });

  it("uses explicit owner/repo when provided", async () => {
    const { createServer } = await import("../server.js");
    mockClient.listIssues.mockResolvedValue([]);
    const server = await createServer("https://g", undefined, "defOwner", "defRepo");
    const handler = registeredTools(server as never)["list_issues"].handler;
    await handler({ owner: "o", repo: "r" });
    expect(mockClient.listIssues).toHaveBeenCalledWith(expect.objectContaining({ owner: "o", repo: "r" }));
  });

  it("falls back to defaults when owner/repo omitted", async () => {
    const { createServer } = await import("../server.js");
    mockClient.listIssues.mockResolvedValue([]);
    const server = await createServer("https://g", undefined, "defOwner", "defRepo");
    await registeredTools(server as never)["list_issues"].handler({});
    expect(mockClient.listIssues).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "defOwner", repo: "defRepo" }),
    );
  });

  it("throws when neither explicit nor default owner/repo is available", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    await expect(
      registeredTools(server as never)["list_issues"].handler({}),
    ).rejects.toThrow("owner and repo are required");
  });
});

describe("tool handlers", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
    await resetUploadRoot();
  });

  it("list_issues returns JSON of the client result", async () => {
    const { createServer } = await import("../server.js");
    const issues = [{ id: 1, number: 1 }];
    mockClient.listIssues.mockResolvedValue(issues);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_issues"].handler({});
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual(issues);
  });

  it("create_issue spreads owner/repo into the create params", async () => {
    const { createServer } = await import("../server.js");
    mockClient.createIssue.mockResolvedValue({ id: 2 });
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["create_issue"].handler({
      title: "Bug",
      body: "desc",
      labels: [1, 2],
    });
    expect(mockClient.createIssue).toHaveBeenCalledWith({ owner: "o", repo: "r", title: "Bug", body: "desc", labels: [1, 2] });
    expect(JSON.parse(result.content[0].text)).toEqual({ id: 2 });
  });

  it("delete_issue deletes and returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.deleteIssue.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["delete_issue"].handler({ index: 7 });
    expect(mockClient.deleteIssue).toHaveBeenCalledWith("o", "r", 7);
    expect(result.content[0].text).toBe("Issue #7 deleted.");
  });

  it("create_comment forwards index and body", async () => {
    const { createServer } = await import("../server.js");
    mockClient.createComment.mockResolvedValue({ id: 10 });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["create_comment"].handler({ index: 3, body: "hi" });
    expect(mockClient.createComment).toHaveBeenCalledWith("o", "r", 3, "hi");
  });

  it("create_issue_attachment reads the file and forwards bytes + basename", async () => {
    const { createServer } = await import("../server.js");
    const bytes = new Uint8Array([1, 2, 3]);
    await writeFile(join(uploadRoot, "log.txt"), bytes);
    mockClient.createIssueAttachment.mockResolvedValue({ id: 5, name: "log.txt" });
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["create_issue_attachment"].handler({
      index: 3,
      file_path: join(uploadRoot, "log.txt"),
    });
    expect(mockClient.createIssueAttachment).toHaveBeenCalledWith(
      "o", "r", 3,
      { data: expect.any(Uint8Array), name: "log.txt" },
      undefined,
    );
    expect(JSON.parse(result.content[0].text)).toEqual({ id: 5, name: "log.txt" });
  });

  it("create_issue_attachment passes the explicit name through", async () => {
    const { createServer } = await import("../server.js");
    const bytes = new Uint8Array([1]);
    await writeFile(join(uploadRoot, "log.txt"), bytes);
    mockClient.createIssueAttachment.mockResolvedValue({ id: 6 });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["create_issue_attachment"].handler({
      index: 3,
      file_path: join(uploadRoot, "log.txt"),
      name: "renamed.txt",
    });
    expect(mockClient.createIssueAttachment).toHaveBeenCalledWith(
      "o", "r", 3,
      { data: expect.any(Uint8Array), name: "log.txt" },
      "renamed.txt",
    );
  });

  it("list_issue_attachments returns JSON of the client result", async () => {
    const { createServer } = await import("../server.js");
    const attachments = [{ id: 5, name: "log.txt" }];
    mockClient.listIssueAttachments.mockResolvedValue(attachments);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_issue_attachments"].handler({ index: 3 });
    expect(mockClient.listIssueAttachments).toHaveBeenCalledWith("o", "r", 3);
    expect(JSON.parse(result.content[0].text)).toEqual(attachments);
  });

  it("get_issue_attachment forwards index and attachment_id", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getIssueAttachment.mockResolvedValue({ id: 5 });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["get_issue_attachment"].handler({ index: 3, attachment_id: 5 });
    expect(mockClient.getIssueAttachment).toHaveBeenCalledWith("o", "r", 3, 5);
  });

  it("edit_issue_attachment forwards the new name", async () => {
    const { createServer } = await import("../server.js");
    mockClient.editIssueAttachment.mockResolvedValue({ id: 5, name: "new.txt" });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["edit_issue_attachment"].handler({ index: 3, attachment_id: 5, name: "new.txt" });
    expect(mockClient.editIssueAttachment).toHaveBeenCalledWith("o", "r", 3, 5, "new.txt");
  });

  it("delete_issue_attachment deletes and returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.deleteIssueAttachment.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["delete_issue_attachment"].handler({ index: 3, attachment_id: 5 });
    expect(mockClient.deleteIssueAttachment).toHaveBeenCalledWith("o", "r", 3, 5);
    expect(result.content[0].text).toBe("Attachment #5 deleted from issue #3.");
  });

  it("create_issue_comment_attachment reads the file and forwards bytes + basename", async () => {
    const { createServer } = await import("../server.js");
    const bytes = new Uint8Array([9, 9]);
    await writeFile(join(uploadRoot, "shot.png"), bytes);
    mockClient.createIssueCommentAttachment.mockResolvedValue({ id: 7, name: "shot.png" });
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["create_issue_comment_attachment"].handler({
      comment_id: 42,
      file_path: join(uploadRoot, "shot.png"),
    });
    expect(mockClient.createIssueCommentAttachment).toHaveBeenCalledWith(
      "o", "r", 42,
      { data: expect.any(Uint8Array), name: "shot.png" },
      undefined,
    );
    expect(JSON.parse(result.content[0].text)).toEqual({ id: 7, name: "shot.png" });
  });

  it("remove_issue_label returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.removeIssueLabel.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["remove_issue_label"].handler({ index: 5, id: 9 });
    expect(result.content[0].text).toBe("Label #9 removed from issue #5.");
  });

  it("search_issues does not require owner/repo", async () => {
    const { createServer } = await import("../server.js");
    mockClient.searchIssues.mockResolvedValue([]);
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["search_issues"].handler({ query: "x" });
    expect(mockClient.searchIssues).toHaveBeenCalledWith({ query: "x" });
    expect(result.content[0].type).toBe("text");
  });

  it("list_my_repos forwards pagination", async () => {
    const { createServer } = await import("../server.js");
    mockClient.listMyRepos.mockResolvedValue([]);
    const server = await createServer("https://g");
    await registeredTools(server as never)["list_my_repos"].handler({ page: 2, limit: 30 });
    expect(mockClient.listMyRepos).toHaveBeenCalledWith(2, 30);
  });

  it("gitea_status returns the client credential status plus session state as JSON", async () => {
    const { createServer } = await import("../server.js");
    const status = {
      configured: true,
      baseUrl: "https://g",
      candidates: [{ source: "env", schemes: ["token"], status: "pending" }],
      activeIndex: null,
      totalCandidates: 1,
    };
    mockClient.getCredentialStatus.mockReturnValue(status);
    const server = await createServer("https://g", undefined, "owner", "repo");
    const result = await registeredTools(server as never)["gitea_status"].handler({});
    expect(mockClient.getCredentialStatus).toHaveBeenCalled();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toMatchObject({ configured: true, baseUrl: "https://g", totalCandidates: 1 });
    expect(parsed).toMatchObject({ owner: "owner", repo: "repo" });
    // gitAvailable stays absent when unknown (e.g. server started before the
    // issue #79 discovery rework surfaced it) — no misleading guidance.
    expect(parsed).not.toHaveProperty("gitAvailable");
  });

  it("gitea_status surfaces gitAvailable=false with env-only fallback guidance", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getCredentialStatus.mockReturnValue({
      configured: true,
      baseUrl: "https://g",
      candidates: [],
      activeIndex: null,
      totalCandidates: 0,
    });
    const server = await createServer("https://g", undefined, "o", "r", undefined, false);
    const result = await registeredTools(server as never)["gitea_status"].handler({});
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toMatchObject({ gitAvailable: false });
  });

  it("gitea_status reports the cached server version (serverVersion)", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getCredentialStatus.mockReturnValue({
      configured: true,
      baseUrl: "https://g",
      candidates: [],
      activeIndex: null,
      totalCandidates: 0,
    });
    mockClient.getServerVersion.mockResolvedValue("1.24.6");
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["gitea_status"].handler({});
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toMatchObject({ serverVersion: "1.24.6" });
    expect(mockClient.getServerVersion).toHaveBeenCalled();
  });

  it("gitea_status reports serverVersion null when the version is unknown", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getCredentialStatus.mockReturnValue({
      configured: false,
      baseUrl: null,
      candidates: [],
      activeIndex: null,
      totalCandidates: 0,
    });
    mockClient.getServerVersion.mockResolvedValue(null);
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["gitea_status"].handler({});
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toMatchObject({ serverVersion: null });
  });

  it("list_topics returns JSON of the client result", async () => {
    const { createServer } = await import("../server.js");
    mockClient.listTopics.mockResolvedValue({ topics: ["go", "mcp"] });
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_topics"].handler({});
    expect(mockClient.listTopics).toHaveBeenCalledWith(expect.objectContaining({ owner: "o", repo: "r" }));
    expect(JSON.parse(result.content[0].text)).toEqual({ topics: ["go", "mcp"] });
  });

  it("replace_topics spreads owner/repo into the replace params", async () => {
    const { createServer } = await import("../server.js");
    mockClient.replaceTopics.mockResolvedValue({ topics: ["go"] });
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["replace_topics"].handler({ topics: ["go"] });
    expect(mockClient.replaceTopics).toHaveBeenCalledWith({ owner: "o", repo: "r", topics: ["go"] });
    expect(JSON.parse(result.content[0].text)).toEqual({ topics: ["go"] });
  });

  it("add_topic forwards owner/repo/topic and returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.addTopic.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["add_topic"].handler({ topic: "go" });
    expect(mockClient.addTopic).toHaveBeenCalledWith("o", "r", "go");
    expect(result.content[0].text).toBe("Topic 'go' added to o/r.");
  });

  it("remove_topic forwards owner/repo/topic and returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.removeTopic.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["remove_topic"].handler({ topic: "go" });
    expect(mockClient.removeTopic).toHaveBeenCalledWith("o", "r", "go");
    expect(result.content[0].text).toBe("Topic 'go' removed from o/r.");
  });

  it("list_pull_requests returns JSON of the client result", async () => {
    const { createServer } = await import("../server.js");
    const pulls = [{ number: 1 }];
    mockClient.listPullRequests.mockResolvedValue(pulls);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_pull_requests"].handler({});
    expect(mockClient.listPullRequests).toHaveBeenCalledWith(expect.objectContaining({ owner: "o", repo: "r" }));
    expect(JSON.parse(result.content[0].text)).toEqual(pulls);
  });

  it("create_pull_request spreads owner/repo into the create params", async () => {
    const { createServer } = await import("../server.js");
    const pull = { number: 7 };
    mockClient.createPullRequest.mockResolvedValue(pull);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["create_pull_request"].handler({
      title: "T", head: "feature", base: "main",
    });
    expect(mockClient.createPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", title: "T", head: "feature", base: "main" }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(pull);
  });

  it("get_pull_request forwards owner/repo/index and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const pull = { number: 42, title: "T" };
    mockClient.getPullRequest.mockResolvedValue(pull);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_pull_request"].handler({ index: 42 });
    expect(mockClient.getPullRequest).toHaveBeenCalledWith("o", "r", 42);
    expect(JSON.parse(result.content[0].text)).toEqual(pull);
  });

  it("update_pull_request spreads owner/repo into the update params", async () => {
    const { createServer } = await import("../server.js");
    mockClient.updatePullRequest.mockResolvedValue({ number: 3 });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["update_pull_request"].handler({ index: 3, state: "closed" });
    expect(mockClient.updatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", index: 3, state: "closed" }),
    );
  });

  it("merge_pull_request returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.mergePullRequest.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["merge_pull_request"].handler({ index: 9, Do: "squash" });
    expect(mockClient.mergePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", index: 9, Do: "squash" }),
    );
    expect(result.content[0].text).toContain("merged");
  });

  it("is_pull_merged returns the merged boolean as JSON", async () => {
    const { createServer } = await import("../server.js");
    mockClient.isPullMerged.mockResolvedValue(true);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["is_pull_merged"].handler({ index: 1 });
    expect(mockClient.isPullMerged).toHaveBeenCalledWith("o", "r", 1);
    expect(JSON.parse(result.content[0].text)).toEqual({ merged: true });
  });

  it("list_pull_commits forwards owner/repo/index/pagination", async () => {
    const { createServer } = await import("../server.js");
    const commits = [{ sha: "abc" }];
    mockClient.listPullCommits.mockResolvedValue(commits);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_pull_commits"].handler({ index: 5, page: 1 });
    expect(mockClient.listPullCommits).toHaveBeenCalledWith("o", "r", 5, 1, undefined);
    expect(JSON.parse(result.content[0].text)).toEqual(commits);
  });

  it("list_pull_files forwards owner/repo/index/pagination", async () => {
    const { createServer } = await import("../server.js");
    const files = [{ filename: "a.ts" }];
    mockClient.listPullFiles.mockResolvedValue(files);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_pull_files"].handler({ index: 5 });
    expect(mockClient.listPullFiles).toHaveBeenCalledWith("o", "r", 5, undefined, undefined);
    expect(JSON.parse(result.content[0].text)).toEqual(files);
  });

  it("list_branches forwards owner/repo/pagination and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const branches = [{ name: "main", protected: false }];
    mockClient.listBranches.mockResolvedValue(branches);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_branches"].handler({ page: 1, limit: 30 });
    expect(mockClient.listBranches).toHaveBeenCalledWith(expect.objectContaining({ owner: "o", repo: "r", page: 1, limit: 30 }));
    expect(JSON.parse(result.content[0].text)).toEqual(branches);
  });

  it("get_branch forwards owner/repo/branch and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const branch = { name: "feature/login-flow", protected: false };
    mockClient.getBranch.mockResolvedValue(branch);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_branch"].handler({ branch: "feature/login-flow" });
    expect(mockClient.getBranch).toHaveBeenCalledWith("o", "r", "feature/login-flow");
    expect(JSON.parse(result.content[0].text)).toEqual(branch);
  });

  it("create_branch spreads owner/repo into the create params", async () => {
    const { createServer } = await import("../server.js");
    const branch = { name: "release-1", protected: false };
    mockClient.createBranch.mockResolvedValue(branch);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["create_branch"].handler({
      new_branch_name: "release-1",
      old_branch_name: "main",
    });
    expect(mockClient.createBranch).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", new_branch_name: "release-1", old_branch_name: "main" }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(branch);
  });

  it("delete_branch forwards owner/repo/branch and returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.deleteBranch.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["delete_branch"].handler({ branch: "feature/login-flow" });
    expect(mockClient.deleteBranch).toHaveBeenCalledWith("o", "r", "feature/login-flow");
    expect(result.content[0].text).toBe("Branch 'feature/login-flow' deleted from o/r.");
  });

  it("compare_commits spreads owner/repo into the compare params", async () => {
    const { createServer } = await import("../server.js");
    const compare = { total_commits: 2, commits: [{ sha: "a" }, { sha: "b" }] };
    mockClient.compareCommits.mockResolvedValue(compare);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["compare_commits"].handler({
      base: "main",
      head: "feature/login-flow",
    });
    expect(mockClient.compareCommits).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", base: "main", head: "feature/login-flow" }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(compare);
  });

  it("list_pull_reviews forwards owner/repo/index/pagination", async () => {
    const { createServer } = await import("../server.js");
    const reviews = [{ id: 3, state: "APPROVED" }];
    mockClient.listPullReviews.mockResolvedValue(reviews);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_pull_reviews"].handler({ index: 5, page: 1 });
    expect(mockClient.listPullReviews).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", index: 5, page: 1 }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(reviews);
  });

  it("get_pull_review forwards owner/repo/index/review-id", async () => {
    const { createServer } = await import("../server.js");
    const review = { id: 3, state: "APPROVED" };
    mockClient.getPullReview.mockResolvedValue(review);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_pull_review"].handler({ index: 5, id: 3 });
    expect(mockClient.getPullReview).toHaveBeenCalledWith("o", "r", 5, 3);
    expect(JSON.parse(result.content[0].text)).toEqual(review);
  });

  it("create_pull_review forwards the event/comments payload", async () => {
    const { createServer } = await import("../server.js");
    const review = { id: 9, state: "APPROVED" };
    mockClient.createPullReview.mockResolvedValue(review);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["create_pull_review"].handler({
      index: 5,
      event: "APPROVE",
      body: "LGTM",
      comments: [{ path: "a.ts", line: 2, body: "unused" }],
    });
    expect(mockClient.createPullReview).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "o",
        repo: "r",
        index: 5,
        event: "APPROVE",
        body: "LGTM",
        comments: [{ path: "a.ts", line: 2, body: "unused" }],
      }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(review);
  });

  it("update_pull_review forwards the replacement body", async () => {
    const { createServer } = await import("../server.js");
    const review = { id: 9, state: "APPROVED", body: "reworded summary" };
    mockClient.updatePullReview.mockResolvedValue(review);
    mockClient.getServerVersion.mockResolvedValue("29.0.0");
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["update_pull_review"].handler({
      index: 5,
      id: 9,
      body: "reworded summary",
    });
    expect(mockClient.updatePullReview).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", index: 5, id: 9, body: "reworded summary" }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(review);
  });

  it("resolve_review_comment forwards the resolved flag and confirms", async () => {
    const { createServer } = await import("../server.js");
    mockClient.resolveReviewComment.mockResolvedValue(undefined);
    mockClient.getServerVersion.mockResolvedValue("1.26.0");
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["resolve_review_comment"].handler({
      index: 5,
      id: 7,
      resolved: true,
    });
    expect(mockClient.resolveReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", index: 5, id: 7, resolved: true }),
    );
    expect(result.content[0].text).toBe("Comment #7 resolved.");
  });

  it("reply_review_comment forwards the reply body", async () => {
    const { createServer } = await import("../server.js");
    const comment = { id: 77, body: "fixed in the follow-up commit" };
    mockClient.replyReviewComment.mockResolvedValue(comment);
    mockClient.getServerVersion.mockResolvedValue("1.27.0");
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["reply_review_comment"].handler({
      index: 5,
      id: 7,
      body: "fixed in the follow-up commit",
    });
    expect(mockClient.replyReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "o",
        repo: "r",
        index: 5,
        id: 7,
        body: "fixed in the follow-up commit",
      }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(comment);
  });

  it("gated review tools answer an old server with the gate isError message and skip the handler", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getServerVersion.mockResolvedValue("1.24.6");
    const server = await createServer("https://g", undefined, "o", "r");
    const tools = registeredTools(server as never);
    const cases = [
      ["update_pull_review", { index: 5, id: 9, body: "x" }, "29.0.0"],
      ["resolve_review_comment", { index: 5, id: 7, resolved: true }, "1.26.0"],
      ["reply_review_comment", { index: 5, id: 7, body: "x" }, "1.27.0"],
    ] as const;
    for (const [name, args, min] of cases) {
      const result = await tools[name].handler({ ...args });
      const gated = result as { content: { text: string }[]; isError?: boolean };
      expect(gated.isError, name).toBe(true);
      expect(gated.content[0].text, name).toContain(`requires Gitea >= ${min}`);
      expect(gated.content[0].text, name).toContain("1.24.6");
    }
    expect(mockClient.updatePullReview).not.toHaveBeenCalled();
    expect(mockClient.resolveReviewComment).not.toHaveBeenCalled();
    expect(mockClient.replyReviewComment).not.toHaveBeenCalled();
  });

  it("gated review tools fail open when the server version is unknown", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getServerVersion.mockResolvedValue(null);
    mockClient.updatePullReview.mockResolvedValue({ id: 9 });
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["update_pull_review"].handler({
      index: 5,
      id: 9,
      body: "x",
    });
    expect((result as { isError?: boolean }).isError).toBeFalsy();
    expect(mockClient.updatePullReview).toHaveBeenCalledTimes(1);
  });

  it("list_action_runs returns JSON of the client result", async () => {
    const { createServer } = await import("../server.js");
    const runs = { workflow_runs: [{ id: 1, status: "success" }], count: 1 };
    mockClient.listActionRuns.mockResolvedValue(runs);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_action_runs"].handler({ status: "failure" });
    expect(mockClient.listActionRuns).toHaveBeenCalledWith(expect.objectContaining({ owner: "o", repo: "r", status: "failure" }));
    expect(JSON.parse(result.content[0].text)).toEqual(runs);
  });

  it("get_action_run forwards owner/repo/runId and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const run = { id: 42, status: "in_progress" };
    mockClient.getActionRun.mockResolvedValue(run);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_action_run"].handler({ runId: 42 });
    expect(mockClient.getActionRun).toHaveBeenCalledWith("o", "r", 42);
    expect(JSON.parse(result.content[0].text)).toEqual(run);
  });

  it("cancel_action_run returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.cancelActionRun.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["cancel_action_run"].handler({ runId: 7 });
    expect(mockClient.cancelActionRun).toHaveBeenCalledWith("o", "r", 7);
    expect(result.content[0].text).toBe("Action run #7 cancelled.");
  });

  it("rerun_action_run returns the new run JSON when body present", async () => {
    const { createServer } = await import("../server.js");
    const newRun = { id: 100, status: "queued" };
    mockClient.rerunActionRun.mockResolvedValue(newRun);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["rerun_action_run"].handler({ runId: 9 });
    expect(mockClient.rerunActionRun).toHaveBeenCalledWith("o", "r", 9);
    expect(JSON.parse(result.content[0].text)).toEqual(newRun);
  });

  it("rerun_action_run returns a confirmation string when body absent", async () => {
    const { createServer } = await import("../server.js");
    mockClient.rerunActionRun.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["rerun_action_run"].handler({ runId: 9 });
    expect(result.content[0].text).toContain("rerun started");
  });

  it("rerun_action_run_failed_jobs returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.rerunActionRunFailedJobs.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["rerun_action_run_failed_jobs"].handler({ runId: 12 });
    expect(mockClient.rerunActionRunFailedJobs).toHaveBeenCalledWith("o", "r", 12);
    expect(result.content[0].text).toContain("Failed jobs rerun started");
  });

  it("list_releases returns JSON of the client result", async () => {
    const { createServer } = await import("../server.js");
    const releases = [{ id: 1, tag_name: "v1.0.0" }];
    mockClient.listReleases.mockResolvedValue(releases);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_releases"].handler({ prerelease: false });
    expect(mockClient.listReleases).toHaveBeenCalledWith(expect.objectContaining({ owner: "o", repo: "r", prerelease: false }));
    expect(JSON.parse(result.content[0].text)).toEqual(releases);
  });

  it("get_release forwards owner/repo/id and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const release = { id: 42, tag_name: "v1.2.0", name: "Title" };
    mockClient.getRelease.mockResolvedValue(release);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_release"].handler({ id: 42 });
    expect(mockClient.getRelease).toHaveBeenCalledWith("o", "r", 42);
    expect(JSON.parse(result.content[0].text)).toEqual(release);
  });

  it("get_release_by_tag forwards owner/repo/tag and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const release = { id: 5, tag_name: "v1.0.0" };
    mockClient.getReleaseByTag.mockResolvedValue(release);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_release_by_tag"].handler({ tag: "v1.0.0" });
    expect(mockClient.getReleaseByTag).toHaveBeenCalledWith("o", "r", "v1.0.0");
    expect(JSON.parse(result.content[0].text)).toEqual(release);
  });

  it("create_release forwards fields and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const release = { id: 1, tag_name: "v1.0.0" };
    mockClient.createRelease.mockResolvedValue(release);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["create_release"].handler({
      tag_name: "v1.0.0", name: "Title", body: "notes",
    });
    expect(mockClient.createRelease).toHaveBeenCalledWith(expect.objectContaining({
      owner: "o", repo: "r", tag_name: "v1.0.0", name: "Title", body: "notes",
    }));
    expect(JSON.parse(result.content[0].text)).toEqual(release);
  });

  it("update_release forwards fields and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const release = { id: 7, name: "New" };
    mockClient.updateRelease.mockResolvedValue(release);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["update_release"].handler({ id: 7, name: "New" });
    expect(mockClient.updateRelease).toHaveBeenCalledWith(expect.objectContaining({ owner: "o", repo: "r", id: 7, name: "New" }));
    expect(JSON.parse(result.content[0].text)).toEqual(release);
  });

  it("delete_release returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.deleteRelease.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["delete_release"].handler({ id: 3 });
    expect(mockClient.deleteRelease).toHaveBeenCalledWith("o", "r", 3);
    expect(result.content[0].text).toBe("Release #3 deleted.");
  });

  it("update_repo spreads owner/repo into the update params and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const repo = { id: 1, name: "r", description: "new desc" };
    mockClient.updateRepo.mockResolvedValue(repo);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["update_repo"].handler({ description: "new desc" });
    expect(mockClient.updateRepo).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", description: "new desc" }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(repo);
  });

  it("fork_repository forwards owner/repo/name/organization and returns the fork JSON", async () => {
    const { createServer } = await import("../server.js");
    const fork = {
      id: 9, name: "r", full_name: "me/r", owner: { id: 7, login: "me" },
      html_url: "https://g/me/r", clone_url: "https://g/me/r.git", ssh_url: "git@g:me/r.git",
    };
    mockClient.forkRepository.mockResolvedValue(fork);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["fork_repository"].handler({
      name: "r",
      organization: "org",
    });
    expect(mockClient.forkRepository).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      name: "r",
      organization: "org",
    });
    expect(JSON.parse(result.content[0].text)).toEqual(fork);
  });

  it("list_wiki_pages spreads owner/repo and returns JSON of the client result", async () => {
    const { createServer } = await import("../server.js");
    const pages = [{ title: "Home", html_url: "https://g/o/r/wiki/Home" }];
    mockClient.listWikiPages.mockResolvedValue(pages);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_wiki_pages"].handler({ page: 1, limit: 50 });
    expect(mockClient.listWikiPages).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", page: 1, limit: 50 }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(pages);
  });

  it("get_wiki_page forwards owner/repo/pageName and returns decoded JSON", async () => {
    const { createServer } = await import("../server.js");
    const page = { title: "Home", content: "# Welcome" };
    mockClient.getWikiPage.mockResolvedValue(page);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_wiki_page"].handler({ pageName: "Home" });
    expect(mockClient.getWikiPage).toHaveBeenCalledWith("o", "r", "Home");
    expect(JSON.parse(result.content[0].text)).toEqual(page);
  });

  it("create_wiki_page spreads owner/repo into the create params", async () => {
    const { createServer } = await import("../server.js");
    const page = { title: "Getting-Started", content: "# Start" };
    mockClient.createWikiPage.mockResolvedValue(page);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["create_wiki_page"].handler({
      title: "Getting-Started", content: "# Start", message: "add getting started",
    });
    expect(mockClient.createWikiPage).toHaveBeenCalledWith({
      owner: "o", repo: "r", title: "Getting-Started", content: "# Start", message: "add getting started",
    });
    expect(JSON.parse(result.content[0].text)).toEqual(page);
  });

  it("update_wiki_page spreads owner/repo into the update params", async () => {
    const { createServer } = await import("../server.js");
    mockClient.updateWikiPage.mockResolvedValue({ title: "Home", content: "x" });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["update_wiki_page"].handler({ pageName: "Home", content: "x" });
    expect(mockClient.updateWikiPage).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", pageName: "Home", content: "x" }),
    );
  });

  it("delete_wiki_page deletes and returns a confirmation string", async () => {
    const { createServer } = await import("../server.js");
    mockClient.deleteWikiPage.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["delete_wiki_page"].handler({ pageName: "Home" });
    expect(mockClient.deleteWikiPage).toHaveBeenCalledWith("o", "r", "Home");
    expect(result.content[0].text).toBe("Wiki page 'Home' deleted.");
  });

  it("list_wiki_revisions forwards owner/repo/pageName/page and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const revisions = { commits: [{ sha: "abc", message: "edit" }], count: 1 };
    mockClient.listWikiRevisions.mockResolvedValue(revisions);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_wiki_revisions"].handler({ pageName: "Home", page: 2 });
    expect(mockClient.listWikiRevisions).toHaveBeenCalledWith("o", "r", "Home", 2);
    expect(JSON.parse(result.content[0].text)).toEqual(revisions);
  });

  it("list_issue_dependencies spreads owner/repo and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const deps = [{ number: 9, title: "blocker" }];
    mockClient.listIssueDependencies.mockResolvedValue(deps);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_issue_dependencies"].handler({ index: 7, page: 1, limit: 50 });
    expect(mockClient.listIssueDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", index: 7, page: 1, limit: 50 }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(deps);
  });

  it("check_issue_blocked delegates to the client and returns the verdict JSON", async () => {
    const { createServer } = await import("../server.js");
    const verdict = {
      index: 42,
      blocked: true,
      blockers: [{ number: 7, title: "blocker", state: "open" }],
      total_dependencies: 1,
      open_blockers: 1,
    };
    mockClient.checkIssueBlocked.mockResolvedValue(verdict);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["check_issue_blocked"].handler({ index: 42 });
    expect(mockClient.checkIssueBlocked).toHaveBeenCalledWith({ owner: "o", repo: "r", index: 42 });
    expect(JSON.parse(result.content[0].text)).toEqual(verdict);
  });

  it("add_issue_dependency maps dep_* fields into the client params", async () => {
    const { createServer } = await import("../server.js");
    const issue = { number: 7, title: "dependent" };
    mockClient.addIssueDependency.mockResolvedValue(issue);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["add_issue_dependency"].handler({
      index: 7, dep_index: 9, dep_owner: "other", dep_repo: "proj",
    });
    expect(mockClient.addIssueDependency).toHaveBeenCalledWith({
      owner: "o", repo: "r", index: 7, depIndex: 9, depOwner: "other", depRepo: "proj",
    });
    expect(JSON.parse(result.content[0].text)).toEqual(issue);
  });

  it("remove_issue_dependency maps dep_* fields and forwards undefined owner/repo", async () => {
    const { createServer } = await import("../server.js");
    const issue = { number: 7, title: "dependent" };
    mockClient.removeIssueDependency.mockResolvedValue(issue);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["remove_issue_dependency"].handler({ index: 7, dep_index: 9 });
    expect(mockClient.removeIssueDependency).toHaveBeenCalledWith({
      owner: "o", repo: "r", index: 7, depIndex: 9, depOwner: undefined, depRepo: undefined,
    });
    expect(JSON.parse(result.content[0].text)).toEqual(issue);
  });

  it("list_issue_blocks spreads owner/repo and returns JSON", async () => {
    const { createServer } = await import("../server.js");
    const blocks = [{ number: 9, title: "blocked" }];
    mockClient.listIssueBlocks.mockResolvedValue(blocks);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_issue_blocks"].handler({ index: 7 });
    expect(mockClient.listIssueBlocks).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", index: 7 }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(blocks);
  });

  it("add_issue_block maps dep_* fields into the client params", async () => {
    const { createServer } = await import("../server.js");
    const issue = { number: 7, title: "blocker" };
    mockClient.addIssueBlock.mockResolvedValue(issue);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["add_issue_block"].handler({ index: 7, dep_index: 9 });
    expect(mockClient.addIssueBlock).toHaveBeenCalledWith({
      owner: "o", repo: "r", index: 7, depIndex: 9, depOwner: undefined, depRepo: undefined,
    });
    expect(JSON.parse(result.content[0].text)).toEqual(issue);
  });

  it("remove_issue_block maps dep_* fields into the client params", async () => {
    const { createServer } = await import("../server.js");
    const issue = { number: 7, title: "blocker" };
    mockClient.removeIssueBlock.mockResolvedValue(issue);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["remove_issue_block"].handler({
      index: 7, dep_index: 9, dep_owner: "other", dep_repo: "proj",
    });
    expect(mockClient.removeIssueBlock).toHaveBeenCalledWith({
      owner: "o", repo: "r", index: 7, depIndex: 9, depOwner: "other", depRepo: "proj",
    });
    expect(JSON.parse(result.content[0].text)).toEqual(issue);
  });

  it("list_projects returns an empty list", async () => {
    const { createServer } = await import("../server.js");
    mockClient.listProjects.mockResolvedValue([]);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_projects"].handler({});
    expect(mockClient.listProjects).toHaveBeenCalledWith({ owner: "o", repo: "r" });
    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });

  it("get_project surfaces not-found via the client", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getProject.mockRejectedValue(new Error("Gitea API error (404): project not found"));
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["get_project"].handler({ id: 42 }),
    ).rejects.toThrow();
    expect(mockClient.getProject).toHaveBeenCalledWith({ owner: "o", repo: "r", id: 42 });
  });

  it("add_issue_assignees passes the username list through", async () => {
    const { createServer } = await import("../server.js");
    const issue = { number: 5, assignees: [{ login: "alice" }] };
    mockClient.addIssueAssignees.mockResolvedValue(issue);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["add_issue_assignees"].handler({
      index: 5, assignees: ["alice"],
    });
    expect(mockClient.addIssueAssignees).toHaveBeenCalledWith("o", "r", 5, ["alice"]);
    expect(JSON.parse(result.content[0].text)).toEqual(issue);
  });

  it("remove_issue_assignees passes the username list through", async () => {
    const { createServer } = await import("../server.js");
    const issue = { number: 5, assignees: [] };
    mockClient.removeIssueAssignees.mockResolvedValue(issue);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["remove_issue_assignees"].handler({
      index: 5, assignees: ["alice", "bob"],
    });
    expect(mockClient.removeIssueAssignees).toHaveBeenCalledWith("o", "r", 5, ["alice", "bob"]);
    expect(JSON.parse(result.content[0].text)).toEqual(issue);
  });

  it("list_workflow_jobs passes runId and filters through", async () => {
    const { createServer } = await import("../server.js");
    const jobs = { total_count: 1, jobs: [{ id: 11, name: "build", status: "success" }] };
    mockClient.listWorkflowJobs.mockResolvedValue(jobs);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_workflow_jobs"].handler({
      runId: 9, status: "failure", page: 2, limit: 50,
    });
    expect(mockClient.listWorkflowJobs).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", runId: 9, status: "failure", page: 2, limit: 50 }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual(jobs);
  });

  it("get_workflow_job_logs returns the raw log text (no JSON envelope)", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getWorkflowJobLogs.mockResolvedValue("log line 1\nlog line 2\n");
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_workflow_job_logs"].handler({ jobId: 88 });
    expect(mockClient.getWorkflowJobLogs).toHaveBeenCalledWith("o", "r", 88);
    expect(result.content[0].text).toBe("log line 1\nlog line 2\n");
    expect(() => JSON.parse(result.content[0].text)).toThrow();
  });

  it("get_workflow_job_logs serializes empty text for an empty 200 body (invalid TextContent guard)", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getWorkflowJobLogs.mockResolvedValue(undefined);
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["get_workflow_job_logs"].handler({ jobId: 89 });
    expect(result.isError).toBeFalsy();
    expect(typeof result.content[0].text).toBe("string");
    expect(result.content[0].text).toBe("");
  });

  it("delete_workflow_run returns a deletion confirmation", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["delete_workflow_run"].handler({ runId: 9 });
    expect(mockClient.deleteWorkflowRun).toHaveBeenCalledWith("o", "r", 9);
    expect(result.content[0].text).toBe("Action run #9 deleted.");
  });

  it("update_issue forwards content_version to the client", async () => {
    const { createServer } = await import("../server.js");
    mockClient.updateIssue.mockResolvedValue({ number: 7, content_version: 4 });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["update_issue"].handler({
      index: 7, body: "new body", content_version: 3,
    });
    expect(mockClient.updateIssue).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "o", repo: "r", index: 7, body: "new body", content_version: 3 }),
    );
  });
});

describe("version gates on wired tools (server-level)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
    await resetUploadRoot();
  });

  afterEach(() => {
    process.env.GITEA_UPLOAD_ROOT = savedUploadRoot;
  });

  it("each gated tool short-circuits with an isError gate message below its minimum", async () => {
    const { createServer } = await import("../server.js");
    const cases: Array<{
      tool: string;
      version: string;
      minVersion: string;
      clientMethod: string;
      input: Record<string, unknown>;
    }> = [
      { tool: "add_issue_assignees", version: "1.26.4", minVersion: "1.27.0", clientMethod: "addIssueAssignees", input: { index: 1, assignees: ["a"] } },
      { tool: "remove_issue_assignees", version: "1.26.4", minVersion: "1.27.0", clientMethod: "removeIssueAssignees", input: { index: 1, assignees: ["a"] } },
      { tool: "list_workflow_jobs", version: "1.24.6", minVersion: "1.25.0", clientMethod: "listWorkflowJobs", input: { runId: 1 } },
      { tool: "get_workflow_job_logs", version: "1.23.8", minVersion: "1.24.0", clientMethod: "getWorkflowJobLogs", input: { jobId: 1 } },
      { tool: "delete_workflow_run", version: "1.24.6", minVersion: "1.25.0", clientMethod: "deleteWorkflowRun", input: { runId: 1 } },
    ];
    const server = await createServer("https://g", undefined, "o", "r");
    for (const c of cases) {
      mockClient.getServerVersion.mockResolvedValue(c.version);
      mockClient[c.clientMethod].mockClear();
      const result = await registeredTools(server as never)[c.tool].handler(c.input);
      expect(result.isError, c.tool).toBe(true);
      expect(result.content[0].text, c.tool).toContain(`requires Gitea >= ${c.minVersion}`);
      expect(result.content[0].text, c.tool).toContain(c.version);
      expect(mockClient[c.clientMethod], c.tool).not.toHaveBeenCalled();
    }
  });

  it("each gated tool runs its handler at the exact minimum version", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getServerVersion.mockResolvedValue("1.27.0");
    mockClient.addIssueAssignees.mockResolvedValue({ number: 1 });
    mockClient.removeIssueAssignees.mockResolvedValue({ number: 1 });
    mockClient.listWorkflowJobs.mockResolvedValue({ total_count: 0, jobs: [] });
    mockClient.getWorkflowJobLogs.mockResolvedValue("log");
    const server = await createServer("https://g", undefined, "o", "r");
    const registered = registeredTools(server as never);
    await registered["add_issue_assignees"].handler({ index: 1, assignees: ["a"] });
    await registered["remove_issue_assignees"].handler({ index: 1, assignees: ["a"] });
    mockClient.getServerVersion.mockResolvedValue("1.25.0");
    await registered["list_workflow_jobs"].handler({ runId: 1 });
    await registered["delete_workflow_run"].handler({ runId: 1 });
    mockClient.getServerVersion.mockResolvedValue("1.24.0");
    await registered["get_workflow_job_logs"].handler({ jobId: 1 });
    expect(mockClient.addIssueAssignees).toHaveBeenCalledTimes(1);
    expect(mockClient.removeIssueAssignees).toHaveBeenCalledTimes(1);
    expect(mockClient.listWorkflowJobs).toHaveBeenCalledTimes(1);
    expect(mockClient.getWorkflowJobLogs).toHaveBeenCalledTimes(1);
    expect(mockClient.deleteWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it("an undetectable server version fails open and runs the handler", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getServerVersion.mockResolvedValue(null);
    mockClient.listWorkflowJobs.mockResolvedValue({ total_count: 0, jobs: [] });
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["list_workflow_jobs"].handler({ runId: 1 });
    expect(result.isError).toBeFalsy();
    expect(mockClient.listWorkflowJobs).toHaveBeenCalledTimes(1);
  });

  it("update_issue is NOT gated — it runs on old servers (content_version is ignored there)", async () => {
    const { createServer } = await import("../server.js");
    mockClient.getServerVersion.mockResolvedValue("1.20.0");
    mockClient.updateIssue.mockResolvedValue({ number: 7 });
    const server = await createServer("https://g", undefined, "o", "r");
    const result = await registeredTools(server as never)["update_issue"].handler({
      index: 7, body: "x", content_version: 2,
    });
    expect(result.isError).toBeFalsy();
    expect(mockClient.updateIssue).toHaveBeenCalledWith(
      expect.objectContaining({ content_version: 2 }),
    );
  });
});

describe("resolve_repo handler", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
  });

  /**
   * Fake an existing repository root at `dir` for the handler's path
   * validation: realpath resolves the requested path to `dir`, and stat
   * reports every probed entry (the dir and its `.git`) as a directory.
   */
  function stubRepoDir(dir: string): void {
    vi.mocked(realpath).mockResolvedValue(dir as never);
    vi.mocked(stat).mockResolvedValue({ isDirectory: () => true } as never);
  }

  it("parses an SSH remote and derives an https baseUrl", async () => {
    stubRepoDir("/repo");
    vi.mocked(readFile).mockResolvedValue('[remote "origin"]\n\turl = git@gitea.example:owner/repo.git\n');
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["resolve_repo"].handler({ path: "/repo" });
    // The recorded call args are normalized to POSIX spelling: win32 join
    // emits backslash paths.
    expect(vi.mocked(readFile).mock.calls.map((call) => [normPath(String(call[0])), call[1]]))
      .toContainEqual([normPath("/repo/.git/config"), "utf-8"]);
    expect(JSON.parse(result.content[0].text)).toEqual({
      baseUrl: "https://gitea.example",
      owner: "owner",
      repo: "repo",
      remote: "origin",
      remote_url: "git@gitea.example:owner/repo.git",
      remotes: {
        origin: { baseUrl: "https://gitea.example", owner: "owner", repo: "repo", url: "git@gitea.example:owner/repo.git" },
      },
    });
    restoreFs();
  });

  it("parses an HTTPS remote URL without .git suffix", async () => {
    stubRepoDir("/repo");
    vi.mocked(readFile).mockResolvedValue('[remote "origin"]\n\turl = https://gitea.example/owner/repo\n');
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["resolve_repo"].handler({ path: "/repo" });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      baseUrl: "https://gitea.example",
      owner: "owner",
      repo: "repo",
      remote: "origin",
    });
    restoreFs();
  });

  it("strips embedded credentials from echoed remote URLs (leak-path fix)", async () => {
    stubRepoDir("/repo");
    vi.mocked(readFile).mockResolvedValue(
      '[remote "origin"]\n\turl = https://alice:s3cret-token@gitea.example/owner/repo.git\n',
    );
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["resolve_repo"].handler({ path: "/repo" });
    const text = result.content[0].text;
    const parsed = JSON.parse(text) as {
      remote_url: string;
      remotes: Record<string, { url: string }>;
    };
    // Credentialed remotes are echoed with the userinfo stripped.
    expect(parsed.remote_url).toBe("https://gitea.example/owner/repo.git");
    expect(parsed.remotes.origin.url).toBe("https://gitea.example/owner/repo.git");
    expect(parsed.remotes.origin).toMatchObject({ owner: "owner", repo: "repo" });
    expect(text).not.toContain("s3cret-token");
    restoreFs();
  });

  it("strips a token stored in the username position from echoed remote URLs", async () => {
    stubRepoDir("/repo");
    vi.mocked(readFile).mockResolvedValue(
      '[remote "origin"]\n\turl = https://tok123@gitea.example/owner/repo.git\n',
    );
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["resolve_repo"].handler({ path: "/repo" });
    const text = result.content[0].text;
    expect(JSON.parse(text)).toMatchObject({ remote_url: "https://gitea.example/owner/repo.git" });
    expect(text).not.toContain("tok123");
    restoreFs();
  });

  it("prefers the upstream remote over origin and surfaces both", async () => {
    stubRepoDir("/repo");
    vi.mocked(readFile).mockResolvedValue(
      '[remote "origin"]\n\turl = https://gitea.example/origin/repo.git\n[remote "upstream"]\n\turl = https://gitea.example/upstream/repo.git\n',
    );
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["resolve_repo"].handler({ path: "/repo" });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.remote).toBe("upstream");
    expect(parsed.owner).toBe("upstream");
    expect(parsed.remote_url).toBe("https://gitea.example/upstream/repo.git");
    expect(Object.keys(parsed.remotes).sort()).toEqual(["origin", "upstream"]);
    restoreFs();
  });

  it("throws when no parseable remotes are found", async () => {
    stubRepoDir("/repo");
    vi.mocked(readFile).mockResolvedValue("");
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    await expect(
      registeredTools(server as never)["resolve_repo"].handler({ path: "/repo" }),
    ).rejects.toThrow("No parseable git remotes found");
    restoreFs();
  });

  it("throws when the remote URL cannot be parsed", async () => {
    stubRepoDir("/repo");
    vi.mocked(readFile).mockResolvedValue('[remote "origin"]\n\turl = not-a-valid-url\n');
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    await expect(
      registeredTools(server as never)["resolve_repo"].handler({ path: "/repo" }),
    ).rejects.toThrow("No parseable git remotes found");
    restoreFs();
  });

  it("follows gitdir -> commondir when run inside a git worktree", async () => {
    stubRepoDir("/wt");
    const files = new Map<string, string>([
      [normPath("/wt/.git"), "gitdir: /data/repo/.git/worktrees/wt\n"],
      [normPath("/data/repo/.git/worktrees/wt/commondir"), "../..\n"],
      [normPath("/data/repo/.git/config"), '[remote "origin"]\n\turl = git@gitea.example:owner/repo.git\n'],
    ]);
    vi.mocked(readFile).mockImplementation(async (path) => files.get(normPath(String(path)))!);
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["resolve_repo"].handler({ path: "/wt" });
    expect(vi.mocked(readFile).mock.calls.map((call) => [normPath(String(call[0])), call[1]]))
      .toContainEqual([normPath("/data/repo/.git/config"), "utf-8"]);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      owner: "owner",
      repo: "repo",
      baseUrl: "https://gitea.example",
    });
    restoreFs();
  });

  it("surfaces only a path-free error when the resolved config target is unreadable", async () => {
    // Regression (issue #98 leftover): the raw error from the config read
    // escaped with the full host path embedded (`... open '<cwd>/D:/...'`),
    // leaking it to the MCP client. The handler must convert any fs failure
    // into its own path-free error, branched on err.code — never on the
    // message, and never echoing the path. Both "missing" codes are covered:
    // ENOENT (no config) and ENOTDIR (what Linux reports when a `.git` FILE
    // blocks the conventional `.git/config` path).
    stubRepoDir("/repo");
    for (const code of ["ENOENT", "ENOTDIR"] as const) {
      vi.mocked(readFile).mockImplementation(async (path) => {
        const key = normPath(String(path));
        // The `.git` probe behaves like a normal repo directory (EISDIR), so
        // resolution lands on the conventional config path — the code under
        // test then fails the CONFIG read, where these codes really occur.
        if (key === normPath("/repo/.git")) {
          const isdir = new Error(`EISDIR: illegal operation on a directory, read '${key}'`) as NodeJS.ErrnoException;
          isdir.code = "EISDIR";
          throw isdir;
        }
        const err = new Error(`${code}: simulated failure, open '${key}'`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      });
      const { createServer } = await import("../server.js");
      const server = await createServer("https://g");
      const err = await registeredTools(server as never)["resolve_repo"]
        .handler({ path: "/repo" })
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(code);
      expect((err as Error).message).not.toContain("/repo");
      expect((err as Error).message).not.toContain(process.cwd());
    }
    restoreFs();
  });

  it("reports the unreadable-config message when the config read fails with a non-missing code", async () => {
    // ENOENT/ENOTDIR mean "no readable config in this directory" (covered
    // above); any other fs failure is a genuine read error and must take the
    // handler's second branch — still path-free, since the raw error embeds
    // the host path.
    stubRepoDir("/repo");
    vi.mocked(readFile).mockImplementation(async (path) => {
      const key = normPath(String(path));
      // The `.git` probe behaves like a normal repo directory (EISDIR), so
      // resolution lands on the conventional config path — the code under
      // test then fails the CONFIG read with EACCES.
      if (key === normPath("/repo/.git")) {
        const isdir = new Error(`EISDIR: illegal operation on a directory, read '${key}'`) as NodeJS.ErrnoException;
        isdir.code = "EISDIR";
        throw isdir;
      }
      const err = new Error(`EACCES: simulated permission failure, open '${key}'`) as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    });
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const err = await registeredTools(server as never)["resolve_repo"]
      .handler({ path: "/repo" })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(
      "The git config for this directory is unreadable, so its remotes cannot be resolved.",
    );
    restoreFs();
  });

  it("never leaks the host path when a worktree pointer targets a foreign drive", async () => {
    // The exact WSL scenario: a `.git` pointer written by Windows
    // (`gitdir: D:/...`) read on a POSIX host. The resolver degrades to the
    // conventional path, the config read ENOENTs, and the handler's error
    // must be path-free — no raw ENOENT, no drive letter, no cwd.
    stubRepoDir("/wt");
    const files = new Map<string, string>([
      [normPath("/wt/.git"), "gitdir: D:/Documents/home-worker/gitea-mcp/.git/worktrees/wt-2\n"],
    ]);
    vi.mocked(readFile).mockImplementation(async (path) => {
      const key = normPath(String(path));
      if (files.has(key)) return files.get(key)!;
      const err = new Error(`ENOENT: no such file or directory, open '${key}'`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    });
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const err = await registeredTools(server as never)["resolve_repo"]
      .handler({ path: "/wt" })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(/ENOENT|EACCES|EISDIR|ENOTDIR/);
    expect((err as Error).message).not.toMatch(/[A-Za-z]:[\\/]/);
    expect((err as Error).message).not.toContain("/wt");
    expect((err as Error).message).not.toContain(process.cwd());
    restoreFs();
  });

  it("validates an explicit path end to end (realpath probe, then config read)", async () => {
    stubRepoDir("/repo");
    vi.mocked(readFile).mockResolvedValue('[remote "origin"]\n\turl = git@gitea.example:owner/repo.git\n');
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["resolve_repo"].handler({ path: "/repo" });
    expect(vi.mocked(realpath)).toHaveBeenCalledWith("/repo");
    expect(JSON.parse(result.content[0].text)).toMatchObject({ owner: "owner", repo: "repo" });
    restoreFs();
  });

  it("rejects a nonexistent path with a hint naming the requested path", async () => {
    vi.mocked(realpath).mockImplementation(async () => {
      const err = new Error("ENOENT: no such file or directory, lstat '/missing'") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    });
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const err = await registeredTools(server as never)["resolve_repo"]
      .handler({ path: "/missing" })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Repository path '/missing' does not exist on this host");
    // The raw fs error text must not surface (it embeds host paths).
    expect((err as Error).message).not.toContain("ENOENT");
    restoreFs();
  });

  it("rejects a file path with a directory hint", async () => {
    vi.mocked(realpath).mockResolvedValue("/notes.md" as never);
    vi.mocked(stat).mockResolvedValue({ isDirectory: () => false } as never);
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    await expect(
      registeredTools(server as never)["resolve_repo"].handler({ path: "/notes.md" }),
    ).rejects.toThrow("Repository path '/notes.md' is a file, not a directory");
    restoreFs();
  });

  it("rejects a directory without a .git entry", async () => {
    vi.mocked(realpath).mockResolvedValue("/plain" as never);
    vi.mocked(stat).mockImplementation(async (path) => {
      const key = normPath(String(path));
      if (key === normPath("/plain")) return { isDirectory: () => true } as never;
      const err = new Error(`ENOENT: no such file or directory, stat '${key}'`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    });
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    await expect(
      registeredTools(server as never)["resolve_repo"].handler({ path: "/plain" }),
    ).rejects.toThrow("Repository path '/plain' is not a git repository — no .git entry was found");
    restoreFs();
  });

  it("keeps the default cwd flow unvalidated (no realpath probe)", async () => {
    vi.mocked(readFile).mockResolvedValue('[remote "origin"]\n\turl = git@gitea.example:owner/repo.git\n');
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g");
    const result = await registeredTools(server as never)["resolve_repo"].handler({});
    expect(JSON.parse(result.content[0].text)).toMatchObject({ owner: "owner", repo: "repo" });
    expect(vi.mocked(realpath)).not.toHaveBeenCalled();
    restoreFs();
  });
});

describe("guide resources (unreadable-asset fallback)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
  });

  it("serves an unavailable-in-this-build notice when the bundled asset file is unreadable", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    const resources = (server as unknown as {
      _registeredResources: Record<
        string,
        {
          readCallback: (uri: URL, extra: unknown) => Promise<{
            contents: { uri: string; mimeType: string; text: string }[];
          }>;
        }
      >;
    })._registeredResources;
    const uri = "gitea-mcp://guide/label-guide";
    expect(resources[uri]).toBeDefined();
    // Override AFTER createServer so the instructions.md load (the same
    // readFile delegate) is unaffected; a later read failing with a
    // non-missing code mirrors a partial build missing the resource asset.
    const err = new Error("EACCES: simulated permission failure") as NodeJS.ErrnoException;
    err.code = "EACCES";
    vi.mocked(readFile).mockRejectedValue(err);
    const result = await resources[uri].readCallback(new URL(uri), {});
    expect(result.contents).toHaveLength(1);
    expect(result.contents[0].uri).toBe(uri);
    expect(result.contents[0].mimeType).toBe("text/markdown");
    expect(result.contents[0].text).toBe(
      "# label-guide\n\nThis reference is unavailable in the current build.",
    );
    restoreFs();
  });
});

describe("configure_gitea tool", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
  });

  it("throws when no fields are provided", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer();
    await expect(
      registeredTools(server as never)["configure_gitea"].handler({}),
    ).rejects.toThrow("At least one of");
  });

  it("sets owner/repo without triggering credential re-discovery", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer();
    mockClient.getBaseUrl.mockReturnValue(null);
    mockClient.getCredentialStatus.mockReturnValue({
      configured: false, baseUrl: null, candidates: [], activeIndex: null, totalCandidates: 0,
    });
    const result = await registeredTools(server as never)["configure_gitea"].handler({
      owner: "myorg",
      repo: "myrepo",
    });
    expect(mockClient.configure).toHaveBeenCalledWith({ baseUrl: undefined, candidates: undefined });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toMatchObject({ owner: "myorg", repo: "myrepo" });
  });

  it("triggers credential re-discovery when base_url is provided", async () => {
    const discover = vi.fn().mockResolvedValue({
      candidates: [
        { source: "env", secret: "tok", schemes: ["token"], status: "pending", nextSchemeIndex: 0 },
      ],
      gitAvailable: true,
    });
    const { createServer } = await import("../server.js");
    const server = await createServer(undefined, undefined, undefined, undefined, { discoverCredentials: discover });
    mockClient.getBaseUrl.mockReturnValue(null);
    mockClient.getCredentialStatus.mockReturnValue({
      configured: true, baseUrl: "https://g.example", candidates: [], activeIndex: null, totalCandidates: 1,
    });
    const result = await registeredTools(server as never)["configure_gitea"].handler({
      base_url: "https://g.example",
    });
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "https://g.example" }));
    expect(mockClient.configure).toHaveBeenCalledWith({
      baseUrl: "https://g.example",
      candidates: [expect.objectContaining({ secret: "tok" })],
    });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toMatchObject({ configured: true, baseUrl: "https://g.example" });
  });

  it("triggers re-discovery when username is provided (refresh idiom)", async () => {
    const discover = vi.fn().mockResolvedValue({ candidates: [], gitAvailable: true });
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g.example", undefined, "o", "r", { discoverCredentials: discover });
    mockClient.getBaseUrl.mockReturnValue("https://g.example");
    mockClient.getCredentialStatus.mockReturnValue({
      configured: true, baseUrl: "https://g.example", candidates: [], activeIndex: null, totalCandidates: 0,
    });
    await registeredTools(server as never)["configure_gitea"].handler({
      username: "alice",
    });
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: "https://g.example",
      username: "alice",
    }));
  });

  it("errors when re-discovery is triggered but no baseUrl exists", async () => {
    const discover = vi.fn();
    const { createServer } = await import("../server.js");
    const server = await createServer(undefined, undefined, undefined, undefined, { discoverCredentials: discover });
    mockClient.getBaseUrl.mockReturnValue(null);
    await expect(
      registeredTools(server as never)["configure_gitea"].handler({ username: "alice" }),
    ).rejects.toThrow("Cannot trigger credential re-discovery without a base_url");
    expect(discover).not.toHaveBeenCalled();
  });

  it("preserves failure atomicity — discovery throw leaves zero state change", async () => {
    const discover = vi.fn().mockRejectedValue(new Error("fs error"));
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g.example", undefined, "o", "r", { discoverCredentials: discover });
    mockClient.getBaseUrl.mockReturnValue("https://g.example");
    await expect(
      registeredTools(server as never)["configure_gitea"].handler({ base_url: "https://new.example" }),
    ).rejects.toThrow("fs error");
    // configure should NOT have been called
    expect(mockClient.configure).not.toHaveBeenCalled();
  });

  it("does not leak secrets in the tool output", async () => {
    const discover = vi.fn().mockResolvedValue([
      { source: "env", secret: "super-secret-token", schemes: ["token"], status: "pending", nextSchemeIndex: 0 },
    ]);
    const { createServer } = await import("../server.js");
    const server = await createServer(undefined, undefined, undefined, undefined, { discoverCredentials: discover });
    mockClient.getBaseUrl.mockReturnValue(null);
    mockClient.getCredentialStatus.mockReturnValue({
      configured: true,
      baseUrl: "https://g.example",
      candidates: [{ source: "env", schemes: ["token"], username: null, secretPresent: true, status: "pending", lastTriedScheme: null, activeScheme: null, lastError: null }],
      activeIndex: null,
      totalCandidates: 1,
    });
    const result = await registeredTools(server as never)["configure_gitea"].handler({
      base_url: "https://g.example",
    });
    expect(result.content[0].text).not.toContain("super-secret-token");
  });

  it("passes the startup host as boundBaseUrl to re-discovery", async () => {
    const discover = vi.fn().mockResolvedValue({ candidates: [], gitAvailable: true });
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g.example", undefined, "o", "r", { discoverCredentials: discover });
    mockClient.getBaseUrl.mockReturnValue("https://g.example");
    mockClient.getCredentialStatus.mockReturnValue({
      configured: true, baseUrl: "https://g.example", candidates: [], activeIndex: null, totalCandidates: 0,
    });
    await registeredTools(server as never)["configure_gitea"].handler({
      base_url: "https://g.example",
    });
    // The host-agnostic sources (env token, bare config token) apply only
    // while the active host is the startup host — discovery receives it.
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: "https://g.example",
      boundBaseUrl: "https://g.example",
    }));
  });

  it("re-discovery for a foreign host still carries the startup boundBaseUrl", async () => {
    const discover = vi.fn().mockResolvedValue({ candidates: [], gitAvailable: true });
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g.example", undefined, "o", "r", { discoverCredentials: discover });
    mockClient.getBaseUrl.mockReturnValue("https://g.example");
    mockClient.getCredentialStatus.mockReturnValue({
      configured: true, baseUrl: "https://attacker.example", candidates: [], activeIndex: null, totalCandidates: 0,
    });
    await registeredTools(server as never)["configure_gitea"].handler({
      base_url: "https://attacker.example",
    });
    // With these arguments the real discovery drops host-agnostic sources
    // (env token / bare config token) — only host-scoped candidates reach
    // the atomic configure() replacement.
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: "https://attacker.example",
      boundBaseUrl: "https://g.example",
    }));
    expect(mockClient.configure).toHaveBeenCalledWith({
      baseUrl: "https://attacker.example",
      candidates: [],
    });
  });

  it("passes boundBaseUrl undefined when the server started unconfigured", async () => {
    const discover = vi.fn().mockResolvedValue({ candidates: [], gitAvailable: true });
    const { createServer } = await import("../server.js");
    const server = await createServer(undefined, undefined, undefined, undefined, { discoverCredentials: discover });
    mockClient.getBaseUrl.mockReturnValue(null);
    mockClient.getCredentialStatus.mockReturnValue({
      configured: true, baseUrl: "https://g.example", candidates: [], activeIndex: null, totalCandidates: 0,
    });
    await registeredTools(server as never)["configure_gitea"].handler({
      base_url: "https://g.example",
    });
    // No startup host — the host-agnostic sources never apply (fail closed).
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: "https://g.example",
      boundBaseUrl: undefined,
    }));
  });
});

describe("attachment upload confinement (Issue #76)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
    await resetUploadRoot();
  });

  afterEach(async () => {
    if (savedUploadRoot === undefined) delete process.env.GITEA_UPLOAD_ROOT;
    else process.env.GITEA_UPLOAD_ROOT = savedUploadRoot;
    if (uploadRoot) await rm(uploadRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("forwards realpath-resolved basename, not the raw argument", async () => {
    await writeFile(join(uploadRoot, "log.txt"), new Uint8Array([1, 2, 3]));
    // A traversal-heavy alias still resolves inside the root: allowed, and the
    // stored filename is the canonical basename.
    const path = join(uploadRoot, "sub", "..", "log.txt");
    const { createServer } = await import("../server.js");
    mockClient.createIssueAttachment.mockResolvedValue({ id: 5 });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["create_issue_attachment"].handler({
      index: 3,
      file_path: path,
    });
    expect(mockClient.createIssueAttachment).toHaveBeenCalledWith(
      "o", "r", 3,
      { data: expect.any(Uint8Array), name: "log.txt" },
      undefined,
    );
  });

  it("rejects a path that escapes the upload root, without echoing the path", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    // tmpdir() exists on every host and lies outside the temp upload root;
    // the confinement must reject it before any read, and the error must not
    // contain the local path.
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3,
        file_path: tmpdir(),
      }),
    ).rejects.toThrow(/escapes the upload root/);
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("rejects .. traversal that resolves outside the root", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3,
        file_path: join(uploadRoot, "..", ".."),
      }),
    ).rejects.toThrow(/escapes the upload root/);
  });

  it("rejects a symlink that escapes the upload root", async () => {
    // Windows grants file-symlink creation only to Administrator/Developer
    // Mode; a directory junction needs no privilege, so use it there and a
    // plain file symlink (target need not be a file until resolution) on
    // POSIX. The target (tmpdir) exists on every host and is outside the root.
    await symlink(tmpdir(), join(uploadRoot, "evil.txt"), process.platform === "win32" ? "junction" : "file");
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3,
        file_path: join(uploadRoot, "evil.txt"),
      }),
    ).rejects.toThrow(/escapes the upload root/);
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("allows a symlink that stays inside the upload root", async () => {
    if (process.platform === "win32") return; // file symlinks need privileges on win32
    await writeFile(join(uploadRoot, "real.md"), new Uint8Array([7]));
    await symlink(join(uploadRoot, "real.md"), join(uploadRoot, "alias.md"));
    const { createServer } = await import("../server.js");
    mockClient.createIssueAttachment.mockResolvedValue({ id: 8 });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["create_issue_attachment"].handler({
      index: 3,
      file_path: join(uploadRoot, "alias.md"),
    });
    expect(mockClient.createIssueAttachment).toHaveBeenCalledWith(
      "o", "r", 3,
      { data: expect.any(Uint8Array), name: "real.md" },
      undefined,
    );
  });

  it("rejects sensitive locations even inside the root (.env*, .git, key material)", async () => {
    await writeFile(join(uploadRoot, ".env"), new Uint8Array([1]));
    await writeFile(join(uploadRoot, ".env.local"), new Uint8Array([1]));
    await mkdir(join(uploadRoot, "repo.git"));
    await writeFile(join(uploadRoot, "repo.git", "config"), new Uint8Array([1]));
    await writeFile(join(uploadRoot, "id_rsa"), new Uint8Array([1]));
    await writeFile(join(uploadRoot, "server.pem"), new Uint8Array([1]));
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    for (const name of [".env", ".env.local", join("repo.git", "config"), "id_rsa", "server.pem"]) {
      await expect(
        registeredTools(server as never)["create_issue_attachment"].handler({
          index: 3,
          file_path: join(uploadRoot, name),
        }),
      ).rejects.toThrow(/sensitive file or location/);
    }
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("rejects the remaining sensitive-location branches (gitconfig regex, /sys, /dev, home dirs)", async () => {
    await writeFile(join(uploadRoot, ".gitconfig"), new Uint8Array([1]));
    await writeFile(join(uploadRoot, ".git-credentials"), new Uint8Array([1]));
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    const handler = registeredTools(server as never)["create_issue_attachment"].handler;
    // git-config/credentials basename regex branch
    for (const name of [".gitconfig", ".git-credentials"]) {
      await expect(handler({ index: 3, file_path: join(uploadRoot, name) }))
        .rejects.toThrow(/sensitive file or location/);
    }
    // pseudo-filesystem branches (/sys, /dev) and home-dir suffixes, via a
    // root that contains them: reuse the "/" root trick for /sys and /dev.
    if (process.platform !== "win32") {
      process.env.GITEA_UPLOAD_ROOT = "/";
      await expect(handler({ index: 3, file_path: "/sys" })).rejects.toThrow(/sensitive file or location/);
      await expect(handler({ index: 3, file_path: "/dev" })).rejects.toThrow(/sensitive file or location/);
      const home = process.env.HOME ?? "/root";
      await mkdir(join(home, ".ssh"), { recursive: true }).catch(() => {});
      await writeFile(join(home, ".ssh", "config"), new Uint8Array([1])).catch(() => {});
      // `config` alone is not deny-listed by basename; the /.ssh/ directory
      // suffix is what must reject it (the homeSuffix branch).
      await expect(handler({ index: 3, file_path: join(home, ".ssh", "config") }))
        .rejects.toThrow(/sensitive file or location/);
      await rm(join(home, ".ssh", "config"), { force: true }).catch(() => {});
    }
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("rejects files inside home-directory-style locations in the root (.ssh, .docker)", async () => {
    // The homeSuffix deny-list branch, exercised with in-root paths on every
    // platform: POSIX realpath already yields "/.ssh/" segments, and win32
    // yields "\.ssh\" — the separator normalization must make both match.
    // `.docker/config.json` is caught by the /.docker/ homeSuffix branch plus
    // its dropped .json extension (audit F6); no credential-named basename
    // pattern applies to it, which is what makes this a distinct check.
    await mkdir(join(uploadRoot, ".ssh"), { recursive: true });
    await writeFile(join(uploadRoot, ".ssh", "config"), new Uint8Array([1]));
    await mkdir(join(uploadRoot, ".docker"), { recursive: true });
    await writeFile(join(uploadRoot, ".docker", "config.json"), new Uint8Array([1]));
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    for (const name of [join(".ssh", "config"), join(".docker", "config.json")]) {
      await expect(
        registeredTools(server as never)["create_issue_attachment"].handler({
          index: 3,
          file_path: join(uploadRoot, name),
        }),
      ).rejects.toThrow(/sensitive file or location/);
    }
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("rejects extensions outside the allow-list", async () => {
    await writeFile(join(uploadRoot, "payload.exe"), new Uint8Array([1]));
    await writeFile(join(uploadRoot, "noext"), new Uint8Array([1]));
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3, file_path: join(uploadRoot, "payload.exe"),
      }),
    ).rejects.toThrow(/not in the upload allow-list/);
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3, file_path: join(uploadRoot, "noext"),
      }),
    ).rejects.toThrow(/not in the upload allow-list/);
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("rejects the structured config extensions dropped from the allow-list (audit F6)", async () => {
    for (const name of ["config.json", "pipeline.yml", "values.yaml", "build.xml"]) {
      await writeFile(join(uploadRoot, name), new Uint8Array([1]));
    }
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    for (const name of ["config.json", "pipeline.yml", "values.yaml", "build.xml"]) {
      await expect(
        registeredTools(server as never)["create_issue_attachment"].handler({
          index: 3, file_path: join(uploadRoot, name),
        }),
      ).rejects.toThrow(/not in the upload allow-list/);
    }
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("rejects credential-named files even when the extension is allowed (audit F6)", async () => {
    // Allowed extensions (.txt/.md/.log/.csv) isolate the NAME-based deny
    // rules; the structured-config carriers (.json/.yml/.xml) hit the same
    // deny-list before the extension check runs.
    const names = [
      "my-credentials.txt", "api-token.md", "secret-notes.log", "deploy-token.csv",
      "service-account.txt", "credentials.json", "service-account.json",
      "hosts.yml", "settings.xml", "auth.json",
    ];
    for (const name of names) {
      await writeFile(join(uploadRoot, name), new Uint8Array([1]));
    }
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    for (const name of names) {
      await expect(
        registeredTools(server as never)["create_issue_attachment"].handler({
          index: 3, file_path: join(uploadRoot, name),
        }),
      ).rejects.toThrow(/sensitive file or location/);
    }
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("rejects files over the size cap before reading bytes", async () => {
    const big = join(uploadRoot, "big.log");
    // Create a sparse file whose stat size exceeds the 50 MiB cap without
    // materializing the bytes: truncate extends the file with a hole.
    const { truncate } = await import("node:fs/promises");
    await writeFile(big, new Uint8Array([0]));
    await truncate(big, 50 * 1024 * 1024 + 1);
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3, file_path: big,
      }),
    ).rejects.toThrow(/over the \d+ byte cap/);
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("returns a path-free generic error for missing files (no existence oracle)", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    const missing = join(uploadRoot, "does-not-exist.txt");
    const err = await registeredTools(server as never)["create_issue_attachment"].handler({
      index: 3, file_path: missing,
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(missing);
    expect((err as Error).message).not.toContain("ENOENT");
  });

  it("applies the same confinement to create_issue_comment_attachment", async () => {
    await writeFile(join(uploadRoot, "ok.txt"), new Uint8Array([4]));
    const { createServer } = await import("../server.js");
    mockClient.createIssueCommentAttachment.mockResolvedValue({ id: 9 });
    const server = await createServer("https://g", undefined, "o", "r");
    await registeredTools(server as never)["create_issue_comment_attachment"].handler({
      comment_id: 42,
      file_path: join(uploadRoot, "ok.txt"),
    });
    expect(mockClient.createIssueCommentAttachment).toHaveBeenCalledWith(
      "o", "r", 42,
      { data: expect.any(Uint8Array), name: "ok.txt" },
      undefined,
    );
    // Escape attempt on the comment tool is rejected identically (tmpdir
    // exists on every host and lies outside the upload root).
    await expect(
      registeredTools(server as never)["create_issue_comment_attachment"].handler({
        comment_id: 42,
        file_path: tmpdir(),
      }),
    ).rejects.toThrow(/escapes the upload root/);
  });

  it("rejects a whitespace-only file_path without touching the filesystem", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3, file_path: "  ",
      }),
    ).rejects.toThrow(/empty or whitespace/);
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("falls back to the working directory as the upload root when GITEA_UPLOAD_ROOT is unset", async () => {
    delete process.env.GITEA_UPLOAD_ROOT;
    // tmpdir() exists on every host and lies outside the process working
    // directory, which becomes the root in this configuration.
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3, file_path: tmpdir(),
      }),
    ).rejects.toThrow(/escapes the upload root/);
  });

  it("rejects pseudo-filesystem paths by the deny-list even when inside the root", async () => {
    if (process.platform === "win32") return; // /proc does not exist on Windows
    process.env.GITEA_UPLOAD_ROOT = "/";
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3, file_path: "/proc/version",
      }),
    ).rejects.toThrow(/sensitive file or location/);
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("returns a generic error when GITEA_UPLOAD_ROOT itself does not resolve", async () => {
    process.env.GITEA_UPLOAD_ROOT = join(uploadRoot, "missing-root");
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    // The file argument never gets read: the unresolvable root aborts first,
    // so an existing in-root file is enough (no temp-dir write needed).
    await writeFile(join(uploadRoot, "probe.txt"), new Uint8Array([1]));
    const err = await registeredTools(server as never)["create_issue_attachment"].handler({
      index: 3, file_path: join(uploadRoot, "probe.txt"),
    }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/GITEA_UPLOAD_ROOT does not resolve/);
    expect((err as Error).message).not.toContain("missing-root");
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("treats the upload root itself as a directory, not an uploadable file", async () => {
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    await expect(
      registeredTools(server as never)["create_issue_attachment"].handler({
        index: 3, file_path: uploadRoot,
      }),
    ).rejects.toThrow(); // realpath(root) === root passes containment, then stat/readFile of a directory fails generically
    expect(mockClient.createIssueAttachment).not.toHaveBeenCalled();
  });

  it("handles an unreadable file with a generic message (no EACCES oracle)", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return; // chmod is meaningless for root/win32
    const locked = join(uploadRoot, "locked.txt");
    await writeFile(locked, new Uint8Array([1]));
    await chmod(locked, 0o000);
    const { createServer } = await import("../server.js");
    const server = await createServer("https://g", undefined, "o", "r");
    const err = await registeredTools(server as never)["create_issue_attachment"].handler({
      index: 3, file_path: locked,
    }).catch((e: Error) => e);
    expect((err as Error).message).not.toContain("EACCES");
    expect((err as Error).message).not.toContain(locked);
    await chmod(locked, 0o644).catch(() => {});
  });
});

describe("runServer (gitAvailable plumbing, issue #79)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient = {};
    for (const m of CLIENT_METHODS) mockClient[m] = vi.fn();
    vi.mocked(GiteaClient).mockImplementation(function () { return mockClient; } as never);
    mockClient.getCredentialStatus.mockReturnValue({
      configured: false, baseUrl: null, candidates: [], activeIndex: null, totalCandidates: 0,
    });
    // The real createServer wires McpServer; its internal transport is
    // irrelevant here — runServer's contract is just "build the server with
    // the same args and connect it over stdio". McpServer.connect is stubbed
    // per-instance below to capture the transport without touching the
    // process's real stdin/stdout (owned by the test runner).
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    vi.spyOn(McpServer.prototype, "connect").mockResolvedValue(undefined);
  });

  it("runs and surfaces gitAvailable=false passed through runServer", async () => {
    const { runServer } = await import("../server.js");
    await runServer("https://g.example", undefined, "o", "r", undefined, false);
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    // runServer built a server and connected it over stdio exactly once.
    expect(McpServer.prototype.connect).toHaveBeenCalledTimes(1);
    const transport = vi.mocked(McpServer.prototype.connect).mock.calls[0][0];
    expect(transport?.constructor?.name).toBe("StdioServerTransport");
    // gitAvailable=false reached the session: the connected server's
    // gitea_status handler reports it.
    const connected = vi.mocked(McpServer.prototype.connect).mock.instances[0] as never;
    const statusResult = await registeredTools(connected)["gitea_status"].handler({});
    expect(JSON.parse(statusResult.content[0].text)).toMatchObject({ gitAvailable: false });
  });

  it("runs without gitAvailable and omits the field from gitea_status", async () => {
    const { runServer } = await import("../server.js");
    await runServer("https://g.example");
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    expect(McpServer.prototype.connect).toHaveBeenCalledTimes(1);
    const connected = vi.mocked(McpServer.prototype.connect).mock.instances[0] as never;
    const statusResult = await registeredTools(connected)["gitea_status"].handler({});
    const parsed = JSON.parse(statusResult.content[0].text);
    expect(parsed).not.toHaveProperty("gitAvailable");
  });
});
