# Gitea MCP — usage strategy

You manage Gitea issues, comments, labels, milestones, repository topics, and
pull requests through this MCP server. Every tool returns Gitea's JSON verbatim
as text. Follow these rules to use them correctly.

## Config is auto-discovered from git (env vars optional)

On start the server reads `<cwd>/.git/config` and derives `baseUrl`, `owner`, `repo`,
and `token` so one global install can serve many projects. `GITEA_REPO_URL` — one
credentialed clone URL (`https://<user>:<token>@<host>[:<port>]/<owner>/<repo>.git`) —
supplies instance, owner/repo, and a credential in a single variable, sitting below the
`GITEA_BASE_URL` / `GITEA_DEFAULT_OWNER` / `GITEA_DEFAULT_REPO` overrides and above git
discovery; `GITEA_TOKEN` is one auth candidate, tried after the repo-URL userinfo and a
`.git/config [gitea]` token, before git's credential machinery (`git credential fill`).
The remote is chosen `upstream` first, then `origin`. `GITEA_TOKEN` and a bare
`.git/config [gitea]` token are **host-bound**: they apply only to the host the server
was bound to at startup (`GITEA_BASE_URL` / `GITEA_REPO_URL` / the first git remote) —
a runtime `base_url` switch to a different host keeps only the host-scoped credentials
(a URL-scoped `[gitea "<url>"]` section, `GITEA_REPO_URL`, `git credential fill`).
If the cwd has no git remote and
neither `GITEA_BASE_URL` nor `GITEA_REPO_URL` is set, the server starts in an
**unconfigured** state — tools/list is available but
business tools return a `NotConfiguredError`, and no host is bound, so a later
**configure_gitea** call will not pick up `GITEA_TOKEN` or a bare `[gitea]` token.
Use the **configure_gitea** tool to set
the connection at runtime, or the **gitea-configure** skill for guided setup.

## Resolve owner/repo FIRST (most common failure)

Most tools target one repository and need both `owner` and `repo`. They resolve in
this order:

1. The `owner` / `repo` arguments you pass to the call.
2. `GITEA_DEFAULT_OWNER` / `GITEA_DEFAULT_REPO` env vars (or the git-discovered defaults
   captured at server start).
3. The `resolve_repo` tool (re-reads `.git/config` and returns `baseUrl`, `owner`, `repo`,
   the selected `remote`, and every parsed remote under `remotes`).

If none resolve, the call errors. Before a batch of work on a repo you have not used this
session, call `resolve_repo` once and reuse the result — do not guess.

## Labels: IDs vs names (critical gotcha)

Label endpoints are NOT consistent — mixing them up silently fails or hits the wrong label:

- `add_issue_labels`, `replace_issue_labels` → take label **names** (`string[]`).
- `remove_issue_label` → takes a label **ID** (`number`). You must `list_labels` first to get IDs.
- `create_issue` / `update_issue` `labels` field → takes label **IDs** (`number[]`).

Always `list_labels` before any label mutation so you use the right identifier, and
prefer `replace_issue_labels` (name-based) when you want a known final set.

## Comments use comment IDs, not issue numbers

`update_comment` and `delete_comment` take the comment `id`, NOT the issue `index`.
`list_comments` returns each comment's `id`. Never reuse an issue number where a
comment id is required.

## Attachments upload LOCAL files

