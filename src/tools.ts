import { z } from "zod";

export const ListIssuesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  state: z.enum(["open", "closed", "all"]).optional().default("open").describe("Issue state filter"),
  labels: z.string().optional().describe("Comma-separated label names"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Issues per page"),
});

export const GetIssueSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
});

export const CreateIssueSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  title: z.string().describe("Issue title"),
  body: z.string().optional().describe("Issue body/description"),
  assignee: z.string().optional().describe("Assignee username"),
  assignees: z.array(z.string()).optional().describe("List of assignee usernames"),
  labels: z.array(z.number()).optional().describe("List of label IDs"),
  milestone: z.number().optional().describe("Milestone ID"),
});

export const UpdateIssueSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  title: z.string().optional().describe("New issue title"),
  body: z.string().optional().describe("New issue body/description"),
  assignee: z.string().optional().describe("Assignee username"),
  assignees: z.array(z.string()).optional().describe("List of assignee usernames"),
  labels: z.array(z.number()).optional().describe("List of label IDs"),
  milestone: z.number().optional().describe("Milestone ID"),
  state: z.enum(["open", "closed"]).optional().describe("Issue state"),
  content_version: z
    .number()
    .int()
    .optional()
    .describe(
      "Optimistic-lock version for the body edit: pass the `content_version` value from the last get_issue response. The edit fails with HTTP 409 when the issue changed since that read. Requires Gitea 1.26+ — older servers ignore this field and the edit applies unconditionally",
    ),
});

// ── Issue assignees (bulk add/remove) ──
// Gitea 1.27.0 added POST/DELETE /repos/{owner}/{repo}/issues/{index}/assignees;
// the endpoint is shared by issues and pull requests (PR #N == Issue #N).

export const AddIssueAssigneesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number (a pull request number works too — PR #N == Issue #N)"),
  assignees: z
    .array(z.string())
    .min(1)
    .describe("Usernames to assign in addition to the current assignees (users must have repo access; unknown or unauthorized names fail 422)"),
});

export const RemoveIssueAssigneesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number (a pull request number works too — PR #N == Issue #N)"),
  assignees: z
    .array(z.string())
    .min(1)
    .describe("Usernames to unassign (names not currently assigned are ignored by the server)"),
});

export const DeleteIssueSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
});

export const SearchIssuesSchema = z.object({
  query: z.string().optional().describe("Search keyword"),
  type: z.enum(["issues", "pulls"]).optional().describe("Filter by type"),
  state: z.enum(["open", "closed", "all"]).optional().describe("Issue state filter"),
  labels: z.string().optional().describe("Comma-separated label names"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page"),
});

export const ListCommentsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
});

export const CreateCommentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  body: z.string().describe("Comment body"),
});

export const UpdateCommentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Comment ID"),
  body: z.string().describe("New comment body"),
});

export const DeleteCommentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Comment ID"),
});

// ── Issue attachments ──

export const CreateIssueAttachmentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  file_path: z.string().min(1).describe("LOCAL path (on the machine running gitea-mcp) to the file to upload — confirm with the user first. Must resolve inside the upload root (server working directory or GITEA_UPLOAD_ROOT), pass the extension allow-list, avoid sensitive locations, and stay under the size cap"),
  name: z.string().optional().describe("Attachment name stored on the server (defaults to the file's basename)"),
});

export const ListIssueAttachmentsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
});

export const GetIssueAttachmentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  attachment_id: z.number().int().min(1).describe("Attachment ID"),
});

export const EditIssueAttachmentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  attachment_id: z.number().int().min(1).describe("Attachment ID"),
  name: z.string().describe("New attachment name"),
});

export const DeleteIssueAttachmentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  attachment_id: z.number().int().min(1).describe("Attachment ID"),
});

export const CreateIssueCommentAttachmentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  comment_id: z.number().int().min(1).describe("Comment ID"),
  file_path: z.string().min(1).describe("LOCAL path (on the machine running gitea-mcp) to the file to upload — confirm with the user first. Must resolve inside the upload root (server working directory or GITEA_UPLOAD_ROOT), pass the extension allow-list, avoid sensitive locations, and stay under the size cap"),
  name: z.string().optional().describe("Attachment name stored on the server (defaults to the file's basename)"),
});

export const ListLabelsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page"),
});

export const CreateLabelSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  name: z.string().describe("Label name"),
  color: z.string().regex(/^#?[0-9a-fA-F]{6}$/).describe("Label color (6-digit hex, e.g. #ff0000)"),
  description: z.string().optional().describe("Label description"),
});

export const UpdateLabelSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Label ID"),
  name: z.string().optional().describe("New label name"),
  color: z.string().regex(/^#?[0-9a-fA-F]{6}$/).optional().describe("New label color (6-digit hex)"),
  description: z.string().optional().describe("New label description"),
});

export const DeleteLabelSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Label ID"),
});

export const AddIssueLabelsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  labels: z.array(z.string()).min(1).describe("List of label names to add"),
});

export const RemoveIssueLabelSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  id: z.number().int().min(1).describe("Label ID to remove"),
});

export const ReplaceIssueLabelsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  labels: z.array(z.string()).describe("List of label names to replace with"),
});

export const ClearIssueLabelsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
});

// ── Issue Dependencies ──

export const ListIssueDependenciesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page"),
});

export const AddIssueDependencySchema = z.object({
  owner: z.string().optional().describe("Repository owner of the issue that will be blocked / gain the dependency (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name of the issue that will be blocked / gain the dependency (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number that will gain the dependency (the dependent / blocked issue)"),
  dep_index: z.number().int().min(1).describe("Issue number of the dependency to add (the blocker)"),
  dep_owner: z.string().optional().describe("Repository owner of the dependency issue (defaults to the same owner as `owner`; cross-repo dependencies require the instance to enable AllowCrossRepositoryDependencies, and on recent Gitea versions they are additionally restricted to the same owner by default)"),
  dep_repo: z.string().optional().describe("Repository name of the dependency issue (defaults to the same repo as `repo`; cross-repo dependencies require the instance to enable AllowCrossRepositoryDependencies, and on recent Gitea versions they are additionally restricted to the same owner by default)"),
});

export const RemoveIssueDependencySchema = z.object({
  owner: z.string().optional().describe("Repository owner of the issue losing the dependency (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name of the issue losing the dependency (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number losing the dependency (the dependent / blocked issue)"),
  dep_index: z.number().int().min(1).describe("Issue number of the dependency to remove (the blocker)"),
  dep_owner: z.string().optional().describe("Repository owner of the dependency issue (defaults to the same owner as `owner`)"),
  dep_repo: z.string().optional().describe("Repository name of the dependency issue (defaults to the same repo as `repo`)"),
});

export const ListIssueBlocksSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page"),
});

export const AddIssueBlockSchema = z.object({
  owner: z.string().optional().describe("Repository owner of the issue that will block the other (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name of the issue that will block the other (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number that will block the dependency (the blocker)"),
  dep_index: z.number().int().min(1).describe("Issue number to block (it becomes dependent on `index`; the blocked issue)"),
  dep_owner: z.string().optional().describe("Repository owner of the issue to block (defaults to the same owner as `owner`; cross-repo blocks require the instance to enable AllowCrossRepositoryDependencies, and on recent Gitea versions they are additionally restricted to the same owner by default)"),
  dep_repo: z.string().optional().describe("Repository name of the issue to block (defaults to the same repo as `repo`; cross-repo blocks require the instance to enable AllowCrossRepositoryDependencies, and on recent Gitea versions they are additionally restricted to the same owner by default)"),
});

