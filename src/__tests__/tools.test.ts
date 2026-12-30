import { describe, it, expect } from "vitest";
import {
  ListIssuesSchema,
  GetIssueSchema,
  CreateIssueSchema,
  UpdateIssueSchema,
  DeleteIssueSchema,
  SearchIssuesSchema,
  CreateLabelSchema,
  CreateMilestoneSchema,
  ResolveRepoSchema,
  ListTopicsSchema,
  ReplaceTopicsSchema,
  AddTopicSchema,
  RemoveTopicSchema,
  ListActionRunsSchema,
  GetActionRunSchema,
  CancelActionRunSchema,
  RerunActionRunSchema,
  RerunActionRunFailedJobsSchema,
  ListWorkflowJobsSchema,
  GetWorkflowJobLogsSchema,
  DeleteWorkflowRunSchema,
  AddIssueAssigneesSchema,
  RemoveIssueAssigneesSchema,
  UpdateRepoSchema,
  ForkRepositorySchema,
  ListWikiPagesSchema,
  GetWikiPageSchema,
  CreateWikiPageSchema,
  UpdateWikiPageSchema,
  DeleteWikiPageSchema,
  ListWikiRevisionsSchema,
  ListIssueDependenciesSchema,
  AddIssueDependencySchema,
  RemoveIssueDependencySchema,
  ListIssueBlocksSchema,
  AddIssueBlockSchema,
  RemoveIssueBlockSchema,
  CheckIssueBlockedSchema,
  ListProjectsSchema,
  GetProjectSchema,
  GetFileContentsSchema,
  SearchCodeSchema,
  CherryPickCommitSchema,
  RevertCommitSchema,
  ListMergeQueueSchema,
  CreateIssueAttachmentSchema,
  ListIssueAttachmentsSchema,
  GetIssueAttachmentSchema,
  EditIssueAttachmentSchema,
  DeleteIssueAttachmentSchema,
  CreateIssueCommentAttachmentSchema,
  ConfigureGiteaSchema,
  GiteaStatusSchema,
  ConfigureGitlabSchema,
  GitlabStatusSchema,
  ListPullReviewsSchema,
  GetPullReviewSchema,
  CreatePullReviewSchema,
  UpdatePullReviewSchema,
  ResolveReviewCommentSchema,
  ReplyReviewCommentSchema,
  ListPullReviewCommentsSchema,
  UpdatePullRequestSchema,
  ListBranchesSchema,
  GetBranchSchema,
  CreateBranchSchema,
  DeleteBranchSchema,
  CompareCommitsSchema,
} from "../tools.js";

