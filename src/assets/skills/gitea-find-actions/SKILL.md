---
name: gitea-find-actions
description: "Invoke to DISCOVER or READ Gitea Actions workflow runs — listing runs in one repo (filtered by status/branch/event/actor) or reading a single run's detail. When to use: list, find, check, or view workflow runs / CI / pipeline status or results; 中文触发：查看/列出/查询 Actions 运行记录、workflow、流水线、CI 状态与结果. Do NOT invoke to cancel (gitea-cancel-action), rerun (gitea-rerun-action), or to manage issues/pull requests."
---

# gitea-find-actions

## When to use

Trigger when the user asks to **list / check / view workflow runs or CI status** — 中文请求如「看下 CI 跑得怎么样」「列出最近的 workflow 运行」「这条流水线为什么失败」也 MUST 走本 skill。

Read-only Gitea Actions workflow run discovery. Tools: `list_action_runs`, `get_action_run`, plus per-job reads `list_workflow_jobs` (1.25.0+) and `get_workflow_job_logs` (1.24.0+).

## Prerequisites
- Resolve `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo). Never guess — wrong values 404 or silently target the wrong repo.
- Actions requires Gitea 1.20+ with Actions enabled; the rerun endpoints require Gitea 1.26.0+.
- Per-job reads are version-gated: `list_workflow_jobs` needs Gitea 1.25.0+, `get_workflow_job_logs` needs 1.24.0+. Check `gitea_status` → `serverVersion` first; when a tool answers with an isError gate message, degrade to the fallback named in that message (run-level `get_action_run`, or the run's `html_url` in the web UI for logs).

## Choose the tool
- LIST runs in one repo, filtered by status/branch/event/actor → `list_action_runs`.
- ONE run's full detail (status, conclusion, timestamps, actor) → `get_action_run`.
- The JOBS inside one run (per-job status/conclusion, runner, step states) → `list_workflow_jobs` (Gitea 1.25.0+).
- One job's raw LOG TEXT → `get_workflow_job_logs` (Gitea 1.24.0+).

## list_action_runs
- RULES: the response is a WRAPPER object `{ workflow_runs: [...], count: number }` — the runs live under `workflow_runs`, NOT at the top level. Paginate 1-based, `limit` <= 100. A page is final ONLY when `workflow_runs.length < limit`.
- FILTERS: `status` accepts pending, queued, waiting, in_progress, running, success, failure, skipped, cancelled. `actor` is the username that triggered the run. `event` is the trigger (push, pull_request, schedule, etc.). `head_sha` filters by commit.
- CHECK AFTER: if `workflow_runs.length === limit`, fetch the next page before treating the list as complete.

## get_action_run
- RULES: pass `runId` = the numeric run ID from `list_action_runs` or the Gitea web UI URL. Never confuse it with a workflow name, issue number, or job ID.
- NOTE: the response carries `status` (current state) and `conclusion` (final outcome, set only after completion). Check these before cancel (gitea-cancel-action) or rerun (gitea-rerun-action):
  - Cancel only valid on ACTIVE runs: status in (queued, waiting, in_progress, running, pending).
  - Rerun only valid on COMPLETED runs: status in (success, failure, cancelled, skipped).

## list_workflow_jobs (Gitea 1.25.0+)
- RULES: pass `runId`; paginate 1-based, `limit` <= 100, page until a page returns fewer than `limit`. The response is an ENVELOPE `{ total_count, jobs: [...] }`.
- Each job carries `id` (feed into `get_workflow_job_logs`), `name`, `status`/`conclusion`, `started_at`/`completed_at`, `runner_name`, and per-step states — the failure detail `get_action_run` does not show.
- VERSION GATE: on servers below 1.25.0 the tool answers with an isError gate message — degrade to run-level `get_action_run` only.
- `status` filter accepts queued, pending, in_progress, success, failure, skipped, cancelled.

## get_workflow_job_logs (Gitea 1.24.0+)
- RULES: pass `jobId` (NOT the run ID — job ids come from `list_workflow_jobs`). The response is the RAW LOG TEXT, not JSON.
- VERSION GATE: on servers below 1.24.0 the tool answers with an isError gate message — degrade by opening the run's `html_url` from `get_action_run` in the web UI.
- Logs can be long: quote the failing lines with step names rather than pasting the whole blob.
