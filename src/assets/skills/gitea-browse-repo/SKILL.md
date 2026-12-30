---
name: gitea-browse-repo
description: "Invoke to READ repository files / directories or SEARCH a repository's code through the Gitea contents and code-search APIs — no local clone needed. get_file_contents works on every supported Gitea version; search_code Requires Gitea >= 29.0.0. When to use: read a file, list a directory, inspect a symlink/submodule, read a file at a tag or branch, find where a symbol/string appears in the repo; 中文触发：读文件、看文件内容、列目录、看某个分支/标签下的文件、在仓库里搜代码、找某个字符串出现在哪些文件. Do NOT invoke for issues, pull requests, or wiki content (gitea-find-issues / gitea-find-pulls / gitea-write-wiki); do not use as a substitute for a local checkout when the user needs to edit files."
---

# gitea-browse-repo

## When to use

Trigger when the user asks to **read repository content** — 中文请求如「看看这个文件写了什么」「列一下 src 目录」「在 main 分支读这个文件」「仓库里哪里用到了这个函数」也 MUST 走本 skill。

Read files and directory listings, and search code across a repository, straight through the API. Tools: `get_file_contents`, `search_code`.

## Prerequisites
- Resolve `owner`+`repo`: pass explicitly, else `GITEA_DEFAULT_OWNER`/`GITEA_DEFAULT_REPO`, else `resolve_repo` (gitea-resolve-repo).
- `get_file_contents` has no version gate — it works on every supported Gitea version.
- `search_code` Requires Gitea >= 29.0.0 — call `gitea_status` FIRST and read `serverVersion`; an older server answers with a version-gate error instead of executing. Its fallback: search issue/PR text with `search_issues` or read files from a clone.
- No local clone is created; both tools are read-only.

## get_file_contents
- RULES: `filepath` is the in-repo path — a FILE path (`src/index.ts`) returns one entry with its `content` decoded to plain text; a DIRECTORY path (`src`) returns the entry list (name/path/type/size, no content); `ref` selects a branch, tag, or commit SHA and defaults to the default branch.
- CHECK FIRST: prefer listing the parent directory when unsure of an exact filename — a 404 means the path does not exist at `ref`, not that the tool failed.
- CHECK AFTER: `type` is `file` / `dir` / `symlink` / `submodule` — read `target` for symlinks and `submodule_git_url` for submodules instead of guessing. Large files may come back without `content`; use the entry's `download_url` in that case.
- PIPELINE: pair with `search_code` to locate files, then read the hits; pair with `compare_commits`/`list_pull_files` to see how content changed.

## search_code (Requires Gitea >= 29.0.0)
- Requires Gitea >= 29.0.0 — check `serverVersion` with `gitea_status` first; on older servers fall back to `search_issues` for issue/PR text or a local clone for code.
- RULES: searches ONE repository. `q` must be non-empty; all terms must occur in a file — `"exact phrases"` match verbatim, `/regexp/` matches by regex, and `path:DIR` restricts to a directory. Language and repository qualifiers are NOT supported. `ref` searches a branch/tag; the default is the default branch. Paginated (`page`/`limit`).
- CHECK FIRST: it is repo-scoped — for cross-repo hunts, repeat per repository rather than assuming a global search.
- CHECK AFTER: `total_count` and `items[].path` tell you where matches live; `text_matches` shows the matching lines. `incomplete_results: true` means the server stopped early — raise `limit` or narrow `q`. Then read the full file with `get_file_contents`.
