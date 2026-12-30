---
name: gitea-merge-pull
description: "Invoke to MERGE one Gitea pull request after confirming it is mergeable and the user has explicitly approved the strategy. IRREVERSIBLE. When to use: merge a pull request (merge / squash / rebase); 中文触发：合并 PR、合并请求、把分支合入主干. Do NOT invoke to create (gitea-create-pull), edit/close without merging (gitea-update-pull), find/read (gitea-find-pulls), check merge status only (gitea-find-pulls get_pull_request), or read/submit reviews (gitea-review-pull)."
---

# gitea-merge-pull

## When to use

Trigger when the user asks to **merge a pull request** — 中文请求如「把这个 PR 合了」「合并到 master」「squash 合入」也 MUST 走本 skill：IRREVERSIBLE，先确认 mergeable 并取得用户对策略的明确批准。

Merge one pull request. IRREVERSIBLE. Tools: `get_pull_request`, `is_pull_merged`, `list_pull_reviews`, `merge_pull_request`.

## Prerequisites
- Resolve `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo).
- This is DESTRUCTIVE and IRREVERSIBLE — merging is final. Always confirm the index, the strategy, and the user's approval BEFORE calling `merge_pull_request`.

## Flow
1. CHECK MERGED: `is_pull_merged({ index })` — if already merged, STOP and report; do not attempt a redundant merge.
2. CHECK MERGEABLE: `get_pull_request({ index })` — confirm `mergeable: true`, `state: "open"`, and that the PR is not `draft` or WIP-titled. If `mergeable` is false or null, STOP — conflicts must be resolved on the branch first. Where review state matters (protected base branches): `list_pull_reviews({ index })` — required approvals must be in and no standing `REQUEST_CHANGES` may block the merge; STOP and report the missing/blocking reviews otherwise.
3. CONFIRM: state the index, the chosen `Do` strategy, and ask the user for explicit approval.
4. MERGE: `merge_pull_request({ index, Do, merge_title?, merge_message?, SHA? })`.

## merge_pull_request
- RULES: `Do` is required and selects the strategy:
  - `merge` — creates a merge commit (preserves all individual commits).
  - `squash` — squashes all commits into one on the base branch.
  - `rebase` — rebases commits onto the base branch, then fast-forwards.
  - `rebase-merge` — rebases commits, then creates a merge commit.
- `merge_title` / `merge_message` customize the merge commit's title/body (wire fields `MergeTitleField` / `MergeMessageField`; the aliases win when both are given). When omitted, the SERVER composes the default message — and that default changed in Gitea 29.0 for squash merges (go-gitea/gitea#39816), so the same call can produce different commit messages across server versions. When the exact commit message matters to the user, set both explicitly. `SHA` pins the expected HEAD — the merge FAILS if the branch moved since (guards against racing pushes).
- PREMISE: some merge capabilities are version-gated — if a call returns a version-gate message (required minimum version + current `serverVersion`), do not retry blindly; use the alternative the message names or report the instance gap to the user.
- CHECK FIRST: `is_pull_merged` (step 1) + `get_pull_request` `mergeable` (step 2) + user confirmation (step 3).
- CHECK AFTER: the tool returns a text confirmation. If it errors with 409, the PR is not mergeable (conflicts or already merged) — re-read `get_pull_request` and do NOT retry blindly.