export const RemoveIssueBlockSchema = z.object({
  owner: z.string().optional().describe("Repository owner of the issue that currently blocks the other (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name of the issue that currently blocks the other (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number that currently blocks the dependency (the blocker)"),
  dep_index: z.number().int().min(1).describe("Issue number to unblock (it stops being dependent on `index`)"),
  dep_owner: z.string().optional().describe("Repository owner of the issue to unblock (defaults to the same owner as `owner`)"),
  dep_repo: z.string().optional().describe("Repository name of the issue to unblock (defaults to the same repo as `repo`)"),
});

export const CheckIssueBlockedSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Issue number to check for blocking dependencies"),
});

export const ListMilestonesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  state: z.enum(["open", "closed", "all"]).optional().describe("Milestone state filter"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page"),
});

export const GetMilestoneSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Milestone ID"),
});

export const CreateMilestoneSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  title: z.string().describe("Milestone title"),
  description: z.string().optional().describe("Milestone description"),
  due_on: z.string().optional().describe("Due date (ISO 8601 format, e.g. 2025-12-31T23:59:59Z)"),
});

export const UpdateMilestoneSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Milestone ID"),
  title: z.string().optional().describe("New milestone title"),
  description: z.string().optional().describe("New milestone description"),
  due_on: z.string().optional().describe("New due date (ISO 8601 format)"),
  state: z.enum(["open", "closed"]).optional().describe("Milestone state"),
});

export const DeleteMilestoneSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Milestone ID"),
});

// ── Projects ──

export const ListProjectsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  state: z
    .enum(["open", "closed", "all"])
    .optional()
    .describe("Project state filter (open, closed, all)"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Projects per page"),
});

export const GetProjectSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Project ID (from list_projects)"),
});

// ── Repository contents & code search ──

export const GetFileContentsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  filepath: z
    .string()
    .min(1)
    .describe("Path of the file, directory, symlink, or submodule inside the repo (e.g. 'src/index.ts', or a directory like 'src' to list its entries)"),
  ref: z
    .string()
    .optional()
    .describe("Commit/branch/tag name to read from (defaults to the repository's default branch)"),
});

export const SearchCodeSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  q: z
    .string()
    .min(1)
    .describe("Search query — all terms must occur in a file. Supports \"exact phrases\", /regexp/, and path:DIR; language and repository qualifiers are not supported"),
  ref: z
    .string()
    .optional()
    .describe("Commit/branch/tag to search (defaults to the repository's default branch)"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page"),
});

// ── Commit maintenance ──

export const CherryPickCommitSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  sha: z.string().min(1).describe("SHA of the commit to cherry-pick"),
  branch: z
    .string()
    .optional()
    .describe("Base branch to apply the commit onto (defaults to the repository's default branch)"),
  new_branch: z
    .string()
    .optional()
    .describe("Create this branch from `branch` and commit there instead of committing to `branch` directly"),
  message: z.string().optional().describe("Commit message (a server-composed default when omitted)"),
  dry_run: z
    .boolean()
    .optional()
    .describe("Check applicability only — nothing is committed; useful before touching a shared branch"),
  force_push: z
    .boolean()
    .optional()
    .describe("Force-push when the target branch already exists"),
  signoff: z.boolean().optional().describe("Add a Signed-off-by trailer by the committer"),
});

export const RevertCommitSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  sha: z.string().min(1).describe("SHA of the commit to revert"),
  branch: z
    .string()
    .optional()
    .describe("Branch to apply the revert onto (defaults to the repository's default branch)"),
  new_branch: z
    .string()
    .optional()
    .describe("Create this branch from `branch` and commit the revert there instead of committing to `branch` directly"),
  message: z.string().optional().describe("Commit message (a server-composed default when omitted)"),
  dry_run: z
    .boolean()
    .optional()
    .describe("Check applicability only — nothing is committed; useful before touching a shared branch"),
  force_push: z
    .boolean()
    .optional()
    .describe("Force-push when the target branch already exists"),
  signoff: z.boolean().optional().describe("Add a Signed-off-by trailer by the committer"),
});

export const ListMergeQueueSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
});

