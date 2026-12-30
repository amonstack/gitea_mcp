---
name: gitea-configure
description: "Invoke to CONFIGURE / SET UP / FIX the Gitea connection — instance URL, token, or owner/repo discovery. Use when a tool fails with 401/403 (bad or missing token), when the user asks how to wire up gitea-mcp, or when baseUrl/owner/repo could not be auto-detected. When to use: configure, set up, or troubleshoot the Gitea connection (URL, token, owner/repo); 中文触发：配置/设置/修复 Gitea 连接、实例地址、令牌，或工具报 401/403、无权限. Do NOT invoke for normal issue/label/milestone work once the connection works."
---

# gitea-configure

## When to use

Trigger when the user asks to **configure / set up / fix the Gitea connection, instance URL, or token**, or any tool call fails with 401/403 — 中文请求如「配置 Gitea 连接」「令牌怎么设」「为什么报 401 没权限」也 MUST 走本 skill。

Diagnose and fix the Gitea connection. The server auto-discovers its config from the
project's git remotes; this skill is the fallback when that fails or the token is wrong.

## How gitea-mcp discovers config (no env vars required)

On start, the server reads `<cwd>/.git/config` and resolves in this order:

1. **baseUrl** — `GITEA_BASE_URL` env var; else the `GITEA_REPO_URL` repo URL's host; else
   derived from the selected remote's host.
   SSH remotes (`git@host:owner/repo`) resolve to `https://host`.
2. **owner / repo** — `GITEA_DEFAULT_OWNER` / `GITEA_DEFAULT_REPO` env vars; else the
   `GITEA_REPO_URL` repo URL's path; else from the
   selected remote's URL.
3. **Remote selection** — `upstream` remote first, falling back to `origin`, then any
   other remote. Both are surfaced in `resolve_repo` output (with embedded userinfo
   stripped from every echoed URL).

If the working directory has NO git remote and neither `GITEA_BASE_URL` nor
`GITEA_REPO_URL` is set, the server
starts in an **unconfigured** state — `tools/list` is available, but business tools
return `NotConfiguredError`. Use the `configure_gitea` tool to set the connection at
runtime (session-scoped, never persisted), or guide the user to restart from a cloned
repo / with env vars set.

## Token discovery chain (tried in order)

1. `GITEA_REPO_URL` — a self-contained credentialed clone URL
   (`https://<user>:<token>@<host>[:<port>]/<owner>/<repo>.git`) whose userinfo
   becomes the top-priority candidate when the URL points at the instance host.
2. `.git/config` — a `[gitea "<baseUrl>"]` section (read via
   `git config get --url=<baseUrl> gitea.token`), e.g.
   ```ini
   [gitea "https://gitea.example.com"]
       token = <your-token>
   ```
   A bare `[gitea]` section with `token = ...` is a fallback **bound to the
   startup host**: it applies only to the host resolved when the server
   started (`GITEA_BASE_URL` / `GITEA_REPO_URL` / the first git remote) — a
   runtime `configure_gitea` `base_url` switch to another host drops it.
3. `GITEA_TOKEN` env var — host-bound exactly like the bare `[gitea]`
   section: startup host only, never carried to a runtime base_url switch.
4. The credential git itself would use for the instance host, retrieved via
   `git credential fill` — this honors every configured credential helper,
   including OS keychains (`wincred` / `osxkeychain` / `libsecret`) and the
   store file (`~/.git-credentials`). If `gitea_status` reports
   `gitAvailable: false`, git could not be used at all — only the env sources
   (`GITEA_REPO_URL` / `GITEA_TOKEN`) remain; guide the user to install git
   (≥ 2.46) or set `GITEA_TOKEN` / `GITEA_REPO_URL`.
5. If none of the above yield a token, the server starts WITHOUT a token (anonymous). Public
   repos may be read; writes and private repos return 401 — that is the signal to help the
   user add a token via one of the sources above.

## Fix flow — when a tool returns 401 / 403

1. Confirm the instance: run `resolve_repo` (no args) and read its `baseUrl` and `remote`.
   If it throws, the cwd has no usable git remote — tell the user to run gitea-mcp from a
   cloned repo, or set `GITEA_BASE_URL` + `GITEA_TOKEN` (or a single `GITEA_REPO_URL`).
2. Ask the user to create a token at `<baseUrl>/user/settings/applications` (Gitea → Settings
   → Applications → Access Tokens). Capture the scopes they need: `issue`, `comment`,
   `label`, `milestone` (read+write). NEVER have the user paste a token into chat unless they
   explicitly choose to — prefer having them run a git command themselves.
3. Have the user store it so discovery finds it. Recommend, in priority order:
   - `git config --file=.git/config gitea.<baseUrl>.token "<token>"` (project-scoped;
     write the `<baseUrl>` WITHOUT quotes around it in the key — quoting the
     subsection creates a literal `"https://…"` section name that discovery
     can never match), or
   - store it as a git credential (any configured helper — e.g.
     `git credential approve`, or an OS-keychain helper), or
   - export `GITEA_TOKEN` (and `GITEA_BASE_URL`) in their MCP client config, or
     — when the user already holds a credentialed clone URL — set
     `GITEA_REPO_URL` to it (parsed in-memory, works without git, never echoed).
   `<baseUrl>` is the EXACT value `resolve_repo` reported (scheme + host, with port if any).
4. After the user stores the credential, call `configure_gitea` with the same `base_url`
   to trigger credential re-discovery — no restart needed. If the server started
   unconfigured, provide `base_url` (and optionally `username` for identity selection)
   in the same call — but note that an unconfigured start binds NO host, so that
   re-discovery picks up only the host-scoped sources: the token MUST live in a
   URL-scoped `[gitea "<baseUrl>"]` config section or git's credential store.
   `GITEA_TOKEN` and a bare `[gitea]` section are NOT picked up by a runtime
   `base_url` — for those, the user restarts the server with `GITEA_BASE_URL`
   (plus `GITEA_TOKEN`) set. Re-calling with the same `base_url` is the "I just
   added a git credential, refresh now" idiom.

## Never log the token

Tokens are secret. Do not echo, paste into notes, or include in issue/comment bodies. Pass
configuration values to the user as commands to run themselves; never print a token back.