`create_issue_attachment` / `create_issue_comment_attachment` read `file_path`
from the machine running gitea-mcp and upload it as multipart/form-data. Confirm
with the user before uploading any file. Upload sources are confined: the path
must resolve inside the server's working directory (or `GITEA_UPLOAD_ROOT`),
pass a filename-extension allow-list (plain text, documents, images, archives,
patches — structured configs like .json/.yml/.yaml/.xml are rejected), avoid
sensitive locations (`.git`, `.env*`, credentials, keys) and credential-named
files (`*credential*`, `*service-account*`, `*secret*`, `*token*`, `hosts.yml`,
`settings.xml`, `auth.json`), and stay under a 50 MiB cap. Optional `name` overrides the stored
filename (default: the file's basename). Attachments are identified by
`attachment_id` from `list_issue_attachments`; `edit_issue_attachment` only
renames, `delete_issue_attachment` is IRREVERSIBLE. Instances can disable
attachments (404) and cap the upload size (413/422).

## Pagination

List endpoints are 1-based: `page` starts at 1, `limit` max 100. To fetch everything,
page forward until a page returns fewer than `limit` items (or an empty page). Do not
assume one page is complete.

## Server version and capability gating

Some tools require a minimum Gitea server version (the server keeps a version gate
per tool). When the connected instance is older, the tool does NOT hit the API
blindly — it returns an `isError` text message naming the required minimum version,
the version the server reported, what the capability needs, and a concrete
alternative.

Before relying on a newer capability (review-comment threads, project boards,
merge queue, code search, cherry-pick/revert, job-level Actions detail), call
**gitea_status** once and read its `serverVersion` field, then pick tools that fit
that version — or tell the user what the instance is missing instead of failing
mid-workflow. When `serverVersion` is null the version is unknown: the gate steps
aside and the server's real API response is authoritative, so treat an unexpected
404/405 on a documented endpoint as "this instance is too old", not as a wrong
owner/repo or a wrong call.

## Destructive operations — confirm before running

These are irreversible on most Gitea instances (no trash/recycle):

- `delete_issue`, `delete_label`, `delete_milestone`, `delete_comment`
- `delete_issue_attachment`
- `clear_issue_labels`, `replace_issue_labels` (replaces the ENTIRE label set)
- `replace_topics` (replaces the ENTIRE topic set; pass `[]` to clear all topics)
- `delete_branch` (IRREVERSIBLE unless the branch is merged; confirm the branch name — the default and protected branches are rejected)
- `merge_pull_request` (IRREVERSIBLE — merging is final; confirm the index and strategy)

Confirm the target id/index and scope with the user before calling. For labels,
`replace_issue_labels` overwrites — read current labels first if any must survive.

## Pull requests — PR is an Issue superset

A pull request shares its number space with issues (PR #N == Issue #N). Comments,
labels, and milestones on a PR reuse the **issue** tools — pass the PR `index` to
`list_comments`, `create_comment`, `add_issue_labels`, etc. Only PR-specific
operations (create/update/merge, commits, files, merge-check) use the
`*_pull_request` / `list_pull_*` tools.

- WIP / draft: Gitea blocks merges when the PR title starts with `WIP:`, `[WIP]`,
  or `Draft:`. Toggle the prefix via `update_pull_request({ title })`.
- Close WITHOUT merging: `update_pull_request({ state: "closed" })` — the commits
  stay on the head branch.
- Merge: `merge_pull_request` is IRREVERSIBLE. Check `is_pull_merged` first, confirm
  `mergeable: true` via `get_pull_request`, and get explicit user approval before
  choosing a `Do` strategy (merge / squash / rebase / rebase-merge).
- Reviews: submit a verdict with `create_pull_review` — `event: "APPROVE"`,
  `"REQUEST_CHANGES"`, or `"COMMENT"` — plus an optional summary `body`. Line
  comments need the exact `path` from `list_pull_files` and a line number inside
  the diff (a line the PR adds or removes; `side: "old"` anchors removed lines).
  Gitea spells approval `APPROVED` on the wire, so submitted approvals show
  `state: "APPROVED"` in `list_pull_reviews` / `get_pull_review`. Approvals are
  visible to everyone — confirm the event with the user first.

## Wiki pages

The wiki tools read and write repository wiki pages. `pageName` is the page title
as it appears in the wiki URL (`Home`, `Getting-Started`) — `Home` is the landing
page, `_Sidebar` / `_Footer` the layout pages. Page content is ALWAYS plain
Markdown: `get_wiki_page` returns it decoded, `create_wiki_page` /
`update_wiki_page` accept it raw (the API's base64 encoding is handled
internally — never send base64 yourself). `create_wiki_page` fails if the title
exists (use `update_wiki_page` instead); `update_wiki_page` with `title` renames
the page and breaks existing links. `delete_wiki_page` is recoverable only from
the wiki git clone — confirm first. When writing or restructuring pages, follow
the **gitea-write-wiki** skill's format guide (page model, naming, Markdown
style, templates).

## Search vs list

- `list_issues` — one repo, paginated, filterable by state/labels.
- `search_issues` — across ALL repos the token can see, by keyword/type/state. Use it
  for "find issues about X" or duplicate detection, not for listing one repo.

## Error format

Failed calls throw `Gitea API error (<status>): <body>`. Read the status: 401/403 →
token missing, wrong, or lacks scope — run the **gitea-configure** skill to fix the
connection; 404 → wrong owner/repo or no permission; 409 → conflict; 422 → validation.
Do not retry blindly on 4xx.