export const ResolveRepoSchema = z.object({
  path: z.string().optional().describe("Path to the git repository (defaults to current directory)"),
});

export const ListMyReposSchema = z.object({
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page"),
});

export const ListTopicsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page"),
});

export const ReplaceTopicsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  topics: z
    .array(
      z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]*$/)
        .max(35),
    )
    .describe("Full list of topic names to set (REPLACES the entire set). Lowercase letters, digits, and hyphens; start with a letter/digit."),
});

export const AddTopicSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  topic: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/)
    .max(35)
    .describe("Topic name to add. Lowercase letters, digits, and hyphens; must start with a letter or digit."),
});

export const RemoveTopicSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  topic: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/)
    .max(35)
    .describe("Topic name to remove. Lowercase letters, digits, and hyphens; must start with a letter or digit."),
});

export const GiteaStatusSchema = z.object({});

export const ConfigureGiteaSchema = z.object({
  base_url: z
    .string()
    .url()
    .optional()
    .describe(
      "Gitea instance base URL (e.g. https://gitea.example.com). Providing base_url — even unchanged — triggers credential re-discovery for that host. Use this as the 'I just added a git credential, refresh now' idiom. Host-agnostic credentials (GITEA_TOKEN env, a bare [gitea] token config section) apply only to the startup host; a different host keeps only host-scoped credentials ([gitea \"<url>\"] token, GITEA_REPO_URL, git credential helpers).",
    ),
  owner: z
    .string()
    .optional()
    .describe("Default repository owner for tool calls that omit the owner argument."),
  repo: z
    .string()
    .optional()
    .describe("Default repository name for tool calls that omit the repo argument."),
  username: z
    .string()
    .optional()
    .describe(
      "Selects which identity git's credential machinery should use for the host. The lookup is narrowed to this username — no fallback to other identities. Providing username triggers credential re-discovery.",
    ),
});

export const GitlabStatusSchema = z.object({});

export const ConfigureGitlabSchema = z.object({
  base_url: z
    .string()
    .url()
    .optional()
    .describe(
      "GitLab instance base URL (e.g. https://gitlab.example.com). Providing base_url — even unchanged — triggers credential re-discovery for that host. Use this as the 'I just added a git credential, refresh now' idiom. Host-agnostic credentials (GITLAB_TOKEN env, a bare [gitlab] token config section) apply only to the startup host; a different host keeps only host-scoped credentials ([gitlab \"<url>\"] token, GITLAB_REPO_URL, git credential helpers).",
    ),
  owner: z
    .string()
    .optional()
    .describe("Default repository owner for tool calls that omit the owner argument."),
  repo: z
    .string()
    .optional()
    .describe("Default repository name for tool calls that omit the repo argument."),
  username: z
    .string()
    .optional()
    .describe(
      "Selects which identity git's credential machinery should use for the host. The lookup is narrowed to this username — no fallback to other identities. Providing username triggers credential re-discovery.",
    ),
});

// ── Pull Requests ──

export const ListPullRequestsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  state: z.enum(["open", "closed", "all"]).optional().default("open").describe("Pull request state filter — ALWAYS sent explicitly (defaults to 'open') so the result set is identical on every Gitea version (29.0 changed the server-side default from all to open; pass 'all' for closed and merged PRs)"),
  labels: z.string().optional().describe("Comma-separated label names"),
  sort: z
    .enum(["oldest", "recentupdate", "leastupdate", "mostcomment", "leastcomment", "priority"])
    .optional()
    .describe("Sort order for the pull request list"),
  milestone: z.number().int().min(1).optional().describe("Milestone ID"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Pull requests per page"),
});

export const GetPullRequestSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
});

export const CreatePullRequestSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  title: z.string().describe("Pull request title"),
  body: z.string().optional().describe("Pull request body/description (supports Markdown)"),
  head: z.string().describe("Source branch name (the branch you want to merge FROM). For forks use 'owner:branch'"),
  base: z.string().describe("Target branch name (the branch you want to merge INTO)"),
  assignee: z.string().optional().describe("Assignee username"),
  assignees: z.array(z.string()).optional().describe("List of assignee usernames"),
  labels: z.array(z.number()).optional().describe("List of label IDs"),
  milestone: z.number().optional().describe("Milestone ID"),
});

