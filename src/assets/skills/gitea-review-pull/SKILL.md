---
name: gitea-review-pull
description: "Invoke to SUBMIT a review on a Gitea pull request — approve, request changes, or a comment review, with optional line comments pinned inside the diff. Also invoke to follow up on an existing review: reword its summary, resolve a review comment thread, or reply inside one — list_pull_review_comments discovers the comment ids for those follow-ups. Reads existing reviews first to avoid a redundant or contradicting verdict. When to use: review a pull request, approve it, request changes, submit review feedback, add inline comments on diff lines, edit a review, resolve review comments, reply to review comments; 中文触发：审查/评审 PR、批准 approve、请求修改 request changes、提评审意见、代码行内评论、修改评审、解决评审意见、回复评审评论. Do NOT invoke for a plain discussion comment with no verdict and no diff anchors (gitea-comment-issue), to merge (gitea-merge-pull), or to read a PR's commits and files (gitea-find-pulls)."
---

# gitea-review-pull

## When to use

Trigger when the user asks to **review a pull request / submit a review verdict** — 中文请求如「审查一下这个 PR」「批准这个 PR」「提一些修改意见」「在代码某行加评论」也 MUST 走本 skill：先读已有 review，与用户确认结论，再提交。

Submit one review with a verdict — `APPROVE`, `REQUEST_CHANGES`, or `COMMENT` — plus optional line comments anchored inside the diff. A review is public; confirm the verdict with the user before submitting. Tools: `list_pull_reviews`, `get_pull_review`, `create_pull_review`, plus `list_pull_files` for line-comment anchors (gitea-find-pulls). Follow-ups on an existing review: `list_pull_review_comments` (discover the comment `id`s), `update_pull_review` (reword the summary), `resolve_review_comment` (conclude or reopen a comment thread), `reply_review_comment` (answer inside a thread).

## Review-comment id discovery

`resolve_review_comment` and `reply_review_comment` address a thread by comment `id`, and the web UI is the only other place those ids surface — so DISCOVER ids through tools, in this order:

