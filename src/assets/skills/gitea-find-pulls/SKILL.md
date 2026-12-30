---
name: gitea-find-pulls
description: "Invoke to DISCOVER or READ Gitea pull requests — listing one repo's PRs, cross-repo PR search, reading a single PR, its commits, its changed files, or its submitted reviews. When to use: list, search, find, or read pull requests, their commits, changed files, or reviews; 中文触发：列出/搜索/查看 PR、合并请求及其提交、改动文件与审查记录. Do NOT invoke to create/edit/close/merge (gitea-create-pull / gitea-update-pull / gitea-merge-pull), read the comment discussion (gitea-summarize-pull), or submit a review verdict / inline code comments (gitea-review-pull)."
---

# gitea-find-pulls

## When to use

Trigger when the user asks to **list / search / read pull requests** — 中文请求如「看看开放的 PR」「这个 PR 改了哪些文件」「搜一下相关的合并请求」也 MUST 走本 skill。

Read-only pull request discovery. Tools: `list_pull_requests`, `search_issues`, `get_pull_request`, `list_pull_commits`, `list_pull_files`, `list_pull_reviews`, `get_pull_review`.

## Prerequisites
- Resolve `owner`+`repo` for `list_pull_requests`/`get_pull_request`/`list_pull_commits`/`list_pull_files`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo). Never guess — wrong values 404 or silently target the wrong repo.
- Paginate 1-based, `limit` ≤ 100. A page is final ONLY when it returns fewer than `limit` items. Always set `limit` (default page size is server-controlled).

## Choose the tool
- ONE repo's PRs, filtered by state/labels/sort/milestone → `list_pull_requests`.
- ACROSS repos by keyword → `search_issues({ type: "pulls" })` (global; no owner/repo).
- ONE PR's full detail (branches, mergeable, merged) → `get_pull_request`.
- Commits in one PR → `list_pull_commits`.
- Files changed in one PR → `list_pull_files`.
- Reviews on one PR (who approved / requested changes) → `list_pull_reviews`; one review's detail → `get_pull_review`.

## list_pull_requests
- RULES: `labels` = comma-separated NAMES, AND-matched; a mistyped or non-existent name returns EMPTY with no error. `sort` options: `oldest`, `recentupdate`, `leastupdate`, `mostcomment`, `leastcomment`, `priority`. `state` is ALWAYS sent explicitly and defaults to `open` — Gitea 29.0 changed the server-side default from all to open (go-gitea/gitea#40078), so `state: "all"` (or `"closed"`) is the only way to see closed/merged PRs, and the explicit default keeps results identical on every version.
- CHECK FIRST: confirm label names via `list_labels` (gitea-manage-labels) before filtering by labels.
- CHECK AFTER: if `length === limit`, fetch the next page before treating the list as complete.

## search_issues
- RULES: GLOBAL — no owner/repo; each result carries its own `repository`. Set `type: "pulls"` to search only PRs. `labels` = names. `query` matches title + body.
- CHECK FIRST: set `type` deliberately.
- CHECK AFTER: page fully if completeness matters.

## get_pull_request
- RULES: pass `index` = the PR `number` (URL #42 → 42), never the internal `id`.
- NOTE: the response carries `mergeable` (boolean), `merged` (boolean), `merged_at`, `draft`, plus `base`/`head` branch objects. Check `mergeable` before attempting a merge (gitea-merge-pull).

## list_pull_commits / list_pull_files
- RULES: pass the PR `index`. Both paginate 1-based.
- Commits: each has `sha`, `html_url`, `commit.message`, optional `author`.
- Files: each has `filename`, `status` (added/modified/deleted/renamed), `additions`, `deletions`, `changes`, `html_url`.
- CHECK AFTER: if `length === limit`, fetch the next page.

## list_pull_reviews / get_pull_review
- RULES: pass the PR `index`; `get_pull_review` also needs the review `id` from `list_pull_reviews`. Each review has `id`, `user`, `state`, `body` (the summary text), and `official`. Approving reviews read `state: "APPROVED"` — Gitea's wire spelling of the `APPROVE` event.
- CHECK AFTER: if `length === limit`, fetch the next page.
- Reading only — submitting a verdict or inline code comments is gitea-review-pull's job.
