---
name: gitea-fork-repo
description: "Invoke to FORK a Gitea repository into the authenticated user's namespace (or into an `organization`), optionally renaming the fork with `name`. IDEMPOTENT: when the fork already exists, the existing fork is returned instead of a conflict error. When to use: fork a repository, create a personal/org copy to work in or to PR back upstream; 中文触发：fork 仓库、复刻/派生仓库、复制一份到我账号下. Do NOT invoke to rename or edit metadata of an existing repo (update_repo), to resolve an unknown target repo (gitea-resolve-repo), to manage the fork's branches (gitea-manage-branches), or to create/merge the pull request itself (gitea-create-pull / gitea-merge-pull)."
---

# gitea-fork-repo

## When to use

Trigger when the user asks to **fork a repository** — 中文请求如「fork 这个仓库」「复刻一份到我账号下」「派生一个仓库」也 MUST 走本 skill：先确认源仓库的 owner/repo 再 fork；对已存在的 fork 重复调用安全，返回已有 fork。

Create the authenticated user's (or an organization's) copy of a repo. Tools: `fork_repository`; locate the fork afterwards with `list_my_repos`; branch work is gitea-manage-branches.

## Prerequisites
- Resolve the SOURCE `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo). Never guess — forking the wrong repo copies the wrong code.
- When a git checkout has both `upstream` and `origin`, `resolve_repo` targets `upstream` first — that is usually the fork-worthy source. Confirm with the user when in doubt.
- The token must be allowed to create repositories in the target namespace (the authenticated user, or the `organization` passed). 403 means it cannot — check the token (gitea-configure).

## Flow
1. RESOLVE SOURCE: confirm `owner`/`repo` point at the repo to fork.
2. FORK: `fork_repository({ owner, repo, name?, organization? })`. Safe to re-run: an existing fork comes back instead of an error.
3. REPORT: give the user the fork's `full_name`, `clone_url` (HTTPS) and `ssh_url` from the returned JSON so they can `git clone` it. Cloning, committing and pushing are regular local git — outside MCP.

## fork_repository
- RULES: `owner`/`repo` identify the SOURCE repo. `name` renames the fork — on Gitea this changes the URL path; on GitLab it renames only the display name. `organization` forks into that org instead of the user's namespace.
- IDEMPOTENT: Gitea rejects a duplicate fork with 409 (422 on some versions); the tool then fetches the expected fork (`organization` or the authenticated user, `name` or the source repo name) and returns it. An existing fork is never overwritten — bringing it up to date with upstream is a separate push/merge, not this tool.
- ASYNC: Gitea MAY answer 202 while the fork is still being created server-side; the returned JSON can be a placeholder. If `clone_url`/`ssh_url` are absent, re-read the fork via `list_my_repos` and match on `full_name`.
- CHECK FIRST: source `owner`/`repo` correct; token may create repos in the target namespace.
- CHECK AFTER: the returned JSON carries `full_name`, `owner.login`, `clone_url`/`ssh_url` (Gitea) or `http_url_to_repo`/`ssh_url_to_repo` (GitLab), and `default_branch`. Note `owner.login` — cross-fork PRs need it.

## Downstream — contribute back from the fork
1. BRANCH in the fork: `create_branch({ owner: <forkOwner>, repo: <forkRepo>, new_branch_name, old_branch_name? })` — `old_branch_name` must be an existing branch name (tags and SHAs are rejected; defaults to the fork's default branch). Discovery, compare and deletion: gitea-manage-branches.
2. PUSH commits to the fork with regular git using the returned clone URLs.
3. CROSS-FORK PR on the UPSTREAM repo: `create_pull_request({ owner: <upstreamOwner>, repo, head: "<forkOwner>:<branch>", base })` — `head` MUST be `"owner:branch"` to point at the fork. Duplicate check and body template: gitea-create-pull; merging: gitea-merge-pull (IRREVERSIBLE — explicit user approval first).
