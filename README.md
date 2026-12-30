<p align="center">
  <img alt="gitea-mcp" src="https://raw.githubusercontent.com/amonstack/gitea_mcp/master/docs/assets/gitea-mcp-banner.png" />
  <h3 align="center">gitea-mcp</h3>
  <p align="center">MCP server that exposes Gitea and GitLab repository operations — issues, labels, milestones, comments, pull requests, releases, Actions, and wiki — as tools for AI assistants</p>
</p>

---

[![npm version](https://img.shields.io/npm/v/@amonstack/gitea-mcp?logo=npm)](https://www.npmjs.com/package/@amonstack/gitea-mcp)
[![codecov](https://codecov.io/gh/amonstack/gitea_mcp/branch/master/graph/badge.svg)](https://codecov.io/gh/amonstack/gitea_mcp)
[![license](https://img.shields.io/npm/l/@amonstack/gitea-mcp)](https://github.com/amonstack/gitea_mcp/blob/master/LICENSE)
[![Node](https://img.shields.io/node/v/@amonstack/gitea-mcp?logo=node.js)](https://www.npmjs.com/package/@amonstack/gitea-mcp)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![MCP](https://img.shields.io/badge/MCP-server-6f42c1?logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io)

**English** | [中文文档](https://github.com/amonstack/gitea_mcp/blob/master/README.zh-CN.md)

`gitea-mcp` is a [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that exposes Gitea repository operations as tools. Once connected to an MCP client (Claude Desktop, opencode, Cursor, etc.), an AI assistant can list, create, update, and delete issues, labels, milestones, comments, pull requests, releases, Actions runs, and wiki pages on your Gitea instance — all through natural language.

The server communicates over stdio and wraps the [Gitea REST API (`/api/v1`)](https://docs.gitea.com/api/). **GitLab** (gitlab.com and self-managed) is supported as a second platform — see [GitLab support](#gitlab-support).

## Features

- **GitLab support** — the same tool set against gitlab.com and self-managed GitLab instances (`MCP_PLATFORM=gitlab` or the `GITLAB_*` env contract)
- **Full Gitea project management** — issues, labels, milestones, comments, and topics via natural language
- **Zero-config auto-discovery** — reads `baseUrl`, `owner`, `repo`, and token from the project's git config; one global install serves many repos
- **Multi-source auth with failover** — tries the `GITEA_REPO_URL` userinfo, `[gitea]` config tokens, `GITEA_TOKEN`, then git's own credential machinery (`git credential fill` — store file or OS keychain), advancing automatically on `401`/`403`
- **Action-scoped skills** — ships one skill per workflow (find, create, label, comment, plan milestones, …) for opencode, Claude Code, Cursor, and more
- **Client-agnostic** — works with any stdio-based MCP client; ships guidance prompts and on-demand reference resources too

## Table of Contents

- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
- [MCP Client Setup](#mcp-client-setup)
- [Available Tools](#available-tools)
- [AI Guidance & Skills](#ai-guidance--skills)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Requirements

- **Node.js ≥ 24** — uses the global `fetch`
- **git ≥ 2.46** on `PATH` — used for credential discovery (`git config get` / `git credential fill`; `git credential fill` also honors every configured credential helper, including OS keychains). When git cannot be used at all, discovery falls back to the env-only sources (`GITEA_REPO_URL` / `GITEA_TOKEN`) / anonymous mode — `gitea_status` reports `gitAvailable: false`. On git < 2.46, the `.git/config [gitea]` token source silently fails (exit codes are indistinguishable); credential helpers and the env sources still work.
- A **Gitea instance** (self-hosted or Gitea Cloud) — or a **GitLab instance** (gitlab.com or self-managed) — reachable over HTTP
- A **Gitea API token** (or a git credential) for anything beyond reading public repositories

## Installation

### From npm (npmjs.com)

```bash
npm install -g @amonstack/gitea-mcp
```

Or run directly without global install:

```bash
npx @amonstack/gitea-mcp
```

### From GitHub Packages

Each release is also published to GitHub Packages. Route the `@amonstack` scope there
once, then install:

```bash
echo "@amonstack:registry=https://npm.pkg.github.com" >> ~/.npmrc
npm install -g @amonstack/gitea-mcp
```

### Build from source

```bash
git clone https://github.com/amonstack/gitea_mcp.git
cd gitea_mcp
npm ci
npm run build
node dist/cli.js
```

## Configuration

All variables are optional — `gitea-mcp` auto-discovers the Gitea instance, repository,
and token from the project's local git config so a single global install can serve many
projects. Set them only to override the discovery or to restrict the tool surface.

| Variable | Required | Description |
|----------|:--------:|-------------|
| `GITEA_BASE_URL` | No | Gitea instance URL (e.g. `https://gitea.example.com`). Auto-detected from the project's git remote when omitted. |
| `GITEA_TOKEN` | No | Gitea API access token. One of several auth candidates; tried after the `GITEA_REPO_URL` userinfo and a `.git/config [gitea]` token, and before git's credential machinery (see [Token discovery](#token-discovery)). Host-bound: applies only to the instance host resolved at startup — a runtime `configure_gitea` switch to a different host drops it until you switch back. |
| `GITEA_REPO_URL` | No | One self-contained credentialed clone URL — `https://<user>:<token>@<host>[:<port>]/<owner>/<repo>.git` — carrying the instance URL, default owner/repo, and an auth candidate in a single variable. Each part sits below its explicit override (`GITEA_BASE_URL`, `GITEA_DEFAULT_OWNER`, `GITEA_DEFAULT_REPO`) and above the git remote; parsed in-memory, works without git, and the embedded secret never appears in any output. |
| `GITEA_DEFAULT_OWNER` | No | Default repository owner — skip passing `owner` on every call |
| `GITEA_DEFAULT_REPO` | No | Default repository name — skip passing `repo` on every call |
| `GITEA_UPLOAD_ROOT` | No | Root directory that attachment uploads (`create_issue_attachment` / `create_issue_comment_attachment`) may read from. Defaults to the server's working directory; the resolved path must stay inside this root. |
| `MCP_PLATFORM` | No | Which platform this server process serves: `gitea` (default) or `gitlab`. Overrides the auto-detection described in [GitLab support](#gitlab-support). |
| `MCP_TOOL_ALLOWLIST` | No | Comma-separated `snake_case` tool names the server may expose (entries are trimmed and matched exactly). Unset or empty keeps every tool available; an entry naming no tool on the active platform aborts startup with a `Fatal error`. |
| `GITLAB_BASE_URL` | No | GitLab instance URL (e.g. `https://gitlab.example.com`). Auto-detected from the project's git remote when omitted; its presence (without a `GITEA_*` connection variable) selects GitLab mode. Embedded `user:token@` userinfo is stripped on load — tokens belong in `GITLAB_REPO_URL` or the credential chain, never in the base URL. |
| `GITLAB_TOKEN` | No | GitLab API access token. One of several auth candidates; tried after the `GITLAB_REPO_URL` userinfo and a `.git/config [gitlab]` token, and before git's credential machinery. Always sent as `Authorization: Bearer <token>`. Host-bound: applies only to the instance host resolved at startup — a runtime `configure_gitlab` switch to a different host drops it until you switch back. |
| `GITLAB_REPO_URL` | No | GitLab counterpart of `GITEA_REPO_URL` — one credentialed clone URL supplying the instance URL, default owner/project, and a `Bearer` auth candidate. Its presence (without a `GITEA_*` connection variable) selects GitLab mode. |
| `GITLAB_DEFAULT_OWNER` | No | Default project owner (GitLab mode) — skip passing `owner` on every call |
| `GITLAB_DEFAULT_REPO` | No | Default project name (GitLab mode) — skip passing `repo` on every call |

### GitLab support

`gitea-mcp` also runs against **GitLab** (gitlab.com and self-managed). One server
process serves one platform — to use both, register two MCP client entries. The
platform is selected at startup:

1. `MCP_PLATFORM=gitlab` (or `gitea`) wins when set;
2. otherwise GitLab is auto-selected when any of `GITLAB_BASE_URL`, `GITLAB_TOKEN`,
   or `GITLAB_REPO_URL` is set and no `GITEA_*` connection variable is;
3. the default remains `gitea` (existing configurations behave unchanged).

In GitLab mode the same 95 tools are registered (91 business tools, `resolve_repo`,
`list_my_repos`, plus `configure_gitlab` / `gitlab_status` instead of
`configure_gitea` / `gitea_status`) and run against the GitLab REST API v4
(`/api/v4`). Discovery mirrors the Gitea contract: a `GITLAB_REPO_URL` repo URL,
a `[gitlab "<baseUrl>"] token` git-config entry, `GITLAB_TOKEN`, and
`git credential fill` — every credential is
sent only as `Authorization: Bearer <token>` (never as a URL query parameter).
The same host binding applies: `GITLAB_TOKEN` and a bare `[gitlab] token`
section apply only to the host resolved at startup, and a runtime
`configure_gitlab` switch to a different host keeps only host-scoped
credentials.

Coverage notes — operations without a GitLab counterpart fail with a typed
`GitLabUnsupportedError`, and Premium/Ultimate-gated operations fail with
`GitLabTierError` (never a raw API error):

- **Fully supported**: issues, comments (list/create), labels, milestones, topics,
  merge requests, repository forks, releases (list/create/by-tag), wiki pages,
  branches (list/get/create/delete/compare), pipelines (the Actions group:
  list/get/cancel/rerun, per-job `list_workflow_jobs` (pipeline jobs) /
  `get_workflow_job_logs` (the job trace, plain text) / `delete_workflow_run`
  (deletes the pipeline) — `list_workflow_jobs` passes `status` through as
  GitLab's `scope[]` filter, whose job vocabulary differs (Gitea
  `in_progress` / `cancelled` correspond to GitLab `running` / `canceled`)),
  `get_file_contents` (the repository files API —
  `ref` defaults to the project's default branch, which Gitea's API infers on
  its own), and issue assignees (`add_issue_assignees` /
  `remove_issue_assignees` resolve usernames through the project members API and
  edit the issue with `add_assignee_ids` / `remove_assignee_ids`).
- **Approximated**: the pull-request review tools have no native GitLab review
  object — `list_pull_reviews` combines the approvals API with the merge
  request's notes, `get_pull_review` addresses a note by its id, and
  `create_pull_review` maps `APPROVE` to the approve API, `REQUEST_CHANGES` to
  a note plus unapprove, `COMMENT` to a plain note, and line comments to
  discussions pinned via the merge request's diff refs. `update_pull_review`
  edits the merge-request note's body, `list_pull_review_comments` flattens the
  merge request's discussions into their notes (system notes excluded; the
  resolution state is not part of the payload; its `page` acts as the start
  page — everything from there through the first short page is returned,
  unlike Gitea's exact pages), and `resolve_review_comment` /
  `reply_review_comment` resolve or reply into the discussion that wraps the
  addressed note (GitLab has no per-note resolve/reply). `search_code` maps to
  the project search API with `scope=blobs` (an explicit `ref` is honored and
  defaults to the default branch; instances without Advanced Search reject the
  `blobs` scope with the API's own error). `cherry_pick_commit` /
  `revert_commit` map to the repository commits API: cherry-pick passes
  `dry_run` and `message` through and revert passes `dry_run`; options without
  a GitLab counterpart — `new_branch`, `force_push`, `signoff`, the
  author/committer identities and dates, and `message` on revert — fail with a
  typed error.
- **Tier-gated (GitLab Premium/Ultimate)**: the issue dependency/block tools
  (`list_issue_dependencies`, `add/remove_issue_dependency`, `list_issue_blocks`,
  `add/remove_issue_block`, `check_issue_blocked`) — GitLab Free rejects the
  blocking link types.
- **Not available on GitLab**: the issue attachment tools; `update_comment` /
  `delete_comment` (GitLab notes are addressed per-issue); `get_release`,
  `update_release`, `delete_release` (GitLab releases are addressed by
  `tag_name` — use `get_release_by_tag`); `rerun_action_run_failed_jobs`;
  `list_wiki_revisions`; `merge_pull_request` with `rebase` / `rebase-merge`;
  `list_projects` / `get_project` (GitLab has no project-board REST API — its
  Premium issue boards are a different object); `list_merge_queue` (merge
  trains are Premium-only and expose no read endpoint); and the
  `draft`/`prerelease` release flags, `update_repo`'s `website`/`private`,
  wiki `message`, `update_issue`'s and `update_pull_request`'s
  `content_version` (GitLab has no optimistic-lock version — the field is
  silently ignored and the edit applies unconditionally), and `search_issues`
  `labels` parameters.
- **Addressing** follows GitLab conventions: issues and merge requests by
  project-scoped `iid`, milestones and pipelines by numeric ID, releases by
  `tag_name`, wiki pages by slug; responses return GitLab's native JSON
  (`iid`, `web_url`, `references`, …).
- The bundled action skills and the three guide resources teach Gitea specifics
  and are served on the Gitea platform only; GitLab guidance ships via the
  server instructions instead.

### How auto-discovery works

On start, `gitea-mcp` reads `<cwd>/.git/config` and derives:

- **Instance URL** — from the selected remote's host. SSH remotes (`git@host:owner/repo`)
  resolve to `https://host`. Override with `GITEA_BASE_URL`.
- **owner / repo** — from the selected remote's URL. Override with `GITEA_DEFAULT_OWNER` /
  `GITEA_DEFAULT_REPO`, or detect ad hoc with the `resolve_repo` tool.
- **Remote selection** — the `upstream` remote is preferred, falling back to `origin`, then
  any other remote. Both are reported by `resolve_repo` when they differ.

A `GITEA_REPO_URL` value — one credentialed clone URL of the form
`https://<user>:<token>@<host>[:<port>]/<owner>/<repo>.git` — is a self-contained
alternative to the whole chain above: it supplies the instance URL, the default
owner/repo, and an auth candidate at once (parsed in-memory, so it works even when
git is unavailable). Its parts sit below the explicit `GITEA_BASE_URL` /
`GITEA_DEFAULT_OWNER` / `GITEA_DEFAULT_REPO` overrides and above the git remote,
and the raw URL is never echoed: `resolve_repo` strips embedded userinfo from the
remote URLs it reports.

If the current directory has no git remote and neither `GITEA_BASE_URL` nor
`GITEA_REPO_URL` is set, the server
starts in an **unconfigured** state — `tools/list` is fully available, but business tools
return a `NotConfiguredError` on invocation. Use the `configure_gitea` tool to set the
connection at runtime (session-scoped, never persisted), or run from inside a cloned
Gitea repository, or set `GITEA_BASE_URL` / `GITEA_TOKEN` explicitly.

### Token discovery

`gitea-mcp` collects authentication **candidates** from four sources, in this
priority order — and asks git itself for the stored ones, so every credential
helper you have configured works (including OS keychains: `wincred`,
`osxkeychain`, `libsecret`):

1. The `GITEA_REPO_URL` repo URL, when it points at the instance host — its
   embedded `user:secret` userinfo becomes the top-priority candidate, tried
   with the same username heuristic as a git credential (`basic` first for a
   real-looking username, `token` first for `oauth2` / `x-oauth-basic` / a
   token stored in the username position).
2. A `[gitea "<baseUrl>"]` section in `.git/config`, read via
   `git config get --url=<baseUrl> gitea.token`:
   ```ini
   [gitea "https://gitea.example.com"]
       token = <your-token>
   ```
   Always sent as `Authorization: token <token>`. A value from a URL-scoped
   section applies wherever its URL matches. When the matched value comes
   from a bare `[gitea]` section (git's host-wide fallback), it follows the
   same host binding as `GITEA_TOKEN` below.
3. The `GITEA_TOKEN` environment variable — also sent as `Authorization: token`.
   Host-bound: collected only when the instance host is the one resolved at
   startup. When the `git` binary is not usable at runtime, the env sources
   above are the only remaining candidates.
4. The credential git itself would use for the instance host, retrieved via
   `git credential fill` (config chain + credential helpers — the store file,
   OS keychains, or any helper you configured). With several identities stored
   for the host, git picks the one it would use; `configure_gitea`'s `username`
   narrows the lookup to that identity.

**Host binding.** A credential that carries no host of its own — `GITEA_TOKEN`
and the bare `[gitea] token` config fallback — is bound to the instance host
resolved at startup (`GITEA_BASE_URL`, else `GITEA_REPO_URL`'s host, else the
first git remote's host). A runtime `configure_gitea` switch to a different
host re-discovers credentials WITHOUT them: only host-scoped sources apply on
the new host (a URL-scoped `[gitea "<url>"] token`, the `GITEA_REPO_URL`
userinfo, and `git credential fill` — each is keyed to its own host), and
switching back to the startup host restores them. A server that started
unconfigured has no bound host, so the host-agnostic sources never apply to a
runtime-set `base_url` — put the token for a second instance in a URL-scoped
config section or git's credential store instead. This keeps a tool-supplied
`base_url` from sending your startup token to a different server.

A git credential's `password` field may hold a real PAT, an account password,
or an OAuth token — git stores whatever was typed at the prompt, and the server
cannot tell them apart statically. So the credential is tried under **two
authentication schemes**:

- `Authorization: Basic <base64(user:pass)>` — works for account passwords and
  PATs alike (Gitea checks that the username matches the secret's owner).
- `Authorization: token <secret>` — works only for real PATs.

The order is chosen by a username heuristic: a convention username
(`oauth2`, `x-oauth-basic`, or empty) tries `token` first; a real-looking
username (e.g. `alice`) tries `basic` first.

**Fault tolerance.** On `401`/`403` the server advances to the next
scheme/candidate and retries the same request; once a combination succeeds it is
locked for the rest of the session (no re-probing). Non-auth errors (`404`,
`500`, network) propagate immediately and do **not** trigger a retry.

**Diagnostics.** The `gitea_status` tool (see [Repository Helpers](#repository-helpers))
returns a redacted view of the current state — which candidate is active, which
are exhausted, the last status seen — without ever exposing the secret. Use it
to troubleshoot a `401` instead of guessing.

**Version gates.** Tools that rely on an endpoint introduced in a newer Gitea
release (rows marked "requires Gitea x.y.z+") check the detected server version
(`gitea_status` → `serverVersion`) before calling the API. On an older server
they answer with a friendly, actionable error naming the required minimum and a
concrete alternative, instead of an opaque 404; when the version cannot be
detected, the call passes through and the server's real response stays
authoritative. On GitLab no version gate applies.

If no source resolves a credential, the server still starts anonymously. Public
repositories may be read; private repos and write operations return `401` — use
the `gitea-configure` skill to guide setup, or set `GITEA_TOKEN`.

When `GITEA_DEFAULT_OWNER` and `GITEA_DEFAULT_REPO` are set, you can omit the
`owner` and `repo` parameters in tool calls. The `resolve_repo` tool can also
auto-detect them from a local git repository.

## MCP Client Setup

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "gitea-mcp": {
      "command": "gitea-mcp",
      "env": {
        "GITEA_BASE_URL": "https://gitea.example.com",
        "GITEA_TOKEN": "your-token-here",
        "GITEA_DEFAULT_OWNER": "my-org",
        "GITEA_DEFAULT_REPO": "my-repo"
      }
    }
  }
}
```

If you built from source, use `node /path/to/gitea-mcp/dist/cli.js` instead.

### opencode

Add to your opencode MCP configuration:

```json
{
  "mcpServers": {
    "gitea-mcp": {
      "command": "gitea-mcp",
      "env": {
        "GITEA_BASE_URL": "https://gitea.example.com",
        "GITEA_TOKEN": "your-token-here"
      }
    }
  }
}
```

If you built from source, use `node /path/to/gitea-mcp/dist/cli.js` instead.

opencode and other AI tools can load native **skills** — one per action (find,
create, update, label, comment, summarize, plan milestones, resolve repo) — that
teach the assistant the safest workflow for that action, including pre-use checks
and pitfalls. Install them once with the `init` command, targeting your tool
(`--tool`, default `opencode`):

```bash
gitea-mcp init                      # opencode (global ~/.config/opencode/skills/)
gitea-mcp init --tool claude        # Claude Code (~/.claude/skills/)
gitea-mcp init --tool cursor        # Cursor (~/.cursor/skills/)
gitea-mcp init --project            # this project (./.<tool>/skills/)
gitea-mcp init --dir /exact/path    # custom location
```

Supported `--tool` values: `amazon-q`, `antigravity`, `auggie`, `claude`,
`cline`, `codex`, `codebuddy`, `continue`, `costrict`, `crush`, `cursor`,
`factory`, `gemini`, `github-copilot`, `iflow`, `kimi`, `kilocode`, `opencode`,
`qoder`, `qwen`, `roocode`, `windsurf`. Paths follow each tool's conventional
skills directory; use `--dir` for an exact location. Then restart your tool. See
[AI Guidance & Skills](#ai-guidance--skills) below.

### Other MCP Clients

Any client that supports stdio-based MCP servers can use `gitea-mcp`. After
installation, run it from inside a cloned Gitea repository (config is auto-discovered):

```bash
cd /path/to/your/gitea-repo
gitea-mcp
```

Or set the variables explicitly if you prefer:

```bash
export GITEA_BASE_URL="https://gitea.example.com"
export GITEA_TOKEN="your-access-token"
gitea-mcp
```

## Available Tools

> The tables below describe the tool contract — 95 tools per platform (91 shared
> business tools, `resolve_repo`, `list_my_repos`, plus that platform's
> configure/status diagnostic pair). On the GitLab platform the same 95 tools run
> against the GitLab REST API v4 (with `configure_gitlab` / `gitlab_status`
> instead of `configure_gitea` / `gitea_status`) — per-tool coverage differences
> are documented in [GitLab support](#gitlab-support).

### Issues

| Tool | Description |
|------|-------------|
| `list_issues` | List issues (filter by `state`, `labels`, page/limit) |
| `get_issue` | Get a single issue by `index` (issue number) |
| `create_issue` | Create an issue with `title`, `body`, `assignee`, `labels`, `milestone` |
| `update_issue` | Update issue fields or `state` — optional `content_version` (from `get_issue`) enables optimistic locking on the body edit (409 on conflict; requires Gitea 1.26+, older servers ignore it) |
| `delete_issue` | Delete an issue by `index` |
| `search_issues` | Search across repositories by `query`, `type`, `state`, `labels` |
| `add_issue_assignees` | Assign users IN ADDITION to the current assignees (requires Gitea 1.27.0+; older servers get a gate message) |
| `remove_issue_assignees` | Unassign users by name (requires Gitea 1.27.0+; older servers get a gate message) |

> **Note:** `update_issue`'s `assignees` field REPLACES the entire assignee set;
> use `add_issue_assignees` / `remove_issue_assignees` to change assignees
> without dropping the others. Both endpoints are shared with pull requests
> (pass the PR number as `index` — PR #N == Issue #N) and require Gitea 1.27.0+;
> on older servers the tools return a version-gate message suggesting the
> `update_issue` fallback.

### Issue Dependencies

| Tool | Description |
|------|-------------|
| `list_issue_dependencies` | List the issues that BLOCK an issue (`blocked by`), with page/limit |
| `add_issue_dependency` | Make an issue depend on (be blocked by) another issue — `dep_index` is the blocker |
| `remove_issue_dependency` | Remove a dependency so an issue is no longer blocked by `dep_index` |
| `list_issue_blocks` | List the issues that are BLOCKED BY an issue (`blocking`), with page/limit |
| `add_issue_block` | Make an issue block another issue — `index` is the blocker, `dep_index` is blocked |
| `remove_issue_block` | Remove a block so `dep_index` is no longer blocked by `index` |
| `check_issue_blocked` | Check whether an issue is blocked by open dependencies — returns `blocked`, `blockers`, `total_dependencies`, `open_blockers` in one call (aggregates `list_issue_dependencies` internally) |

> **Note:** dependency tools require the repo to enable `enable_issue_dependencies`
> (a 404 means it is off). `dep_owner` / `dep_repo` default to the same repo as the
> issue but may point at another repo (the instance must enable
> `AllowCrossRepositoryDependencies`, and on recent Gitea versions cross-repo
> dependencies are additionally restricted to the same owner by default). Mutations
> return the path issue as JSON.

### Comments

| Tool | Description |
|------|-------------|
| `list_comments` | List comments on an issue |
| `create_comment` | Add a comment to an issue |
| `update_comment` | Update a comment by `id` — no optimistic locking (comment edits accept no `content_version` on any Gitea version; re-read before editing) |
| `delete_comment` | Delete a comment by `id` |

### Issue Attachments

| Tool | Description |
|------|-------------|
| `create_issue_attachment` | Upload a local file (`file_path`) as an attachment on an issue (`index`), optional `name`. The path is confined to the upload root (cwd or `GITEA_UPLOAD_ROOT`), extension-allow-listed (plain text, documents, images, archives, patches — structured configs and credential-named files are rejected), and size-capped |
| `list_issue_attachments` | List the attachments on an issue |
| `get_issue_attachment` | Get one attachment's metadata by `attachment_id` |
| `edit_issue_attachment` | Rename an attachment by `attachment_id` |
| `delete_issue_attachment` | Delete an attachment by `attachment_id` |
| `create_issue_comment_attachment` | Upload a local file as an attachment on a comment (`comment_id`), optional `name`; same path confinement as `create_issue_attachment` |

> **Note:** attachment tools read `file_path` from the machine running
> `gitea-mcp`. The extension allow-list admits plain text, documents, images,
> archives, and patches — structured config formats (`.json`, `.yml`, `.yaml`,
> `.xml`) and credential-named files (`*credential*`, `*service-account*`,
> `*secret*`, `*token*`, `hosts.yml`, `settings.xml`, `auth.json`) are
> rejected. Instances can disable attachments (a 404 means the feature is
> off) and cap the upload size (oversize fails 413/422).

### Labels

| Tool | Description |
|------|-------------|
| `list_labels` | List repository labels |
| `create_label` | Create a label (`name`, `color`, `description`) |
| `update_label` | Update a label by `id` |
| `delete_label` | Delete a label by `id` |
| `add_issue_labels` | Add labels to an issue by name |
| `remove_issue_label` | Remove a label from an issue by label `id` |
| `replace_issue_labels` | Replace all labels on an issue |
| `clear_issue_labels` | Remove all labels from an issue |

### Milestones

| Tool | Description |
|------|-------------|
| `list_milestones` | List milestones (filter by `state`) |
| `get_milestone` | Get a milestone by `id` |
| `create_milestone` | Create a milestone with `title`, `description`, `due_on` |
| `update_milestone` | Update milestone fields or `state` |
| `delete_milestone` | Delete a milestone by `id` |

### Topics

| Tool | Description |
|------|-------------|
| `list_topics` | List a repository's topics (tags) |
| `replace_topics` | Replace ALL topics with the given list (pass `[]` to clear) |
| `add_topic` | Add a single topic by name |
| `remove_topic` | Remove a single topic by name |

### Pull Requests

| Tool | Description |
|------|-------------|
| `list_pull_requests` | List pull requests in a repo (filter by state, labels, sort, milestone) — `state` is always sent explicitly and defaults to `open` (Gitea 29.0 changed the server-side default from all to open) |
| `get_pull_request` | Fetch one pull request by its number |
| `create_pull_request` | Create a pull request (title, head, base, body) |
| `update_pull_request` | Edit a pull request or close/reopen it (state: open \| closed) — optional `content_version` (from `get_pull_request`) enables optimistic locking on the body edit (409 on conflict; requires Gitea 1.26+, older servers ignore it) |
| `merge_pull_request` | Merge a pull request (strategy: merge \| squash \| rebase \| rebase-merge), optional `merge_title` / `merge_message` for the commit title/body — **irreversible**; when omitted the server composes a default that changed in Gitea 29.0 |
| `is_pull_merged` | Check whether a pull request has been merged |
| `list_pull_commits` | List the commits in a pull request |
| `list_pull_files` | List the files changed in a pull request |
| `list_pull_reviews` | List the reviews on a pull request (approve / request changes / comment) |
| `get_pull_review` | Fetch one review by its review `id` |
| `create_pull_review` | Submit a review: event `APPROVE` \| `REQUEST_CHANGES` \| `COMMENT`, with optional summary body and line comments pinned inside the diff (sent to Gitea as `APPROVED`) |
| `update_pull_review` | Update the summary body of a submitted review by review `id` — requires Gitea 29.0.0+ |
| `resolve_review_comment` | Resolve or un-resolve a review comment thread (`resolved: true` \| `false`) — requires Gitea 1.26.0+ |
| `reply_review_comment` | Reply inside a review comment thread by comment `id` — requires Gitea 1.27.0+ |
| `list_pull_review_comments` | List all review comments of a PR with their comment `id`s — the id source for `resolve_review_comment` / `reply_review_comment` (requires Gitea 29.0.0+; older servers get a gate message) |

> **Note:** a pull request shares its number space with issues (PR #N == Issue #N).
> Comments, labels, and milestones on a PR reuse the **issue** tools — pass the PR
> number as the `index`. Only PR-specific operations use the tools above.

### Branches

| Tool | Description |
|------|-------------|
| `list_branches` | List branches in a repo (page/limit) |
| `get_branch` | Get one branch by name — slash-containing names like `feature/login-flow` are URL-encoded automatically |
| `create_branch` | Create a branch from an existing branch (`old_branch_name` defaults to the repo default branch; tags/SHAs are rejected) |
| `delete_branch` | Delete a branch — **irreversible**; the default branch and protected branches are rejected by the server |
| `compare_commits` | Compare two branches or commits (`base`...`head`) — returns `total_commits` and the commits `head` is ahead of `base` |

> **Note:** `create_branch` fails with 409 when the branch already exists; check
> `list_branches` first. On GitLab, `compare_commits` maps to the `from`/`to`
> query parameters and the returned commits/diffs keep GitLab's native field
> names.

### Actions

| Tool | Description |
|------|-------------|
| `list_action_runs` | List Gitea Actions workflow runs (filter by `status`, `branch`, `event`, `actor`, `head_sha`) |
| `get_action_run` | Get a single workflow run by `runId` — check status before cancel/rerun |
| `cancel_action_run` | Cancel an **active** run (queued, in_progress, running) — partially destructive |
| `rerun_action_run` | Rerun an entire **completed** run — requires Gitea 1.26.0+ |
| `rerun_action_run_failed_jobs` | Rerun only the failed jobs of a completed run — requires Gitea 1.26.0+ |
| `list_workflow_jobs` | List the jobs of one run by `runId` — per-job status, conclusion, runner, and step states (requires Gitea 1.25.0+) |
| `get_workflow_job_logs` | Fetch one job's raw log **plain text** by `jobId` (requires Gitea 1.24.0+) |
| `delete_workflow_run` | Permanently delete a run, its jobs, and its logs by `runId` — **irreversible** (requires Gitea 1.25.0+) |

> **Note:** cancel only works on active runs; rerun only works on completed runs.
> Always call `get_action_run` first to verify the current status, and confirm the
> `runId` with the user before cancelling or rerunning. `list_workflow_jobs`,
> `get_workflow_job_logs`, and `delete_workflow_run` return a version-gate
> message on older Gitea servers (check `gitea_status`'s `serverVersion` first);
> `delete_workflow_run` cannot be undone — prefer `cancel_action_run` for an
> active run you merely want to stop.

### Releases

| Tool | Description |
|------|-------------|
| `list_releases` | List releases in a repo (filter by `draft`, `prerelease`, page/limit) |
| `get_release` | Get a single release by its numeric `id` |
| `get_release_by_tag` | Get a release by its `tag` name (e.g. `v1.2.0`) — tag lookup is case-sensitive on Gitea 29.0+ |
| `create_release` | Create a release with `tag_name`, `name` (title), `body` (notes), `target_commitish`, `draft`, `prerelease` |
| `update_release` | Update a release's title, notes, draft/prerelease flags, or rename the tag |
| `delete_release` | Delete a release by `id` — **irreversible** |

> **Note:** a release is identified by its numeric `id` (from `list_releases` or
> `get_release_by_tag`), NOT the tag name. `create_release` and `update_release`
> maintain the title (`name`) and release notes (`body`). Deleting a release may or
> may not delete the underlying Git tag depending on the Gitea configuration.

### Repository

| Tool | Description |
|------|-------------|
| `update_repo` | Edit a repository's metadata — `description`, `name` (rename), `website`, `private`, `default_branch` (only provided fields change) |
| `fork_repository` | Fork a repo into your namespace (or an `organization`), optionally renaming it with `name`; when the fork already exists the existing fork is returned (owner/name + clone URLs included) |

> **Note:** `name` renames the repository and changes its URL; confirm with the
> user before renaming. To change the repo description, pass only `description`
> (an empty string clears it). `fork_repository` is idempotent — Gitea rejects a
> duplicate fork with 409/422 and the tool answers with the existing fork
> instead; on GitLab the fork's clone URLs are `http_url_to_repo` /
> `ssh_url_to_repo` and `name` renames only the display name, not the URL path.

### Wiki

| Tool | Description |
|------|-------------|
| `list_wiki_pages` | List all wiki pages in a repo (metadata only, page/limit) |
| `get_wiki_page` | Get one wiki page by `pageName` — `content` returned as plain Markdown (base64 decoded) |
| `create_wiki_page` | Create a wiki page (`title`, plain-Markdown `content`, optional `message`) |
| `update_wiki_page` | Edit a wiki page by `pageName`; pass `title` to rename (only provided fields change) |
| `delete_wiki_page` | Delete a wiki page by `pageName` — recoverable only from the wiki git clone |
| `list_wiki_revisions` | List the revision history of one wiki page by `pageName` |

> **Note:** `pageName` is the page title as it appears in the wiki URL (e.g.
> `Home`, `Getting-Started`). `Home` is the landing page; `_Sidebar` and
> `_Footer` are the layout pages. Page content is always plain Markdown — the
> tools handle the API's base64 encoding for you. Requires the repo's wiki
> feature to be enabled (404 otherwise).

### Projects

| Tool | Description |
|------|-------------|
| `list_projects` | List a repo's project boards (kanban) — filter by `state`, paginated. **Requires Gitea 28.0.0+** |
| `get_project` | Get one project board by `id`, including issue counts and template type. **Requires Gitea 28.0.0+** |

> **Note:** the projects REST API first shipped in Gitea 28.0.0. On older
> instances both tools return a version-gate error naming the minimum — call
> `gitea_status` to check `serverVersion` first. Project columns and cards are
> not exposed yet; plan issues against the board's `id` via milestones/labels
> in the meantime.

### Repository Contents & Code Search

| Tool | Description |
|------|-------------|
| `get_file_contents` | Read a file, directory listing, symlink, or submodule entry at `ref` (defaults to the default branch) — file bodies come back as plain text (base64 decoded) |
| `search_code` | Search ONE repo's code — `q` supports `"exact phrases"`, `/regexp/`, `path:DIR`; optional `ref`. **Requires Gitea 29.0.0+** |

> **Note:** `get_file_contents` works on every supported Gitea version; pass a
> directory path (`src`) to list entries and a file path (`src/index.ts`) to
> read it. `search_code` binds Gitea 29.0's repo-scoped endpoint
> (`GET /repos/{owner}/{repo}/code/search` — 29.0 also ships a global
> `GET /search/code`, left unexposed since every tool here is repo-addressed).

### Commit Maintenance

| Tool | Description |
|------|-------------|
| `cherry_pick_commit` | Cherry-pick a commit by `sha` onto `branch` (server-side API — no local git); optional `new_branch`, `message`, `dry_run`, `force_push`, `signoff`. **Requires Gitea 29.0.0+** |
| `revert_commit` | Revert a commit by `sha` on `branch` (server-side API — no local git); same options as `cherry_pick_commit`. **Requires Gitea 29.0.0+** |
| `list_merge_queue` | Get a pull request's merge queue entry — `position`, `state` (queued / awaiting_checks / mergeable / unmergeable), `base_branch`. **Requires Gitea 29.0.0+** |

> **Note:** cherry-pick/revert write a new commit on the target branch — confirm
> with the user before touching shared branches, and prefer `dry_run: true`
> first (a passing dry run returns a confirmation; nothing is committed). A 404
> from `list_merge_queue` means the PR currently has NO queue entry — not
> enqueued, merge queues disabled on the repo, or the PR does not exist; the
> API does not distinguish the three.

### Repository Helpers

| Tool | Description |
|------|-------------|
| `list_my_repos` | List repositories accessible to the authenticated user |
| `resolve_repo` | Detect `baseUrl`, `owner`, and `repo` from the project's git remotes (`upstream` preferred, then `origin`); echoed remote URLs are stripped of any embedded userinfo |
| `gitea_status` | Inspect connection state — active/exhausted credential candidates, last error (redacted; secrets never exposed), and the detected server version (`serverVersion`); check it before using tools that need a newer Gitea |
| `configure_gitea` | Configure the Gitea connection at runtime (session-scoped, never persisted). Accepts `base_url`, `owner`, `repo`, and/or `username`. Providing `base_url` or `username` triggers credential re-discovery from the existing local sources — tokens never pass through this tool. Host-agnostic tokens (`GITEA_TOKEN`, a bare `[gitea] token` section) apply only to the startup host; a different host keeps only host-scoped credentials |

## AI Guidance & Skills

The server ships guidance so assistants use the tools correctly and safely,
through three channels:

- **`instructions` (on connect)** — a concise strategy the server sends during the
  MCP handshake; capable clients inject it into the system prompt automatically.
- **Tool descriptions** — every tool's description flags its key risk (pagination,
  label ID-vs-name, destructive scope) and a minimal usage example.
- **Prompts & resources** — workflow templates (`triage_issues`,
  `summarize_issue`, `triage_pull_requests`, `summarize_pull_request`,
  `audit_labels`, `milestone_report`, `triage_action_runs`) and on-demand
  reference docs (field reference, label guide, tool cookbook) for clients that
  surface them.

### Action skills

For opencode and other tools, the server ships a set of **action-scoped skills**
— one per workflow, so the assistant loads only the guidance it needs (and never,
say, delete instructions while creating). Install them with the
`gitea-mcp init --tool <name>` command shown above.

| Skill | Invoke when |
|-------|-------------|
| `gitea-find-issues` | discovering / reading / triaging issues |
| `gitea-update-issue` | editing fields, closing, clearing assignee/milestone |
| `gitea-label-issue` | adding / replacing / removing / clearing labels on an issue |
| `gitea-manage-labels` | creating or editing label definitions |
| `gitea-comment-issue` | posting a comment that advances an issue's discussion |
| `gitea-summarize-issue` | reading and summarizing an issue's discussion |
| `gitea-plan-milestones` | creating / editing / closing milestones |
| `gitea-resolve-repo` | resolving owner/repo or listing repositories |
| `gitea-configure` | fixing the connection — instance URL, token, or 401/403 errors |
| `gitea-find-pulls` | discovering / reading pull requests, their commits and files |
| `gitea-create-pull` | creating a pull request (after a duplicate check) |
| `gitea-update-pull` | editing fields, closing without merging, reopening, WIP toggle |
| `gitea-merge-pull` | merging a pull request (after mergeability check + user confirmation) |
| `gitea-summarize-pull` | reading and summarizing a pull request for review |
| `gitea-review-pull` | submitting a PR review verdict (approve / request changes / comment) with inline code comments |
| `gitea-manage-branches` | listing / creating / deleting branches and comparing commits |
| `gitea-browse-repo` | reading repo files and searching code (`get_file_contents` / `search_code`) |
| `gitea-fork-repo` | forking a repository into your namespace or an organization |
| `gitea-find-actions` | discovering / reading Actions workflow runs |
| `gitea-cancel-action` | cancelling an active run (after status check + user confirmation) |
| `gitea-rerun-action` | rerunning a completed run — full or failed jobs only |
| `gitea-write-wiki` | writing / editing wiki pages per the bundled OSS wiki format spec |

Each skill is a short, AI-facing action flow (purpose, when to use, when not to,
rules, and what to check first). The comment and milestone skills also
embed **body templates** (comment, milestone)
that standardize the format of what the assistant writes. Destructive
single-tool actions (delete issue / comment / label / milestone) are intentionally
left to the tool descriptions so they never contaminate a creative workflow.

## Development

```bash
git clone https://github.com/amonstack/gitea_mcp.git
cd gitea_mcp
npm ci
```

| Command | Description |
|---------|-------------|
| `make lint` | Type-check only |
| `make build` | Compile `src/` to `dist/` |
| `make test` | Run unit tests |
| `make test-watch` | Run tests in watch mode |
| `make test-integration` | Run integration tests (needs live Gitea instance) |
| `make scan` | Scan for leaked secrets with gitleaks (part of `make verify`) |
| `make verify` | Full CI gate: install, secret scan, lint, build, unit tests, smoke run |
| `make dev` | Run directly with tsx |

For the full architecture — module layout, dependency graph, core patterns, and
the guide to adding a new tool — see [`docs/architecture.md`](docs/architecture.md).

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines on reporting bugs, suggesting features, and submitting pull requests.

## License

[MIT](LICENSE) — Copyright (c) 2026 [amonstack](https://github.com/amonstack).
