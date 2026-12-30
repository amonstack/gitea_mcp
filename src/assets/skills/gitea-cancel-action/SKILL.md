---
name: gitea-cancel-action
description: "Invoke to CANCEL one active Gitea Actions workflow run. PARTIALLY DESTRUCTIVE — active jobs are killed and partial results discarded. The flow confirms the run is still active first, then cancels after user approval. When to use: cancel, stop, or abort an active/running Actions workflow run or CI job; 中文触发：取消/中止/停止正在运行的 workflow、流水线、CI、Actions 任务. Do NOT invoke to rerun (gitea-rerun-action), find/read runs (gitea-find-actions), or manage issues/pull requests."
---

# gitea-cancel-action

## When to use

Trigger when the user asks to **cancel / stop / abort a running workflow run, CI job, or pipeline** — 中文请求如「取消这次 workflow 运行」「停掉 CI」「中止流水线」也 MUST 走本 skill：先确认运行仍在进行，经用户批准后再取消。

Cancel one active Actions workflow run. PARTIALLY DESTRUCTIVE. Tools: `get_action_run`, `cancel_action_run`.

## Prerequisites
- Resolve `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo).
- Cancellation kills in-progress jobs; partial results and logs are NOT preserved. Always confirm the runId and the user's intent BEFORE calling `cancel_action_run`.
- If the user wants the run GONE (not just stopped): `delete_workflow_run` (Gitea 1.25.0+) removes the run, its jobs, and its logs IRREVERSIBLY — confirm explicitly, and prefer cancel for runs that may still be needed. On older servers it answers with an isError gate message; completed runs cannot be removed there, so say so and keep the run.
- Check `gitea_status` → `serverVersion` first when a version-gated tool is involved; gate messages name the required minimum and the fallback.

## Flow
1. CHECK STATUS: `get_action_run({ runId })` — verify the run is still ACTIVE (status is one of: queued, waiting, in_progress, running, pending). If the run has already completed (status is success, failure, cancelled, or skipped), STOP — cancelling a finished run returns an error.
2. CONFIRM: state the runId, display_title, current status, and how long it has been running, then ask the user for explicit approval.
3. CANCEL: `cancel_action_run({ runId })`.
4. VERIFY (optional): call `get_action_run({ runId })` again to confirm the conclusion is now "cancelled".

## cancel_action_run
- RULES: `runId` is the numeric run ID from list_action_runs or the Gitea web UI — never confuse it with a workflow name, issue number, or job ID.
- Only ACTIVE runs can be cancelled. Attempting to cancel a completed run returns an error.
- The API returns 204 No Content on success — the tool returns a text confirmation.
- CHECK FIRST: `get_action_run` (step 1) + user confirmation (step 2).
- CHECK AFTER: if it errors with 400/409, the run may have already completed — re-read `get_action_run` and do NOT retry blindly.
