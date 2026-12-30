---
name: gitea-comment-issue
description: "Invoke to POST a new DISCUSSION comment on a Gitea issue or pull request — the conversation thread (PR #N == Issue #N), not the diff. The flow confirms the issue exists first, then posts. When to use: post, add, write, or reply with a discussion comment on an issue or PR; 中文触发：在 issue/PR 上评论、留言、回复、补充说明. Do NOT invoke to edit or delete a comment (author/admin only, partly destructive — no skill), read or summarize the thread (gitea-summarize-issue), edit the issue itself (gitea-update-issue), or submit a review verdict / inline code comments (gitea-review-pull)."
---

# gitea-comment-issue

## When to use

Trigger when the user asks to **comment / reply / leave a note on an issue or PR** — 中文请求如「在这个 issue 下评论一下」「回复这条 PR」「补充一句说明」也 MUST 走本 skill：先确认 issue 存在再发帖。

Discussion comments only — the conversation thread (PR #N == Issue #N, so `create_comment` works on both). A review verdict or a comment pinned to specific diff lines belongs to gitea-review-pull.

Post one new comment that advances an issue's discussion. Tools: `get_issue`, `create_comment`.

## Prerequisites
- Resolve `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo). Never guess — wrong values post to the wrong place.
- `index` = the issue `number` (URL #N → N), never the internal `id`.
- NO conflict detection on comments, on any Gitea version: `update_comment` accepts no `content_version` (optimistic locking via `content_version` exists only for issue/PR bodies, Gitea 1.26+). If a follow-up comment EDIT is planned, re-read the thread right before editing so a newer comment is not clobbered.
- Assignee changes are out of scope here: `add_issue_assignees` / `remove_issue_assignees` (Gitea 1.27.0+) belong to gitea-update-issue.

## Flow
1. CONFIRM TARGET: `get_issue({ index })` — verify the issue exists and is the one you mean. Do NOT post blind.
2. POST: `create_comment({ index, body })`.

## create_comment
- RULES: `body` required, Markdown. The comment APPENDS to the thread — it never edits or replaces prior content. The response carries the comment `id`; retain it only if a follow-up `update_comment` / `delete_comment` is planned.
- CHECK FIRST: re-read the latest thread (gitea-summarize-issue) so your comment is not redundant or contradicting a newer message.
- CHECK AFTER: the comment appears with the returned `id`.

## Body template — standardize what you write into `body`
A useful comment is contextual, evidence-backed, and proposes a next step. Structure `body` with this template; drop sections that add nothing.

```markdown
**Context:** <the point you are responding to>

**Finding / proposal:** <what you discovered or suggest>

**Evidence:** <log excerpt, link, reproduction, or metric>

**Suggested next step:** <the concrete action you propose>
```
