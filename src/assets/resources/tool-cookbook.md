# Tool cookbook — task → tool recipes

Quick recipes for common goals. Always resolve owner/repo first (explicit args,
`GITEA_DEFAULT_OWNER`/`REPO`, or `resolve_repo`).

## Discover where to work
- One local repo → `resolve_repo({})` once, reuse `{owner, repo}`.
- Across all repos → `list_my_repos({ page: 1, limit: 20 })`, page as needed.

## Read / report
- One issue's full picture → `get_issue` then `list_comments` (mind: list_comments
  is one default page; long threads may be truncated).
- All open issues in a repo → `list_issues({ state: "open", page: 1, limit: 50 })`,
  page until a page returns < 50.
- Issues across repos by keyword / duplicate check → `search_issues({ query, type:
  "issues" })`.
- Milestone progress → `list_milestones({ state: "all" })` (default omits closed!).
- Repository topics → `list_topics({})` (returns `{ topics: string[] }`).

## Create
- New issue with labels → `list_labels` (to get ids) → `create_issue({ title, body,
  labels: [ids] })`. Or create then `add_issue_labels([names])`.
- New issue with attachments → `create_issue` first, then
  `create_issue_attachment({ index, file_path })` per file (uploads from the
  machine running gitea-mcp; confirm with the user; the path is confined to
  the upload root and must pass the extension allow-list and size cap).
  Attach to a comment via `create_issue_comment_attachment({ comment_id,
  file_path })` — same rules.
- List / inspect an issue's attachments → `list_issue_attachments({ index })`.

## Edit (non-destructive)
- Change title/body/assignee → `update_issue` (PATCH; only given fields change).
- Add ONE label → `add_issue_labels(["name"])` (additive, by name).
- Remove ONE label → `remove_issue_label(id)` (by id).

## Destructive (confirm first)
- Close an issue → `update_issue({ state: "closed" })` (preferred over delete).
- Delete an issue → `delete_issue` (irreversible).
- Replace all labels → `replace_issue_labels(["a","b"])` (overwrites whole set).
- Clear all labels → `clear_issue_labels`.
- Delete a label → `delete_label(id)` (removes from EVERY issue).
- Delete a milestone → prefer `update_milestone({ state: "closed" })`; `delete_milestone`
  detaches its issues (they keep existing, milestone becomes null).
- Rename an attachment → `edit_issue_attachment({ index, attachment_id, name })`.
- Delete an attachment → `delete_issue_attachment({ index, attachment_id })`
  (irreversible; get the id from `list_issue_attachments`).

## Topics (repo tags)
- See current topics → `list_topics({})`.
- Add ONE → `add_topic({ topic: "go" })` (idempotent; lowercase letters/digits/hyphens,
  start with a letter/digit, max 35 chars).
- Remove ONE → `remove_topic({ topic: "go" })` (idempotent delete).
- Set the exact set / bulk update → `list_topics` first, then
  `replace_topics({ topics: ["go","mcp"] })` — REPLACES the whole set; pass `[]` to
  clear. Confirm with the user before replacing.

## Branches
- See what exists → `list_branches({ page: 1, limit: 50 })` (name, head `commit.id`,
  protection flags).
- Check one branch / does it exist → `get_branch({ branch })` — slashes are fine,
  404 when missing.
- New branch → `create_branch({ new_branch_name, old_branch_name? })`. Source must
  be an existing BRANCH (tags and SHAs rejected); omitted source forks the default
  branch. Duplicate name → 409, so `get_branch` first.
- What merging head into base would bring → `compare_commits({ base, head })`
  (`total_commits` + the commits head is ahead of base, like `git log base..head`;
  both sides accept branch names or SHAs).
- Delete a branch → `delete_branch({ branch })` — IRREVERSIBLE unless merged;
  confirm the name first. Default and protected branches are rejected (403/400).

## Pull requests
- List a repo's open PRs → `list_pull_requests({ state: "open", page: 1, limit: 50 })`,
  page until a page returns < 50. Filter by `labels` (names) or `sort`.
- PRs across repos by keyword → `search_issues({ type: "pulls", query })`.
- One PR's full picture → `get_pull_request` (check `mergeable`, `merged`, `draft`),
  then `list_pull_commits` + `list_pull_files` for scope, then `list_comments` for
  the review thread (PR #N == Issue #N — comments are shared; one default page).
- Create a PR → `create_pull_request({ title, head, base, body? })`. Prefix title
  with `WIP:` while in progress. For forks use `"owner:branch"` in `head` — fork
  first (next section). Link an issue with `Closes #123` in the body.
- Edit a PR → `update_pull_request({ index, title?, body?, state? })`. `state:
  "closed"` closes WITHOUT merging. Remove the `WIP:` prefix to mark ready.
- Merge a PR (IRREVERSIBLE) → `is_pull_merged` first; `get_pull_request` to confirm
  `mergeable: true`; get user approval; then `merge_pull_request({ index, Do })`.
  `Do`: `merge` / `squash` / `rebase` / `rebase-merge`.
- Review state before merging → `list_pull_reviews({ index })` — who approved or
  requested changes (approvals show `state: "APPROVED"`); page as usual. One
  review's detail → `get_pull_review({ index, id })` (`id` from the list).
- Submit a review → `create_pull_review({ index, event, body? })` with `event`:
  `APPROVE` / `REQUEST_CHANGES` / `COMMENT`. Line comments need `path` from
  `list_pull_files` plus a line INSIDE the diff (`side: "old"` anchors removed
  lines). Approvals are public — confirm the event with the user first.

## Fork a repository
- Fork into your namespace → `fork_repository({ owner, repo })` — IDEMPOTENT: an
  existing fork is returned, not an error. `organization` forks into an org,
  `name` renames the fork. Then push the branch to the fork and create the PR
  with `head: "fork-owner:branch"`.

## Wiki
- See what exists → `list_wiki_pages({})` (metadata only; page/limit as usual).
- Read a page → `get_wiki_page({ pageName })` — `content` comes back as plain
  Markdown (base64 decoded). `pageName` is the URL title, e.g. `Home`,
  `Getting-Started`; `Home` is the landing page, `_Sidebar`/`_Footer` the layout.
- Write a new page → `create_wiki_page({ title, content, message? })`. Content is
  plain Markdown (never base64). Fails if the title exists → switch to update.
  Format per the **gitea-write-wiki** skill's `format-guide.md`.
- Edit a page → `update_wiki_page({ pageName, content?, message? })` (PATCH; omit
  `content` to keep it). Passing `title` RENAMES the page and breaks old links —
  fix the links in the same pass. Read first; there is no optimistic locking.
- New page not reachable? Add it to `_Sidebar` via `update_wiki_page`.
- Page history / who changed what → `list_wiki_revisions({ pageName })`.
- Delete a page → `delete_wiki_page({ pageName })` — recoverable only from the
  wiki git clone (`<repo>.wiki.git`); confirm first.

## Pagination pattern (all list tools)
```
page = 1
loop:
  res = list_X({ ..., page, limit })
  process(res)
  if res.length < limit: break
  page += 1
```

## Error triage
- 401/403 → token scope/expiry. Ask user; don't loop.
- 404 → wrong owner/repo or no permission.
- 409 → conflict (e.g. duplicate label name).
- 422 → validation (bad color, malformed date).
