import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  GitLabClient,
  GitLabApiError,
  GitLabNotConfiguredError,
  GitLabTierError,
  GitLabUnsupportedError,
} from "../gitlab-client.js";
import type { CandidateCredential } from "../credentials.js";

interface FakeResponse {
  ok: boolean;
  status: number;
  statusText: string;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

function buildResponse(body: unknown, status = 200, statusText = "OK"): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body,
    text: async () => {
      if (body === undefined) return "";
      return typeof body === "string" ? body : JSON.stringify(body);
    },
  };
}

function stubFetch(response: FakeResponse) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function lastCall(fetchMock: ReturnType<typeof vi.fn>): { url: string; init: RequestInit } {
  const [url, init] = fetchMock.mock.calls[0];
  return { url: url as string, init: init as RequestInit };
}

function tokenCandidate(secret = "gl-token"): CandidateCredential {
  return { source: "env", secret, schemes: ["bearer"], status: "pending", nextSchemeIndex: 0 };
}

describe("GitLabClient", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // ── Constructor / configuration ──

  it("normalizes a trailing slash off the baseUrl", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example/", token: "t" });
    await client.listIssues({ owner: "o", repo: "r" });
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/issues");
  });

  it("strips embedded userinfo from the baseUrl so it never reaches status output (audit F3)", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://oauth2:gl-secret@gitlab.example/", token: "t" });
    await client.listIssues({ owner: "o", repo: "r" });
    // Requests go to the bare host; the credential in the URL userinfo is
    // dropped, not carried along or echoed.
    expect(lastCall(fetchMock).url).toBe("https://gitlab.example/api/v4/projects/o%2Fr/issues");
    expect(client.getBaseUrl()).toBe("https://gitlab.example");
    const statusBaseUrl = client.getCredentialStatus().baseUrl ?? "";
    expect(statusBaseUrl).not.toContain("gl-secret");
    expect(statusBaseUrl).not.toContain("oauth2:");
  });

  it("rejects a baseUrl with a non-http protocol", () => {
    expect(() => new GitLabClient({ baseUrl: "ftp://gitlab.example", token: "t" })).toThrow(
      "must use http or https",
    );
  });

  it("rejects an unparseable baseUrl without echoing the raw value (audit F3)", () => {
    const raw = "https://oauth2:gl-secret@not a url";
    expect(() => new GitLabClient({ baseUrl: raw, token: "t" })).toThrow("Invalid GitLab baseUrl");
    try {
      new GitLabClient({ baseUrl: raw, token: "t" });
    } catch (err) {
      // The parse-failure message must not carry the raw value: it cannot be
      // sanitized and may hold embedded credentials.
      expect((err as Error).message).not.toContain("gl-secret");
      expect((err as Error).message).not.toContain(raw);
    }
  });

  it("throws GitLabNotConfiguredError before any fetch when unconfigured", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({});
    await expect(client.getIssue("o", "r", 1)).rejects.toThrow(GitLabNotConfiguredError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the bearer token in the Authorization header", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "gl-secret" });
    await client.listIssues({ owner: "o", repo: "r" });
    const { init } = lastCall(fetchMock);
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer gl-secret");
  });

  it("sends no Authorization header when no candidates exist (anonymous)", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example" });
    await client.listIssues({ owner: "o", repo: "r" });
    expect((lastCall(fetchMock).init.headers as Record<string, string>)["Authorization"]).toBeUndefined();
  });

  it("never puts the token in the URL query string", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "gl-secret" });
    await client.listIssues({ owner: "o", repo: "r" });
    expect(lastCall(fetchMock).url).not.toContain("gl-secret");
    expect(lastCall(fetchMock).url).not.toContain("private_token");
    expect(lastCall(fetchMock).url).not.toContain("access_token");
  });

  it("throws with status and response body on error", async () => {
    stubFetch(buildResponse("not found", 404, "Not Found"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.getIssue("o", "r", 1)).rejects.toThrow("GitLab API error (404): not found");
  });

  it("returns undefined for 204 responses", async () => {
    stubFetch(buildResponse(undefined, 204, "No Content"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.deleteIssue("o", "r", 1)).resolves.toBeUndefined();
  });

  it("configure() replaces candidates with a fully reset state machine", async () => {
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "bad" });
    // Burn the initial candidate on a 401.
    stubFetch(buildResponse("401 Unauthorized", 401, "Unauthorized"));
    await expect(client.getIssue("o", "r", 1)).rejects.toThrow(GitLabApiError);
    expect(client.getCredentialStatus().candidates[0].status).toBe("exhausted");

    // configure() resets the state so the new candidate is retried.
    const fetchMock = stubFetch(buildResponse({ iid: 1 }));
    client.configure({ candidates: [tokenCandidate("good")] });
    await client.getIssue("o", "r", 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getCredentialStatus().activeIndex).toBe(0);
  });

  // ── Addressing: projects by URL-encoded path ──

  it("addresses projects by URL-encoded path", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listIssues({ owner: "my-group", repo: "my-project" });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/my-group%2Fmy-project/issues",
    );
  });

  // ── Issues ──

  it("list_issues maps state open→opened and forwards labels/pagination", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listIssues({ owner: "o", repo: "r", state: "open", labels: "a,b", page: 2, limit: 50 });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues?state=opened&labels=a%2Cb&page=2&per_page=50",
    );
  });

  it("list_issues omits the state filter for state=all", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listIssues({ owner: "o", repo: "r", state: "all" });
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/issues");
  });

  it("get_issue addresses the issue by project-scoped iid", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 5 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.getIssue("o", "r", 5);
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/issues/5");
  });

  it("create_issue posts title/description and resolves milestone", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 7 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createIssue({ owner: "o", repo: "r", title: "T", body: "B", milestone: 3 });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/issues");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      title: "T",
      description: "B",
      milestone_id: 3,
    });
  });

  it("create_issue resolves label IDs to GitLab label names", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: 11, name: "bug", color: "#ff0000" }]))
      .mockResolvedValueOnce(buildResponse({ iid: 7 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createIssue({ owner: "o", repo: "r", title: "T", labels: [11] });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      title: "T",
      labels: "bug",
    });
  });

  it("create_issue resolves assignee usernames through the project members API", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([{ id: 42, username: "alice" }, { id: 43, username: "alicia" }]),
      )
      .mockResolvedValueOnce(buildResponse({ iid: 7 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createIssue({ owner: "o", repo: "r", title: "T", assignee: "alice" });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/members/all?query=alice",
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      title: "T",
      assignee_id: 42,
    });
  });

  it("create_issue errors explicitly when an assignee is not a project member", async () => {
    stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.createIssue({ owner: "o", repo: "r", title: "T", assignee: "nobody" }),
    ).rejects.toThrow("assignee 'nobody' is not a member of project o/r");
  });

  it("create_issue errors explicitly when a label ID is unknown", async () => {
    stubFetch(buildResponse([{ id: 11, name: "bug", color: "#ff0000" }]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.createIssue({ owner: "o", repo: "r", title: "T", labels: [99] }),
    ).rejects.toThrow("label id 99 not found in project o/r");
  });

  it("update_issue maps state to state_event (closed→close, open→reopen)", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 5 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.updateIssue({ owner: "o", repo: "r", index: 5, state: "closed" });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/issues/5");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ state_event: "close" });
  });

  it("update_issue rejects an empty change set without fetching", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.updateIssue({ owner: "o", repo: "r", index: 5 })).rejects.toThrow(
      "GitLab issue updates require at least one field to change",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("delete_issue sends DELETE to the iid-addressed path", async () => {
    const fetchMock = stubFetch(buildResponse(undefined, 204));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.deleteIssue("o", "r", 5);
    const { init } = lastCall(fetchMock);
    expect(init.method).toBe("DELETE");
  });

  it("search_issues queries the global search API with scope=issues", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.searchIssues({ query: "leak", state: "open", page: 1, limit: 20 });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/search?scope=issues&search=leak&state=opened&page=1&per_page=20",
    );
  });

  it("search_issues with type=pulls searches merge requests", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.searchIssues({ query: "leak", type: "pulls" });
    expect(lastCall(fetchMock).url).toContain("scope=merge_requests");
  });

  it("search_issues requires a query on GitLab", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.searchIssues({})).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("search_issues rejects the labels filter (no GitLab counterpart)", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.searchIssues({ query: "x", labels: "a" })).rejects.toThrow(
      GitLabUnsupportedError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Comments (issue notes) ──

  it("list_comments requests oldest-first ordering (Gitea parity)", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listComments("o", "r", 5);
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues/5/notes?sort=asc&order_by=created_at",
    );
  });

  it("create_comment posts the note body", async () => {
    const fetchMock = stubFetch(buildResponse({ id: 9 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createComment("o", "r", 5, "hello");
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/issues/5/notes");
    expect(JSON.parse(init.body as string)).toEqual({ body: "hello" });
  });

  it("update_comment / delete_comment have no GitLab counterpart", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.updateComment("o", "r", 9, "x")).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.deleteComment("o", "r", 9)).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Issue attachments (no GitLab counterpart) ──

  it("attachment tools report a typed unsupported error", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const file = { data: new Uint8Array(new ArrayBuffer(1)), name: "f.txt" };
    await expect(client.createIssueAttachment("o", "r", 1, file)).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.listIssueAttachments("o", "r", 1)).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.getIssueAttachment("o", "r", 1, 2)).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.editIssueAttachment("o", "r", 1, 2, "n")).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.deleteIssueAttachment("o", "r", 1, 2)).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.createIssueCommentAttachment("o", "r", 9, file)).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Labels ──

  it("label CRUD uses /projects/:id/labels and renames via new_name", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([]))
      .mockResolvedValueOnce(buildResponse({ id: 1 }))
      .mockResolvedValueOnce(buildResponse({ id: 1, name: "renamed" }))
      .mockResolvedValueOnce(buildResponse(undefined, 204));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listLabels("o", "r", 2, 50);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/labels?page=2&per_page=50",
    );
    await client.createLabel({ owner: "o", repo: "r", name: "l", color: "#ff0000" });
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/labels");
    await client.updateLabel({ owner: "o", repo: "r", id: 1, name: "renamed", description: "d" });
    expect(fetchMock.mock.calls[2][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/labels/1");
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({
      new_name: "renamed",
      description: "d",
    });
    await client.deleteLabel("o", "r", 1);
    expect(fetchMock.mock.calls[3][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/labels/1");
  });

  it("update_label requires a name or color on GitLab", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.updateLabel({ owner: "o", repo: "r", id: 1, description: "only" }),
    ).rejects.toThrow("GitLab label updates require at least a new name or a color");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("add_issue_labels issues add_labels with the new names only", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: ["a"] }))
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: ["a", "b"] }))
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: ["a", "b"] }))
      .mockResolvedValueOnce(
        buildResponse([
          { id: 1, name: "a", color: "#111111" },
          { id: 2, name: "b", color: "#222222" },
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.addIssueLabels("o", "r", 5, ["a", "b"]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ add_labels: "b" });
    expect(result).toEqual([
      { id: 1, name: "a", color: "#111111" },
      { id: 2, name: "b", color: "#222222" },
    ]);
  });

  it("add_issue_labels skips the write when nothing is new", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: ["a"] }))
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: ["a"] }))
      .mockResolvedValueOnce(buildResponse([{ id: 1, name: "a", color: "#111111" }]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.addIssueLabels("o", "r", 5, ["a"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result).toEqual([{ id: 1, name: "a", color: "#111111" }]);
  });

  it("remove_issue_label translates the label ID to a name-based removal", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: 7, name: "bug", color: "#ff0000" }]))
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: ["bug", "x"] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeIssueLabel("o", "r", 5, 7);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ remove_labels: "bug" });
  });

  it("replace_issue_labels writes the full comma-separated set", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: ["x"] }))
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: ["x", "y"] }))
      .mockResolvedValueOnce(buildResponse([
        { id: 1, name: "x", color: "#111111" },
        { id: 2, name: "y", color: "#222222" },
      ]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.replaceIssueLabels("o", "r", 5, ["x", "y"]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({ labels: "x,y" });
    expect(result).toHaveLength(2);
  });

  it("clear_issue_labels writes an empty labels string", async () => {
    const fetchMock = stubFetch(buildResponse(undefined, 204));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.clearIssueLabels("o", "r", 5);
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({ labels: "" });
  });

  // ── Milestones ──

  it("milestones are addressed by milestone_id and map open→active", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([]))
      .mockResolvedValueOnce(buildResponse({ id: 12 }))
      .mockResolvedValueOnce(buildResponse({ id: 13 }))
      .mockResolvedValueOnce(buildResponse({ id: 12 }))
      .mockResolvedValueOnce(buildResponse(undefined, 204));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });

    await client.listMilestones("o", "r", "open", 1, 20);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/milestones?state=active&page=1&per_page=20",
    );

    await client.getMilestone("o", "r", 12);
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/milestones/12");

    await client.createMilestone({ owner: "o", repo: "r", title: "v1", due_on: "2026-03-11T03:45:40Z" });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({
      title: "v1",
      due_date: "2026-03-11",
    });

    await client.updateMilestone({ owner: "o", repo: "r", id: 12, state: "open" });
    expect(fetchMock.mock.calls[3][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/milestones/12");
    expect(JSON.parse(fetchMock.mock.calls[3][1].body as string)).toEqual({ state_event: "activate" });

    await client.deleteMilestone("o", "r", 12);
    expect(fetchMock.mock.calls[4][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/milestones/12");
  });

  it("update_milestone rejects an empty change set", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.updateMilestone({ owner: "o", repo: "r", id: 1 })).rejects.toThrow(
      "GitLab milestone updates require at least one field to change",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Topics ──

  it("topics read/modify/write the project attribute", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t1"] })) // listTopics read
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t2", "t1"] })) // replaceTopics write
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t1"] })) // addTopic read
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t2", "t1"] })) // addTopic write
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t2", "t1"] })) // removeTopic read
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t1"] })) // removeTopic write
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t1"] })) // absent-topic read
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t1"] })); // absent-topic write
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });

    await expect(client.listTopics({ owner: "o", repo: "r" })).resolves.toEqual({ topics: ["t1"] });
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr");

    await expect(client.replaceTopics({ owner: "o", repo: "r", topics: ["t2", "t1"] })).resolves.toEqual({
      topics: ["t2", "t1"],
    });

    await client.addTopic("o", "r", "t2");
    expect(JSON.parse(fetchMock.mock.calls[3][1].body as string)).toEqual({ topics: ["t1", "t2"] });

    await client.removeTopic("o", "r", "t2");
    expect(JSON.parse(fetchMock.mock.calls[5][1].body as string)).toEqual({ topics: ["t1"] });

    // Removing an absent topic rewrites the unchanged set (idempotent write).
    await client.removeTopic("o", "r", "missing");
    expect(JSON.parse(fetchMock.mock.calls[7][1].body as string)).toEqual({ topics: ["t1"] });
  });

  it("add_topic is a no-op when the topic already exists", async () => {
    const fetchMock = stubFetch(buildResponse({ id: 1, topics: ["t1"] }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.addTopic("o", "r", "t1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ── Repository ──

  it("update_repo maps name/description/default_branch onto PUT /projects/:id", async () => {
    const fetchMock = stubFetch(buildResponse({ id: 1 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.updateRepo({ owner: "o", repo: "r", description: "d", default_branch: "main" });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr");
    expect(JSON.parse(init.body as string)).toEqual({ description: "d", default_branch: "main" });
  });

  it("update_repo rejects website/private (no GitLab boolean/tri-state mapping)", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.updateRepo({ owner: "o", repo: "r", website: "https://x" })).rejects.toThrow(
      GitLabUnsupportedError,
    );
    await expect(client.updateRepo({ owner: "o", repo: "r", private: true })).rejects.toThrow(
      GitLabUnsupportedError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("list_my_repos lists accessible projects", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listMyRepos(1, 20);
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects?page=1&per_page=20");
  });

  // ── Merge requests ──

  it("merge requests are addressed by iid and sort maps to order_by/sort", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listPullRequests({ owner: "o", repo: "r", state: "open", sort: "oldest", labels: "a" });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests?state=opened&labels=a&order_by=created_at&sort=asc",
    );
  });

  it("list_pull_requests always sends an explicit state (defaults to opened)", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listPullRequests({ owner: "o", repo: "r" });
    // Mirrors the Gitea client: Gitea 29.0 changed its list default from all
    // to open (go-gitea/gitea#40078), so both platforms filter identically.
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests?state=opened");
  });

  it("list_pull_requests rejects sort values GitLab cannot order by", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.listPullRequests({ owner: "o", repo: "r", sort: "mostcomment" }),
    ).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("list_pull_requests rejects the milestone filter (title-based on GitLab)", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.listPullRequests({ owner: "o", repo: "r", milestone: 3 }),
    ).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("create_pull_request maps head/base onto source_branch/target_branch", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 9 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createPullRequest({ owner: "o", repo: "r", title: "T", head: "f", base: "main" });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests");
    expect(JSON.parse(init.body as string)).toEqual({
      source_branch: "f",
      target_branch: "main",
      title: "T",
    });
  });

  it("merge_pull_request PUTs the merge endpoint (squash for Do=squash, sha pass-through)", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 9, state: "merged" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.mergePullRequest({
      owner: "o",
      repo: "r",
      index: 9,
      Do: "squash",
      MergeMessageField: "msg",
      SHA: "abc",
    });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/merge");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      squash: true,
      merge_commit_message: "msg",
      squash_commit_message: "msg",
      sha: "abc",
    });
  });

  it("merge_pull_request rejects rebase strategies (no atomic rebase+merge on GitLab)", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.mergePullRequest({ owner: "o", repo: "r", index: 9, Do: "rebase" }),
    ).rejects.toThrow(GitLabUnsupportedError);
    await expect(
      client.mergePullRequest({ owner: "o", repo: "r", index: 9, Do: "rebase-merge" }),
    ).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is_pull_merged reflects GitLab state === merged", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ iid: 9, state: "merged" }))
      .mockResolvedValueOnce(buildResponse({ iid: 9, state: "opened" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.isPullMerged("o", "r", 9)).resolves.toBe(true);
    await expect(client.isPullMerged("o", "r", 9)).resolves.toBe(false);
  });

  it("MR commits and diffs use the iid-addressed endpoints", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([]))
      .mockResolvedValueOnce(buildResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listPullCommits("o", "r", 9, 1, 20);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/commits?page=1&per_page=20",
    );
    await client.listPullFiles("o", "r", 9);
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/diffs",
    );
  });

  // ── Branches ──

  it("listBranches lists repository branches with pagination", async () => {
    const fetchMock = stubFetch(buildResponse([{ name: "main" }]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.listBranches({ owner: "o", repo: "r", page: 1, limit: 30 });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/repository/branches?page=1&per_page=30",
    );
    expect(lastCall(fetchMock).init.method).toBe("GET");
    expect(result).toEqual([{ name: "main" }]);
  });

  it("getBranch URL-encodes a slash-containing branch name", async () => {
    const fetchMock = stubFetch(buildResponse({ name: "feature/login-flow" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.getBranch("o", "r", "feature/login-flow");
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/repository/branches/feature%2Flogin-flow",
    );
    expect(lastCall(fetchMock).init.method).toBe("GET");
    expect(result).toEqual({ name: "feature/login-flow" });
  });

  it("getBranch propagates 404 for a missing branch", async () => {
    stubFetch(buildResponse("{\"message\":\"404 Branch Not Found\"}", 404, "Not Found"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const err: GitLabApiError = await client.getBranch("o", "r", "nope").then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(GitLabApiError);
    expect(err.status).toBe(404);
  });

  it("createBranch posts branch and ref", async () => {
    const fetchMock = stubFetch(buildResponse({ name: "release-1" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.createBranch({
      owner: "o", repo: "r", new_branch_name: "release-1", old_branch_name: "main",
    });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/repository/branches");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ branch: "release-1", ref: "main" });
    expect(result).toEqual({ name: "release-1" });
  });

  it("createBranch resolves the project default branch when the source ref is omitted", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ default_branch: "main" }))
      .mockResolvedValueOnce(buildResponse({ name: "release-1" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createBranch({ owner: "o", repo: "r", new_branch_name: "release-1" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr");
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/repository/branches",
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      branch: "release-1",
      ref: "main",
    });
  });

  it("deleteBranch sends DELETE to the encoded branch path", async () => {
    const fetchMock = stubFetch(buildResponse(undefined, 204));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.deleteBranch("o", "r", "feature/login-flow");
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/repository/branches/feature%2Flogin-flow",
    );
    expect(lastCall(fetchMock).init.method).toBe("DELETE");
    expect(result).toBeUndefined();
  });

  it("deleteBranch propagates the protected-branch 403", async () => {
    stubFetch(
      buildResponse("{\"message\":\"protected branch\"}", 403, "Forbidden"),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const err: GitLabApiError = await client.deleteBranch("o", "r", "main").then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(GitLabApiError);
    expect(err.status).toBe(403);
  });

  it("compareCommits maps base/head to the from/to query params", async () => {
    const fetchMock = stubFetch(
      buildResponse({ commit: {}, commits: [], compare_same_ref: false }),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.compareCommits({ owner: "o", repo: "r", base: "main", head: "feature" });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/repository/compare?from=main&to=feature",
    );
    expect(result).toEqual({ commit: {}, commits: [], compare_same_ref: false });
  });

  it("compareCommits URL-encodes slash-containing refs in the query", async () => {
    const fetchMock = stubFetch(buildResponse({ commits: [] }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.compareCommits({ owner: "o", repo: "r", base: "release/1.0", head: "feature/x" });
    // URLSearchParams encodes '/' as %2F within query values.
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/repository/compare?from=release%2F1.0&to=feature%2Fx",
    );
  });

  // ── Pull request reviews (GitLab approximation) ──

  it("list_pull_reviews merges approvals and non-system notes into review entries", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse({
          approved: true,
          approvals_required: 1,
          approvals_left: 0,
          approved_by: [{ user: { id: 7, username: "alice" } }],
        }),
      )
      .mockResolvedValueOnce(
        buildResponse([
          { id: 11, body: "looks good", author: { id: 7, username: "alice" }, system: false, created_at: "2026-01-02T00:00:00Z" },
          { id: 12, body: "alice approved this merge request", author: { id: 1, username: "root" }, system: true },
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const reviews = await client.listPullReviews({ owner: "o", repo: "r", index: 9 });
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/approvals");
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/notes?sort=asc&order_by=created_at",
    );
    // The approval becomes an APPROVED review keyed by the approver's user ID;
    // the system note is excluded, the regular note becomes a COMMENT review.
    expect(reviews).toEqual([
      { id: 7, user: { id: 7, username: "alice" }, state: "APPROVED", body: "", official: true, comments_count: 0 },
      { id: 11, user: { id: 7, username: "alice" }, state: "COMMENT", body: "looks good", comments_count: 0, submitted_at: "2026-01-02T00:00:00Z" },
    ]);
  });

  it("list_pull_reviews forwards pagination to the notes page", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ approved_by: [] }))
      .mockResolvedValueOnce(buildResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listPullReviews({ owner: "o", repo: "r", index: 9, page: 2, limit: 25 });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/notes?sort=asc&order_by=created_at&page=2&per_page=25",
    );
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/approvals");
  });

  it("get_pull_review reads the merge-request note with that id", async () => {
    const fetchMock = stubFetch(buildResponse({ id: 33, body: "please fix", author: { id: 7 } }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const review = await client.getPullReview("o", "r", 9, 33);
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/notes/33");
    expect(review).toEqual({ id: 33, user: { id: 7 }, state: "COMMENT", body: "please fix" });
  });

  it("create_pull_review APPROVE calls the approve API and posts the body as a note", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ approved: true, approved_by: [{ user: { id: 42, username: "me" } }] }))
      .mockResolvedValueOnce(buildResponse({ id: 51, body: "LGTM", author: { id: 42 } }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const review = await client.createPullReview({ owner: "o", repo: "r", index: 9, event: "APPROVE", body: "LGTM" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/approve");
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/notes");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ body: "LGTM" });
    expect(review).toEqual({
      id: 42,
      user: { id: 42, username: "me" },
      state: "APPROVED",
      body: "LGTM",
      official: true,
      comments_count: 0,
    });
  });

  it("create_pull_review APPROVE without a body skips the note", async () => {
    const fetchMock = vi.fn().mockResolvedValue(buildResponse({ approved_by: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const review = await client.createPullReview({ owner: "o", repo: "r", index: 9, event: "APPROVE" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(review).toEqual({ id: 0, state: "APPROVED", body: "", official: true, comments_count: 0 });
  });

  it("create_pull_review REQUEST_CHANGES posts a note then unapproves (403 tolerated)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ id: 61, body: "needs work", author: { id: 9 } }))
      .mockResolvedValueOnce(buildResponse("403 Forbidden", 403, "Forbidden"));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const review = await client.createPullReview({ owner: "o", repo: "r", index: 9, event: "REQUEST_CHANGES", body: "needs work" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/notes");
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/unapprove");
    expect(review).toEqual({ id: 61, user: { id: 9 }, state: "REQUEST_CHANGES", body: "needs work", comments_count: 0 });
  });

  it("create_pull_review REQUEST_CHANGES rethrows non-403/404 unapprove errors", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ id: 61, body: "needs work", author: { id: 9 } }))
      .mockResolvedValueOnce(buildResponse("boom", 500, "Internal Server Error"));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.createPullReview({ owner: "o", repo: "r", index: 9, event: "REQUEST_CHANGES", body: "needs work" }),
    ).rejects.toThrow(GitLabApiError);
  });

  it("create_pull_review COMMENT posts a plain note", async () => {
    const fetchMock = stubFetch(buildResponse({ id: 71, body: "fyi", author: { id: 3 } }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const review = await client.createPullReview({ owner: "o", repo: "r", index: 9, event: "COMMENT", body: "fyi" });
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/notes");
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({ body: "fyi" });
    expect(review).toEqual({ id: 71, user: { id: 3 }, state: "COMMENT", body: "fyi", comments_count: 0 });
  });

  it("create_pull_review COMMENT without body or line comments is a typed 400", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.createPullReview({ owner: "o", repo: "r", index: 9, event: "COMMENT" }),
    ).rejects.toThrow(GitLabApiError);
    // Client-side validation: nothing reaches the network.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("create_pull_review anchors line comments as discussions via the MR diff refs", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse({ iid: 9, diff_refs: { base_sha: "base", start_sha: "start", head_sha: "head" } }),
      )
      .mockResolvedValueOnce(buildResponse({ id: "d1", notes: [{ id: 81, body: "c1" }] }))
      .mockResolvedValueOnce(buildResponse({ id: "d2", notes: [{ id: 82, body: "c2" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const review = await client.createPullReview({
      owner: "o",
      repo: "r",
      index: 9,
      event: "COMMENT",
      comments: [
        { path: "src/a.ts", line: 12, body: "c1" },
        { path: "src/b.ts", line: 3, side: "old", body: "c2" },
      ],
    });
    // The MR itself is read first for the diff SHAs the position needs.
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9");
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      body: "c1",
      position: {
        position_type: "text",
        base_sha: "base",
        start_sha: "start",
        head_sha: "head",
        old_path: "src/a.ts",
        new_path: "src/a.ts",
        new_line: 12,
      },
    });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({
      body: "c2",
      position: {
        position_type: "text",
        base_sha: "base",
        start_sha: "start",
        head_sha: "head",
        old_path: "src/b.ts",
        new_path: "src/b.ts",
        old_line: 3,
      },
    });
    expect(review).toEqual({ id: 0, state: "COMMENT", body: "", comments_count: 2 });
  });

  it("create_pull_review rejects line comments when the MR has no diff_refs", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 9, diff_refs: null }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.createPullReview({
        owner: "o",
        repo: "r",
        index: 9,
        event: "COMMENT",
        comments: [{ path: "a.ts", line: 1, body: "x" }],
      }),
    ).rejects.toThrow(/diff_refs/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("update_pull_review PUTs the merge-request note body", async () => {
    const fetchMock = stubFetch(
      buildResponse({ id: 33, body: "reworded", author: { id: 7 }, created_at: "2026-01-02T00:00:00Z" }),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const review = await client.updatePullReview({
      owner: "o", repo: "r", index: 9, id: 33, body: "reworded",
    });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/notes/33");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ body: "reworded" });
    expect(review).toEqual({
      id: 33,
      user: { id: 7 },
      state: "COMMENT",
      body: "reworded",
      submitted_at: "2026-01-02T00:00:00Z",
    });
  });

  it("resolve_review_comment locates the wrapping discussion and flips resolved=true", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([
          { id: "d0", notes: [{ id: 30, body: "other" }] },
          { id: "d1", notes: [{ id: 31, body: "thread" }] },
        ]),
      )
      .mockResolvedValueOnce(buildResponse(undefined, 200));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.resolveReviewComment({
      owner: "o", repo: "r", index: 9, id: 31, resolved: true,
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions?per_page=100&page=1",
    );
    const [resolveUrl, resolveInit] = fetchMock.mock.calls[1];
    expect(resolveUrl).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions/d1?resolved=true",
    );
    expect((resolveInit as RequestInit).method).toBe("PUT");
    expect(result).toBeUndefined();
  });

  it("resolve_review_comment sends resolved=false to un-resolve", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: "d1", notes: [{ id: 31, body: "thread" }] }]))
      .mockResolvedValueOnce(buildResponse(undefined, 200));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.resolveReviewComment({ owner: "o", repo: "r", index: 9, id: 31, resolved: false });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions/d1?resolved=false",
    );
  });

  it("resolve_review_comment encodes a special-character discussion id into the resolve URL", async () => {
    // The discussion id is an API-returned value; `/`, `?` and `#` in it must
    // stay inside the path segment instead of rewriting the request URL.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([{ id: "abc/123?x=1#frag", notes: [{ id: 31, body: "thread" }] }]),
      )
      .mockResolvedValueOnce(buildResponse(undefined, 200));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.resolveReviewComment({ owner: "o", repo: "r", index: 9, id: 31, resolved: true });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions/abc%2F123%3Fx%3D1%23frag?resolved=true",
    );
  });

  it("resolve_review_comment pages discussions and fails typed 404 for an unknown note", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: `d${i}`,
      notes: [{ id: 1000 + i, body: "x" }],
    }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse(fullPage))
      .mockResolvedValueOnce(buildResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.resolveReviewComment({ owner: "o", repo: "r", index: 9, id: 999, resolved: true }),
    ).rejects.toThrow(GitLabApiError);
    // The second page was fetched before the typed 404; no resolve request went out.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions?per_page=100&page=2",
    );
  });

  it("reply_review_comment posts into the wrapping discussion and reads the note", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: "d1", notes: [{ id: 31, body: "thread" }] }]))
      .mockResolvedValueOnce(buildResponse({ id: 77, body: "fixed", author: { id: 5 }, created_at: "2026-02-03T00:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const comment = await client.replyReviewComment({
      owner: "o", repo: "r", index: 9, id: 31, body: "fixed",
    });
    const [replyUrl, replyInit] = fetchMock.mock.calls[1];
    expect(replyUrl).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions/d1/notes",
    );
    expect((replyInit as RequestInit).method).toBe("POST");
    expect(JSON.parse((replyInit as RequestInit).body as string)).toEqual({ body: "fixed" });
    expect(comment).toEqual({
      id: 77,
      body: "fixed",
      user: { id: 5 },
      path: "",
      created_at: "2026-02-03T00:00:00Z",
    });
  });

  it("reply_review_comment encodes a special-character discussion id into the reply URL", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([{ id: "abc/123?x=1#frag", notes: [{ id: 31, body: "thread" }] }]),
      )
      .mockResolvedValueOnce(
        buildResponse({ id: 77, body: "fixed", author: { id: 5 }, created_at: "2026-02-03T00:00:00Z" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.replyReviewComment({ owner: "o", repo: "r", index: 9, id: 31, body: "fixed" });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions/abc%2F123%3Fx%3D1%23frag/notes",
    );
  });

  it("reply_review_comment tolerates a discussion-shaped response", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: "d1", notes: [{ id: 31, body: "thread" }] }]))
      .mockResolvedValueOnce(
        buildResponse({ id: "d1", notes: [{ id: 31, body: "thread" }, { id: 78, body: "also fixed", author: { id: 5 } }] }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const comment = await client.replyReviewComment({
      owner: "o", repo: "r", index: 9, id: 31, body: "also fixed",
    });
    expect(comment).toEqual({ id: 78, body: "also fixed", user: { id: 5 }, path: "", created_at: undefined });
  });

  it("reply_review_comment fails typed on an empty (204) reply response", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: "d1", notes: [{ id: 31, body: "thread" }] }]))
      .mockResolvedValueOnce(buildResponse(undefined, 204));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.replyReviewComment({ owner: "o", repo: "r", index: 9, id: 31, body: "x" }),
    ).rejects.toThrow(GitLabApiError);
  });

  it("reply_review_comment fails typed when the discussion response carries no notes", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: "d1", notes: [{ id: 31, body: "thread" }] }]))
      .mockResolvedValueOnce(buildResponse({ id: "d1", notes: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    // The typed error carries context — never a native "Cannot use 'in' operator".
    await expect(
      client.replyReviewComment({ owner: "o", repo: "r", index: 9, id: 31, body: "x" }),
    ).rejects.toThrow(/produced no note/);
  });

  it("list_pull_review_comments flattens discussions into the shared comment shape", async () => {
    const fetchMock = stubFetch(
      buildResponse([
        {
          id: "d1",
          notes: [{ id: 31, body: "thread starter", author: { id: 7 }, path: "src/a.ts", created_at: "2026-01-01T00:00:00Z" }],
        },
        {
          id: "d2",
          notes: [
            { id: 99, body: "system note", author: { id: 1 }, system: true },
            { id: 32, body: "reply", author: { id: 5 }, created_at: "2026-01-02T00:00:00Z" },
          ],
        },
      ]),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const comments = await client.listPullReviewComments({ owner: "o", repo: "r", index: 9 });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions?per_page=100&page=1",
    );
    // System notes are audit-trail entries, not review comments — excluded.
    expect(comments).toEqual([
      { id: 31, body: "thread starter", user: { id: 7 }, path: "src/a.ts", created_at: "2026-01-01T00:00:00Z", updated_at: undefined },
      { id: 32, body: "reply", user: { id: 5 }, path: "", created_at: "2026-01-02T00:00:00Z", updated_at: undefined },
    ]);
  });

  it("list_pull_review_comments pages until a short page and honors page/limit", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: `d${i}`,
      notes: [{ id: i + 1, body: "x", author: { id: 1 } }],
    }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse(fullPage))
      .mockResolvedValueOnce(buildResponse([{ id: "dz", notes: [{ id: 500, body: "last", author: { id: 2 } }] }]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const comments = await client.listPullReviewComments({ owner: "o", repo: "r", index: 9, page: 2, limit: 25 });
    // The caller's page/limit drive the discussion paging, which stops after
    // the first short page.
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions?per_page=25&page=2",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(comments.map((c) => c.id)).toContain(500);
    expect(comments).toHaveLength(101);
  });

  it("list_pull_review_comments returns [] for a merge request without discussions", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const comments = await client.listPullReviewComments({ owner: "o", repo: "r", index: 9 });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions?per_page=100&page=1",
    );
    expect(comments).toEqual([]);
  });

  // ── Pipelines (Actions group) ──

  it("list_action_runs lists pipelines (plural) and wraps the response", async () => {
    const fetchMock = stubFetch(buildResponse([{ id: 1, status: "success" }, { id: 2, status: "failed" }]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.listActionRuns({
      owner: "o",
      repo: "r",
      branch: "main",
      actor: "alice",
      head_sha: "abc",
      page: 1,
      limit: 20,
    });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/pipelines?ref=main&username=alice&sha=abc&page=1&per_page=20",
    );
    expect(result.workflow_runs).toHaveLength(2);
    expect(result.count).toBe(2);
  });

  it("pipeline create/retry/cancel use their documented endpoints", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ id: 5 }))
      .mockResolvedValueOnce(buildResponse({ id: 5, status: "running" }))
      .mockResolvedValueOnce(buildResponse({ id: 5, status: "canceled" }))
      .mockResolvedValueOnce(buildResponse({ id: 5, status: "running" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });

    await client.getActionRun("o", "r", 5);
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/pipelines/5");

    await client.cancelActionRun("o", "r", 5);
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/pipelines/5/cancel");
    expect(fetchMock.mock.calls[1][1].method).toBe("POST");

    await client.rerunActionRun("o", "r", 5);
    expect(fetchMock.mock.calls[2][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/pipelines/5/retry");
  });

  it("rerun_action_run_failed_jobs has no GitLab counterpart", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.rerunActionRunFailedJobs("o", "r", 5)).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Issue assignees (bulk add/remove) ──

  it("addIssueAssignees resolves member IDs and PUTs add_assignee_ids", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: 42, username: "alice" }]))
      .mockResolvedValueOnce(buildResponse([{ id: 43, username: "bob" }]))
      .mockResolvedValueOnce(buildResponse({ iid: 7, assignees: [{ id: 42 }, { id: 43 }] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.addIssueAssignees("o", "r", 7, ["alice", "bob"]);
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/members/all?query=alice");
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/members/all?query=bob");
    expect(fetchMock.mock.calls[2][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/issues/7");
    expect(fetchMock.mock.calls[2][1].method).toBe("PUT");
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({ add_assignee_ids: [42, 43] });
    expect(result).toEqual({ iid: 7, assignees: [{ id: 42 }, { id: 43 }] });
  });

  it("removeIssueAssignees PUTs remove_assignee_ids", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: 42, username: "alice" }]))
      .mockResolvedValueOnce(buildResponse({ iid: 7, assignees: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeIssueAssignees("o", "r", 7, ["alice"]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ remove_assignee_ids: [42] });
  });

  it("addIssueAssignees errors explicitly when a username is not a project member", async () => {
    stubFetch(buildResponse([{ id: 42, username: "someone-else" }]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.addIssueAssignees("o", "r", 7, ["nobody"])).rejects.toThrow(
      "assignee 'nobody' is not a member of project o/r",
    );
  });

  // ── Pipeline jobs / trace / delete (Actions deepening mirrors) ──

  it("listWorkflowJobs lists the pipeline's jobs and wraps them with total_count", async () => {
    const jobs = [{ id: 11, name: "build", status: "success" }, { id: 12, name: "test", status: "failed" }];
    const fetchMock = stubFetch(buildResponse(jobs));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.listWorkflowJobs({ owner: "o", repo: "r", runId: 5, status: "failed", page: 2, limit: 50 });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/pipelines/5/jobs?scope%5B%5D=failed&page=2&per_page=50",
    );
    expect(result.total_count).toBe(2);
    expect(result.jobs).toEqual(jobs);
  });

  it("listWorkflowJobs omits the query when no filters", async () => {
    const fetchMock = stubFetch(buildResponse([{ id: 11 }]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listWorkflowJobs({ owner: "o", repo: "r", runId: 5 });
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/pipelines/5/jobs");
  });

  it("getWorkflowJobLogs returns the raw trace text (not JSON-parsed)", async () => {
    const trace = "Job started 2026-01-01\n$ npm test\nall green\n";
    const fetchMock = stubFetch(buildResponse(trace));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.getWorkflowJobLogs("o", "r", 88);
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/jobs/88/trace");
    expect(result).toBe(trace);
  });

  it("deleteWorkflowRun DELETEs the pipeline", async () => {
    const fetchMock = stubFetch(buildResponse(undefined, 202));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.deleteWorkflowRun("o", "r", 5);
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/pipelines/5");
    expect(init.method).toBe("DELETE");
  });

  // ── Releases (tag_name addressing) ──

  it("releases are addressed by URL-encoded tag_name", async () => {
    const fetchMock = stubFetch(buildResponse({ tag_name: "v1.0" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.getReleaseByTag("o", "r", "v1.0");
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/releases/v1.0");
  });

  it("id-addressed release tools have no GitLab counterpart", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.getRelease("o", "r", 1)).rejects.toThrow(GitLabUnsupportedError);
    await expect(
      client.updateRelease({ owner: "o", repo: "r", id: 1, name: "n" }),
    ).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.deleteRelease("o", "r", 1)).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("list_releases rejects draft/prerelease filters; create maps ref", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([]))
      .mockResolvedValueOnce(buildResponse({ tag_name: "v2" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    // The rejected filter throws before any fetch, so the create call is fetch #1.
    await expect(client.listReleases({ owner: "o", repo: "r", draft: true })).rejects.toThrow(
      GitLabUnsupportedError,
    );
    await client.createRelease({
      owner: "o",
      repo: "r",
      tag_name: "v2",
      body: "notes",
      target_commitish: "main",
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      tag_name: "v2",
      description: "notes",
      ref: "main",
    });
    await expect(
      client.createRelease({ owner: "o", repo: "r", tag_name: "v3", draft: true }),
    ).rejects.toThrow(GitLabUnsupportedError);
  });

  // ── Wiki (slug addressing) ──

  it("wiki pages are addressed by URL-encoded slug", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([]))
      .mockResolvedValueOnce(buildResponse({ slug: "dir/page", content: "# hi" }))
      .mockResolvedValueOnce(buildResponse(undefined, 204));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });

    await client.listWikiPages({ owner: "o", repo: "r" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/wikis");

    await client.getWikiPage("o", "r", "dir/page");
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/wikis/dir%2Fpage",
    );

    await client.deleteWikiPage("o", "r", "dir/page");
    expect(fetchMock.mock.calls[2][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/wikis/dir%2Fpage",
    );
  });

  it("wiki create/update send plain content; message is unsupported", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ slug: "Home" }))
      .mockResolvedValueOnce(buildResponse({ slug: "Home" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });

    await client.createWikiPage({ owner: "o", repo: "r", title: "Home", content: "# hi" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/wikis");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      title: "Home",
      content: "# hi",
    });

    await client.updateWikiPage({ owner: "o", repo: "r", pageName: "Home", content: "# bye" });
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/wikis/Home");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ content: "# bye" });

    await expect(
      client.createWikiPage({ owner: "o", repo: "r", title: "H", content: "c", message: "m" }),
    ).rejects.toThrow(GitLabUnsupportedError);
    await expect(
      client.updateWikiPage({ owner: "o", repo: "r", pageName: "H" }),
    ).rejects.toThrow("GitLab wiki updates require at least a new title or new content");
  });

  it("list_wiki_revisions has no GitLab counterpart", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.listWikiRevisions("o", "r", "Home")).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Repository contents & code search (GitLab mirrors) ──

  it("getFileContents GETs the files API, resolves the default branch when ref is omitted, and decodes base64", async () => {
    const fetchMock = stubFetch(
      buildResponse({
        file_name: "README.md",
        file_path: "docs/README.md",
        size: 5,
        encoding: "base64",
        content: Buffer.from("hello", "utf-8").toString("base64"),
        ref: "main",
        blob_id: "b1",
        last_commit_id: "c1",
      }),
    ).mockImplementationOnce(async () =>
      buildResponse({ id: 1, default_branch: "main", name: "r" }),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const entry = await client.getFileContents({ owner: "o", repo: "r", filepath: "docs/README.md" });
    expect(Array.isArray(entry)).toBe(false);
    const file = entry as { content: string; encoding?: string; path: string; sha: string; type: string };
    expect(file.content).toBe("hello");
    expect(file.encoding).toBeUndefined();
    expect(file.path).toBe("docs/README.md");
    expect(file.sha).toBe("b1");
    expect(file.type).toBe("file");
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr");
    // GitLab documents the file path fully URL-encoded (slash as %2F).
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/repository/files/docs%2FREADME.md?ref=main",
    );
  });

  it("getFileContents passes an explicit ref without a project lookup", async () => {
    const fetchMock = stubFetch(
      buildResponse({
        file_name: "a.ts", file_path: "a.ts", size: 1, encoding: "base64",
        content: Buffer.from("x", "utf-8").toString("base64"), blob_id: "b", last_commit_id: "c",
      }),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.getFileContents({ owner: "o", repo: "r", filepath: "a.ts", ref: "dev" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/repository/files/a.ts?ref=dev",
    );
  });

  it("searchCode queries project-scoped blob search and maps hits onto the shared envelope", async () => {
    const fetchMock = stubFetch(
      buildResponse([
        { basename: "server", data: "const x = 1", path: "src/server.ts", filename: "server.ts", startline: 7 },
      ]),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.searchCode({ owner: "o", repo: "r", q: "const x", page: 1, limit: 20 });
    expect(result.total_count).toBe(1);
    expect(result.items[0]).toMatchObject({ name: "server", path: "src/server.ts" });
    expect(result.items[0].text_matches?.[0].text).toBe("const x = 1");
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/search?scope=blobs&search=const+x&page=1&per_page=20",
    );
  });

  it("searchCode passes an explicit ref through to the blob search query", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.searchCode({ owner: "o", repo: "r", q: "x", ref: "dev" });
    expect(result.total_count).toBe(0);
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/search?scope=blobs&search=x&ref=dev",
    );
  });

  // ── Commit maintenance (GitLab cherry-pick / revert mirrors) ──

  it("cherryPickCommit POSTs cherry_pick with the branch body and maps the commit result", async () => {
    const fetchMock = stubFetch(
      buildResponse({
        id: "newsha",
        web_url: "https://gl.example/o/r/-/commit/newsha",
        message: "Fix",
        author_name: "A",
        author_email: "a@x",
        committer_name: "A",
        committer_email: "a@x",
        committed_date: "2026-01-01T00:00:00Z",
      }),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.cherryPickCommit({ owner: "o", repo: "r", sha: "abc", branch: "release" });
    expect(result.commit).toMatchObject({ sha: "newsha", message: "Fix", html_url: "https://gl.example/o/r/-/commit/newsha" });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/repository/commits/abc/cherry_pick");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ branch: "release" });
  });

  it("revertCommit resolves the default branch when none is given", async () => {
    const fetchMock = stubFetch(
      buildResponse({ id: "rv", web_url: "https://gl.example/o/r/-/commit/rv", title: "Revert" }),
    ).mockImplementationOnce(async () => buildResponse({ id: 1, default_branch: "main" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.revertCommit({ owner: "o", repo: "r", sha: "def" });
    expect(result.commit?.sha).toBe("rv");
    expect(result.commit?.message).toBe("Revert");
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr");
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/repository/commits/def/revert");
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({ branch: "main" });
  });

  it("cherryPickCommit passes message and dry_run through in the cherry_pick body", async () => {
    const fetchMock = stubFetch(buildResponse({ id: "c", web_url: "https://gl.example/o/r/-/commit/c" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.cherryPickCommit({
      owner: "o",
      repo: "r",
      sha: "abc",
      branch: "release",
      message: "Backport",
      dry_run: true,
    });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/repository/commits/abc/cherry_pick");
    expect(JSON.parse(String(init.body))).toEqual({ branch: "release", message: "Backport", dry_run: true });
  });

  it("revertCommit and cherryPickCommit reject options GitLab's API does not accept", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.revertCommit({ owner: "o", repo: "r", sha: "def", message: "custom" }),
    ).rejects.toThrow(GitLabUnsupportedError);
    await expect(
      client.cherryPickCommit({ owner: "o", repo: "r", sha: "abc", new_branch: "b" }),
    ).rejects.toThrow(GitLabUnsupportedError);
    await expect(
      client.cherryPickCommit({ owner: "o", repo: "r", sha: "abc", force_push: true }),
    ).rejects.toThrow(GitLabUnsupportedError);
    await expect(
      client.revertCommit({ owner: "o", repo: "r", sha: "def", signoff: true }),
    ).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Projects & merge queue (no GitLab counterpart) ──

  it("projects and merge queue have no GitLab counterpart and fail with typed errors before any fetch", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.listProjects({ owner: "o", repo: "r" })).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.getProject({ owner: "o", repo: "r", id: 1 })).rejects.toThrow(GitLabUnsupportedError);
    await expect(client.listMergeQueue({ owner: "o", repo: "r", index: 1 })).rejects.toThrow(
      GitLabUnsupportedError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Issue dependencies / blocks (tier-gated issue links) ──

  it("list_issue_dependencies filters is_blocked_by links; blocks filters blocks", async () => {
    const fetchMock = stubFetch(
      buildResponse([
        { issue_link_id: 1, link_type: "is_blocked_by", iid: 2, project_id: 1, state: "opened" },
        { issue_link_id: 2, link_type: "blocks", iid: 3, project_id: 1, state: "opened" },
        { issue_link_id: 3, link_type: "relates_to", iid: 4, project_id: 1, state: "opened" },
      ]),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const deps = await client.listIssueDependencies({ owner: "o", repo: "r", index: 5 });
    expect(deps).toHaveLength(1);
    expect((deps[0] as unknown as { iid?: number }).iid).toBe(2);
    const blocks = await client.listIssueBlocks({ owner: "o", repo: "r", index: 5 });
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as unknown as { iid?: number }).iid).toBe(3);
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues/5/links",
    );
  });

  it("add_issue_dependency posts link_type is_blocked_by then returns the source issue", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ issue_link_id: 1 }))
      .mockResolvedValueOnce(buildResponse({ iid: 5, state: "opened" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const issue = await client.addIssueDependency({ owner: "o", repo: "r", index: 5, depIndex: 7 });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues/5/links",
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      target_project_id: "o%2Fr",
      target_issue_iid: 7,
      link_type: "is_blocked_by",
    });
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/issues/5");
    expect((issue as unknown as { iid?: number }).iid).toBe(5);
  });

  it("add_issue_block posts link_type blocks", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ issue_link_id: 1 }))
      .mockResolvedValueOnce(buildResponse({ iid: 9, state: "opened" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.addIssueBlock({ owner: "o", repo: "r", index: 9, depIndex: 3 });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      target_project_id: "o%2Fr",
      target_issue_iid: 3,
      link_type: "blocks",
    });
  });

  it("remove_issue_dependency resolves the link ID then deletes it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([
          { issue_link_id: 11, link_type: "is_blocked_by", iid: 7, project_id: 1 },
          { issue_link_id: 12, link_type: "blocks", iid: 8, project_id: 1 },
        ]),
      )
      .mockResolvedValueOnce(buildResponse(undefined, 204))
      .mockResolvedValueOnce(buildResponse({ iid: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeIssueDependency({ owner: "o", repo: "r", index: 5, depIndex: 7 });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues/5/links/11",
    );
  });

  it("remove_issue_dependency encodes a hostile issue_link_id into the delete URL", async () => {
    // The link id arrives as API JSON, so it is not trusted to be the number
    // the interface promises — a value bearing `/` or `?` must stay encoded
    // inside its path segment.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([{ issue_link_id: "9/evil?id=1", link_type: "is_blocked_by", iid: 7, project_id: 1 }]),
      )
      .mockResolvedValueOnce(buildResponse(undefined, 204))
      .mockResolvedValueOnce(buildResponse({ iid: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeIssueDependency({ owner: "o", repo: "r", index: 5, depIndex: 7 });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues/5/links/9%2Fevil%3Fid%3D1",
    );
  });

  it("remove_issue_dependency matches cross-project targets by resolved project ID", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([{ issue_link_id: 21, link_type: "is_blocked_by", iid: 7, project_id: 77 }]),
      )
      .mockResolvedValueOnce(buildResponse({ id: 77 })) // dep project lookup
      .mockResolvedValueOnce(buildResponse(undefined, 204))
      .mockResolvedValueOnce(buildResponse({ iid: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeIssueDependency({
      owner: "o",
      repo: "r",
      index: 5,
      depIndex: 7,
      depOwner: "other",
      depRepo: "proj",
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues/5/links",
    );
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/other%2Fproj");
    expect(fetchMock.mock.calls[2][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues/5/links/21",
    );
  });

  it("remove_* errors 404 when no matching link exists", async () => {
    const fetchMock = stubFetch(
      buildResponse([{ issue_link_id: 12, link_type: "blocks", iid: 8, project_id: 1 }]),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.removeIssueDependency({ owner: "o", repo: "r", index: 5, depIndex: 7 }),
    ).rejects.toThrow("no 'is_blocked_by' link to issue #7");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("check_issue_blocked computes the structured verdict from links", async () => {
    stubFetch(
      buildResponse([
        { issue_link_id: 1, link_type: "is_blocked_by", iid: 2, project_id: 1, state: "opened" },
        { issue_link_id: 2, link_type: "is_blocked_by", iid: 3, project_id: 1, state: "closed" },
        { issue_link_id: 3, link_type: "blocks", iid: 4, project_id: 1, state: "opened" },
      ]),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.checkIssueBlocked({ owner: "o", repo: "r", index: 5 });
    expect(result).toEqual({
      index: 5,
      blocked: true,
      blockers: [{ issue_link_id: 1, link_type: "is_blocked_by", iid: 2, project_id: 1, state: "opened" }],
      total_dependencies: 2,
      open_blockers: 1,
    });
  });

  it("check_issue_blocked stops paginating after a short page", async () => {
    const fetchMock = stubFetch(
      buildResponse([
        { issue_link_id: 1, link_type: "is_blocked_by", iid: 2, project_id: 1, state: "opened" },
      ]),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.checkIssueBlocked({ owner: "o", repo: "r", index: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0][0] as string)).toContain("page=1&per_page=100");
  });

  // ── Tier gating ──

  it("a 403 on issue links becomes GitLabTierError once a credential is active", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ iid: 5 })) // getIssue → activates the candidate
      .mockResolvedValueOnce(buildResponse("403 Forbidden", 403, "Forbidden"));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.getIssue("o", "r", 5);
    await expect(client.listIssueDependencies({ owner: "o", repo: "r", index: 5 })).rejects.toThrow(
      GitLabTierError,
    );
    // The active candidate was NOT burned by the tier failure.
    expect(client.getCredentialStatus().activeIndex).toBe(0);
  });

  it("without an active credential a 403 stays an auth error (retry semantics)", async () => {
    stubFetch(buildResponse("403 Forbidden", 403, "Forbidden"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.listIssueDependencies({ owner: "o", repo: "r", index: 5 })).rejects.toThrow(
      GitLabApiError,
    );
    expect(client.getCredentialStatus().candidates[0].status).toBe("exhausted");
  });

  it("exhausted credentials re-throw the last GitLabApiError", async () => {
    stubFetch(buildResponse("401 Unauthorized", 401, "Unauthorized"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", candidates: [tokenCandidate()] });
    await expect(client.getIssue("o", "r", 1)).rejects.toThrow("GitLab API error (401): 401 Unauthorized");
    expect(client.getCredentialStatus().activeIndex).toBeNull();
  });

  it("an active candidate is reused without re-probing", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ iid: 1 }))
      .mockResolvedValueOnce(buildResponse({ iid: 2 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.getIssue("o", "r", 1);
    await client.getIssue("o", "r", 2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = fetchMock.mock.calls[1];
    expect((second[1] as RequestInit).headers).toMatchObject({ Authorization: "Bearer t" });
  });

  // ── Coverage completion: branches not exercised by the groups above ──

  it("configure({ baseUrl }) re-normalizes the base URL; isConfigured/getBaseUrl report it", async () => {
    const client = new GitLabClient({});
    expect(client.isConfigured()).toBe(false);
    expect(client.getBaseUrl()).toBeNull();
    client.configure({ baseUrl: "https://gl.example/" });
    expect(client.isConfigured()).toBe(true);
    expect(client.getBaseUrl()).toBe("https://gl.example");
  });

  it("parses an empty 200 body as undefined", async () => {
    stubFetch(buildResponse("", 200, "OK"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.getIssue("o", "r", 1)).resolves.toBeUndefined();
  });

  it("throws the zero-status error when candidates were exhausted before any attempt", async () => {
    stubFetch(buildResponse({}));
    // status is still "pending" but the scheme index is out of range —
    // pickNextAttempt must skip it (credentials.ts) and the loop must end
    // with the zero-status error (no lastError was ever recorded).
    const client = new GitLabClient({
      baseUrl: "https://gl.example",
      candidates: [
        { source: "env", secret: "t", schemes: ["bearer"], status: "pending", nextSchemeIndex: 1 },
      ],
    });
    await expect(client.getIssue("o", "r", 1)).rejects.toThrow(
      "all credential candidates exhausted",
    );
  });

  it("create_issue resolves an assignees array to assignee_ids", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: 42, username: "alice" }]))
      .mockResolvedValueOnce(buildResponse([{ id: 43, username: "bob" }]))
      .mockResolvedValueOnce(buildResponse({ iid: 7 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createIssue({ owner: "o", repo: "r", title: "T", assignees: ["alice", "bob"] });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({
      title: "T",
      assignee_ids: [42, 43],
    });
  });

  it("update_issue resolves label IDs to names", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: 11, name: "bug", color: "#ff0000" }]))
      .mockResolvedValueOnce(buildResponse({ iid: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.updateIssue({ owner: "o", repo: "r", index: 5, labels: [11] });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ labels: "bug" });
  });

  it("remove_issue_block resolves the blocks link ID then deletes it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([
          { issue_link_id: 31, link_type: "is_blocked_by", iid: 7, project_id: 1 },
          { issue_link_id: 32, link_type: "blocks", iid: 8, project_id: 1 },
        ]),
      )
      .mockResolvedValueOnce(buildResponse(undefined, 204))
      .mockResolvedValueOnce(buildResponse({ iid: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeIssueBlock({ owner: "o", repo: "r", index: 5, depIndex: 8 });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/issues/5/links/32",
    );
  });

  it("remove_issue_label errors 404 when the label ID is unknown", async () => {
    stubFetch(buildResponse([{ id: 7, name: "bug", color: "#ff0000" }]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.removeIssueLabel("o", "r", 5, 99)).rejects.toThrow(
      "label id 99 not found in project o/r",
    );
  });

  it("list_pull_requests maps recentupdate/leastupdate and tolerates no sort", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([]))
      .mockResolvedValueOnce(buildResponse([]))
      .mockResolvedValueOnce(buildResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });

    await client.listPullRequests({ owner: "o", repo: "r", sort: "recentupdate" });
    expect(fetchMock.mock.calls[0][0]).toContain("order_by=updated_at&sort=desc");

    await client.listPullRequests({ owner: "o", repo: "r", sort: "leastupdate" });
    expect(fetchMock.mock.calls[1][0]).toContain("order_by=updated_at&sort=asc");

    await client.listPullRequests({ owner: "o", repo: "r" });
    expect(fetchMock.mock.calls[2][0]).not.toContain("order_by=");
  });

  it("create_pull_request resolves label IDs to names", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: 11, name: "bug", color: "#ff0000" }]))
      .mockResolvedValueOnce(buildResponse({ iid: 9 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createPullRequest({
      owner: "o",
      repo: "r",
      title: "T",
      head: "f",
      base: "main",
      labels: [11],
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toMatchObject({ labels: "bug" });
  });

  it("update_pull_request maps fields and rejects an empty change set", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse([{ id: 11, name: "bug", color: "#ff0000" }]))
      .mockResolvedValueOnce(buildResponse({ iid: 9 }))
      .mockResolvedValueOnce(buildResponse({ iid: 9 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.updatePullRequest({
      owner: "o",
      repo: "r",
      index: 9,
      state: "open",
      labels: [11],
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9",
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toMatchObject({
      state_event: "reopen",
      labels: "bug",
    });

    // state "closed" maps to the close state_event.
    await client.updatePullRequest({ owner: "o", repo: "r", index: 9, state: "closed" });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({ state_event: "close" });

    await expect(
      client.updatePullRequest({ owner: "o", repo: "r", index: 9 }),
    ).rejects.toThrow("GitLab merge request updates require at least one field to change");
  });

  it("update_pull_request ignores content_version (GitLab has no optimistic lock)", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 9 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.updatePullRequest({
      owner: "o", repo: "r", index: 9, body: "edited", content_version: 4,
    });
    const body = JSON.parse(lastCall(fetchMock).init.body as string);
    expect(body.description).toBe("edited");
    expect(body).not.toHaveProperty("content_version");
  });

  it("merge_pull_request with Do=merge sends a plain merge", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 9, state: "merged" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.mergePullRequest({
      owner: "o",
      repo: "r",
      index: 9,
      Do: "merge",
      MergeTitleField: "title only",
    });
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
      merge_commit_message: "title only",
    });
  });

  it("merge_pull_request maps merge_message/merge_title onto GitLab's message fields", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 9, state: "merged" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.mergePullRequest({
      owner: "o",
      repo: "r",
      index: 9,
      Do: "squash",
      mergeTitle: "T",
      mergeMessage: "M",
    });
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
      squash: true,
      merge_commit_message: "M",
      squash_commit_message: "M",
    });
  });

  it("remove_topic handles a project response without a topics attribute", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ id: 1 })) // read: no topics field
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: [] })); // write
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeTopic("o", "r", "anything");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ topics: [] });
  });

  it("merge_pull_request omits squash_commit_message when no message is given", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 9, state: "merged" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.mergePullRequest({ owner: "o", repo: "r", index: 9, Do: "squash" });
    const squashBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(squashBody).toEqual({ squash: true });
    expect(squashBody).not.toHaveProperty("squash_commit_message");
  });

  it("list_releases lists releases with pagination", async () => {
    const fetchMock = stubFetch(buildResponse([{ tag_name: "v1" }]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listReleases({ owner: "o", repo: "r", page: 1, limit: 20 });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/releases?page=1&per_page=20",
    );
  });

  it("getRepo fetches the project", async () => {
    stubFetch(buildResponse({ id: 1 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.getRepo("o", "r")).resolves.toMatchObject({ id: 1 });
  });

  it("fork_repository: forkRepository POSTs to /fork with name/namespace_path", async () => {
    const fork = {
      id: 9, name: "my-fork", path_with_namespace: "org/r",
      web_url: "https://gl.example/org/r",
      http_url_to_repo: "https://gl.example/org/r.git", ssh_url_to_repo: "git@gl.example:org/r.git",
    };
    const fetchMock = stubFetch(buildResponse(fork, 202, "Accepted"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.forkRepository({ owner: "o", repo: "r", name: "my-fork", organization: "org" });
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://gl.example/api/v4/projects/o%2Fr/fork");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ name: "my-fork", namespace_path: "org" });
    expect(result).toEqual(fork);
  });

  it("fork_repository: falls back to the existing fork on 409 (user namespace)", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(buildResponse("Fork cannot be created as it already exists.", 409, "Conflict"))
      .mockResolvedValueOnce(buildResponse({ id: 7, username: "me" }))
      .mockResolvedValueOnce(buildResponse({ id: 9, name: "r", path_with_namespace: "me/r" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.forkRepository({ owner: "o", repo: "r" });
    expect(result).toEqual({ id: 9, name: "r", path_with_namespace: "me/r" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe("https://gl.example/api/v4/projects/o%2Fr/fork");
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/user");
    // The fork keeps the source project's path (GitLab's `name` renames only
    // the display name), so the GET addresses the path, not the display name.
    expect(fetchMock.mock.calls[2][0]).toBe("https://gl.example/api/v4/projects/me%2Fr");
  });

  it("fork_repository: falls back under namespace_path without GET /user", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(buildResponse("conflict", 409, "Conflict"))
      .mockResolvedValueOnce(buildResponse({ id: 9, name: "r", path_with_namespace: "org/r" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.forkRepository({ owner: "o", repo: "r", organization: "org" });
    expect(result).toEqual({ id: 9, name: "r", path_with_namespace: "org/r" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/org%2Fr");
  });

  it("fork_repository: propagates non-conflict errors", async () => {
    stubFetch(buildResponse("forbidden", 403, "Forbidden"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.forkRepository({ owner: "o", repo: "r" })).rejects.toThrow(
      "GitLab API error (403): forbidden",
    );
  });

  it("update_wiki_page rejects the message parameter", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.updateWikiPage({ owner: "o", repo: "r", pageName: "Home", content: "c", message: "m" }),
    ).rejects.toThrow(GitLabUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Branch completion: single-condition combos not exercised above ──

  it("GitLabApiError falls back to statusText when the response body is empty", async () => {
    stubFetch(buildResponse("", 404, "Not Found"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.getIssue("o", "r", 1)).rejects.toThrow("GitLab API error (404): Not Found");
  });

  it("an active candidate without a locked scheme falls back to its first scheme", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 1 }));
    const client = new GitLabClient({
      baseUrl: "https://gl.example",
      candidates: [
        { source: "env", secret: "t", schemes: ["bearer"], status: "active", nextSchemeIndex: 1 },
      ],
    });
    await client.getIssue("o", "r", 1);
    expect((lastCall(fetchMock).init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer t",
    );
  });

  it("list_issues maps state closed", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listIssues({ owner: "o", repo: "r", state: "closed" });
    expect(lastCall(fetchMock).url).toContain("state=closed");
  });

  it("update_issue maps state open to reopen", async () => {
    const fetchMock = stubFetch(buildResponse({ iid: 5 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.updateIssue({ owner: "o", repo: "r", index: 5, state: "open" });
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({ state_event: "reopen" });
  });

  it("add_issue_labels with an empty additions set and no existing labels returns an empty list", async () => {
    // labels: [] → nothing to add; the re-read finds zero labels → early return.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: [] }))
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.addIssueLabels("o", "r", 5, [])).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("remove_issue_dependency defaults a missing depOwner to the same repo owner", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([{ issue_link_id: 51, link_type: "is_blocked_by", iid: 7, project_id: 1 }]),
      )
      .mockResolvedValueOnce(buildResponse({ id: 1 }))
      .mockResolvedValueOnce(buildResponse(undefined, 204))
      .mockResolvedValueOnce(buildResponse({ iid: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeIssueDependency({ owner: "o", repo: "r", index: 5, depIndex: 7, depRepo: "other-repo" });
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/o%2Fother-repo");
  });

  it("list_milestones omits the state filter when state is not given", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listMilestones("o", "r");
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/milestones");
  });

  it("update_milestone maps state closed to the close state_event", async () => {
    const fetchMock = stubFetch(buildResponse({ id: 12 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.updateMilestone({ owner: "o", repo: "r", id: 12, state: "closed" });
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({ state_event: "close" });
  });

  it("add_issue_labels treats non-array issue labels as none", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: null })) // read current
      .mockResolvedValueOnce(buildResponse({ iid: 5 })) // PUT add_labels
      .mockResolvedValueOnce(buildResponse({ iid: 5, labels: null })) // re-read issue (still no labels array)
      .mockResolvedValueOnce(buildResponse([{ id: 1, name: "a", color: "#111111" }])); // labels list (filtered to [])
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.addIssueLabels("o", "r", 5, ["a"]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ add_labels: "a" });
    // The re-read found no array labels, so the mapped result is empty.
    expect(result).toEqual([]);
  });

  it("remove_issue_dependency defaults a half-specified cross-project target to the same repo", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildResponse([{ issue_link_id: 41, link_type: "is_blocked_by", iid: 7, project_id: 1 }]),
      )
      .mockResolvedValueOnce(buildResponse({ id: 1 })) // dep project lookup (same repo)
      .mockResolvedValueOnce(buildResponse(undefined, 204))
      .mockResolvedValueOnce(buildResponse({ iid: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.removeIssueDependency({ owner: "o", repo: "r", index: 5, depIndex: 7, depOwner: "other" });
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/projects/other%2Fr");
  });

  it("check_issue_blocked paginates through full pages until a short page", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      issue_link_id: i + 1,
      link_type: "is_blocked_by",
      iid: i + 1,
      project_id: 1,
      state: "opened",
    }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse(fullPage))
      .mockResolvedValueOnce(buildResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.checkIssueBlocked({ owner: "o", repo: "r", index: 5 });
    expect(result.total_dependencies).toBe(100);
    expect(result.open_blockers).toBe(100);
    expect(fetchMock.mock.calls[1][0]).toContain("page=2");
  });

  it("list_milestones maps state closed", async () => {
    const fetchMock = stubFetch(buildResponse([]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.listMilestones("o", "r", "closed");
    expect(lastCall(fetchMock).url).toContain("state=closed");
  });

  it("create_milestone omits an absent due date", async () => {
    const fetchMock = stubFetch(buildResponse({ id: 1 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.createMilestone({ owner: "o", repo: "r", title: "v1" });
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({ title: "v1" });
  });

  it("update_milestone maps a due date without touching the state", async () => {
    const fetchMock = stubFetch(buildResponse({ id: 12 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.updateMilestone({ owner: "o", repo: "r", id: 12, title: "v1", due_on: "2026-01-02T00:00:00Z" });
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
      title: "v1",
      due_date: "2026-01-02",
    });
  });

  it("list_topics tolerates a project response without a topics attribute", async () => {
    stubFetch(buildResponse({ id: 1 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.listTopics({ owner: "o", repo: "r" })).resolves.toEqual({ topics: [] });
  });

  it("replace_topics tolerates a response without a topics attribute", async () => {
    stubFetch(buildResponse({ id: 1 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.replaceTopics({ owner: "o", repo: "r", topics: [] })).resolves.toEqual({
      topics: [],
    });
  });

  it("add_topic tolerates a project response without a topics attribute", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(buildResponse({ id: 1 }))
      .mockResolvedValueOnce(buildResponse({ id: 1, topics: ["t"] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.addTopic("o", "r", "t");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ topics: ["t"] });
  });

  it("degrades an unreadable error body to an empty string and falls back to statusText", async () => {
    // The error body read itself fails (mock response without a stream body
    // and a rejecting text()): the thrown GitLabApiError keeps the status and
    // degrades the body to "", letting the message fall back to statusText.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        json: async () => ({}),
        text: () => Promise.reject(new Error("stream gone")),
      }),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const err = (await client.getIssue("o", "r", 1).catch((e: unknown) => e)) as GitLabApiError;
    expect(err).toBeInstanceOf(GitLabApiError);
    expect(err.status).toBe(500);
    expect(err.body).toBe("");
    expect(err.message).toBe("GitLab API error (500): Internal Server Error");
  });

  it("strips repeated trailing slashes from the baseUrl and preserves a non-root path", () => {
    const multiSlash = new GitLabClient({ baseUrl: "https://gl.example///", token: "t" });
    expect(multiSlash.getBaseUrl()).toBe("https://gl.example");

    const trailingSubPath = new GitLabClient({ baseUrl: "https://gl.example/gitlab/", token: "t" });
    expect(trailingSubPath.getBaseUrl()).toBe("https://gl.example/gitlab");

    const subPath = new GitLabClient({ baseUrl: "https://gl.example/gitlab", token: "t" });
    expect(subPath.getBaseUrl()).toBe("https://gl.example/gitlab");
  });

  it("fork_repository: 409 with no resolvable namespace rethrows the original conflict", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        buildResponse("Fork cannot be created as it already exists.", 409, "Conflict"),
      )
      .mockResolvedValueOnce(buildResponse({ id: 7 })); // GET /user carries no username
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const err = (await client.forkRepository({ owner: "o", repo: "r" }).catch(
      (e: unknown) => e,
    )) as GitLabApiError;
    expect(err).toBeInstanceOf(GitLabApiError);
    expect(err.status).toBe(409);
    expect(err.message).toContain("already exists");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("https://gl.example/api/v4/user");
  });

  it("list_pull_reviews returns no approval entries when the payload has no approved_by", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(buildResponse({ approved: true, approvals_required: 1, approvals_left: 1 }))
      .mockResolvedValueOnce(buildResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.listPullReviews({ owner: "o", repo: "r", index: 9 })).resolves.toEqual([]);
  });

  it("create_pull_review REQUEST_CHANGES without a body returns the id-0 placeholder review", async () => {
    const fetchMock = stubFetch(buildResponse(undefined, 200));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const review = await client.createPullReview({
      owner: "o",
      repo: "r",
      index: 9,
      event: "REQUEST_CHANGES",
    });
    // No summary note is posted — only the unapprove call goes out — and the
    // returned review keeps the REQUEST_CHANGES verdict with the zero note.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/unapprove",
    );
    expect(review).toEqual({ id: 0, state: "REQUEST_CHANGES", body: "", comments_count: 0 });
  });

  it("list_pull_review_comments skips discussions without a notes array", async () => {
    const fetchMock = stubFetch(
      buildResponse([
        { id: "d0" },
        { id: "d1", notes: [{ id: 31, body: "thread", author: { id: 7 } }] },
      ]),
    );
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const comments = await client.listPullReviewComments({ owner: "o", repo: "r", index: 9 });
    expect(lastCall(fetchMock).url).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions?per_page=100&page=1",
    );
    expect(comments).toEqual([
      { id: 31, body: "thread", user: { id: 7 }, path: "", created_at: undefined, updated_at: undefined },
    ]);
  });

  it("resolve_review_comment skips a note-less discussion and resolves the matching one", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        buildResponse([
          { id: "d0" },
          { id: "d1", notes: [{ id: 31, body: "thread" }] },
        ]),
      )
      .mockResolvedValueOnce(buildResponse(undefined, 200));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await client.resolveReviewComment({ owner: "o", repo: "r", index: 9, id: 31, resolved: true });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://gl.example/api/v4/projects/o%2Fr/merge_requests/9/discussions/d1?resolved=true",
    );
  });

  it("getFileContents falls back to empty defaults when the file record omits optional fields", async () => {
    stubFetch(buildResponse({ encoding: "text" }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const entry = await client.getFileContents({ owner: "o", repo: "r", filepath: "a.ts", ref: "dev" });
    // Content absent → null, the non-base64 encoding is kept verbatim, and
    // every identity/size field falls back to its empty default.
    expect(entry).toEqual({
      name: "",
      path: "",
      sha: "",
      type: "file",
      size: 0,
      encoding: "text",
      content: null,
      download_url: null,
    });
  });

  it("getFileContents falls back name→file_path and keeps encoding when base64 content is missing", async () => {
    stubFetch(buildResponse({ file_path: "src/a.ts", encoding: "base64", blob_id: "b1", size: 3 }));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const entry = await client.getFileContents({ owner: "o", repo: "r", filepath: "src/a.ts", ref: "dev" });
    // With no content to decode, the base64 encoding survives untouched.
    expect(entry).toEqual({
      name: "src/a.ts",
      path: "src/a.ts",
      sha: "b1",
      type: "file",
      size: 3,
      encoding: "base64",
      content: null,
      download_url: null,
    });
  });

  it("searchCode maps sparse blob hits onto the envelope defaults", async () => {
    const fetchMock = stubFetch(buildResponse([{}, { filename: "readme.md" }]));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const result = await client.searchCode({ owner: "o", repo: "r", q: "x" });
    expect(lastCall(fetchMock).url).toBe("https://gl.example/api/v4/projects/o%2Fr/search?scope=blobs&search=x");
    expect(result.total_count).toBe(2);
    expect(result.items[0]).toEqual({
      name: "",
      path: "",
      language: undefined,
      text_matches: undefined,
    });
    expect(result.items[1]).toEqual({
      name: "readme.md",
      path: "",
      language: undefined,
      text_matches: undefined,
    });
  });

  it("cherry-pick/revert reject the author/committer/dates options (no GitLab identity/date mapping)", async () => {
    const fetchMock = stubFetch(buildResponse({}));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(
      client.cherryPickCommit({ owner: "o", repo: "r", sha: "abc", author: { name: "alice" } }),
    ).rejects.toThrow("cherry_pick with author");
    await expect(
      client.cherryPickCommit({ owner: "o", repo: "r", sha: "abc", committer: { email: "b@x" } }),
    ).rejects.toThrow("cherry_pick with committer");
    await expect(
      client.cherryPickCommit({
        owner: "o",
        repo: "r",
        sha: "abc",
        dates: { author: "2026-01-01T00:00:00Z" },
      }),
    ).rejects.toThrow("cherry_pick with dates");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("GitLabClient response body caps (audit F5)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A real `Response` (streaming `body`) built from text chunks. */
  function streamResponse(chunks: string[], status = 200, statusText = "OK"): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(body, { status, statusText });
  }

  it("rejects a success body over the 10 MiB cap with a fixed message (streamed body)", async () => {
    const overCap = "x".repeat(10 * 1024 * 1024 + 1);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(overCap)));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.listIssues({ owner: "o", repo: "r" })).rejects.toThrow(
      "GitLab API response too large: the body exceeds the 10485760 byte cap (status 200).",
    );
  });

  it("admits a streaming success body of exactly the 10 MiB cap", async () => {
    const atCap = "[]".padEnd(10 * 1024 * 1024, " ");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(atCap)));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.listIssues({ owner: "o", repo: "r" })).resolves.toEqual([]);
  });

  it("keeps an error body of exactly the 64 KiB cap verbatim", async () => {
    const atCap = "e".repeat(64 * 1024);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      streamResponse([atCap], 502, "Bad Gateway"),
    ));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const err = (await client.getIssue("o", "r", 1).catch((e: unknown) => e)) as GitLabApiError;
    expect(err).toBeInstanceOf(GitLabApiError);
    expect(err.status).toBe(502);
    expect(err.body).toBe(atCap);
  });

  it("replaces an error body over the 64 KiB cap with the fixed placeholder (streamed body)", async () => {
    const overCap = "y".repeat(64 * 1024 + 1);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      streamResponse([overCap], 500, "Internal Server Error"),
    ));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const err = (await client.getIssue("o", "r", 1).catch((e: unknown) => e)) as GitLabApiError;
    expect(err).toBeInstanceOf(GitLabApiError);
    expect(err.status).toBe(500);
    expect(err.message).toContain("GitLab API error (500)");
    expect(err.message).toContain("(error body omitted: over the 64 KiB error-body cap)");
    expect(err.message).not.toContain("yyyyy");
  });

  it("keeps a small error body verbatim through the streaming path", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      streamResponse(["proj", "ect not found"], 404, "Not Found"),
    ));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.getIssue("o", "r", 1)).rejects.toThrow(
      "GitLab API error (404): project not found",
    );
  });

  it("caps bodies read through the text() fallback (mock responses without a stream body)", async () => {
    const overCap = "z".repeat(10 * 1024 * 1024 + 1);
    stubFetch(buildResponse(overCap));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    await expect(client.listIssues({ owner: "o", repo: "r" })).rejects.toThrow(
      /body exceeds the 10485760 byte cap/,
    );
  });

  it("caps error bodies read through the text() fallback (mock responses without a stream body)", async () => {
    stubFetch(buildResponse("e".repeat(64 * 1024 + 1), 503, "Service Unavailable"));
    const client = new GitLabClient({ baseUrl: "https://gl.example", token: "t" });
    const err = (await client.getIssue("o", "r", 1).catch((e: unknown) => e)) as GitLabApiError;
    expect(err).toBeInstanceOf(GitLabApiError);
    expect(err.status).toBe(503);
    expect(err.message).toContain("(error body omitted: over the 64 KiB error-body cap)");
    expect(err.body).not.toContain("eeeee");
  });
});
