import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  GiteaClient,
  GiteaApiError,
  NotConfiguredError,
  PathTraversalError,
  assertApiPathHasNoDotSegments,
  assertApiUrlWithinBase,
  decodeUrlPathSegment,
  encodePathSegment,
} from "../gitea-client.js";
import { buildAuthHeader } from "../credentials.js";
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

describe("GiteaClient", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("strips trailing slashes from baseUrl", () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g.example///", token: "tok" });
      client.listMyRepos();
      expect(lastCall(fetchMock).url).toBe("https://g.example/api/v1/user/repos");
    });

    it("preserves baseUrl without trailing slash", () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "tok" });
      client.listMyRepos();
      expect(lastCall(fetchMock).url).toBe("https://g.example/api/v1/user/repos");
    });

    it("preserves a subpath and strips its trailing slash", () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g.example/gitea/", token: "tok" });
      client.listMyRepos();
      expect(lastCall(fetchMock).url).toBe("https://g.example/gitea/api/v1/user/repos");
    });

    it("rejects a baseUrl with a non-http protocol", () => {
      expect(() => new GiteaClient({ baseUrl: "file:///etc/passwd", token: "t" })).toThrow(
        "must use http or https",
      );
    });

    it("rejects an unparseable baseUrl", () => {
      expect(() => new GiteaClient({ baseUrl: "not-a-url", token: "t" })).toThrow(
        "Invalid Gitea baseUrl",
      );
    });
  });

  describe("unconfigured state", () => {
    it("constructs with no config and reports not configured", () => {
      const client = new GiteaClient({});
      expect(client.isConfigured()).toBe(false);
      expect(client.getBaseUrl()).toBeNull();
    });

    it("throws NotConfiguredError before any fetch when unconfigured", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({});
      await expect(client.listMyRepos()).rejects.toThrow(NotConfiguredError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("throws NotConfiguredError for search_issues (bypasses resolve)", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({});
      await expect(client.searchIssues({})).rejects.toThrow(NotConfiguredError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("getCredentialStatus reports configured: false and null baseUrl", () => {
      const client = new GiteaClient({});
      const status = client.getCredentialStatus();
      expect(status.configured).toBe(false);
      expect(status.baseUrl).toBeNull();
    });
  });

  describe("configure()", () => {
    it("sets baseUrl and candidates atomically", () => {
      const client = new GiteaClient({});
      expect(client.isConfigured()).toBe(false);

      client.configure({
        baseUrl: "https://g.example",
        candidates: [{ source: "env", secret: "tok", schemes: ["token"], status: "pending", nextSchemeIndex: 0 }],
      });

      expect(client.isConfigured()).toBe(true);
      expect(client.getBaseUrl()).toBe("https://g.example");
    });

    it("normalizes the baseUrl (strips trailing slashes)", () => {
      const client = new GiteaClient({});
      client.configure({ baseUrl: "https://g.example///" });
      expect(client.getBaseUrl()).toBe("https://g.example");
    });

    it("rejects a non-http protocol via normalizeBaseUrl", () => {
      const client = new GiteaClient({});
      expect(() => client.configure({ baseUrl: "file:///etc/passwd" })).toThrow(
        "must use http or https",
      );
    });

    it("resets the state machine — active candidates go back to pending", () => {
      const client = new GiteaClient({
        baseUrl: "https://old.example",
        candidates: [
          { source: "env", secret: "oldtok", schemes: ["token"], status: "active", nextSchemeIndex: 0, activeScheme: "token" },
        ],
      });
      // Verify the active state
      expect(client.getCredentialStatus().candidates[0].status).toBe("active");

      // Reconfigure with new candidates
      client.configure({
        baseUrl: "https://new.example",
        candidates: [
          { source: "env", secret: "newtok", schemes: ["token"], status: "active", nextSchemeIndex: 1, activeScheme: "token" },
        ],
      });

      // The old active state must be fully reset
      const status = client.getCredentialStatus();
      expect(status.configured).toBe(true);
      expect(status.baseUrl).toBe("https://new.example");
      expect(status.candidates[0].status).toBe("pending");
      expect(status.candidates[0].activeScheme).toBeNull();
    });

    it("makes a defensive copy of candidates", () => {
      const input = [{ source: "env" as const, secret: "tok", schemes: ["token" as const], status: "pending" as const, nextSchemeIndex: 0 }];
      const client = new GiteaClient({ baseUrl: "https://g.example", candidates: input });
      // Mutate the external array
      input[0].secret = "tampered";
      // The client's copy should be unaffected
      const status = client.getCredentialStatus();
      expect(status.candidates[0].secretPresent).toBe(true);
    });

    it("can update only baseUrl without touching candidates", () => {
      const client = new GiteaClient({
        baseUrl: "https://old.example",
        candidates: [{ source: "env", secret: "tok", schemes: ["token"], status: "pending", nextSchemeIndex: 0 }],
      });
      client.configure({ baseUrl: "https://new.example" });
      expect(client.getBaseUrl()).toBe("https://new.example");
      // Candidates unchanged
      const status = client.getCredentialStatus();
      expect(status.totalCandidates).toBe(1);
    });

    it("updates only candidates when baseUrl is omitted, leaving the connection untouched", () => {
      const client = new GiteaClient({
        baseUrl: "https://keep.example",
        candidates: [{ source: "env", secret: "oldtok", schemes: ["token"], status: "pending", nextSchemeIndex: 0 }],
      });
      client.configure({
        candidates: [
          { source: "env", secret: "newtok", schemes: ["token"], status: "active", nextSchemeIndex: 1, activeScheme: "token" as const },
          { source: "credential-store", username: "alice", secret: "newtok2", schemes: ["basic" as const, "token" as const], status: "exhausted", nextSchemeIndex: 2, lastError: "401" },
        ],
      });
      expect(client.getBaseUrl()).toBe("https://keep.example");
      const status = client.getCredentialStatus();
      expect(status.configured).toBe(true);
      expect(status.baseUrl).toBe("https://keep.example");
      // The candidate list was replaced (1 → 2) and every replacement is a
      // fully reset state machine — pending, no locked scheme, no error trail.
      expect(status.totalCandidates).toBe(2);
      for (const summary of status.candidates) {
        expect(summary.status).toBe("pending");
        expect(summary.activeScheme).toBeNull();
        expect(summary.lastError).toBeNull();
        expect(summary.lastTriedScheme).toBeNull();
      }
    });
  });

  describe("getServerVersion()", () => {
    it("fetches GET /api/v1/version and returns the version string", async () => {
      const fetchMock = stubFetch(buildResponse({ version: "1.24.6" }));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      await expect(client.getServerVersion()).resolves.toBe("1.24.6");
      expect(lastCall(fetchMock).url).toBe("https://g.example/api/v1/version");
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("caches the successful result — fetch runs once across calls", async () => {
      const fetchMock = stubFetch(buildResponse({ version: "29.0.0" }));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      await expect(client.getServerVersion()).resolves.toBe("29.0.0");
      await expect(client.getServerVersion()).resolves.toBe("29.0.0");
      await expect(client.getServerVersion()).resolves.toBe("29.0.0");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("resolves to null on HTTP errors and never throws (failure is cached)", async () => {
      const fetchMock = stubFetch(buildResponse("boom", 500, "Internal Server Error"));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      await expect(client.getServerVersion()).resolves.toBeNull();
      await expect(client.getServerVersion()).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("resolves to null when the response lacks a version field", async () => {
      stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      await expect(client.getServerVersion()).resolves.toBeNull();
    });

    it("resolves to null without any fetch when unconfigured", async () => {
      const fetchMock = stubFetch(buildResponse({ version: "1.0.0" }));
      const client = new GiteaClient({});
      await expect(client.getServerVersion()).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("configure() clears the cache so the (possibly new) instance is probed again", async () => {
      const fetchMock = stubFetch(buildResponse({ version: "1.24.6" }));
      const client = new GiteaClient({ baseUrl: "https://old.example", token: "t" });
      await expect(client.getServerVersion()).resolves.toBe("1.24.6");
      client.configure({ baseUrl: "https://new.example" });
      await expect(client.getServerVersion()).resolves.toBe("1.24.6");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe("https://new.example/api/v1/version");
    });

    it("resolves to null when the version string exceeds the 64-char guard (audit F4)", async () => {
      stubFetch(buildResponse({ version: "1".repeat(65) }));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      // Fail-open: an over-length version must never enter the cache,
      // gitea_status output, or gate messages.
      await expect(client.getServerVersion()).resolves.toBeNull();
    });

    it("keeps a version string of exactly the guard length", async () => {
      stubFetch(buildResponse({ version: `${"1".repeat(60)}.0.0` }));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      await expect(client.getServerVersion()).resolves.toBe(`${"1".repeat(60)}.0.0`);
    });
  });

  describe("request helper", () => {
    it("sends the token as Authorization header", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "secret" });
      await client.getIssue("o", "r", 1);
      const headers = lastCall(fetchMock).init.headers as Record<string, string>;
      expect(headers["Authorization"]).toBe("token secret");
      expect(headers["Accept"]).toBe("application/json");
    });

    it("builds the auth header only from buildAuthHeader output, never raw file content", async () => {
      // A credential-store candidate whose secret came from ~/.git-credentials.
      const candidate: CandidateCredential = {
        source: "credential-store",
        username: "gitea-user",
        secret: "file-derived-secret-value",
        schemes: ["basic", "token"],
        status: "pending",
        nextSchemeIndex: 0,
      };
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g.example", candidates: [candidate] });
      await client.getIssue("o", "r", 1);

      const headers = lastCall(fetchMock).init.headers as Record<string, string>;
      // The wire header MUST be byte-for-byte the pure state-machine output
      // for the first untried scheme — no other interpolation path exists.
      expect(headers["Authorization"]).toBe(buildAuthHeader(candidate, "basic"));
      expect(headers["Authorization"]).toBe(
        `Basic ${Buffer.from("gitea-user:file-derived-secret-value").toString("base64")}`,
      );
      expect(headers["Authorization"]).not.toBe("file-derived-secret-value");
    });

    it("sets Content-Type only when a body is present", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      await client.getIssue("o", "r", 1);
      const headers = lastCall(fetchMock).init.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBeUndefined();
    });

    it("returns parsed JSON on success", async () => {
      stubFetch(buildResponse({ id: 9, number: 9 }));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      const issue = await client.getIssue("o", "r", 9);
      expect(issue).toEqual({ id: 9, number: 9 });
    });

    it("returns undefined on HTTP 204", async () => {
      stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      const result = await client.deleteIssue("o", "r", 5);
      expect(result).toBeUndefined();
    });

    it("throws with status and response body on error", async () => {
      stubFetch(buildResponse("not found", 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      await expect(client.getIssue("o", "r", 1)).rejects.toThrow(
        "Gitea API error (404): not found",
      );
    });

    it("falls back to statusText when body is empty", async () => {
      stubFetch(buildResponse("", 500, "Internal Server Error"));
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      await expect(client.getIssue("o", "r", 1)).rejects.toThrow(
        "Gitea API error (500): Internal Server Error",
      );
    });

    it("doRequest's own baseUrl guard throws NotConfiguredError when invoked directly on an unconfigured client", async () => {
      // request() normally guards first; this exercises the defensive
      // assertion inside doRequest itself by bypassing request() with a cast.
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({});
      const doRequest = (
        client as unknown as { doRequest: (method: string, path: string) => Promise<unknown> }
      ).doRequest;
      await expect(doRequest.call(client, "GET", "/user/repos")).rejects.toThrow(NotConfiguredError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("degrades to an empty error body when the error response cannot be read", async () => {
      // No stream body and a rejecting text(): readBodyText must not mask the
      // HTTP status — the error keeps it with an empty body.
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 502,
          statusText: "Bad Gateway",
          body: null,
          text: () => Promise.reject(new Error("stream destroyed")),
        }),
      );
      const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
      const err = (await client.getIssue("o", "r", 1).catch((e: unknown) => e)) as GiteaApiError;
      expect(err).toBeInstanceOf(GiteaApiError);
      expect(err.status).toBe(502);
      expect(err.body).toBe("");
      expect(err.message).toBe("Gitea API error (502): Bad Gateway");
    });
  });

  describe("issues", () => {
    it("listIssues builds query from filters", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listIssues({
        owner: "own",
        repo: "rp",
        state: "closed",
        labels: "bug",
        page: 2,
        limit: 50,
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/own/rp/issues?state=closed&labels=bug&page=2&limit=50");
      expect(init.method).toBe("GET");
    });

    it("listIssues omits query when no filters", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listIssues({ owner: "o", repo: "r" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/issues");
    });

    it("getIssue builds the issue path", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.getIssue("o", "r", 42);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/42");
      expect(init.method).toBe("GET");
    });

    it("createIssue posts the issue body", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createIssue({
        owner: "o",
        repo: "r",
        title: "Bug",
        body: "desc",
        labels: [1, 2],
        milestone: 3,
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({
        title: "Bug",
        body: "desc",
        assignee: undefined,
        assignees: undefined,
        labels: [1, 2],
        milestone: 3,
      });
    });

    it("updateIssue patches the issue", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateIssue({ owner: "o", repo: "r", index: 7, state: "closed" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/7");
      expect(init.method).toBe("PATCH");
    });

    it("updateIssue serializes content_version when provided (1.26+ optimistic lock)", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateIssue({ owner: "o", repo: "r", index: 7, body: "new", content_version: 3 });
      const body = JSON.parse(lastCall(fetchMock).init.body as string);
      expect(body.body).toBe("new");
      expect(body.content_version).toBe(3);
    });

    it("updateIssue omits content_version when not provided (old servers unaffected)", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateIssue({ owner: "o", repo: "r", index: 7, title: "renamed" });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).not.toHaveProperty("content_version");
    });

    it("deleteIssue sends DELETE and resolves void", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.deleteIssue("o", "r", 3);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/3");
      expect(init.method).toBe("DELETE");
    });

    it("searchIssues builds the search query", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.searchIssues({ query: "login", type: "issues", state: "open" });
      const { url } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/issues/search?q=login&type=issues&state=open");
    });

    it("searchIssues omits query when empty", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.searchIssues({});
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/issues/search");
    });

    it("searchIssues includes labels and pagination when set", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.searchIssues({ query: "crash", labels: "bug,ui", page: 2, limit: 50 });
      expect(lastCall(fetchMock).url).toBe(
        "https://g/api/v1/repos/issues/search?q=crash&labels=bug%2Cui&page=2&limit=50",
      );
    });
  });

  describe("issue assignees (1.27.0+)", () => {
    it("addIssueAssignees POSTs the username list to the assignees endpoint", async () => {
      const updated = { number: 5, assignees: [{ login: "alice" }, { login: "bob" }] };
      const fetchMock = stubFetch(buildResponse(updated, 201));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.addIssueAssignees("o", "r", 5, ["alice", "bob"]);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/assignees");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ assignees: ["alice", "bob"] });
      expect(result).toEqual(updated);
    });

    it("removeIssueAssignees DELETEs with the username list body", async () => {
      const fetchMock = stubFetch(buildResponse({ number: 5, assignees: [] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.removeIssueAssignees("o", "r", 5, ["alice"]);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/assignees");
      expect(init.method).toBe("DELETE");
      expect(JSON.parse(init.body as string)).toEqual({ assignees: ["alice"] });
      expect(result).toEqual({ number: 5, assignees: [] });
    });

    it("addIssueAssignees URL-encodes owner and repo", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.addIssueAssignees("own er", "rep/o", 1, ["u"]);
      expect(lastCall(fetchMock).url).toBe(
        `https://g/api/v1/repos/${encodeURIComponent("own er")}/${encodeURIComponent("rep/o")}/issues/1/assignees`,
      );
    });
  });

  describe("comments", () => {
    it("listComments builds the comments path", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listComments("o", "r", 5);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/issues/5/comments");
    });

    it("createComment posts the body", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createComment("o", "r", 5, "hi");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/comments");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ body: "hi" });
    });

    it("updateComment patches by comment id", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateComment("o", "r", 99, "edited");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/comments/99");
      expect(init.method).toBe("PATCH");
    });

    it("deleteComment sends DELETE", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.deleteComment("o", "r", 99);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/comments/99");
      expect(init.method).toBe("DELETE");
    });
  });

  describe("issue attachments", () => {
    it("createIssueAttachment posts multipart FormData with the attachment part", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1, name: "log.txt" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.createIssueAttachment("o", "r", 5, { data: new Uint8Array([104, 105]), name: "log.txt" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/assets");
      expect(init.method).toBe("POST");
      expect(init.body).toBeInstanceOf(FormData);
      // fetch derives Content-Type with its own boundary — a manually set
      // header would omit the boundary parameter and break the request.
      expect((init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
      const part = (init.body as FormData).get("attachment");
      expect(part).toBeInstanceOf(Blob);
      expect((part as File).name).toBe("log.txt");
      expect(result).toEqual({ id: 1, name: "log.txt" });
    });

    it("createIssueAttachment appends the name query when renaming", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 2 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createIssueAttachment("o", "r", 5, { data: new Uint8Array([1]), name: "a b.txt" }, "renamed.txt");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/assets?name=renamed.txt");
      expect((init.body as FormData).get("attachment")).toBeInstanceOf(Blob);
    });

    it("listIssueAttachments builds the assets path", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listIssueAttachments("o", "r", 5);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/assets");
      expect(init.method).toBe("GET");
    });

    it("getIssueAttachment builds the asset path with the id", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 7 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.getIssueAttachment("o", "r", 5, 7);
      const { url } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/assets/7");
    });

    it("editIssueAttachment patches the name", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 7, name: "new.txt" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.editIssueAttachment("o", "r", 5, 7, "new.txt");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/assets/7");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({ name: "new.txt" });
    });

    it("deleteIssueAttachment sends DELETE and resolves on 204", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.deleteIssueAttachment("o", "r", 5, 7);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/5/assets/7");
      expect(init.method).toBe("DELETE");
    });

    it("createIssueCommentAttachment posts multipart to the comment assets path", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 9 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createIssueCommentAttachment("o", "r", 42, { data: new Uint8Array([1, 2]), name: "shot.png" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/comments/42/assets");
      expect(init.method).toBe("POST");
      expect(init.body).toBeInstanceOf(FormData);
      expect((init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
      expect(((init.body as FormData).get("attachment") as File).name).toBe("shot.png");
    });

    it("createIssueCommentAttachment appends the name query when renaming", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 10 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createIssueCommentAttachment("o", "r", 42, { data: new Uint8Array([1]), name: "a.png" }, "renamed.png");
      const { url } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/comments/42/assets?name=renamed.png");
    });
  });

  describe("labels", () => {
    it("listLabels builds pagination query", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listLabels("o", "r", 1, 20);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/labels?page=1&limit=20");
    });

    it("listLabels without pagination sends no query string", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listLabels("o", "r");
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/labels");
    });

    it("createLabel posts label fields", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createLabel({ owner: "o", repo: "r", name: "bug", color: "#ff0000" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/labels");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({
        name: "bug",
        color: "#ff0000",
        description: undefined,
      });
    });

    it("updateLabel patches by id", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateLabel({ owner: "o", repo: "r", id: 4, color: "00ff00" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/labels/4");
      expect(lastCall(fetchMock).init.method).toBe("PATCH");
    });

    it("deleteLabel sends DELETE", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.deleteLabel("o", "r", 4);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/labels/4");
      expect(init.method).toBe("DELETE");
    });

    it("addIssueLabels posts label names not already present", async () => {
      const fetchMock = vi.fn();
      fetchMock.mockResolvedValueOnce(buildResponse([]));
      fetchMock.mockResolvedValueOnce(buildResponse([]));
      vi.stubGlobal("fetch", fetchMock);
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.addIssueLabels("o", "r", 1, ["bug", "ui"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [getUrl, getInit] = fetchMock.mock.calls[0];
      expect(getUrl).toBe("https://g/api/v1/repos/o/r/issues/1/labels");
      expect((getInit as RequestInit).method).toBe("GET");
      const [, postInit] = fetchMock.mock.calls[1];
      expect((postInit as RequestInit).method).toBe("POST");
      expect(JSON.parse((postInit as RequestInit).body as string)).toEqual({ labels: ["bug", "ui"] });
    });

    it("addIssueLabels filters out labels already on the issue", async () => {
      const fetchMock = vi.fn();
      fetchMock.mockResolvedValueOnce(
        buildResponse([{ id: 1, name: "bug", color: "ff0000" }]),
      );
      fetchMock.mockResolvedValueOnce(buildResponse([]));
      vi.stubGlobal("fetch", fetchMock);
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.addIssueLabels("o", "r", 1, ["bug", "ui"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [, postInit] = fetchMock.mock.calls[1];
      expect(JSON.parse((postInit as RequestInit).body as string)).toEqual({ labels: ["ui"] });
    });

    it("addIssueLabels deduplicates repeated names in the input", async () => {
      const fetchMock = vi.fn();
      fetchMock.mockResolvedValueOnce(buildResponse([]));
      fetchMock.mockResolvedValueOnce(buildResponse([]));
      vi.stubGlobal("fetch", fetchMock);
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.addIssueLabels("o", "r", 1, ["bug", "bug", "ui", "ui"]);
      const [, postInit] = fetchMock.mock.calls[1];
      expect(JSON.parse((postInit as RequestInit).body as string)).toEqual({ labels: ["bug", "ui"] });
    });

    it("addIssueLabels skips POST when all labels already exist", async () => {
      const existing = [
        { id: 1, name: "bug", color: "ff0000" },
        { id: 2, name: "ui", color: "00ff00" },
      ];
      const fetchMock = vi.fn();
      fetchMock.mockResolvedValueOnce(buildResponse(existing));
      vi.stubGlobal("fetch", fetchMock);
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.addIssueLabels("o", "r", 1, ["bug", "ui"]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [getUrl, getInit] = fetchMock.mock.calls[0];
      expect(getUrl).toBe("https://g/api/v1/repos/o/r/issues/1/labels");
      expect((getInit as RequestInit).method).toBe("GET");
      expect(result).toEqual(existing);
    });

    it("removeIssueLabel deletes by label id", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.removeIssueLabel("o", "r", 1, 8);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/1/labels/8");
      expect(init.method).toBe("DELETE");
    });

    it("replaceIssueLabels puts label names", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.replaceIssueLabels("o", "r", 1, ["x"]);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/1/labels");
      expect(init.method).toBe("PUT");
    });

    it("clearIssueLabels deletes all labels", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.clearIssueLabels("o", "r", 1);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/1/labels");
      expect(init.method).toBe("DELETE");
    });
  });

  describe("milestones", () => {
    it("listMilestones builds state query", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listMilestones("o", "r", "open", 1, 10);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/milestones?state=open&page=1&limit=10");
    });

    it("listMilestones without filters sends no query string", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listMilestones("o", "r");
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/milestones");
    });

    it("getMilestone builds the path", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.getMilestone("o", "r", 3);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/milestones/3");
    });

    it("createMilestone posts milestone fields", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createMilestone({ owner: "o", repo: "r", title: "v1", due_on: "2025-12-31T00:00:00Z" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/milestones");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({
        title: "v1",
        description: undefined,
        due_on: "2025-12-31T00:00:00Z",
      });
    });

    it("updateMilestone patches by id", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateMilestone({ owner: "o", repo: "r", id: 3, state: "closed" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/milestones/3");
      expect(lastCall(fetchMock).init.method).toBe("PATCH");
    });

    it("deleteMilestone sends DELETE", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.deleteMilestone("o", "r", 3);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/milestones/3");
      expect(init.method).toBe("DELETE");
    });
  });

  describe("helpers", () => {
    it("listMyRepos builds pagination query", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listMyRepos(3, 30);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/user/repos?page=3&limit=30");
    });

    it("listMyRepos omits query without pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listMyRepos();
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/user/repos");
    });
  });

  describe("topics", () => {
    it("listTopics builds pagination query", async () => {
      const fetchMock = stubFetch(buildResponse({ topics: [] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listTopics({ owner: "o", repo: "r", page: 1, limit: 20 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/topics?page=1&limit=20");
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("listTopics omits query when no pagination", async () => {
      const fetchMock = stubFetch(buildResponse({ topics: ["go"] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.listTopics({ owner: "o", repo: "r" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/topics");
      expect(result).toEqual({ topics: ["go"] });
    });

    it("replaceTopics puts the full topic list", async () => {
      const fetchMock = stubFetch(buildResponse({ topics: ["go", "mcp"] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.replaceTopics({ owner: "o", repo: "r", topics: ["go", "mcp"] });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/topics");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual({ topics: ["go", "mcp"] });
      expect(result).toEqual({ topics: ["go", "mcp"] });
    });

    it("replaceTopics can send an empty list to clear topics", async () => {
      const fetchMock = stubFetch(buildResponse({ topics: [] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.replaceTopics({ owner: "o", repo: "r", topics: [] });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({ topics: [] });
    });

    it("addTopic sends PUT to the topic path", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.addTopic("o", "r", "go");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/topics/go");
      expect(init.method).toBe("PUT");
      expect(result).toBeUndefined();
    });

    it("addTopic URL-encodes the topic name", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.addTopic("o", "r", "node-js");
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/topics/node-js");
    });

    it("removeTopic sends DELETE to the topic path", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.removeTopic("o", "r", "go");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/topics/go");
      expect(init.method).toBe("DELETE");
      expect(result).toBeUndefined();
    });
  });

  describe("pull requests", () => {
    it("listPullRequests builds query from filters", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullRequests({
        owner: "o", repo: "r", state: "open", labels: "bug", sort: "oldest", milestone: 5, page: 1, limit: 20,
      });
      expect(lastCall(fetchMock).url).toBe(
        "https://g/api/v1/repos/o/r/pulls?state=open&labels=bug&sort=oldest&milestone=5&page=1&limit=20",
      );
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("listPullRequests always sends an explicit state (defaults to open)", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullRequests({ owner: "o", repo: "r" });
      // Gitea 29.0 changed the server-side default from all to open
      // (go-gitea/gitea#40078); sending state explicitly keeps the result set
      // identical on every version.
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls?state=open");
    });

    it("getPullRequest builds the pull path", async () => {
      const fetchMock = stubFetch(buildResponse({ number: 42 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getPullRequest("o", "r", 42);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/42");
      expect(lastCall(fetchMock).init.method).toBe("GET");
      expect(result).toEqual({ number: 42 });
    });

    it("createPullRequest posts the pull body", async () => {
      const fetchMock = stubFetch(buildResponse({ number: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.createPullRequest({
        owner: "o", repo: "r", title: "T", head: "feature", base: "main",
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/pulls");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({
        title: "T", body: undefined, head: "feature", base: "main",
        assignee: undefined, assignees: undefined, labels: undefined, milestone: undefined,
      });
      expect(result).toEqual({ number: 1 });
    });

    it("updatePullRequest patches the pull", async () => {
      const fetchMock = stubFetch(buildResponse({ number: 7 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updatePullRequest({ owner: "o", repo: "r", index: 7, state: "closed" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/pulls/7");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({
        title: undefined, body: undefined, base: undefined,
        assignee: undefined, assignees: undefined, labels: undefined, milestone: undefined,
        state: "closed",
      });
    });

    it("updatePullRequest serializes content_version when provided (1.26+ optimistic lock)", async () => {
      const fetchMock = stubFetch(buildResponse({ number: 7 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updatePullRequest({ owner: "o", repo: "r", index: 7, body: "new text", content_version: 4 });
      const body = JSON.parse(lastCall(fetchMock).init.body as string);
      expect(body.body).toBe("new text");
      expect(body.content_version).toBe(4);
    });

    it("updatePullRequest omits content_version when not provided (old servers unaffected)", async () => {
      const fetchMock = stubFetch(buildResponse({ number: 7 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updatePullRequest({ owner: "o", repo: "r", index: 7, title: "renamed" });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).not.toHaveProperty("content_version");
    });

    it("updatePullRequest propagates the 409 conflict with status and body", async () => {
      stubFetch(buildResponse("conflict", 409, "Conflict"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(
        client.updatePullRequest({ owner: "o", repo: "r", index: 7, body: "x", content_version: 1 }),
      ).rejects.toThrow("Gitea API error (409): conflict");
    });

    it("isPullMerged returns true on 2xx", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const merged = await client.isPullMerged("o", "r", 3);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/3/merge");
      expect(lastCall(fetchMock).init.method).toBe("GET");
      expect(merged).toBe(true);
    });

    it("isPullMerged returns false on 404", async () => {
      stubFetch(buildResponse("not merged", 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const merged = await client.isPullMerged("o", "r", 3);
      expect(merged).toBe(false);
    });

    it("isPullMerged rethrows non-404 errors", async () => {
      stubFetch(buildResponse("server error", 500, "Internal Server Error"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.isPullMerged("o", "r", 3)).rejects.toThrow(GiteaApiError);
    });

    it("mergePullRequest posts the merge body and resolves void", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 200));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.mergePullRequest({
        owner: "o", repo: "r", index: 9, Do: "squash",
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/pulls/9/merge");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({
        Do: "squash", MergeTitleField: undefined, MergeMessageField: undefined, SHA: undefined,
      });
      expect(result).toBeUndefined();
    });

    it("mergePullRequest maps merge_title/merge_message onto the wire fields", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 200));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.mergePullRequest({
        owner: "o", repo: "r", index: 9, Do: "merge",
        mergeTitle: "T", mergeMessage: "M",
      });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
        Do: "merge", MergeTitleField: "T", MergeMessageField: "M", SHA: undefined,
      });
    });

    it("mergePullRequest prefers merge_title/merge_message over the raw wire fields", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 200));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.mergePullRequest({
        owner: "o", repo: "r", index: 9, Do: "squash",
        mergeMessage: "new", MergeMessageField: "old",
      });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
        Do: "squash", MergeTitleField: undefined, MergeMessageField: "new", SHA: undefined,
      });
    });

    it("listPullCommits builds the commits path with pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullCommits("o", "r", 5, 1, 30);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/commits?page=1&limit=30");
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("listPullCommits omits query when no pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullCommits("o", "r", 5);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/commits");
    });

    it("listPullFiles builds the files path with pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullFiles("o", "r", 5, 2, 10);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/files?page=2&limit=10");
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("listPullFiles omits query when no pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullFiles("o", "r", 5);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/files");
    });
  });

  describe("branches", () => {
    it("listBranches builds the branches path with pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listBranches({ owner: "o", repo: "r", page: 1, limit: 30 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/branches?page=1&limit=30");
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("listBranches omits query when no pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listBranches({ owner: "o", repo: "r" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/branches");
    });

    it("getBranch URL-encodes a slash-containing branch name", async () => {
      const fetchMock = stubFetch(buildResponse({ name: "feature/login-flow" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getBranch("o", "r", "feature/login-flow");
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/branches/feature%2Flogin-flow");
      expect(lastCall(fetchMock).init.method).toBe("GET");
      expect(result).toEqual({ name: "feature/login-flow" });
    });

    it("getBranch propagates 404 for a missing branch", async () => {
      stubFetch(buildResponse("{\"message\":\"branch not found\"}", 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const err: GiteaApiError = await client.getBranch("o", "r", "nope").then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(GiteaApiError);
      expect(err.status).toBe(404);
    });

    it("createBranch posts the create-branch body", async () => {
      const fetchMock = stubFetch(buildResponse({ name: "release-1" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.createBranch({
        owner: "o", repo: "r", new_branch_name: "release-1", old_branch_name: "main",
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/branches");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({
        new_branch_name: "release-1",
        old_branch_name: "main",
      });
      expect(result).toEqual({ name: "release-1" });
    });

    it("createBranch omits the source ref when omitted (server defaults to the default branch)", async () => {
      const fetchMock = stubFetch(buildResponse({ name: "release-1" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createBranch({ owner: "o", repo: "r", new_branch_name: "release-1" });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
        new_branch_name: "release-1",
        old_branch_name: undefined,
      });
    });

    it("deleteBranch sends DELETE to the encoded branch path", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.deleteBranch("o", "r", "feature/login-flow");
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/branches/feature%2Flogin-flow");
      expect(lastCall(fetchMock).init.method).toBe("DELETE");
      expect(result).toBeUndefined();
    });

    it("deleteBranch propagates the protected-branch 403", async () => {
      stubFetch(buildResponse("{\"message\":\"branch is protected\"}", 403, "Forbidden"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const err: GiteaApiError = await client.deleteBranch("o", "r", "main").then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(GiteaApiError);
      expect(err.status).toBe(403);
    });

    it("compareCommits builds the literal base...head basehead path", async () => {
      const fetchMock = stubFetch(buildResponse({ total_commits: 0, commits: [] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.compareCommits({ owner: "o", repo: "r", base: "main", head: "feature" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/compare/main...feature");
      expect(lastCall(fetchMock).init.method).toBe("GET");
      expect(result).toEqual({ total_commits: 0, commits: [] });
    });

    it("compareCommits URL-encodes each side around the literal '...'", async () => {
      const fetchMock = stubFetch(buildResponse({ total_commits: 2, commits: [] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.compareCommits({ owner: "o", repo: "r", base: "release/1.0", head: "feature/x" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/compare/release%2F1.0...feature%2Fx");
    });
  });

  describe("pull request reviews", () => {
    it("listPullReviews builds the reviews path with pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullReviews({ owner: "o", repo: "r", index: 5, page: 2, limit: 20 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/reviews?page=2&limit=20");
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("listPullReviews omits query when no pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullReviews({ owner: "o", repo: "r", index: 5 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/reviews");
    });

    it("getPullReview builds the review path", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 3, state: "APPROVED" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const review = await client.getPullReview("o", "r", 5, 3);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/reviews/3");
      expect(lastCall(fetchMock).init.method).toBe("GET");
      expect(review).toEqual({ id: 3, state: "APPROVED" });
    });

    it("createPullReview maps the APPROVE event to Gitea's APPROVED wire value", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 9, state: "APPROVED" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const review = await client.createPullReview({ owner: "o", repo: "r", index: 5, event: "APPROVE", body: "LGTM" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/pulls/5/reviews");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ event: "APPROVED", body: "LGTM", commit_id: undefined });
      expect(review).toEqual({ id: 9, state: "APPROVED" });
    });

    it("createPullReview sends REQUEST_CHANGES and COMMENT verbatim", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createPullReview({ owner: "o", repo: "r", index: 5, event: "REQUEST_CHANGES" });
      await client.createPullReview({ owner: "o", repo: "r", index: 5, event: "COMMENT" });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).event).toBe("REQUEST_CHANGES");
      expect(JSON.parse(fetchMock.mock.calls[1][1].body as string).event).toBe("COMMENT");
    });

    it("createPullReview maps line comments onto Gitea's position fields", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 2, state: "REQUEST_CHANGES" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createPullReview({
        owner: "o", repo: "r", index: 5, event: "REQUEST_CHANGES", body: "fix this",
        comments: [
          { path: "src/a.ts", line: 12, body: "unused var" },
          { path: "src/b.ts", line: 4, side: "old", body: "dropped export" },
          { path: "src/c.ts", body: "general note" },
        ],
      });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
        event: "REQUEST_CHANGES",
        body: "fix this",
        commit_id: undefined,
        comments: [
          { path: "src/a.ts", body: "unused var", new_position: 12, old_position: undefined },
          { path: "src/b.ts", body: "dropped export", new_position: undefined, old_position: 4 },
          { path: "src/c.ts", body: "general note", new_position: undefined, old_position: undefined },
        ],
      });
    });

    it("createPullReview omits the comments key when none are given", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1, state: "COMMENT" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.createPullReview({ owner: "o", repo: "r", index: 5, event: "APPROVE" });
      expect("comments" in JSON.parse(lastCall(fetchMock).init.body as string)).toBe(false);
    });

    it("updatePullReview PUTs the replacement body to the review path", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 9, state: "APPROVED", body: "reworded" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.updatePullReview({
        owner: "o", repo: "r", index: 5, id: 9, body: "reworded",
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/pulls/5/reviews/9");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual({ body: "reworded" });
      expect(result).toEqual({ id: 9, state: "APPROVED", body: "reworded" });
    });

    it("updatePullReview percent-encodes owner and repo", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 9 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updatePullReview({ owner: "a b", repo: "c/d", index: 5, id: 9, body: "x" });
      expect(lastCall(fetchMock).url).toBe(
        "https://g/api/v1/repos/a%20b/c%2Fd/pulls/5/reviews/9",
      );
    });

    it("resolveReviewComment posts to resolve for resolved=true", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.resolveReviewComment({
        owner: "o", repo: "r", index: 5, id: 7, resolved: true,
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/pulls/comments/7/resolve");
      expect(init.method).toBe("POST");
      expect(init.body).toBeUndefined();
      expect(result).toBeUndefined();
    });

    it("resolveReviewComment posts to unresolve for resolved=false", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.resolveReviewComment({
        owner: "o", repo: "r", index: 5, id: 7, resolved: false,
      });
      const { url } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/pulls/comments/7/unresolve");
    });

    it("resolveReviewComment surfaces API errors with status and body", async () => {
      stubFetch(buildResponse({ message: "comment not found" }, 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(
        client.resolveReviewComment({ owner: "o", repo: "r", index: 5, id: 7, resolved: true }),
      ).rejects.toThrow(GiteaApiError);
    });

    it("replyReviewComment POSTs the body to the replies endpoint", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 77, body: "fixed" }, 201));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.replyReviewComment({
        owner: "o", repo: "r", index: 5, id: 7, body: "fixed",
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/pulls/5/comments/7/replies");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ body: "fixed" });
      expect(result).toEqual({ id: 77, body: "fixed" });
    });

    it("listPullReviewComments builds the PR-wide comments path with pagination", async () => {
      const comments = [
        { id: 11, body: "nit", path: "src/a.ts", in_reply_to_id: 3, resolver: { id: 2, login: "kim" } },
        { id: 12, body: "thread starter", path: "src/a.ts" },
      ];
      const fetchMock = stubFetch(buildResponse(comments));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.listPullReviewComments({ owner: "o", repo: "r", index: 5, page: 2, limit: 20 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/comments?page=2&limit=20");
      expect(lastCall(fetchMock).init.method).toBe("GET");
      expect(result).toEqual(comments);
    });

    it("listPullReviewComments omits query when no pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullReviewComments({ owner: "o", repo: "r", index: 5 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/comments");
    });

    it("listPullReviewComments percent-encodes owner and repo", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listPullReviewComments({ owner: "a b", repo: "c/d", index: 5 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/a%20b/c%2Fd/pulls/5/comments");
    });

    it("listPullReviewComments surfaces API errors with status and body (endpoint is 29.0+)", async () => {
      stubFetch(buildResponse({ message: "Not Found" }, 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(
        client.listPullReviewComments({ owner: "o", repo: "r", index: 5 }),
      ).rejects.toThrow("Gitea API error (404): ");
    });

    it("getPullRequest passes the 29.0 auto_merge field through untouched", async () => {
      const autoMerge = {
        merge_method: "squash",
        commit_title: "squash title",
        commit_message: "squash body",
        enabled_by: { id: 3, login: "alice" },
      };
      stubFetch(buildResponse({ id: 5, mergeable: true, auto_merge: autoMerge }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const pr = await client.getPullRequest("o", "r", 5);
      expect(pr.mergeable).toBe(true);
      expect(pr.auto_merge).toEqual(autoMerge);
    });

    it("getPullRequest tolerates an absent auto_merge (older servers)", async () => {
      stubFetch(buildResponse({ id: 5, mergeable: false }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const pr = await client.getPullRequest("o", "r", 5);
      expect(pr.auto_merge).toBeUndefined();
    });
  });

  describe("actions", () => {
    it("listActionRuns builds query from filters", async () => {
      const fetchMock = stubFetch(buildResponse({ workflow_runs: [], count: 0 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listActionRuns({
        owner: "o", repo: "r", branch: "main", event: "push", status: "failure",
        actor: "alice", head_sha: "abc123", page: 1, limit: 20,
      });
      expect(lastCall(fetchMock).url).toBe(
        "https://g/api/v1/repos/o/r/actions/runs?branch=main&event=push&status=failure&created_by=alice&head_sha=abc123&page=1&limit=20",
      );
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("listActionRuns omits query when no filters", async () => {
      const fetchMock = stubFetch(buildResponse({ workflow_runs: [], count: 0 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listActionRuns({ owner: "o", repo: "r" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/actions/runs");
    });

    it("getActionRun builds the run path", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 42, status: "success" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getActionRun("o", "r", 42);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/actions/runs/42");
      expect(lastCall(fetchMock).init.method).toBe("GET");
      expect(result).toEqual({ id: 42, status: "success" });
    });

    it("cancelActionRun posts to the cancel endpoint and resolves void on 204", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.cancelActionRun("o", "r", 7);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/actions/runs/7/cancel");
      expect(init.method).toBe("POST");
      expect(result).toBeUndefined();
    });

    it("rerunActionRun posts to the rerun endpoint and returns the run body", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 100, status: "queued" }, 201));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.rerunActionRun("o", "r", 9);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/actions/runs/9/rerun");
      expect(init.method).toBe("POST");
      expect(result).toEqual({ id: 100, status: "queued" });
    });

    it("rerunActionRun resolves undefined on 201 with empty body", async () => {
      stubFetch(buildResponse(undefined, 201));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.rerunActionRun("o", "r", 9);
      expect(result).toBeUndefined();
    });

    it("rerunActionRunFailedJobs posts to the rerun-failed-jobs endpoint", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 201));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.rerunActionRunFailedJobs("o", "r", 12);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/actions/runs/12/rerun-failed-jobs");
      expect(init.method).toBe("POST");
      expect(result).toBeUndefined();
    });

    it("listWorkflowJobs builds the run jobs path with query and parses the envelope", async () => {
      const jobs = { total_count: 2, jobs: [{ id: 11, name: "build", status: "success" }, { id: 12, name: "test", status: "failure" }] };
      const fetchMock = stubFetch(buildResponse(jobs));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.listWorkflowJobs({ owner: "o", repo: "r", runId: 9, status: "failure", page: 2, limit: 50 });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/actions/runs/9/jobs?status=failure&page=2&limit=50");
      expect(init.method).toBe("GET");
      expect(result).toEqual(jobs);
    });

    it("listWorkflowJobs omits the query when no filters", async () => {
      const fetchMock = stubFetch(buildResponse({ total_count: 0, jobs: [] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listWorkflowJobs({ owner: "o", repo: "r", runId: 9 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/actions/runs/9/jobs");
    });

    it("getWorkflowJobLogs returns the raw text blob (not JSON-parsed)", async () => {
      // The endpoint answers text/plain — a body like "{a: 1}" must NOT be
      // JSON-parsed into an object.
      const blob = "2026-01-01T00:00:00Z ##[group]Run node build.js\nok\n";
      const fetchMock = stubFetch(buildResponse(blob));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getWorkflowJobLogs("o", "r", 88);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/actions/jobs/88/logs");
      expect(init.method).toBe("GET");
      expect(result).toBe(blob);
    });

    it("getWorkflowJobLogs throws with status and body on error", async () => {
      stubFetch(buildResponse("no such job", 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.getWorkflowJobLogs("o", "r", 88)).rejects.toThrow(
        "Gitea API error (404): no such job",
      );
    });

    it("deleteWorkflowRun DELETEs the run and resolves void on 204", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.deleteWorkflowRun("o", "r", 9);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/actions/runs/9");
      expect(init.method).toBe("DELETE");
      expect(result).toBeUndefined();
    });

    it("cancelActionRun throws with status and body on error", async () => {
      stubFetch(buildResponse("conflict", 409, "Conflict"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.cancelActionRun("o", "r", 7)).rejects.toThrow(
        "Gitea API error (409): conflict",
      );
    });
  });

  describe("releases", () => {
    it("listReleases builds query from filters", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listReleases({
        owner: "o", repo: "r", draft: false, prerelease: true, page: 1, limit: 20,
      });
      expect(lastCall(fetchMock).url).toBe(
        "https://g/api/v1/repos/o/r/releases?draft=false&pre-release=true&page=1&limit=20",
      );
      expect(lastCall(fetchMock).init.method).toBe("GET");
    });

    it("listReleases omits query when no filters", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listReleases({ owner: "o", repo: "r" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/releases");
    });

    it("getRelease builds the release path", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 42 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getRelease("o", "r", 42);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/releases/42");
      expect(init.method).toBe("GET");
      expect(result).toEqual({ id: 42 });
    });

    it("getReleaseByTag builds the tag path and URL-encodes", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 5 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getReleaseByTag("o", "r", "v1.2.0");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/releases/tags/v1.2.0");
      expect(init.method).toBe("GET");
      expect(result).toEqual({ id: 5 });
    });

    it("createRelease posts the release body", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.createRelease({
        owner: "o", repo: "r", tag_name: "v1.0.0", name: "Title", body: "notes",
        target_commitish: "main", draft: false, prerelease: false,
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/releases");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({
        tag_name: "v1.0.0", name: "Title", body: "notes",
        target_commitish: "main", draft: false, prerelease: false,
      });
      expect(result).toEqual({ id: 1 });
    });

    it("updateRelease patches the release", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 7 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateRelease({ owner: "o", repo: "r", id: 7, name: "New", body: "edited" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/releases/7");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({
        tag_name: undefined, name: "New", body: "edited",
        target_commitish: undefined, draft: undefined, prerelease: undefined,
      });
    });

    it("deleteRelease sends DELETE and resolves void", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.deleteRelease("o", "r", 3);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/releases/3");
      expect(init.method).toBe("DELETE");
      expect(result).toBeUndefined();
    });
  });

  describe("repository", () => {
    it("getRepo sends GET to the repo path", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 9, name: "r", description: "d" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getRepo("o", "r");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r");
      expect(init.method).toBe("GET");
      expect(result).toEqual({ id: 9, name: "r", description: "d" });
    });

    it("updateRepo PATCHes only the provided fields", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1, description: "new" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.updateRepo({ owner: "o", repo: "r", description: "new" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({
        name: undefined, description: "new", website: undefined,
        private: undefined, default_branch: undefined,
      });
      expect(result).toEqual({ id: 1, description: "new" });
    });

    it("updateRepo forwards all metadata fields when provided", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateRepo({
        owner: "o", repo: "r", name: "new-name", description: "d",
        website: "https://x.example", private: true, default_branch: "main",
      });
      const { init } = lastCall(fetchMock);
      expect(JSON.parse(init.body as string)).toEqual({
        name: "new-name", description: "d", website: "https://x.example",
        private: true, default_branch: "main",
      });
    });

    it("updateRepo URL-encodes the owner/repo segments", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateRepo({ owner: "o/r", repo: "r?", description: "d" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o%2Fr/r%3F");
    });

    it("forkRepository POSTs the fork request with name/organization", async () => {
      const fork = {
        id: 9, name: "fork", full_name: "org/fork", owner: { id: 3, login: "org" },
        html_url: "https://g/org/fork", clone_url: "https://g/org/fork.git", ssh_url: "git@g:org/fork.git",
      };
      const fetchMock = stubFetch(buildResponse(fork, 202, "Accepted"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.forkRepository({ owner: "o", repo: "r", name: "fork", organization: "org" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/forks");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ name: "fork", organization: "org" });
      expect(result).toEqual(fork);
    });

    it("forkRepository sends an empty body when no options are given", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 9, name: "r" }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.forkRepository({ owner: "o", repo: "r" });
      const { init } = lastCall(fetchMock);
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({});
    });

    it("forkRepository falls back to the existing fork on 409 (user namespace)", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(buildResponse("fork already exists", 409, "Conflict"))
        .mockResolvedValueOnce(buildResponse({ id: 7, login: "me" }))
        .mockResolvedValueOnce(buildResponse({ id: 9, name: "r", full_name: "me/r" }));
      vi.stubGlobal("fetch", fetchMock);
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.forkRepository({ owner: "o", repo: "r" });
      expect(result).toEqual({ id: 9, name: "r", full_name: "me/r" });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[0][0]).toBe("https://g/api/v1/repos/o/r/forks");
      // No organization given → the fork lives under the authenticated user,
      // resolved through GET /user before the deterministic GET.
      expect(fetchMock.mock.calls[1][0]).toBe("https://g/api/v1/user");
      expect(fetchMock.mock.calls[2][0]).toBe("https://g/api/v1/repos/me/r");
    });

    it("forkRepository also falls back on 422 (older Gitea conflict status)", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(buildResponse("fork already exists", 422, "Unprocessable Entity"))
        .mockResolvedValueOnce(buildResponse({ id: 7, login: "me" }))
        .mockResolvedValueOnce(buildResponse({ id: 9, name: "r", full_name: "me/r" }));
      vi.stubGlobal("fetch", fetchMock);
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.forkRepository({ owner: "o", repo: "r" })).resolves.toMatchObject({
        full_name: "me/r",
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("forkRepository falls back under the organization without GET /user", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(buildResponse("conflict", 409, "Conflict"))
        .mockResolvedValueOnce(buildResponse({ id: 9, name: "my-fork", full_name: "org/my-fork" }));
      vi.stubGlobal("fetch", fetchMock);
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.forkRepository({
        owner: "o", repo: "r", name: "my-fork", organization: "org",
      });
      expect(result).toEqual({ id: 9, name: "my-fork", full_name: "org/my-fork" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe("https://g/api/v1/repos/org/my-fork");
    });

    it("forkRepository propagates non-conflict errors", async () => {
      stubFetch(buildResponse("forbidden", 403, "Forbidden"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.forkRepository({ owner: "o", repo: "r" })).rejects.toThrow(
        "Gitea API error (403): forbidden",
      );
    });
  });

  describe("multi-candidate auth state machine", () => {
    /** Build a candidate with sane defaults. */
    function candidate(overrides: Partial<CandidateCredential>): CandidateCredential {
      return {
        source: "env",
        secret: "sekrit",
        schemes: ["token"],
        status: "pending",
        nextSchemeIndex: 0,
        ...overrides,
      };
    }

    /** Sequence of responses returned one per fetch call. */
    function stubFetchSequence(...responses: FakeResponse[]) {
      const fetchMock = vi.fn();
      responses.forEach((r) => fetchMock.mockResolvedValueOnce(r));
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    /** Response that inspects the Authorization header and picks a status. */
    function authAwareResponse(
      handler: (authHeader: string | undefined) => FakeResponse,
    ): { response: FakeResponse; fetchMock: ReturnType<typeof vi.fn> } {
      const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        return Promise.resolve(handler(headers["Authorization"]));
      });
      vi.stubGlobal("fetch", fetchMock);
      // A stable single response object is not required; return a placeholder.
      return { response: buildResponse({}), fetchMock };
    }

    it("advances to the next candidate when the first returns 401", async () => {
      const fetchMock = stubFetchSequence(
        buildResponse("unauthorized", 401, "Unauthorized"),
        buildResponse({ id: 1 }),
      );
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [
          candidate({ source: "env", secret: "bad", schemes: ["token"] }),
          candidate({ source: "credential-store", secret: "good", schemes: ["token"] }),
        ],
      });
      const issue = await client.getIssue("o", "r", 1);
      expect(issue).toEqual({ id: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // First attempt used the bad candidate.
      const firstHeaders = fetchMock.mock.calls[0][1].headers as Record<string, string>;
      expect(firstHeaders["Authorization"]).toBe("token bad");
      // Second attempt used the good candidate.
      const secondHeaders = fetchMock.mock.calls[1][1].headers as Record<string, string>;
      expect(secondHeaders["Authorization"]).toBe("token good");
    });

    it("throws GiteaApiError(401) when all candidates are exhausted", async () => {
      stubFetchSequence(
        buildResponse("unauthorized", 401, "Unauthorized"),
        buildResponse("forbidden", 403, "Forbidden"),
      );
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [
          candidate({ secret: "a", schemes: ["token"] }),
          candidate({ secret: "b", schemes: ["token"] }),
        ],
      });
      await expect(client.getIssue("o", "r", 1)).rejects.toMatchObject({
        name: "GiteaApiError",
        status: 403,
      });
    });

    it("swaps schemes within a single credential (basic 401 → token 200)", async () => {
      const { fetchMock } = authAwareResponse((auth) => {
        // Basic auth is rejected; token auth is accepted.
        if (auth?.startsWith("Basic ")) return buildResponse("no", 401, "Unauthorized");
        return buildResponse({ id: 7 });
      });
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [
          // Real-looking username → schemes ordered [basic, token].
          candidate({
            source: "credential-store",
            username: "alice",
            secret: "pw",
            schemes: ["basic", "token"],
          }),
        ],
      });
      const issue = await client.getIssue("o", "r", 7);
      expect(issue).toEqual({ id: 7 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const firstAuth = (fetchMock.mock.calls[0][1].headers as Record<string, string>)["Authorization"];
      const secondAuth = (fetchMock.mock.calls[1][1].headers as Record<string, string>)["Authorization"];
      expect(firstAuth.startsWith("Basic ")).toBe(true);
      expect(secondAuth).toBe("token pw");
    });

    it("reuses the active candidate on the second call without re-iterating", async () => {
      const fetchMock = stubFetchSequence(
        buildResponse({ id: 1 }),
        buildResponse({ id: 2 }),
      );
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [candidate({ secret: "tok", schemes: ["token"] })],
      });
      await client.getIssue("o", "r", 1);
      await client.getIssue("o", "r", 2);
      // Exactly 2 fetches — no retry on the second call.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const secondHeaders = fetchMock.mock.calls[1][1].headers as Record<string, string>;
      expect(secondHeaders["Authorization"]).toBe("token tok");
    });

    it("does NOT retry on a 404 (non-auth error propagates immediately)", async () => {
      const fetchMock = stubFetchSequence(buildResponse("not found", 404, "Not Found"));
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [
          candidate({ secret: "a", schemes: ["token"] }),
          candidate({ secret: "b", schemes: ["token"] }),
        ],
      });
      await expect(client.getIssue("o", "r", 1)).rejects.toThrow(
        "Gitea API error (404): not found",
      );
      // Only one fetch — 404 is not an auth error.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does NOT retry on a 500 (server error propagates immediately)", async () => {
      const fetchMock = stubFetchSequence(buildResponse("boom", 500, "Internal Server Error"));
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [candidate({ secret: "a", schemes: ["token"] })],
      });
      await expect(client.getIssue("o", "r", 1)).rejects.toMatchObject({ status: 500 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("getCredentialStatus returns redacted state with no raw secret", async () => {
      stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [
          candidate({
            source: "credential-store",
            username: "ake131998",
            secret: "super-secret-value",
            schemes: ["basic", "token"],
          }),
        ],
      });
      await client.getIssue("o", "r", 1);
      const status = client.getCredentialStatus();
      expect(status.totalCandidates).toBe(1);
      expect(status.activeIndex).toBe(0);
      const serialized = JSON.stringify(status);
      expect(serialized).not.toContain("super-secret-value");
      expect(status.candidates[0].secretPresent).toBe(true);
      expect(status.candidates[0].username).toBe("a***");
      expect(status.candidates[0].status).toBe("active");
    });

    it("getCredentialStatus redacts a repo-url candidate the same way (source surfaced, secret never)", async () => {
      stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [
          candidate({
            source: "repo-url",
            username: "alice",
            secret: "repo-url-s3cret",
            schemes: ["basic", "token"],
          }),
        ],
      });
      await client.getIssue("o", "r", 1);
      const serialized = JSON.stringify(client.getCredentialStatus());
      expect(serialized).toContain('"repo-url"');
      expect(serialized).toContain("a***");
      expect(serialized).toContain("secretPresent\":true");
      expect(serialized).not.toContain("repo-url-s3cret");
    });

    it("getCredentialStatus reflects exhaustion after all attempts fail", async () => {
      stubFetchSequence(
        buildResponse("no", 401, "Unauthorized"),
        buildResponse("no", 401, "Unauthorized"),
      );
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [
          candidate({ secret: "a", schemes: ["token", "basic"] }),
        ],
      });
      await expect(client.getIssue("o", "r", 1)).rejects.toMatchObject({ status: 401 });
      const status = client.getCredentialStatus();
      expect(status.activeIndex).toBeNull();
      expect(status.candidates[0].status).toBe("exhausted");
      expect(status.candidates[0].lastError).toBe("401");
    });

    it("makes anonymous requests when no candidates are configured", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({ baseUrl: "https://g" });
      await client.getIssue("o", "r", 1);
      const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
      expect(headers["Authorization"]).toBeUndefined();
    });

    it("preserves GiteaApiError status for branching without substring matching", async () => {
      stubFetch(buildResponse("unauthorized", 401, "Unauthorized"));
      const client = new GiteaClient({
        baseUrl: "https://g",
        candidates: [candidate({ secret: "a", schemes: ["token"] })],
      });
      let caught: unknown = null;
      try {
        await client.getIssue("o", "r", 1);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GiteaApiError);
      expect((caught as GiteaApiError).status).toBe(401);
    });

    it("an active candidate without a locked scheme falls back to schemes[0]", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({
        baseUrl: "https://g",
        // Active with no activeScheme locked in (e.g. restored state): the
        // request must reuse the candidate's first scheme, not iterate.
        candidates: [candidate({ status: "active", schemes: ["basic", "token"] })],
      });
      const issue = await client.getIssue("o", "r", 1);
      expect(issue).toEqual({ id: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
      // schemes[0] is basic; a missing username falls back to oauth2.
      expect(headers["Authorization"]).toBe(
        `Basic ${Buffer.from("oauth2:sekrit").toString("base64")}`,
      );
    });

    it("synthesizes a GiteaApiError(0) when the candidate list is exhausted before any attempt", async () => {
      const fetchMock = stubFetch(buildResponse({ id: 1 }));
      const client = new GiteaClient({
        baseUrl: "https://g",
        // Already-exhausted at construction: pickNextAttempt has nothing to
        // try and no auth error was ever recorded, so the loop must still
        // fail with a structured error instead of hanging or returning.
        candidates: [candidate({ status: "exhausted" })],
      });
      await expect(client.getIssue("o", "r", 1)).rejects.toMatchObject({
        name: "GiteaApiError",
        status: 0,
        body: "all credential candidates exhausted",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("wiki", () => {
    const wikiPageResponse = {
      title: "Home",
      content_base64: Buffer.from("# Welcome\n", "utf-8").toString("base64"),
      footer: "f",
      sidebar: "s",
      html_url: "https://g/o/r/wiki/Home",
      sub_url: "/Home",
      commit_count: 3,
      last_commit: { sha: "abc", message: "edit" },
    };

    it("listWikiPages builds the paginated list URL", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listWikiPages({ owner: "own", repo: "rp", page: 2, limit: 50 });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/own/rp/wiki/pages?page=2&limit=50");
      expect(init.method).toBe("GET");
    });

    it("listWikiPages omits the query without pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listWikiPages({ owner: "own", repo: "rp" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/own/rp/wiki/pages");
    });

    it("getWikiPage decodes content_base64 into plain content", async () => {
      const fetchMock = stubFetch(buildResponse(wikiPageResponse));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const page = await client.getWikiPage("o", "r", "Home");
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/wiki/page/Home");
      expect(page.content).toBe("# Welcome\n");
      expect(page.title).toBe("Home");
      expect(page.footer).toBe("f");
      expect(page.sidebar).toBe("s");
      expect(page.commit_count).toBe(3);
      expect(page).not.toHaveProperty("content_base64");
    });

    it("getWikiPage encodes the pageName path segment", async () => {
      const fetchMock = stubFetch(buildResponse(wikiPageResponse));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.getWikiPage("o", "r", "Café Guide");
      expect(lastCall(fetchMock).url).toBe(
        `https://g/api/v1/repos/o/r/wiki/page/${encodeURIComponent("Café Guide")}`,
      );
    });

    it("getWikiPage tolerates a missing content_base64", async () => {
      stubFetch(buildResponse({ ...wikiPageResponse, content_base64: undefined }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const page = await client.getWikiPage("o", "r", "Home");
      expect(page.content).toBe("");
    });

    it("createWikiPage posts base64-encoded content and decodes the response", async () => {
      const fetchMock = stubFetch(buildResponse(wikiPageResponse, 201, "Created"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const page = await client.createWikiPage({
        owner: "o",
        repo: "r",
        title: "Home",
        content: "# Welcome\n",
        message: "add home",
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/wiki/new");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({
        title: "Home",
        content_base64: Buffer.from("# Welcome\n", "utf-8").toString("base64"),
        message: "add home",
      });
      expect(page.content).toBe("# Welcome\n");
    });

    it("updateWikiPage sends only provided fields and omits content_base64 when content is absent", async () => {
      const fetchMock = stubFetch(buildResponse(wikiPageResponse));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateWikiPage({ owner: "o", repo: "r", pageName: "Old", title: "New" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/wiki/page/Old");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({ title: "New" });
    });

    it("updateWikiPage base64-encodes provided content", async () => {
      const fetchMock = stubFetch(buildResponse(wikiPageResponse));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.updateWikiPage({ owner: "o", repo: "r", pageName: "Home", content: "new body" });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
        content_base64: Buffer.from("new body", "utf-8").toString("base64"),
      });
    });

    it("deleteWikiPage issues a DELETE and resolves undefined on 204", async () => {
      const fetchMock = stubFetch(buildResponse(undefined, 204, "No Content"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.deleteWikiPage("o", "r", "Home");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/wiki/page/Home");
      expect(init.method).toBe("DELETE");
      expect(result).toBeUndefined();
    });

    it("listWikiRevisions builds the revisions URL with pagination", async () => {
      const fetchMock = stubFetch(buildResponse({ commits: [], count: 0 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const revisions = await client.listWikiRevisions("o", "r", "Home", 2);
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/wiki/revisions/Home?page=2");
      expect(init.method).toBe("GET");
      expect(revisions).toEqual({ commits: [], count: 0 });
    });

    it("listWikiRevisions without pagination sends no query string", async () => {
      const fetchMock = stubFetch(buildResponse({ commits: [], count: 0 }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const revisions = await client.listWikiRevisions("o", "r", "Home");
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/wiki/revisions/Home");
      expect(init.method).toBe("GET");
      expect(revisions).toEqual({ commits: [], count: 0 });
    });
  });

  describe("issue dependencies", () => {
    it("listIssueDependencies builds the dependencies path with pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listIssueDependencies({ owner: "own", repo: "rp", index: 7, page: 2, limit: 50 });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/own/rp/issues/7/dependencies?page=2&limit=50");
      expect(init.method).toBe("GET");
    });

    it("listIssueDependencies omits the query without pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listIssueDependencies({ owner: "o", repo: "r", index: 7 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/issues/7/dependencies");
    });

    it("addIssueDependency POSTs an IssueMeta body and returns the target issue", async () => {
      const target = { number: 7, title: "dependent" };
      const fetchMock = stubFetch(buildResponse(target, 201, "Created"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const issue = await client.addIssueDependency({
        owner: "o", repo: "r", index: 7, depIndex: 9,
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/7/dependencies");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ index: 9, owner: "o", repo: "r" });
      expect(issue).toEqual(target);
    });

    it("addIssueDependency uses depOwner/depRepo for a cross-repo dependency", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.addIssueDependency({
        owner: "o", repo: "r", index: 7, depIndex: 9, depOwner: "other", depRepo: "proj",
      });
      expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
        index: 9, owner: "other", repo: "proj",
      });
    });

    it("removeIssueDependency sends DELETE with an IssueMeta body", async () => {
      const target = { number: 7, title: "dependent" };
      const fetchMock = stubFetch(buildResponse(target));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const issue = await client.removeIssueDependency({
        owner: "o", repo: "r", index: 7, depIndex: 9,
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/7/dependencies");
      expect(init.method).toBe("DELETE");
      expect(JSON.parse(init.body as string)).toEqual({ index: 9, owner: "o", repo: "r" });
      expect(issue).toEqual(target);
    });

    it("listIssueBlocks builds the blocks path with pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listIssueBlocks({ owner: "own", repo: "rp", index: 7, page: 1, limit: 25 });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/own/rp/issues/7/blocks?page=1&limit=25");
      expect(init.method).toBe("GET");
    });

    it("listIssueBlocks omits the query without pagination", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listIssueBlocks({ owner: "o", repo: "r", index: 7 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/issues/7/blocks");
    });

    it("addIssueBlock POSTs to the blocks path with an IssueMeta body", async () => {
      const blocker = { number: 7, title: "blocker" };
      const fetchMock = stubFetch(buildResponse(blocker, 201, "Created"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const issue = await client.addIssueBlock({
        owner: "o", repo: "r", index: 7, depIndex: 9, depOwner: "other", depRepo: "proj",
      });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/7/blocks");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ index: 9, owner: "other", repo: "proj" });
      expect(issue).toEqual(blocker);
    });

    it("removeIssueBlock sends DELETE to the blocks path with an IssueMeta body", async () => {
      const blocker = { number: 7, title: "blocker" };
      const fetchMock = stubFetch(buildResponse(blocker));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const issue = await client.removeIssueBlock({ owner: "o", repo: "r", index: 7, depIndex: 9 });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/issues/7/blocks");
      expect(init.method).toBe("DELETE");
      expect(JSON.parse(init.body as string)).toEqual({ index: 9, owner: "o", repo: "r" });
      expect(issue).toEqual(blocker);
    });

    describe("checkIssueBlocked", () => {
      it("returns not blocked when there are no dependencies", async () => {
        stubFetch(buildResponse([]));
        const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
        const result = await client.checkIssueBlocked({ owner: "o", repo: "r", index: 42 });
        expect(result).toEqual({
          index: 42,
          blocked: false,
          blockers: [],
          total_dependencies: 0,
          open_blockers: 0,
        });
      });

      it("returns blocked when a dependency is open", async () => {
        const open = { number: 7, title: "blocker", state: "open" };
        stubFetch(buildResponse([open]));
        const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
        const result = await client.checkIssueBlocked({ owner: "o", repo: "r", index: 42 });
        expect(result.blocked).toBe(true);
        expect(result.blockers).toEqual([open]);
        expect(result.total_dependencies).toBe(1);
        expect(result.open_blockers).toBe(1);
      });

      it("returns not blocked when every dependency is closed", async () => {
        stubFetch(buildResponse([
          { number: 7, title: "a", state: "closed" },
          { number: 8, title: "b", state: "closed" },
        ]));
        const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
        const result = await client.checkIssueBlocked({ owner: "o", repo: "r", index: 42 });
        expect(result.blocked).toBe(false);
        expect(result.blockers).toEqual([]);
        expect(result.total_dependencies).toBe(2);
        expect(result.open_blockers).toBe(0);
      });

      it("filters mixed states, keeping only open blockers", async () => {
        stubFetch(buildResponse([
          { number: 7, title: "open blocker", state: "open" },
          { number: 8, title: "done", state: "closed" },
          { number: 9, title: "in review", state: "review" },
        ]));
        const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
        const result = await client.checkIssueBlocked({ owner: "o", repo: "r", index: 42 });
        expect(result.blocked).toBe(true);
        expect(result.blockers).toEqual([
          { number: 7, title: "open blocker", state: "open" },
          { number: 9, title: "in review", state: "review" },
        ]);
        expect(result.total_dependencies).toBe(3);
        expect(result.open_blockers).toBe(2);
      });

      it("paginates through the dependency endpoint until a short page", async () => {
        const fullPage = Array.from({ length: 100 }, (_, i) => ({
          number: i + 1, title: `dep-${i + 1}`, state: i === 0 ? "open" : "closed",
        }));
        const fetchMock = stubFetch(buildResponse([]));
        fetchMock
          .mockResolvedValueOnce(buildResponse(fullPage))
          .mockResolvedValueOnce(buildResponse([{ number: 101, title: "last", state: "open" }]));
        const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
        const result = await client.checkIssueBlocked({ owner: "o", repo: "r", index: 42 });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [first, second] = fetchMock.mock.calls.map(([url]) => url as string);
        expect(first).toBe("https://g/api/v1/repos/o/r/issues/42/dependencies?page=1&limit=100");
        expect(second).toBe("https://g/api/v1/repos/o/r/issues/42/dependencies?page=2&limit=100");
        expect(result.total_dependencies).toBe(101);
        expect(result.blocked).toBe(true);
        expect(result.blockers.map((b) => b.number)).toEqual([1, 101]);
        expect(result.open_blockers).toBe(2);
      });

      it("propagates a 404 from the dependency endpoint", async () => {
        stubFetch(buildResponse("dependencies disabled", 404, "Not Found"));
        const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
        await expect(client.checkIssueBlocked({ owner: "o", repo: "r", index: 42 })).rejects.toThrow(
          "Gitea API error (404): dependencies disabled",
        );
      });
    });
  });

  describe("projects", () => {
    it("listProjects GETs the repo projects endpoint with default branch state omitted", async () => {
      const projects = [{ id: 1, title: "Board", state: "open" }];
      const fetchMock = stubFetch(buildResponse(projects));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.listProjects({ owner: "o", repo: "r" });
      expect(result).toEqual(projects);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/projects");
    });

    it("listProjects passes state/page/limit as query parameters", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.listProjects({ owner: "o", repo: "r", state: "closed", page: 2, limit: 50 });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/projects?state=closed&page=2&limit=50");
    });

    it("listProjects propagates an API error", async () => {
      stubFetch(buildResponse("forbidden", 403, "Forbidden"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.listProjects({ owner: "o", repo: "r" })).rejects.toThrow("Gitea API error (403)");
    });

    it("getProject GETs the project by id", async () => {
      const project = { id: 7, title: "Roadmap", state: "open", num_issues: 3, num_open_issues: 2 };
      const fetchMock = stubFetch(buildResponse(project));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getProject({ owner: "o", repo: "r", id: 7 });
      expect(result).toEqual(project);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/projects/7");
    });

    it("getProject throws GiteaApiError with the API's status when the project is missing", async () => {
      stubFetch(buildResponse("project not found", 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.getProject({ owner: "o", repo: "r", id: 99 })).rejects.toBeInstanceOf(GiteaApiError);
      await expect(client.getProject({ owner: "o", repo: "r", id: 99 })).rejects.toThrow(
        "Gitea API error (404): project not found",
      );
    });
  });

  describe("getFileContents", () => {
    it("GETs the contents endpoint for a file and decodes the base64 body", async () => {
      const fetchMock = stubFetch(
        buildResponse({
          name: "README.md",
          path: "README.md",
          sha: "abc",
          type: "file",
          size: 11,
          encoding: "base64",
          content: Buffer.from("hello world", "utf-8").toString("base64"),
          html_url: "https://g/o/r/src/README.md",
          download_url: "https://g/o/r/raw/branch/main/README.md",
        }),
      );
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getFileContents({ owner: "o", repo: "r", filepath: "README.md" });
      expect(Array.isArray(result)).toBe(false);
      const entry = result as { content: string; encoding?: string };
      expect(entry.content).toBe("hello world");
      expect(entry.encoding).toBeUndefined();
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/contents/README.md");
    });

    it("encodes each path segment separately so nested paths keep literal slashes", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.getFileContents({ owner: "o", repo: "r", filepath: "src/deep dir/mod ule.ts" });
      expect(lastCall(fetchMock).url).toBe(
        "https://g/api/v1/repos/o/r/contents/src/deep%20dir/mod%20ule.ts",
      );
    });

    it("passes ref as a query parameter", async () => {
      const fetchMock = stubFetch(
        buildResponse({
          name: "a.ts", path: "a.ts", sha: "s", type: "file", size: 1,
          encoding: "base64", content: Buffer.from("x", "utf-8").toString("base64"),
        }),
      );
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.getFileContents({ owner: "o", repo: "r", filepath: "a.ts", ref: "release/v1" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/contents/a.ts?ref=release%2Fv1");
    });

    it("returns a directory listing array untouched (no content to decode)", async () => {
      stubFetch(
        buildResponse([
          { name: "src", path: "src", sha: "d", type: "dir", size: 0 },
          { name: "main.go", path: "main.go", sha: "f", type: "file", size: 12 },
        ]),
      );
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.getFileContents({ owner: "o", repo: "r", filepath: "" });
      expect(Array.isArray(result)).toBe(true);
      expect((result as unknown[]).length).toBe(2);
    });

    it("keeps symlink target and submodule url fields as-is", async () => {
      stubFetch(
        buildResponse({ name: "link", path: "link", sha: "l", type: "symlink", size: 4, target: "real.md" }),
      );
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const entry = (await client.getFileContents({ owner: "o", repo: "r", filepath: "link" })) as {
        type: string;
        target?: string;
      };
      expect(entry.type).toBe("symlink");
      expect(entry.target).toBe("real.md");
    });

    it("propagates a 404 for a missing path", async () => {
      stubFetch(buildResponse("no such path", 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(
        client.getFileContents({ owner: "o", repo: "r", filepath: "nope.txt" }),
      ).rejects.toThrow("Gitea API error (404): no such path");
    });
  });

  describe("searchCode", () => {
    it("GETs the repo-scoped code search endpoint with the query", async () => {
      const results = {
        total_count: 1,
        incomplete_results: false,
        items: [{ name: "server.ts", path: "src/server.ts", language: "TypeScript" }],
      };
      const fetchMock = stubFetch(buildResponse(results));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.searchCode({ owner: "o", repo: "r", q: "registerTool" });
      expect(result).toEqual(results);
      expect(lastCall(fetchMock).url).toBe(
        "https://g/api/v1/repos/o/r/code/search?q=registerTool",
      );
    });

    it("passes ref/page/limit as query parameters", async () => {
      const fetchMock = stubFetch(buildResponse({ total_count: 0, items: [] }));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.searchCode({ owner: "o", repo: "r", q: "a b", ref: "dev", page: 2, limit: 25 });
      expect(lastCall(fetchMock).url).toBe(
        "https://g/api/v1/repos/o/r/code/search?q=a+b&ref=dev&page=2&limit=25",
      );
    });

    it("propagates the API error when the server lacks code search (< 29.0)", async () => {
      stubFetch(buildResponse("not found", 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.searchCode({ owner: "o", repo: "r", q: "x" })).rejects.toThrow(
        "Gitea API error (404): not found",
      );
    });
  });

  describe("cherryPickCommit / revertCommit", () => {
    it("POSTs the cherry-pick endpoint with the CherryPickOptions body", async () => {
      const fetchMock = stubFetch(buildResponse({ commit: { sha: "new" } }, 201, "Created"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.cherryPickCommit({
        owner: "o",
        repo: "r",
        sha: "abc123",
        branch: "release",
        new_branch: "backport",
        message: "Backport",
        dry_run: false,
        signoff: true,
      });
      expect(result).toEqual({ commit: { sha: "new" } });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/commits/abc123/cherry-pick");
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        branch: "release",
        new_branch: "backport",
        message: "Backport",
        dry_run: false,
        force_push: undefined,
        signoff: true,
        author: undefined,
        committer: undefined,
        dates: undefined,
      });
    });

    it("POSTs the revert endpoint with the same options shape", async () => {
      const fetchMock = stubFetch(buildResponse({ commit: { sha: "rv" } }, 201, "Created"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.revertCommit({ owner: "o", repo: "r", sha: "def456", message: "Revert!" });
      const { url, init } = lastCall(fetchMock);
      expect(url).toBe("https://g/api/v1/repos/o/r/commits/def456/revert");
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body)).message).toBe("Revert!");
    });

    it("percent-encodes the sha path segment", async () => {
      const fetchMock = stubFetch(buildResponse({}, 204, "No Content"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.cherryPickCommit({ owner: "o", repo: "r", sha: "aa bb" });
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/commits/aa%20bb/cherry-pick");
    });

    it("propagates a conflict when the pick cannot apply", async () => {
      stubFetch(buildResponse("conflict", 409, "Conflict"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(
        client.revertCommit({ owner: "o", repo: "r", sha: "def456" }),
      ).rejects.toThrow("Gitea API error (409): conflict");
    });
  });

  describe("listMergeQueue", () => {
    it("GETs the pull request's merge queue entry", async () => {
      const entry = {
        pull_request_index: 5,
        base_branch: "main",
        state: "awaiting_checks",
        position: 2,
        enqueued_at: "2026-01-01T00:00:00Z",
        merge_group_head_sha: "",
        merge_group_head_ref: "",
      };
      const fetchMock = stubFetch(buildResponse(entry));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const result = await client.listMergeQueue({ owner: "o", repo: "r", index: 5 });
      expect(result).toEqual(entry);
      expect(lastCall(fetchMock).url).toBe("https://g/api/v1/repos/o/r/pulls/5/merge-queue");
    });

    it("propagates a 404 when merge queues are disabled for the repo", async () => {
      stubFetch(buildResponse("no merge queue", 404, "Not Found"));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.listMergeQueue({ owner: "o", repo: "r", index: 5 })).rejects.toThrow(
        "Gitea API error (404): no merge queue",
      );
    });
  });

  describe("URL path traversal guard (audit M17-F2)", () => {
    const dotSegmentError = /'\.' and '\.\.' URL path segments/;

    it("rejects a '..' filepath before any fetch", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.getFileContents({ owner: "o", repo: "r", filepath: ".." })).rejects.toThrow(
        PathTraversalError,
      );
      await expect(
        client.getFileContents({ owner: "o", repo: "r", filepath: "../other/repo/file" }),
      ).rejects.toThrow(dotSegmentError);
      await expect(
        client.getFileContents({ owner: "o", repo: "r", filepath: "docs/../.." }),
      ).rejects.toThrow(dotSegmentError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects percent-encoded dot filepaths with the same message as raw '..'", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      const variants = ["..", "%2e%2e", "%2E%2E", "%2e.", ".%2E", "%252e%252e"];
      const messages: string[] = [];
      for (const filepath of variants) {
        const err = await client.getFileContents({ owner: "o", repo: "r", filepath }).then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(err).toBeInstanceOf(PathTraversalError);
        messages.push((err as Error).message);
      }
      expect(new Set(messages).size).toBe(1);
      expect(messages[0]).toMatch(dotSegmentError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects '..' in owner, repo, branch, tag, topic, wiki page, and sha", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(client.getIssue("..", "r", 1)).rejects.toThrow(dotSegmentError);
      await expect(client.getIssue("o", "..", 1)).rejects.toThrow(dotSegmentError);
      await expect(client.getBranch("o", "r", "..")).rejects.toThrow(dotSegmentError);
      await expect(client.deleteBranch("o", "r", "%2e%2e")).rejects.toThrow(dotSegmentError);
      await expect(client.getReleaseByTag("o", "r", "..")).rejects.toThrow(dotSegmentError);
      await expect(client.addTopic("o", "r", "..")).rejects.toThrow(dotSegmentError);
      await expect(client.getWikiPage("o", "r", "..")).rejects.toThrow(dotSegmentError);
      await expect(client.cherryPickCommit({ owner: "o", repo: "r", sha: ".." })).rejects.toThrow(
        dotSegmentError,
      );
      await expect(
        client.compareCommits({ owner: "o", repo: "r", base: "..", head: "main" }),
      ).rejects.toThrow(dotSegmentError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("still resolves legitimate dotted names", async () => {
      const fetchMock = stubFetch(buildResponse([]));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await client.getFileContents({ owner: "o", repo: "r", filepath: ".gitignore" });
      await client.getFileContents({ owner: "o", repo: "r", filepath: "src/foo..bar.ts" });
      await client.getBranch("o", "r", "release/1.0");
      const [firstUrl, secondUrl, thirdUrl] = fetchMock.mock.calls.map((call) => call[0] as string);
      expect(firstUrl).toBe("https://g/api/v1/repos/o/r/contents/.gitignore");
      expect(secondUrl).toBe("https://g/api/v1/repos/o/r/contents/src/foo..bar.ts");
      expect(thirdUrl).toBe("https://g/api/v1/repos/o/r/branches/release%2F1.0");
    });

    it("rejects the report's contents-endpoint escape chain before any fetch", async () => {
      const fetchMock = stubFetch(buildResponse({}));
      const client = new GiteaClient({ baseUrl: "https://g", token: "t" });
      await expect(
        client.getFileContents({
          owner: "o",
          repo: "r",
          filepath: "../../../../latest/meta-data/iam/security-credentials",
        }),
      ).rejects.toThrow(PathTraversalError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps an undecodable segment as-is instead of treating it as a dot segment", () => {
      // "100%" fails decodeURIComponent outright (dangling %) — the decode
      // loop must stop and keep the raw value. "1%25" decodes once to "1%"
      // and only then becomes undecodable, proving the break fires mid-loop.
      expect(decodeUrlPathSegment("100%")).toBe("100%");
      expect(decodeUrlPathSegment("1%25")).toBe("1%");
      // The kept value is therefore never mistaken for a dot segment and is
      // percent-encoded like any other literal input.
      expect(() => encodePathSegment("100%", "ref")).not.toThrow();
      expect(encodePathSegment("100%", "ref")).toBe("100%25");
    });

    describe("assertApiPathHasNoDotSegments (doRequest backstop)", () => {
      it("accepts plain routes and keeps the query string opaque", () => {
        expect(() => assertApiPathHasNoDotSegments("/repos/o/r/contents/a/b")).not.toThrow();
        expect(() => assertApiPathHasNoDotSegments("/repos/o/r?ref=..")).not.toThrow();
        expect(() => assertApiPathHasNoDotSegments("/version")).not.toThrow();
      });

      it("rejects raw and encoded dot segments anywhere in the route", () => {
        const paths = [
          "/repos/../r/issues",
          "/api/x/./y",
          "/repos/o/r/branches/%2e%2e",
          "/repos/o/r/branches/%2E%2E",
          "/a/%2e./b",
          "/a/.%2E/b",
          "/x/%252e%252e/y",
        ];
        for (const route of paths) {
          expect(() => assertApiPathHasNoDotSegments(route)).toThrow(PathTraversalError);
        }
      });
    });

    describe("assertApiUrlWithinBase (post-URL defense in depth)", () => {
      it("accepts URLs under the API base, including a baseUrl subpath", () => {
        expect(() =>
          assertApiUrlWithinBase(new URL("https://g/api/v1/repos/o/r"), "https://g"),
        ).not.toThrow();
        expect(() =>
          assertApiUrlWithinBase(new URL("https://g/gitea/api/v1/repos/o/r"), "https://g/gitea"),
        ).not.toThrow();
      });

      it("rejects a normalized URL that escaped the API base", () => {
        // new URL() collapses dot segments; the backstop guards the /api/v1
        // boundary. Four '..' segments stay inside the base (the pathname
        // check passes — dot-segment rejection is what blocks that request),
        // a fifth escapes it and is rejected here.
        const withinBase = new URL("https://g/api/v1/repos/o/r/contents/../../../../latest/meta-data");
        expect(withinBase.pathname).toBe("/api/v1/latest/meta-data");
        expect(() => assertApiUrlWithinBase(withinBase, "https://g")).not.toThrow();
        const escaped = new URL(
          // /api/v1/repos/o/r/contents is six segments deep — six '..' land on the host root
          `https://g/api/v1/repos/o/r/contents/${"../".repeat(6)}latest/meta-data`,
        );
        expect(escaped.pathname).toBe("/latest/meta-data");
        expect(() => assertApiUrlWithinBase(escaped, "https://g")).toThrow(PathTraversalError);
        expect(() =>
          assertApiUrlWithinBase(new URL("https://g/api/v1/repos"), "https://g/gitea"),
        ).toThrow(PathTraversalError);
      });
    });
  });
});

describe("GiteaClient response body caps (audit F5)", () => {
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
    const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
    await expect(client.listMyRepos()).rejects.toThrow(
      "Gitea API response too large: the body exceeds the 10485760 byte cap (status 200).",
    );
  });

  it("replaces an error body over the 64 KiB cap with the fixed placeholder (streamed body)", async () => {
    const overCap = "y".repeat(64 * 1024 + 1);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      streamResponse([overCap], 500, "Internal Server Error"),
    ));
    const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
    const err = (await client.listMyRepos().catch((e: unknown) => e)) as GiteaApiError;
    expect(err).toBeInstanceOf(GiteaApiError);
    expect(err.status).toBe(500);
    expect(err.message).toContain("Gitea API error (500)");
    expect(err.message).toContain("(error body omitted: over the 64 KiB error-body cap)");
    expect(err.message).not.toContain("yyyyy");
  });

  it("keeps an error body of exactly the 64 KiB cap verbatim", async () => {
    const atCap = "e".repeat(64 * 1024);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      streamResponse([atCap], 503, "Service Unavailable"),
    ));
    const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
    const err = (await client.listMyRepos().catch((e: unknown) => e)) as GiteaApiError;
    expect(err).toBeInstanceOf(GiteaApiError);
    expect(err.status).toBe(503);
    expect(err.body).toBe(atCap);
  });

  it("keeps a small error body verbatim through the streaming path", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      streamResponse(["repo ", "not found"], 404, "Not Found"),
    ));
    const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
    await expect(client.listMyRepos()).rejects.toThrow("Gitea API error (404): repo not found");
  });

  it("caps bodies read through the text() fallback (mock responses without a stream body)", async () => {
    const overCap = "z".repeat(10 * 1024 * 1024 + 1);
    stubFetch(buildResponse(overCap));
    const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
    await expect(client.listMyRepos()).rejects.toThrow(/body exceeds the 10485760 byte cap/);
  });

  it("caps error bodies read through the text() fallback (mock responses without a stream body)", async () => {
    stubFetch(buildResponse("e".repeat(64 * 1024 + 1), 503, "Service Unavailable"));
    const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
    const err = (await client.listMyRepos().catch((e: unknown) => e)) as GiteaApiError;
    expect(err).toBeInstanceOf(GiteaApiError);
    expect(err.status).toBe(503);
    expect(err.message).toContain("(error body omitted: over the 64 KiB error-body cap)");
    expect(err.body).not.toContain("eeeee");
  });

  it("admits a streaming success body just under the cap", async () => {
    const underCap = "[]".padEnd(10 * 1024 * 1024, " ");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(underCap)));
    const client = new GiteaClient({ baseUrl: "https://g.example", token: "t" });
    await expect(client.listMyRepos()).resolves.toEqual([]);
  });
});
