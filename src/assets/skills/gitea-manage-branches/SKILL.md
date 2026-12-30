---
name: gitea-manage-branches
description: "Invoke to LIST / INSPECT / CREATE / DELETE Gitea branches, COMPARE two branches (base...head) to preview what a PR would bring, CHERRY-PICK or REVERT a commit through the server API, or check a pull request's MERGE QUEUE entry. delete_branch is DESTRUCTIVE and IRREVERSIBLE unless merged — explicit user confirmation first; cherry_pick_commit / revert_commit write new commits on the target branch — confirm before touching shared branches. When to use: list branches, check one branch's head commit or protection status, create a branch, delete a branch, compare branches or commits, cherry-pick/revert a commit remotely, inspect a merge queue entry; 中文触发：查看/列出分支、看分支保护状态、新建/创建分支、删除分支、对比/比较分支或提交、摘取/cherry-pick 提交、还原/revert 提交、看合并队列. Do NOT invoke to create, merge, or read pull requests (gitea-create-pull / gitea-merge-pull / gitea-find-pulls) — branch tools end at the branch pointer; local git work (clone/commit/push) is plain git, out of scope."
---

# gitea-manage-branches

## When to use

Trigger when the user asks to **work with branches** — 中文请求如「列一下分支」「看这个分支保护了没」「开个新分支」「把 feature/x 删掉」「对比这两个分支差了多少」「把这个提交摘到 release 分支」「revert 掉这个提交」「看这个 PR 在合并队列第几位」也 MUST 走本 skill。

Discover, create, and delete branches; compare two branches or commits before opening a PR; cherry-pick or revert commits through the server API; inspect a pull request's merge queue entry. Tools: `list_branches`, `get_branch`, `create_branch`, `delete_branch`, `compare_commits`, `cherry_pick_commit`, `revert_commit`, `list_merge_queue`.

