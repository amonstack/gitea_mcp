---
name: gitea-update-issue
description: "Invoke to EDIT fields, CLOSE, REOPEN, or CLEAR assignee/milestone on ONE existing Gitea issue. When to use: edit, close, or reopen an existing issue, or set its assignee/milestone; 中文触发：编辑/修改/关闭/重开 issue，设置指派人/里程碑. Do NOT invoke to delete (destructive — no skill), find/read (gitea-find-issues), or change a single label (gitea-label-issue)."
---

# gitea-update-issue

## When to use

Trigger when the user asks to **edit / close / reopen an issue, or set its assignee/milestone** — 中文请求如「关掉这个 issue」「重新打开」「把它指派给某人」「挂到 v1.2 里程碑」也 MUST 走本 skill。

Edit one issue's fields or change its state. Tools: `get_issue`, `update_issue`.

## Prerequisites
- Resolve `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo).
- Conflict detection on the body edit needs Gitea 1.26.0+: pass `content_version` (read it from the `get_issue` response) with `update_issue`; a 409 response means the issue changed since your read — re-read and re-apply. On servers older than 1.26 the field is ignored and the edit applies unconditionally, so re-read current state first there.
- Bulk assignee changes (`add_issue_assignees` / `remove_issue_assignees`) need Gitea 1.27.0+. Check `gitea_status` → `serverVersion` first; when either tool answers with an isError gate message, fall back to `update_issue`'s `assignees` field (it REPLACES the whole set — pass all survivors).

## Flow
1. READ CURRENT: `get_issue({ index })` — `index` = issue `number` (URL #N → N), never the internal `id`. Note the issue's `content_version` if you plan a body edit on Gitea 1.26+.
2. APPLY: `update_issue({ index, ...changedFields })`; to add/remove assignees without replacing them, `add_issue_assignees` / `remove_issue_assignees` (Gitea 1.27.0+).

## update_issue
- RULES: PATCH — only fields you pass change; omit = unchanged. To CLEAR a field pass its EMPTY form, do NOT omit it: `milestone: 0` clears the milestone, `assignees: []` clears assignees. Use `assignees` (array), not the deprecated `assignee`. State values are `open` | `closed`.
- OPTIMISTIC LOCK (Gitea 1.26+): pass `content_version` from your last `get_issue` when editing `body`; the edit fails with 409 when someone else changed the issue in between — re-read, merge, retry. Older servers ignore the field.
- NOT FOR single-label changes: `labels` here are IDs and REPLACE the entire set — to add/remove one label use `add_issue_labels` / `remove_issue_label` (gitea-label-issue).
- CHECK FIRST: `get_issue` for current values if state may have changed since your last read; state the intended change to the user before writing.

## add_issue_assignees / remove_issue_assignees (Gitea 1.27.0+)
- RULES: `index` accepts an issue OR a pull request number (PR #N == Issue #N). `assignees` is an array of usernames with repo access — add KEEPS current assignees, remove drops only the named ones. Unknown/unauthorized names fail 422.
- VERSION GATE: on servers below 1.27.0 both tools return an isError gate message — degrade to `update_issue`'s `assignees` field with the full desired set (confirm with the user that replaced assignees are intended).