1. `list_pull_review_comments({ index })` — every review comment of the PR with its `id`, `path`, `line`/`side`, `in_reply_to_id` (set on replies), and `resolver` (set once the thread is resolved).
2. Pick the target by `path` + `line` + `body` (never by guessing an id), then call `resolve_review_comment` / `reply_review_comment` with that `id`.
3. On Gitea < 29.0 the list tool answers a version-gate message — fall back to reading the line comments in the web UI (each review's `html_url` from `list_pull_reviews` opens them) and ask the user for the id if it is not visible.

## Prerequisites
- Resolve `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo). Never guess — a wrong repo posts the review where everyone can see it.
- `index` = the PR `number` (URL #N → N), never the internal `id`.
- Reviews are visible to everyone. Confirm the `event` and the `index` with the user BEFORE calling `create_pull_review` — especially `APPROVE`.
- Version premises (gate tools answer an isError message naming the required minimum when the server is older — when that happens, switch to the listed fallback instead of retrying; call `gitea_status` first to read `serverVersion` when unsure):
  - `update_pull_review` — Requires Gitea >= 29.0. Fallback on older servers: submit a fresh review with `create_pull_review` (earlier reviews stay unchanged).
  - `list_pull_review_comments` — Requires Gitea >= 29.0. Fallback on older servers: read the review's line comments in the web UI (or via each review's `html_url` from `list_pull_reviews`).
  - `resolve_review_comment` — Requires Gitea >= 1.26. Fallback on older servers: post a regular issue comment recording the resolution (PR #N == issue #N).
  - `reply_review_comment` — Requires Gitea >= 1.27. Fallback on older servers: post a regular issue comment replying to the feedback.

## Flow
1. READ EXISTING REVIEWS: `list_pull_reviews({ index })` — see who approved or requested changes already. Do not submit a verdict that duplicates or contradicts an existing one without saying so. For one review's full detail, `get_pull_review({ index, id })`.
2. SCOPE THE DIFF: `list_pull_files({ index })` (gitea-find-pulls) — line comments need these exact filenames, and anchor to lines the PR adds or removes.
3. AGREE THE VERDICT with the user: `APPROVE` / `REQUEST_CHANGES` / `COMMENT`, and what the summary `body` says.
4. SUBMIT: `create_pull_review({ index, event, body?, commit_id?, comments? })`.
5. CHECK AFTER: the returned `id` and `state`.
6. FOLLOW UP when the user asks to reword, resolve, or reply — discover the comment `id` first (id discovery above), then see the follow-up tools below.

## Verdict choice — `event`
- `APPROVE` — explicit approval. Gitea spells approval `APPROVED`: the tool input is `APPROVE`, returned reviews report `state: "APPROVED"`. Approve ONLY on the user's explicit go-ahead.
- `REQUEST_CHANGES` — blocking change request; use when the diff has defects that must be fixed before merge.
- `COMMENT` — feedback without a verdict; use for questions and notes. Always pass `body` and/or `comments` — on GitLab a COMMENT review with neither fails.

## list_pull_reviews
- RULES: paginated 1-based, `limit` ≤ 100. Each review has `id`, `user`, `state` (`APPROVED` / `REQUEST_CHANGES` / `COMMENT`), summary `body`, and flags: `official` (counts toward merge requirements), `stale` (the code changed after this review — an approval on stale code no longer guards HEAD), `dismissed`.
- CHECK FIRST: read this before writing your own review — it is the review history you are adding to.
- CHECK AFTER: if `length === limit`, fetch the next page before treating the list as complete.

## get_pull_review
- RULES: pass `index` + review `id` — the `id` comes from `list_pull_reviews`, never guessed.
- CHECK AFTER: returns the full review — `state`, `body`, reviewer, `official`.
- GitLab quirk: the `id` addresses a merge-request NOTE (comment reviews only — approvals have no review object), so an approval-derived id (a user ID) returns 404.

## create_pull_review
- RULES: `event` is required (see Verdict choice). `body` is the review summary (Markdown) — the top-level verdict message. `commit_id` (optional) pins the review to a HEAD commit SHA.
- Line comments go in `comments[]`; each entry carries:
  - `path` — the file path EXACTLY as `list_pull_files` reports it.
  - `line` — a line number that exists IN THE DIFF (a line the PR adds or removes). A line outside the diff fails on the server.
  - `side` — `new` (default) anchors `line` to the new file (sent as `new_position`); `old` anchors it to the removed lines of the old file (sent as `old_position`). Use `old` only to comment on deleted lines.
  - `body` — the comment text (Markdown).
- CHECK FIRST: verdict + `index` confirmed with the user (Flow step 3); `path`/`line` values read from `list_pull_files`.
- CHECK AFTER: the returned review carries `id`, `state` (`APPROVE` → `APPROVED`), and `comments_count`. On an anchoring error, fix `path`/`line`/`side` against the diff before retrying — never retry blind.

## update_pull_review — Requires Gitea >= 29.0
- RULES: pass `index` + review `id` (from `list_pull_reviews`) + the replacement `body` (Markdown). It rewrites ONLY the summary text — the verdict, reviewer, and official flag stay as submitted. Changing the verdict means submitting a new review, not editing.
- CHECK FIRST: `serverVersion` >= 29.0 (via `gitea_status`) or accept the gate isError; on an older server, submit a fresh review with `create_pull_review` instead.
- CHECK AFTER: the returned review shows the new `body`. On GitLab the `id` addresses a merge-request note, so approval-derived ids usually return 404.

## list_pull_review_comments — Requires Gitea >= 29.0
- RULES: pass `index`; paginated 1-based, `limit` <= 100. Returns every review comment of the PR (pending reviews' drafts excluded) with `id`, `body`, `path`, `line`/`side` (the diff anchor), `pull_request_review_id`, `in_reply_to_id` (set on replies — a thread is starter comment + replies sharing it), and `resolver` (the user who resolved the thread; absent/null while unresolved).
- CHECK FIRST: `serverVersion` >= 29.0 (via `gitea_status`) or accept the gate isError; on an older server, read the line comments in the web UI instead.
- USE FOR: finding the comment `id` for `resolve_review_comment` / `reply_review_comment` — match on `path` + `line` + `body`, and prefer `in_reply_to_id`-less starters when resolving (resolving acts on the whole thread anyway).

## resolve_review_comment — Requires Gitea >= 1.26
- RULES: pass the comment `id` plus `resolved: true` to conclude the thread, `resolved: false` to reopen it — the `id` comes from `list_pull_review_comments` (id discovery above), never guessed. `index` (the PR number) is required so GitLab can locate the thread; resolving is a visible review action — confirm with the user before concluding someone else's comment.
- CHECK FIRST: `serverVersion` >= 1.26 (via `gitea_status`) or accept the gate isError; on an older server, post a regular issue comment recording the resolution.
- CHECK AFTER: the confirmation names the comment and the new state. On GitLab the wrap-around discussion is resolved; a note GitLab does not consider resolvable is rejected by the server — leave it and say so.

## reply_review_comment — Requires Gitea >= 1.27
- RULES: pass `index` + the comment `id` you are answering (from `list_pull_review_comments` — id discovery above) + `body` (Markdown). The reply stays anchored to the original diff line — prefer it over a fresh inline comment when answering existing feedback.
- CHECK FIRST: `serverVersion` >= 1.27 (via `gitea_status`) or accept the gate isError; on an older server, post a regular issue comment replying to the feedback.
- CHECK AFTER: the returned comment carries the new `id`. On GitLab the reply joins the discussion wrapping the addressed note.