describe("ListIssuesSchema", () => {
  it("accepts minimal input", () => {
    const result = ListIssuesSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("defaults state to open", () => {
    const result = ListIssuesSchema.parse({});
    expect(result.state).toBe("open");
  });

  it("accepts all optional fields", () => {
    const result = ListIssuesSchema.parse({
      owner: "myorg",
      repo: "myrepo",
      state: "closed",
      labels: "bug,enhancement",
      page: 2,
      limit: 50,
    });
    expect(result.owner).toBe("myorg");
    expect(result.repo).toBe("myrepo");
    expect(result.state).toBe("closed");
  });
});

describe("GetIssueSchema", () => {
  it("requires index", () => {
    const result = GetIssueSchema.safeParse({ owner: "a", repo: "b" });
    expect(result.success).toBe(false);
  });

  it("accepts with owner/repo optional", () => {
    const result = GetIssueSchema.safeParse({ index: 1 });
    expect(result.success).toBe(true);
  });
});

describe("CreateIssueSchema", () => {
  it("requires title", () => {
    const result = CreateIssueSchema.safeParse({ owner: "a", repo: "b" });
    expect(result.success).toBe(false);
  });

  it("accepts minimal valid input", () => {
    const result = CreateIssueSchema.parse({ title: "Bug report" });
    expect(result.title).toBe("Bug report");
  });
});

describe("UpdateIssueSchema", () => {
  it("requires index", () => {
    const result = UpdateIssueSchema.safeParse({ owner: "a", repo: "b" });
    expect(result.success).toBe(false);
  });

  it("accepts partial update", () => {
    const result = UpdateIssueSchema.parse({ index: 5, title: "Updated" });
    expect(result.index).toBe(5);
    expect(result.title).toBe("Updated");
  });

  it("content_version is optional and preserved when given", () => {
    const without = UpdateIssueSchema.parse({ index: 5, body: "x" });
    expect(without.content_version).toBeUndefined();
    const withVersion = UpdateIssueSchema.parse({ index: 5, body: "x", content_version: 3 });
    expect(withVersion.content_version).toBe(3);
  });
});

describe("AddIssueAssigneesSchema", () => {
  it("requires index and a non-empty assignees list", () => {
    expect(AddIssueAssigneesSchema.safeParse({ index: 1 }).success).toBe(false);
    expect(AddIssueAssigneesSchema.safeParse({ index: 1, assignees: [] }).success).toBe(false);
  });

  it("accepts owner/repo/index/assignees", () => {
    const result = AddIssueAssigneesSchema.parse({ owner: "o", repo: "r", index: 5, assignees: ["alice", "bob"] });
    expect(result.assignees).toEqual(["alice", "bob"]);
  });
});

describe("RemoveIssueAssigneesSchema", () => {
  it("requires index and a non-empty assignees list", () => {
    expect(RemoveIssueAssigneesSchema.safeParse({}).success).toBe(false);
    expect(RemoveIssueAssigneesSchema.safeParse({ index: 1, assignees: [] }).success).toBe(false);
  });

  it("accepts index/assignees", () => {
    const result = RemoveIssueAssigneesSchema.parse({ index: 5, assignees: ["alice"] });
    expect(result.assignees).toEqual(["alice"]);
  });
});

describe("DeleteIssueSchema", () => {
  it("requires index", () => {
    const result = DeleteIssueSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("accepts index only", () => {
    const result = DeleteIssueSchema.parse({ index: 3 });
    expect(result.index).toBe(3);
  });
});

describe("SearchIssuesSchema", () => {
  it("accepts empty input", () => {
    const result = SearchIssuesSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts query only", () => {
    const result = SearchIssuesSchema.parse({ query: "login bug" });
    expect(result.query).toBe("login bug");
  });
});

describe("CreateLabelSchema", () => {
  it("requires name and color", () => {
    const result = CreateLabelSchema.safeParse({ owner: "a", repo: "b" });
    expect(result.success).toBe(false);
  });

  it("accepts valid hex color", () => {
    const result = CreateLabelSchema.safeParse({ name: "bug", color: "#ff0000" });
    expect(result.success).toBe(true);
  });

  it("accepts color without #", () => {
    const result = CreateLabelSchema.safeParse({ name: "bug", color: "ff0000" });
    expect(result.success).toBe(true);
  });
});

describe("CreateMilestoneSchema", () => {
  it("requires title", () => {
    const result = CreateMilestoneSchema.safeParse({ owner: "a", repo: "b" });
    expect(result.success).toBe(false);
  });

  it("accepts title only", () => {
    const result = CreateMilestoneSchema.parse({ title: "v1.0" });
    expect(result.title).toBe("v1.0");
  });
});

describe("ResolveRepoSchema", () => {
  it("accepts empty input", () => {
    const result = ResolveRepoSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts path", () => {
    const result = ResolveRepoSchema.parse({ path: "/tmp/repo" });
    expect(result.path).toBe("/tmp/repo");
  });
});

describe("ListTopicsSchema", () => {
  it("accepts minimal input", () => {
    const result = ListTopicsSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts owner/repo and pagination", () => {
    const result = ListTopicsSchema.parse({ owner: "o", repo: "r", page: 2, limit: 50 });
    expect(result.owner).toBe("o");
    expect(result.page).toBe(2);
  });
});

describe("ReplaceTopicsSchema", () => {
  it("requires topics", () => {
    const result = ReplaceTopicsSchema.safeParse({ owner: "o", repo: "r" });
    expect(result.success).toBe(false);
  });

  it("accepts an empty list (clears all topics)", () => {
    const result = ReplaceTopicsSchema.parse({ topics: [] });
    expect(result.topics).toEqual([]);
  });

  it("accepts valid lowercase topic names", () => {
    const result = ReplaceTopicsSchema.parse({ topics: ["go", "mcp-server", "node-js"] });
    expect(result.topics).toEqual(["go", "mcp-server", "node-js"]);
  });

  it("rejects uppercase topic names", () => {
    const result = ReplaceTopicsSchema.safeParse({ topics: ["Go"] });
    expect(result.success).toBe(false);
  });

  it("rejects a topic name starting with a hyphen", () => {
    const result = ReplaceTopicsSchema.safeParse({ topics: ["-bad"] });
    expect(result.success).toBe(false);
  });
});

describe("AddTopicSchema", () => {
  it("requires topic", () => {
    const result = AddTopicSchema.safeParse({ owner: "o", repo: "r" });
    expect(result.success).toBe(false);
  });

  it("accepts a valid topic name", () => {
    const result = AddTopicSchema.parse({ topic: "go" });
    expect(result.topic).toBe("go");
  });

  it("rejects an uppercase topic name", () => {
    const result = AddTopicSchema.safeParse({ topic: "GoLang" });
    expect(result.success).toBe(false);
  });
});

describe("RemoveTopicSchema", () => {
  it("requires topic", () => {
    const result = RemoveTopicSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("accepts a valid topic name", () => {
    const result = RemoveTopicSchema.parse({ topic: "mcp" });
    expect(result.topic).toBe("mcp");
  });
});

// ── Actions ──

describe("ListActionRunsSchema", () => {
  it("accepts empty input", () => {
    const result = ListActionRunsSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts all optional filters", () => {
    const result = ListActionRunsSchema.parse({
      owner: "o",
      repo: "r",
      branch: "main",
      event: "push",
      status: "failure",
      actor: "alice",
      head_sha: "abc123",
      page: 2,
      limit: 50,
    });
    expect(result.status).toBe("failure");
    expect(result.actor).toBe("alice");
  });
});

describe("GetActionRunSchema", () => {
  it("requires runId", () => {
    const result = GetActionRunSchema.safeParse({ owner: "a", repo: "b" });
    expect(result.success).toBe(false);
  });

  it("accepts runId only", () => {
    const result = GetActionRunSchema.parse({ runId: 42 });
    expect(result.runId).toBe(42);
  });
});

describe("CancelActionRunSchema", () => {
  it("requires runId", () => {
    const result = CancelActionRunSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("accepts runId with owner/repo", () => {
    const result = CancelActionRunSchema.parse({ owner: "o", repo: "r", runId: 7 });
    expect(result.runId).toBe(7);
  });
});

describe("RerunActionRunSchema", () => {
  it("requires runId", () => {
    const result = RerunActionRunSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("accepts runId only", () => {
    const result = RerunActionRunSchema.parse({ runId: 99 });
    expect(result.runId).toBe(99);
  });
});

describe("RerunActionRunFailedJobsSchema", () => {
  it("requires runId", () => {
    const result = RerunActionRunFailedJobsSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("accepts runId only", () => {
    const result = RerunActionRunFailedJobsSchema.parse({ runId: 5 });
    expect(result.runId).toBe(5);
  });
});

describe("ListWorkflowJobsSchema", () => {
  it("requires runId", () => {
    expect(ListWorkflowJobsSchema.safeParse({}).success).toBe(false);
  });

  it("accepts runId with optional filters", () => {
    const result = ListWorkflowJobsSchema.parse({ runId: 9, status: "failure", page: 2, limit: 50 });
    expect(result).toEqual({ runId: 9, status: "failure", page: 2, limit: 50 });
  });

  it("rejects limit above 100", () => {
    expect(ListWorkflowJobsSchema.safeParse({ runId: 9, limit: 101 }).success).toBe(false);
  });
});

describe("GetWorkflowJobLogsSchema", () => {
  it("requires jobId", () => {
    expect(GetWorkflowJobLogsSchema.safeParse({}).success).toBe(false);
  });

  it("accepts jobId", () => {
    expect(GetWorkflowJobLogsSchema.parse({ jobId: 88 }).jobId).toBe(88);
  });
});

describe("DeleteWorkflowRunSchema", () => {
  it("requires runId", () => {
    expect(DeleteWorkflowRunSchema.safeParse({}).success).toBe(false);
  });

  it("accepts runId", () => {
    expect(DeleteWorkflowRunSchema.parse({ runId: 9 }).runId).toBe(9);
  });
});

describe("UpdateRepoSchema", () => {
  it("accepts empty input (no fields to update)", () => {
    const result = UpdateRepoSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts owner/repo and a single metadata field", () => {
    const result = UpdateRepoSchema.parse({ owner: "o", repo: "r", description: "new desc" });
    expect(result.owner).toBe("o");
    expect(result.description).toBe("new desc");
    expect(result.name).toBeUndefined();
  });

  it("accepts all metadata fields", () => {
    const result = UpdateRepoSchema.parse({
      name: "new-name",
      description: "d",
      website: "https://x.example",
      private: true,
      default_branch: "main",
    });
    expect(result.private).toBe(true);
    expect(result.default_branch).toBe("main");
  });

  it("rejects a non-boolean private value", () => {
    const result = UpdateRepoSchema.safeParse({ private: "yes" });
    expect(result.success).toBe(false);
  });

  it("accepts an empty description (clears it)", () => {
    const result = UpdateRepoSchema.parse({ description: "" });
    expect(result.description).toBe("");
  });
});

describe("ForkRepositorySchema", () => {
  it("accepts empty input (fork with defaults)", () => {
    const result = ForkRepositorySchema.safeParse({});
    expect(result.success).toBe(true);
    expect(result.success && result.data.name).toBeUndefined();
    expect(result.success && result.data.organization).toBeUndefined();
  });

  it("accepts name and organization", () => {
    const result = ForkRepositorySchema.parse({
      owner: "o",
      repo: "r",
      name: "my-fork",
      organization: "myorg",
    });
    expect(result.name).toBe("my-fork");
    expect(result.organization).toBe("myorg");
  });

  it("accepts owner/repo only", () => {
    const result = ForkRepositorySchema.parse({ owner: "o", repo: "r" });
    expect(result.owner).toBe("o");
    expect(result.repo).toBe("r");
    expect(result.name).toBeUndefined();
  });

  it("rejects non-string name", () => {
    const result = ForkRepositorySchema.safeParse({ name: 42 });
    expect(result.success).toBe(false);
  });
});

// ── Wiki ──

describe("ListWikiPagesSchema", () => {
  it("accepts empty input", () => {
    const result = ListWikiPagesSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts pagination", () => {
    const result = ListWikiPagesSchema.parse({ owner: "o", repo: "r", page: 2, limit: 50 });
    expect(result.page).toBe(2);
    expect(result.limit).toBe(50);
  });

  it("rejects limit above 100", () => {
    const result = ListWikiPagesSchema.safeParse({ limit: 101 });
    expect(result.success).toBe(false);
  });
});

describe("GetWikiPageSchema", () => {
  it("requires pageName", () => {
    const result = GetWikiPageSchema.safeParse({ owner: "a", repo: "b" });
    expect(result.success).toBe(false);
  });

  it("rejects an empty pageName", () => {
    const result = GetWikiPageSchema.safeParse({ pageName: "" });
    expect(result.success).toBe(false);
  });

  it("accepts pageName only", () => {
    const result = GetWikiPageSchema.parse({ pageName: "Getting-Started" });
    expect(result.pageName).toBe("Getting-Started");
  });
});

describe("CreateWikiPageSchema", () => {
  it("requires title and content", () => {
    expect(CreateWikiPageSchema.safeParse({ title: "Home" }).success).toBe(false);
    expect(CreateWikiPageSchema.safeParse({ content: "# Hi" }).success).toBe(false);
  });

  it("accepts minimal valid input", () => {
    const result = CreateWikiPageSchema.parse({ title: "Home", content: "# Welcome" });
    expect(result.title).toBe("Home");
    expect(result.message).toBeUndefined();
  });

  it("accepts an optional commit message", () => {
    const result = CreateWikiPageSchema.parse({ title: "Home", content: "x", message: "add home" });
    expect(result.message).toBe("add home");
  });
});

describe("UpdateWikiPageSchema", () => {
  it("requires pageName", () => {
    const result = UpdateWikiPageSchema.safeParse({ content: "x" });
    expect(result.success).toBe(false);
  });

  it("accepts pageName only (no-op update)", () => {
    const result = UpdateWikiPageSchema.parse({ pageName: "Home" });
    expect(result.title).toBeUndefined();
    expect(result.content).toBeUndefined();
  });

  it("accepts a rename without content", () => {
    const result = UpdateWikiPageSchema.parse({ pageName: "Old-Name", title: "New-Name" });
    expect(result.title).toBe("New-Name");
    expect(result.content).toBeUndefined();
  });
});

describe("DeleteWikiPageSchema", () => {
  it("requires pageName", () => {
    const result = DeleteWikiPageSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("accepts pageName with owner/repo", () => {
    const result = DeleteWikiPageSchema.parse({ owner: "o", repo: "r", pageName: "Home" });
    expect(result.pageName).toBe("Home");
  });
});

describe("ListWikiRevisionsSchema", () => {
  it("requires pageName", () => {
    const result = ListWikiRevisionsSchema.safeParse({ page: 1 });
    expect(result.success).toBe(false);
  });

  it("accepts pageName and optional page", () => {
    const result = ListWikiRevisionsSchema.parse({ pageName: "Home", page: 3 });
    expect(result.pageName).toBe("Home");
    expect(result.page).toBe(3);
  });
});

describe("ListIssueDependenciesSchema", () => {
  it("requires index", () => {
    const result = ListIssueDependenciesSchema.safeParse({ owner: "o", repo: "r" });
    expect(result.success).toBe(false);
  });

  it("accepts index with optional pagination", () => {
    const result = ListIssueDependenciesSchema.parse({ index: 7, page: 2, limit: 50 });
    expect(result.index).toBe(7);
    expect(result.page).toBe(2);
    expect(result.limit).toBe(50);
  });
});

describe("CheckIssueBlockedSchema", () => {
  it("requires index", () => {
    const result = CheckIssueBlockedSchema.safeParse({ owner: "o", repo: "r" });
    expect(result.success).toBe(false);
  });

  it("rejects a non-positive index", () => {
    const result = CheckIssueBlockedSchema.safeParse({ index: 0 });
    expect(result.success).toBe(false);
  });

  it("accepts index with optional owner/repo", () => {
    const result = CheckIssueBlockedSchema.parse({ owner: "o", repo: "r", index: 42 });
    expect(result.index).toBe(42);
    expect(result.owner).toBe("o");
    expect(result.repo).toBe("r");
  });

  it("exposes no page/limit parameters (unknown keys are stripped)", () => {
    const result = CheckIssueBlockedSchema.parse({ index: 42, page: 1, limit: 50 });
    expect(result.index).toBe(42);
    expect(result).not.toHaveProperty("page");
    expect(result).not.toHaveProperty("limit");
  });
});

describe("AddIssueDependencySchema", () => {
  it("requires index and dep_index", () => {
    const result = AddIssueDependencySchema.safeParse({ index: 7 });
    expect(result.success).toBe(false);
  });

  it("accepts same-repo defaults and cross-repo targets", () => {
    const sameRepo = AddIssueDependencySchema.parse({ index: 7, dep_index: 9 });
    expect(sameRepo.dep_index).toBe(9);
    expect(sameRepo.dep_owner).toBeUndefined();

    const crossRepo = AddIssueDependencySchema.parse({
      index: 7, dep_index: 9, dep_owner: "other", dep_repo: "proj",
    });
    expect(crossRepo.dep_owner).toBe("other");
    expect(crossRepo.dep_repo).toBe("proj");
  });
});

describe("RemoveIssueDependencySchema", () => {
  it("requires index and dep_index", () => {
    expect(RemoveIssueDependencySchema.safeParse({ index: 7 }).success).toBe(false);
    expect(RemoveIssueDependencySchema.safeParse({ dep_index: 9 }).success).toBe(false);
  });

  it("accepts index + dep_index", () => {
    const result = RemoveIssueDependencySchema.parse({ index: 7, dep_index: 9 });
    expect(result.index).toBe(7);
    expect(result.dep_index).toBe(9);
  });
});

describe("ListIssueBlocksSchema", () => {
  it("requires index", () => {
    expect(ListIssueBlocksSchema.safeParse({}).success).toBe(false);
  });

  it("accepts index with optional pagination", () => {
    const result = ListIssueBlocksSchema.parse({ index: 7 });
    expect(result.index).toBe(7);
  });
});

describe("AddIssueBlockSchema", () => {
  it("requires index and dep_index", () => {
    expect(AddIssueBlockSchema.safeParse({ index: 7 }).success).toBe(false);
  });

  it("accepts index + dep_index with optional dep owner/repo", () => {
    const result = AddIssueBlockSchema.parse({ index: 7, dep_index: 9, dep_owner: "x" });
    expect(result.dep_index).toBe(9);
    expect(result.dep_owner).toBe("x");
  });
});

describe("RemoveIssueBlockSchema", () => {
  it("requires index and dep_index", () => {
    expect(RemoveIssueBlockSchema.safeParse({ index: 7 }).success).toBe(false);
    expect(RemoveIssueBlockSchema.safeParse({ dep_index: 9 }).success).toBe(false);
  });

  it("accepts index + dep_index", () => {
    const result = RemoveIssueBlockSchema.parse({ index: 7, dep_index: 9 });
    expect(result.index).toBe(7);
    expect(result.dep_index).toBe(9);
  });
});

// ── Projects ──

describe("ListProjectsSchema", () => {
  it("accepts empty input", () => {
    const result = ListProjectsSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts owner/repo", () => {
    const result = ListProjectsSchema.parse({ owner: "o", repo: "r" });
    expect(result.owner).toBe("o");
    expect(result.repo).toBe("r");
  });

  it("accepts state/page/limit", () => {
    const result = ListProjectsSchema.parse({ owner: "o", repo: "r", state: "closed", page: 2, limit: 50 });
    expect(result.state).toBe("closed");
    expect(result.page).toBe(2);
    expect(result.limit).toBe(50);
  });

  it("rejects an invalid state", () => {
    expect(ListProjectsSchema.safeParse({ state: "merged" }).success).toBe(false);
  });
});

describe("GetProjectSchema", () => {
  it("requires id", () => {
    const result = GetProjectSchema.safeParse({ owner: "a", repo: "b" });
    expect(result.success).toBe(false);
  });

  it("rejects a non-positive id", () => {
    const result = GetProjectSchema.safeParse({ id: 0 });
    expect(result.success).toBe(false);
  });

  it("accepts id with optional owner/repo", () => {
    const result = GetProjectSchema.parse({ owner: "o", repo: "r", id: 5 });
    expect(result.id).toBe(5);
    expect(result.owner).toBe("o");
    expect(result.repo).toBe("r");
  });
});

// ── Repository contents & code search ──

describe("GetFileContentsSchema", () => {
  it("requires filepath", () => {
    expect(GetFileContentsSchema.safeParse({ owner: "o", repo: "r" }).success).toBe(false);
    expect(GetFileContentsSchema.safeParse({ filepath: "" }).success).toBe(false);
  });

  it("accepts filepath with optional ref", () => {
    const result = GetFileContentsSchema.parse({ owner: "o", repo: "r", filepath: "src/index.ts", ref: "main" });
    expect(result.filepath).toBe("src/index.ts");
    expect(result.ref).toBe("main");
  });

  it("defaults ref to undefined", () => {
    const result = GetFileContentsSchema.parse({ filepath: "README.md" });
    expect(result.ref).toBeUndefined();
  });
});

describe("SearchCodeSchema", () => {
  it("requires q", () => {
    expect(SearchCodeSchema.safeParse({ owner: "o", repo: "r" }).success).toBe(false);
    expect(SearchCodeSchema.safeParse({ q: "" }).success).toBe(false);
  });

  it("accepts q with optional ref/page/limit", () => {
    const result = SearchCodeSchema.parse({ owner: "o", repo: "r", q: "registerTool", ref: "dev", page: 1, limit: 20 });
    expect(result.q).toBe("registerTool");
    expect(result.ref).toBe("dev");
    expect(result.page).toBe(1);
    expect(result.limit).toBe(20);
  });

  it("rejects a non-positive page", () => {
    expect(SearchCodeSchema.safeParse({ q: "x", page: 0 }).success).toBe(false);
  });
});

// ── Commit maintenance ──

describe("CherryPickCommitSchema", () => {
  it("requires sha", () => {
    expect(CherryPickCommitSchema.safeParse({ owner: "o", repo: "r" }).success).toBe(false);
  });

  it("rejects an empty sha", () => {
    expect(CherryPickCommitSchema.safeParse({ sha: "" }).success).toBe(false);
  });

  it("accepts sha with the optional branch/new_branch/message/dry_run/force_push/signoff set", () => {
    const result = CherryPickCommitSchema.parse({
      owner: "o",
      repo: "r",
      sha: "abc123",
      branch: "release",
      new_branch: "backport",
      message: "Backport fix",
      dry_run: true,
      force_push: false,
      signoff: true,
    });
    expect(result.sha).toBe("abc123");
    expect(result.branch).toBe("release");
    expect(result.new_branch).toBe("backport");
    expect(result.message).toBe("Backport fix");
    expect(result.dry_run).toBe(true);
    expect(result.force_push).toBe(false);
    expect(result.signoff).toBe(true);
  });
});

describe("RevertCommitSchema", () => {
  it("requires sha", () => {
    expect(RevertCommitSchema.safeParse({}).success).toBe(false);
  });

  it("accepts sha with optional branch and dry_run", () => {
    const result = RevertCommitSchema.parse({ owner: "o", repo: "r", sha: "def456", branch: "main", dry_run: true });
    expect(result.sha).toBe("def456");
    expect(result.branch).toBe("main");
    expect(result.dry_run).toBe(true);
  });
});

describe("ListMergeQueueSchema", () => {
  it("requires index", () => {
    expect(ListMergeQueueSchema.safeParse({ owner: "o", repo: "r" }).success).toBe(false);
  });

  it("rejects a non-positive index", () => {
    expect(ListMergeQueueSchema.safeParse({ index: 0 }).success).toBe(false);
  });

  it("accepts index with optional owner/repo", () => {
    const result = ListMergeQueueSchema.parse({ owner: "o", repo: "r", index: 12 });
    expect(result.index).toBe(12);
  });
});

// ── Issue attachments ──

describe("CreateIssueAttachmentSchema", () => {
  it("requires index and file_path", () => {
    const result = CreateIssueAttachmentSchema.safeParse({ index: 5 });
    expect(result.success).toBe(false);
  });

  it("rejects an empty file_path", () => {
    const result = CreateIssueAttachmentSchema.safeParse({ index: 5, file_path: "" });
    expect(result.success).toBe(false);
  });

  it("accepts index + file_path with optional name", () => {
    const result = CreateIssueAttachmentSchema.parse({
      owner: "o",
      repo: "r",
      index: 5,
      file_path: "/tmp/log.txt",
      name: "renamed.txt",
    });
    expect(result.index).toBe(5);
    expect(result.file_path).toBe("/tmp/log.txt");
    expect(result.name).toBe("renamed.txt");
  });
});

describe("ListIssueAttachmentsSchema", () => {
  it("requires index", () => {
    const result = ListIssueAttachmentsSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("accepts index with optional owner/repo", () => {
    const result = ListIssueAttachmentsSchema.parse({ owner: "o", repo: "r", index: 5 });
    expect(result.index).toBe(5);
  });
});

describe("GetIssueAttachmentSchema", () => {
  it("requires index and attachment_id", () => {
    const result = GetIssueAttachmentSchema.safeParse({ index: 5 });
    expect(result.success).toBe(false);
  });

  it("rejects a non-positive attachment_id", () => {
    const result = GetIssueAttachmentSchema.safeParse({ index: 5, attachment_id: 0 });
    expect(result.success).toBe(false);
  });

  it("accepts index + attachment_id", () => {
    const result = GetIssueAttachmentSchema.parse({ index: 5, attachment_id: 7 });
    expect(result.attachment_id).toBe(7);
  });
});

describe("EditIssueAttachmentSchema", () => {
  it("requires name", () => {
    const result = EditIssueAttachmentSchema.safeParse({ index: 5, attachment_id: 7 });
    expect(result.success).toBe(false);
  });

  it("accepts index + attachment_id + name", () => {
    const result = EditIssueAttachmentSchema.parse({ index: 5, attachment_id: 7, name: "new.txt" });
    expect(result.name).toBe("new.txt");
  });
});

describe("DeleteIssueAttachmentSchema", () => {
  it("requires index and attachment_id", () => {
    const result = DeleteIssueAttachmentSchema.safeParse({ index: 5 });
    expect(result.success).toBe(false);
  });

  it("accepts index + attachment_id", () => {
    const result = DeleteIssueAttachmentSchema.parse({ index: 5, attachment_id: 7 });
    expect(result.index).toBe(5);
    expect(result.attachment_id).toBe(7);
  });
});

describe("CreateIssueCommentAttachmentSchema", () => {
  it("requires comment_id and file_path", () => {
    const result = CreateIssueCommentAttachmentSchema.safeParse({ comment_id: 42 });
    expect(result.success).toBe(false);
  });

  it("accepts comment_id + file_path with optional name", () => {
    const result = CreateIssueCommentAttachmentSchema.parse({
      comment_id: 42,
      file_path: "/tmp/shot.png",
      name: "renamed.png",
    });
    expect(result.comment_id).toBe(42);
    expect(result.name).toBe("renamed.png");
  });
});

describe("configure/status schemas (per-platform diagnostic pair)", () => {
  it("GiteaStatusSchema and GitlabStatusSchema take no input", () => {
    expect(GiteaStatusSchema.safeParse({}).success).toBe(true);
    expect(GitlabStatusSchema.safeParse({}).success).toBe(true);
  });

  it("ConfigureGiteaSchema accepts base_url/owner/repo/username", () => {
    const result = ConfigureGiteaSchema.parse({
      base_url: "https://gitea.example.com",
      owner: "o",
      repo: "r",
      username: "u",
    });
    expect(result).toEqual({
      base_url: "https://gitea.example.com",
      owner: "o",
      repo: "r",
      username: "u",
    });
  });

  it("ConfigureGitlabSchema mirrors the Gitea shape for GitLab hosts", () => {
    const result = ConfigureGitlabSchema.parse({
      base_url: "https://gitlab.example.com",
      owner: "o",
    });
    expect(result).toEqual({ base_url: "https://gitlab.example.com", owner: "o" });
  });

  it("ConfigureGitlabSchema rejects a non-URL base_url", () => {
    expect(ConfigureGitlabSchema.safeParse({ base_url: "not-a-url" }).success).toBe(false);
  });
});

describe("ListBranchesSchema", () => {
  it("accepts minimal input", () => {
    const result = ListBranchesSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts pagination", () => {
    const result = ListBranchesSchema.parse({ page: 2, limit: 50 });
    expect(result.page).toBe(2);
    expect(result.limit).toBe(50);
  });

  it("rejects limit over 100", () => {
    expect(ListBranchesSchema.safeParse({ limit: 101 }).success).toBe(false);
  });
});

describe("GetBranchSchema", () => {
  it("requires branch", () => {
    expect(GetBranchSchema.safeParse({}).success).toBe(false);
  });

  it("rejects an empty branch name", () => {
    expect(GetBranchSchema.safeParse({ branch: "" }).success).toBe(false);
  });

  it("accepts a slash-containing branch name", () => {
    const result = GetBranchSchema.parse({ branch: "feature/login-flow" });
    expect(result.branch).toBe("feature/login-flow");
  });
});

describe("CreateBranchSchema", () => {
  it("requires new_branch_name", () => {
    expect(CreateBranchSchema.safeParse({}).success).toBe(false);
    expect(CreateBranchSchema.safeParse({ old_branch_name: "main" }).success).toBe(false);
  });

  it("accepts new_branch_name alone (source defaults to the repo default branch)", () => {
    const result = CreateBranchSchema.parse({ new_branch_name: "release-1" });
    expect(result.new_branch_name).toBe("release-1");
    expect(result.old_branch_name).toBeUndefined();
  });

  it("accepts new_branch_name with old_branch_name", () => {
    const result = CreateBranchSchema.parse({ new_branch_name: "hotfix", old_branch_name: "main" });
    expect(result.old_branch_name).toBe("main");
  });
});

describe("DeleteBranchSchema", () => {
  it("requires branch", () => {
    expect(DeleteBranchSchema.safeParse({}).success).toBe(false);
  });

  it("accepts a slash-containing branch name", () => {
    const result = DeleteBranchSchema.parse({ branch: "feature/login-flow" });
    expect(result.branch).toBe("feature/login-flow");
  });
});

describe("CompareCommitsSchema", () => {
  it("requires base and head", () => {
    expect(CompareCommitsSchema.safeParse({}).success).toBe(false);
    expect(CompareCommitsSchema.safeParse({ base: "main" }).success).toBe(false);
    expect(CompareCommitsSchema.safeParse({ head: "feature" }).success).toBe(false);
  });

  it("accepts branch names and commit SHAs", () => {
    const byBranch = CompareCommitsSchema.parse({ base: "main", head: "feature/x" });
    expect(byBranch.base).toBe("main");
    const bySha = CompareCommitsSchema.parse({
      base: "a1b2c3d",
      head: "d4e5f6a",
    });
    expect(bySha.head).toBe("d4e5f6a");
  });
});

describe("ListPullReviewsSchema", () => {
  it("requires index", () => {
    expect(ListPullReviewsSchema.safeParse({}).success).toBe(false);
  });

  it("accepts index with optional pagination", () => {
    const result = ListPullReviewsSchema.parse({ owner: "o", repo: "r", index: 5, page: 2, limit: 25 });
    expect(result.index).toBe(5);
    expect(result.page).toBe(2);
    expect(result.limit).toBe(25);
  });

  it("rejects an out-of-range limit", () => {
    expect(ListPullReviewsSchema.safeParse({ index: 5, limit: 101 }).success).toBe(false);
  });
});

describe("GetPullReviewSchema", () => {
  it("requires index and review id", () => {
    expect(GetPullReviewSchema.safeParse({ index: 5 }).success).toBe(false);
    expect(GetPullReviewSchema.safeParse({ id: 3 }).success).toBe(false);
  });

  it("rejects a non-positive review id", () => {
    expect(GetPullReviewSchema.safeParse({ index: 5, id: 0 }).success).toBe(false);
  });

  it("accepts index + id", () => {
    const result = GetPullReviewSchema.parse({ owner: "o", repo: "r", index: 5, id: 7 });
    expect(result.index).toBe(5);
    expect(result.id).toBe(7);
  });
});

describe("CreatePullReviewSchema", () => {
  it("requires an event", () => {
    expect(CreatePullReviewSchema.safeParse({ index: 5 }).success).toBe(false);
  });

  it("accepts only APPROVE / REQUEST_CHANGES / COMMENT", () => {
    expect(CreatePullReviewSchema.safeParse({ index: 5, event: "APPROVE" }).success).toBe(true);
    expect(CreatePullReviewSchema.safeParse({ index: 5, event: "REQUEST_CHANGES" }).success).toBe(true);
    expect(CreatePullReviewSchema.safeParse({ index: 5, event: "COMMENT" }).success).toBe(true);
  });

  it("rejects wire values outside the public enum", () => {
    // Gitea's wire value APPROVED is intentionally NOT a valid public event —
    // the tool surface speaks APPROVE and the client maps it.
    expect(CreatePullReviewSchema.safeParse({ index: 5, event: "APPROVED" }).success).toBe(false);
    expect(CreatePullReviewSchema.safeParse({ index: 5, event: "LGTM" }).success).toBe(false);
  });

  it("comments entries require path and body", () => {
    expect(
      CreatePullReviewSchema.safeParse({ index: 5, event: "COMMENT", comments: [{ path: "a.ts" }] }).success,
    ).toBe(false);
    expect(
      CreatePullReviewSchema.safeParse({ index: 5, event: "COMMENT", comments: [{ body: "x" }] }).success,
    ).toBe(false);
  });

  it("comments entries reject a non-positive line and an unknown side", () => {
    expect(
      CreatePullReviewSchema.safeParse({ index: 5, event: "COMMENT", comments: [{ path: "a.ts", body: "x", line: 0 }] }).success,
    ).toBe(false);
    expect(
      CreatePullReviewSchema.safeParse({ index: 5, event: "COMMENT", comments: [{ path: "a.ts", body: "x", side: "both" }] }).success,
    ).toBe(false);
  });

  it("accepts a full review with line comments", () => {
    const result = CreatePullReviewSchema.parse({
      owner: "o",
      repo: "r",
      index: 5,
      event: "REQUEST_CHANGES",
      body: "Please fix",
      commit_id: "abc123",
      comments: [
        { path: "src/a.ts", line: 12, body: "unused var" },
        { path: "src/b.ts", line: 4, side: "old", body: "dropped export" },
        { path: "src/c.ts", body: "general note" },
      ],
    });
    expect(result.event).toBe("REQUEST_CHANGES");
    expect(result.commit_id).toBe("abc123");
    expect(result.comments?.[0]).toEqual({ path: "src/a.ts", line: 12, body: "unused var" });
    expect(result.comments?.[1]).toEqual({ path: "src/b.ts", line: 4, side: "old", body: "dropped export" });
    expect(result.comments?.[2]).toEqual({ path: "src/c.ts", body: "general note" });
  });
});

describe("UpdatePullReviewSchema", () => {
  it("requires the review id and the replacement body", () => {
    expect(UpdatePullReviewSchema.safeParse({ index: 5 }).success).toBe(false);
    expect(UpdatePullReviewSchema.safeParse({ index: 5, id: 9 }).success).toBe(false);
    expect(UpdatePullReviewSchema.safeParse({ index: 5, body: "new" }).success).toBe(false);
  });

  it("rejects a non-positive review id", () => {
    expect(UpdatePullReviewSchema.safeParse({ index: 5, id: 0, body: "new" }).success).toBe(false);
  });

  it("accepts index + id + body with owner/repo optional", () => {
    const result = UpdatePullReviewSchema.parse({ index: 5, id: 9, body: "new" });
    expect(result).toEqual({ index: 5, id: 9, body: "new" });
  });
});

describe("ResolveReviewCommentSchema", () => {
  it("requires the comment id, the PR index, and the resolved flag", () => {
    expect(ResolveReviewCommentSchema.safeParse({ id: 7, resolved: true }).success).toBe(false);
    expect(ResolveReviewCommentSchema.safeParse({ index: 5, resolved: true }).success).toBe(false);
    expect(ResolveReviewCommentSchema.safeParse({ index: 5, id: 7 }).success).toBe(false);
  });

  it("accepts both resolved directions", () => {
    expect(ResolveReviewCommentSchema.parse({ index: 5, id: 7, resolved: true }).resolved).toBe(true);
    expect(ResolveReviewCommentSchema.parse({ index: 5, id: 7, resolved: false }).resolved).toBe(false);
  });

  it("rejects a non-boolean resolved value", () => {
    expect(ResolveReviewCommentSchema.safeParse({ index: 5, id: 7, resolved: "yes" }).success).toBe(false);
  });
});

describe("ReplyReviewCommentSchema", () => {
  it("requires the PR index, the comment id, and the reply body", () => {
    expect(ReplyReviewCommentSchema.safeParse({ id: 7, body: "x" }).success).toBe(false);
    expect(ReplyReviewCommentSchema.safeParse({ index: 5, body: "x" }).success).toBe(false);
    expect(ReplyReviewCommentSchema.safeParse({ index: 5, id: 7 }).success).toBe(false);
  });

  it("accepts index + id + body with owner/repo optional", () => {
    const result = ReplyReviewCommentSchema.parse({ index: 5, id: 7, body: "fixed" });
    expect(result).toEqual({ index: 5, id: 7, body: "fixed" });
  });
});

describe("ListPullReviewCommentsSchema", () => {
  it("requires the PR index", () => {
    expect(ListPullReviewCommentsSchema.safeParse({}).success).toBe(false);
  });

  it("rejects a non-positive index and an out-of-range limit", () => {
    expect(ListPullReviewCommentsSchema.safeParse({ index: 0 }).success).toBe(false);
    expect(ListPullReviewCommentsSchema.safeParse({ index: 5, limit: 101 }).success).toBe(false);
  });

  it("accepts index alone and with pagination", () => {
    expect(ListPullReviewCommentsSchema.parse({ index: 5 })).toEqual({ index: 5 });
    expect(ListPullReviewCommentsSchema.parse({ index: 5, page: 2, limit: 20 })).toEqual({
      index: 5,
      page: 2,
      limit: 20,
    });
  });
});

describe("UpdatePullRequestSchema", () => {
  it("requires the PR index", () => {
    expect(UpdatePullRequestSchema.safeParse({}).success).toBe(false);
  });

  it("accepts a body-only edit without content_version (old-server compatible)", () => {
    const result = UpdatePullRequestSchema.parse({ index: 7, body: "new text" });
    expect(result.content_version).toBeUndefined();
  });

  it("accepts content_version 0 (a never-edited PR reports DEFAULT 0) and positive integers (1.26+ optimistic lock)", () => {
    expect(UpdatePullRequestSchema.parse({ index: 7, content_version: 0 }).content_version).toBe(0);
    const result = UpdatePullRequestSchema.parse({ index: 7, body: "new text", content_version: 4 });
    expect(result.content_version).toBe(4);
  });
});