export const UpdatePullRequestSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  title: z.string().optional().describe("New pull request title"),
  body: z.string().optional().describe("New pull request body/description"),
  base: z.string().optional().describe("New target branch name (retargeting a PR is rarely reversible)"),
  assignee: z.string().optional().describe("Assignee username"),
  assignees: z.array(z.string()).optional().describe("List of assignee usernames"),
  labels: z.array(z.number()).optional().describe("List of label IDs (REPLACES the entire set)"),
  milestone: z.number().optional().describe("Milestone ID"),
  state: z.enum(["open", "closed"]).optional().describe("Pull request state — 'closed' closes the PR without merging"),
  content_version: z
    .number()
    .int()
    .optional()
    .describe(
      "Optimistic-lock version for the body edit: pass the `content_version` value from the last get_pull_request response (a never-edited PR reports 0 — pass it back unchanged). The edit fails with HTTP 409 when the PR changed since that read. Requires Gitea 1.26+ — older servers ignore this field and the edit applies unconditionally",
    ),
});

export const MergePullRequestSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  Do: z
    .enum(["merge", "squash", "rebase", "rebase-merge"])
    .describe("Merge strategy: 'merge' (merge commit), 'squash' (single commit), 'rebase' (rebase then fast-forward), 'rebase-merge' (rebase then merge commit)"),
  merge_title: z.string().optional().describe("Title for the merge commit (preferred alias of MergeTitleField; if both are given merge_title wins)"),
  merge_message: z.string().optional().describe("Message body for the merge commit (preferred alias of MergeMessageField; if both are given merge_message wins). When omitted the server composes a default whose wording changed in Gitea 29.0 for squash merges — set it explicitly when the exact commit message matters"),
  MergeTitleField: z.string().optional().describe("Title for the merge commit (Gitea wire field; prefer merge_title)"),
  MergeMessageField: z.string().optional().describe("Message body for the merge commit (Gitea wire field; prefer merge_message)"),
  SHA: z.string().optional().describe("The expected HEAD SHA of the PR (fails if the branch moved since)"),
});

export const IsPullMergedSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
});

export const ListPullCommitsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Commits per page"),
});

export const ListPullFilesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Files per page"),
});

// ── Branches ──

export const ListBranchesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Branches per page"),
});

export const GetBranchSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  branch: z.string().min(1).describe("Branch name (may contain slashes, e.g. 'feature/login-flow')"),
});

export const CreateBranchSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  new_branch_name: z.string().min(1).describe("Name of the branch to create"),
  old_branch_name: z
    .string()
    .optional()
    .describe("Source branch to create the new branch from (must be an existing branch — tags and commit SHAs are rejected; defaults to the repository's default branch)"),
});

export const DeleteBranchSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  branch: z.string().min(1).describe("Branch name to delete (may contain slashes; the default branch cannot be deleted)"),
});

export const CompareCommitsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  base: z.string().describe("Base branch name or commit SHA (the 'from' side of the comparison)"),
  head: z.string().describe("Head branch name or commit SHA (the 'to' side of the comparison)"),
});

export const ListPullReviewsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Reviews per page"),
});

export const GetPullReviewSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  id: z.number().int().min(1).describe("Review ID (from list_pull_reviews)"),
});