## Prerequisites
- Resolve `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo).
- Branch names may contain slashes (`feature/login-flow`) — pass them whole; the client URL-encodes them.
- `cherry_pick_commit`, `revert_commit`, and `list_merge_queue` Require Gitea >= 29.0.0, and the project tools (`list_projects` / `get_project`) Require Gitea >= 28.0.0 — call `gitea_status` FIRST and read `serverVersion` before using them; older servers answer with a version-gate error instead of executing.
- These tools move branch pointers and write commits on the server only. Cloning, committing, and pushing commits locally is local git work — out of scope.
- A PR's `head` branch MUST already exist before `create_pull_request` (gitea-create-pull) — create it here first when it does not.

## Flow
1. DISCOVER: `list_branches({ page?, limit? })` — names, head commits, protection flags.
2. INSPECT: `get_branch({ branch })` for one branch — 404 means it does not exist.
3. CREATE: `create_branch({ new_branch_name, old_branch_name? })` after confirming the name is free.
4. COMPARE (pre-PR review): `compare_commits({ base, head })` — what `head` adds to `base`.
5. DELETE (destructive): `get_branch` + explicit user approval, then `delete_branch({ branch })`.

## list_branches
- RULES: paginated — `page` is 1-based, `limit` ≤ 100. Raise `limit` or page through when hunting for a specific name.
- CHECK AFTER: each entry carries `name`, the head `commit` (sha in `commit.id`), and protection flags `protected` / `user_can_push` / `user_can_merge` — read them before planning pushes, merges, or deletes.

## get_branch
- RULES: `branch` may contain slashes. A 404 means the branch does not exist — re-check the exact name via `list_branches` instead of guessing a spelling.
- CHECK AFTER: `commit.id` is the head sha; `protected`, `required_approvals`, `enable_status_check` / `status_check_contexts`, `user_can_push` / `user_can_merge`, and `effective_branch_protection_name` report what protection applies and what the current user may still do.

## create_branch
- RULES: `new_branch_name` is required. `old_branch_name` selects the source and MUST be an existing branch name — tags and commit SHAs are rejected. Omit it to branch from the repository's default branch.
- CHECK FIRST: `list_branches` / `get_branch` — a duplicate name fails with 409, and the source must exist as a branch (not a tag, not a SHA).
- CHECK AFTER: the returned object's `name` and `commit.id` confirm the branch and where it points. The new branch starts with no new work — filling it with commits is local git work, out of scope.

## delete_branch
- RULES: DESTRUCTIVE — IRREVERSIBLE unless the branch is merged; commits that exist only on it are lost. The default branch and protected branches are rejected by the server (403/400).
- CHECK FIRST: `get_branch({ branch })` to confirm the exact name, then obtain the user's explicit approval to delete THAT branch — never resolve a fuzzy request (`feature/x` vs `feature/x-old`) yourself.
- CHECK AFTER: the tool returns a text confirmation (`Branch '<name>' deleted ...`). On 403/400 the branch is the default branch or protected — do NOT retry.

## compare_commits
- RULES: direction is `base`...`head` — the response lists the commits `head` is ahead of `base` (like `git log base..head`); swapping the two inverts it, so run it again with the arguments swapped to see how far `base` has moved past `head`. `base`/`head` accept branch names or commit SHAs. Returns `total_commits` plus the commits (`sha`, `commit.message`); on GitLab the response keeps GitLab's native field names and has no `total_commits`.
- CHECK FIRST: resolve `owner`/`repo` correctly and keep the base/head order straight.
- CHECK AFTER: `total_commits: 0` means `head` has nothing ahead of `base` — a PR from it would be empty; report that instead of opening one. Otherwise draft the PR body from the commit list and hand off to gitea-create-pull. This response carries commits, not per-file diffs; once the PR exists, review changed files with `list_pull_files`.

## cherry_pick_commit (Requires Gitea >= 29.0.0)
- Requires Gitea >= 29.0.0 — call `gitea_status` first and check `serverVersion`; an older server returns a version-gate error. Server-side API operation: NO local git involved.
- RULES: applies commit `sha` onto `branch` (defaults to the default branch). Use `new_branch` to commit onto a fresh branch instead of the base, `message` for a custom commit message, `signoff` for a Signed-off-by trailer, and `force_push` only when the target branch must be overwritten.
- CHECK FIRST: confirm `sha` exists (via `list_pull_commits` / `compare_commits`), then obtain the user's explicit approval to write onto THAT branch — shared branches need a `dry_run: true` probe first (it commits nothing).
- CHECK AFTER: the response's `commit.sha` is the new commit; hand off to gitea-create-pull when the user wants it reviewed.

## revert_commit (Requires Gitea >= 29.0.0)
- Requires Gitea >= 29.0.0 — check `serverVersion` with `gitea_status` first. Server-side inverse of `cherry_pick_commit`; same options.
- RULES: creates a NEW commit on `branch` that undoes commit `sha` — it does not rewrite history, so the original commit stays reachable.
- CHECK FIRST: confirm `sha` is the commit the user means to undo, and get explicit approval — a revert is immediately visible to everyone on the branch. Probe with `dry_run: true` on shared branches.
- CHECK AFTER: the response's `commit.sha` confirms the revert commit; report it with its branch.

## list_merge_queue (Requires Gitea >= 29.0.0)
- Requires Gitea >= 29.0.0 — call `gitea_status` first; a 404 means the PR currently has NO queue entry — not enqueued, merge queues disabled on the repo, or the PR does not exist; the API does not distinguish the three.
- RULES: `index` is the PULL REQUEST number. Read-only — enqueue/dequeue happens through the PR tools, not this one.
- CHECK AFTER: `state` is one of `queued` / `awaiting_checks` / `mergeable` / `unmergeable`; `position` is 1-based. Report both; `unmergeable` means the PR will be dropped from the queue and needs fixes.