export const CreatePullReviewSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  event: z
    .enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"])
    .describe(
      "Review verdict: 'APPROVE' (sent to Gitea as its wire value 'APPROVED', so returned reviews show state 'APPROVED'), 'REQUEST_CHANGES', or a plain 'COMMENT' review",
    ),
  body: z.string().optional().describe("Review summary text (Markdown) — the top-level verdict message"),
  commit_id: z.string().optional().describe("HEAD commit SHA the review targets (pins the review to that commit)"),
  comments: z
    .array(
      z.object({
        path: z
          .string()
          .describe("File path as listed by list_pull_files — the comment is pinned to this file's diff"),
        line: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Line number in the NEW file version the comment anchors to (use for added/context lines)"),
        side: z
          .enum(["new", "old"])
          .optional()
          .describe("'new' anchors `line` to the new file (sent as new_position); 'old' anchors it to the removed lines of the old file (sent as old_position). Default: new"),
        body: z.string().describe("Comment text (Markdown)"),
      }),
    )
    .optional()
    .describe(
      "Line comments pinned inside the diff. Each needs a `path` from list_pull_files and a line number that exists IN THE DIFF (a line the PR adds or removes) — anchoring to a line outside the diff fails on the server",
    ),
});

export const UpdatePullReviewSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  id: z.number().int().min(1).describe("Review ID (from list_pull_reviews)"),
  body: z.string().describe("New review summary text (Markdown) — replaces the review's existing summary"),
});

export const ResolveReviewCommentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z
    .number()
    .int()
    .min(1)
    .describe("Pull request number the comment belongs to (GitLab needs it to locate the thread)"),
  id: z.number().int().min(1).describe("Review comment ID (a review's line-comment id)"),
  resolved: z.boolean().describe("true resolves the comment thread, false un-resolves it"),
});

export const ReplyReviewCommentSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  id: z.number().int().min(1).describe("Review comment ID to reply to"),
  body: z.string().describe("Reply text (Markdown)"),
});

export const ListPullReviewCommentsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  index: z.number().int().min(1).describe("Pull request number"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Comments per page"),
});

// ── Releases ──

export const ListReleasesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  draft: z.boolean().optional().describe("Filter by draft status (true = drafts only, false = published only)"),
  prerelease: z
    .boolean()
    .optional()
    .describe("Filter by prerelease status (true = prereleases only, false = stable releases only)"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Releases per page"),
});

export const GetReleaseSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Release ID (the numeric id from list_releases, NOT the tag name)"),
});

export const GetReleaseByTagSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  tag: z.string().describe("Git tag name the release was published from (e.g. 'v1.2.0'). Lookup is CASE-SENSITIVE on Gitea 29.0+ (earlier versions matched case-insensitively) — use the tag's exact spelling"),
});

export const CreateReleaseSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  tag_name: z.string().describe("Git tag name to create the release from (e.g. 'v1.2.0')"),
  name: z.string().optional().describe("Release title (the human-readable name)"),
  body: z.string().optional().describe("Release notes / content (supports Markdown)"),
  target_commitish: z
    .string()
    .optional()
    .describe("Branch or commit SHA the tag is created from (defaults to the repo default branch)"),
  draft: z.boolean().optional().describe("Create as a draft (unpublished) release"),
  prerelease: z.boolean().optional().describe("Create as a prerelease"),
});

export const UpdateReleaseSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Release ID (the numeric id from list_releases, NOT the tag name)"),
  tag_name: z.string().optional().describe("New tag name (renames the tag; use with care)"),
  name: z.string().optional().describe("New release title"),
  body: z.string().optional().describe("New release notes / content (supports Markdown)"),
  target_commitish: z.string().optional().describe("New target branch or commit SHA"),
  draft: z.boolean().optional().describe("Draft status"),
  prerelease: z.boolean().optional().describe("Prerelease status"),
});

export const DeleteReleaseSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  id: z.number().int().min(1).describe("Release ID (the numeric id from list_releases, NOT the tag name)"),
});

// ── Repository ──

export const UpdateRepoSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  name: z
    .string()
    .optional()
    .describe("New repository name (RENAME). Renaming changes the repo URL; use with care."),
  description: z
    .string()
    .optional()
    .describe("New repository description. Pass an empty string to clear the description."),
  website: z
    .string()
    .optional()
    .describe("New repository homepage/website URL. Pass an empty string to clear."),
  private: z.boolean().optional().describe("New visibility: true = private, false = public"),
  default_branch: z
    .string()
    .optional()
    .describe("New default branch name (the branch must already exist in the repo)"),
});

export const ForkRepositorySchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  name: z.string().optional().describe("Name for the forked repository (defaults to the source repo name)"),
  organization: z.string().optional().describe("Organization to fork into (defaults to the authenticated user's namespace)"),
});

// ── Actions ──

export const ListActionRunsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  branch: z.string().optional().describe("Filter by head branch name"),
  event: z
    .string()
    .optional()
    .describe("Filter by trigger event (e.g. push, pull_request, schedule)"),
  status: z
    .string()
    .optional()
    .describe(
      "Filter by run status: pending, queued, waiting, in_progress, running, success, failure, skipped, cancelled",
    ),
  actor: z.string().optional().describe("Filter by the user who triggered the run (username)"),
  head_sha: z.string().optional().describe("Filter by the head commit SHA"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Runs per page"),
});

export const GetActionRunSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  runId: z.number().int().min(1).describe("Action workflow run ID"),
});

export const CancelActionRunSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  runId: z.number().int().min(1).describe("Action workflow run ID"),
});

export const RerunActionRunSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  runId: z.number().int().min(1).describe("Action workflow run ID"),
});

export const RerunActionRunFailedJobsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  runId: z.number().int().min(1).describe("Action workflow run ID"),
});

export const ListWorkflowJobsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  runId: z.number().int().min(1).describe("Action workflow run ID (from list_action_runs)"),
  status: z
    .string()
    .optional()
    .describe("Filter by job status (e.g. queued, pending, in_progress, success, failure, skipped, cancelled)"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Jobs per page"),
});

export const GetWorkflowJobLogsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  jobId: z.number().int().min(1).describe("Action workflow job ID (from list_workflow_jobs)"),
});

export const DeleteWorkflowRunSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  runId: z.number().int().min(1).describe("Action workflow run ID"),
});

// ── Wiki ──

export const ListWikiPagesSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  page: z.number().int().min(1).optional().describe("Page number"),
  limit: z.number().int().min(1).max(100).optional().describe("Wiki pages per page"),
});

export const GetWikiPageSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  pageName: z.string().min(1).describe("Wiki page name/title as it appears in the wiki URL (e.g. 'Home', 'Getting-Started')"),
});

export const CreateWikiPageSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  title: z.string().min(1).describe("Wiki page title (e.g. 'Getting-Started'; use 'Home' for the landing page, '_Sidebar' / '_Footer' for layout pages)"),
  content: z.string().describe("Page content in Markdown (plain text — base64 encoding is handled for you)"),
  message: z.string().optional().describe("Optional commit message summarizing the change"),
});

export const UpdateWikiPageSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  pageName: z.string().min(1).describe("Wiki page name/title as it appears in the wiki URL (e.g. 'Home', 'Getting-Started')"),
  title: z.string().min(1).optional().describe("New page title — RENAMES the page (omit to keep the current title)"),
  content: z.string().optional().describe("New page content in Markdown (plain text — base64 encoding is handled for you)"),
  message: z.string().optional().describe("Optional commit message summarizing the change"),
});

export const DeleteWikiPageSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  pageName: z.string().min(1).describe("Wiki page name/title as it appears in the wiki URL (e.g. 'Home', 'Getting-Started')"),
});

export const ListWikiRevisionsSchema = z.object({
  owner: z.string().optional().describe("Repository owner (defaults to GITEA_DEFAULT_OWNER)"),
  repo: z.string().optional().describe("Repository name (defaults to GITEA_DEFAULT_REPO)"),
  pageName: z.string().min(1).describe("Wiki page name/title as it appears in the wiki URL (e.g. 'Home', 'Getting-Started')"),
  page: z.number().int().min(1).optional().describe("Page number"),
});
