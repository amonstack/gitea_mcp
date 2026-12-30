import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  TOOL_VERSION_GATES,
  formatVersionGateMessage,
  isVersionBelow,
  parseGiteaVersion,
} from "../version-gate.js";
import { versionGateHandler } from "../server.js";
import type { ToolCallHandler, ToolCallResult } from "../server.js";

/** A handler result proving the real handler ran (identity marker). */
const HANDLER_RAN: ToolCallResult = { content: [{ type: "text", text: "handler-ran" }] };

/** Stub for the SDK's `extra` handler argument — no gate test ever reads it. */
const NOOP_EXTRA = {} as Parameters<ToolCallHandler>[1];

/** Narrow a tool result's first content block to its text (every gate result is text). */
function firstText(result: ToolCallResult): string {
  const block = result.content[0];
  if (block.type !== "text") throw new Error(`expected a text block, got ${block.type}`);
  return block.text;
}

describe("parseGiteaVersion", () => {
  it("parses plain three-segment versions", () => {
    expect(parseGiteaVersion("29.0.0")).toEqual([29, 0, 0]);
    expect(parseGiteaVersion("1.24.6")).toEqual([1, 24, 6]);
    expect(parseGiteaVersion("0.0.0")).toEqual([0, 0, 0]);
  });

  it("tolerates suffixes and prefixes", () => {
    expect(parseGiteaVersion("29.0.0+dev-2080-gabc123")).toEqual([29, 0, 0]);
    expect(parseGiteaVersion("1.25.0-rc0")).toEqual([1, 25, 0]);
    expect(parseGiteaVersion("1.26.0~dev")).toEqual([1, 26, 0]);
    expect(parseGiteaVersion("v1.24.0")).toEqual([1, 24, 0]);
  });

  it("returns null for unparsable input", () => {
    expect(parseGiteaVersion("dev")).toBeNull();
    expect(parseGiteaVersion("")).toBeNull();
    expect(parseGiteaVersion("1.2")).toBeNull();
    expect(parseGiteaVersion("main")).toBeNull();
  });

  it("anchors at the string start (audit F4): mid-string versions no longer match", () => {
    expect(parseGiteaVersion("Gitea 1.24.6")).toBeNull();
    expect(parseGiteaVersion("  1.24.6")).toBeNull();
    expect(parseGiteaVersion("dev-1.24.6")).toBeNull();
  });

  it("truncates hostile over-length input before matching (audit F4)", () => {
    // A 60k-digit payload used to drive quadratic backtracking on every
    // gated call; the anchor makes matching linear and the 64-char cap
    // bounds the input before the regex ever runs.
    expect(parseGiteaVersion(`${"1".repeat(60_000)}.`)).toBeNull();
    // Leading three segments inside the first 64 chars still parse after
    // truncation; the over-cap tail is dropped. The whole leading digit run
    // is one segment, so the expected major is the 60-digit number itself.
    expect(parseGiteaVersion(`${"1".repeat(60)}.2.3${"x".repeat(20)}`)).toEqual([
      Number("1".repeat(60)),
      2,
      3,
    ]);
    // A version that starts beyond the cap is unreachable (fail-open).
    expect(parseGiteaVersion(`${"x".repeat(64)}1.2.3`)).toBeNull();
  });
});

describe("isVersionBelow", () => {
  it("treats equality as not below", () => {
    expect(isVersionBelow("29.0.0", "29.0.0")).toBe(false);
    expect(isVersionBelow("1.26.4", "1.26.0")).toBe(false);
  });

  it("detects older major/minor/patch", () => {
    expect(isVersionBelow("1.24.6", "1.25.0")).toBe(true);
    expect(isVersionBelow("28.5.0", "29.0.0")).toBe(true);
    expect(isVersionBelow("1.25.5", "1.25.6")).toBe(true);
    expect(isVersionBelow("29.0.0", "1.26.0")).toBe(false);
  });

  it("compares numerically, not lexicographically", () => {
    expect(isVersionBelow("2.0.0", "10.0.0")).toBe(true);
    expect(isVersionBelow("10.0.0", "2.0.0")).toBe(false);
    expect(isVersionBelow("1.9.0", "1.10.0")).toBe(true);
  });

  it("fails open on null/undefined/unparsable current versions", () => {
    expect(isVersionBelow(null, "29.0.0")).toBe(false);
    expect(isVersionBelow(undefined, "1.24.0")).toBe(false);
    expect(isVersionBelow("dev", "1.24.0")).toBe(false);
    expect(isVersionBelow("", "1.24.0")).toBe(false);
  });
});

describe("formatVersionGateMessage", () => {
  const gate = TOOL_VERSION_GATES["list_workflow_jobs"];

  it("is a single line containing tool, min version, current version, capability, fallback", () => {
    const message = formatVersionGateMessage("list_workflow_jobs", gate, "1.24.6");
    expect(message).not.toContain("\n");
    expect(message).toContain("list_workflow_jobs");
    expect(message).toContain("1.25.0");
    expect(message).toContain("1.24.6");
    expect(message).toContain(gate.capability);
    expect(message).toContain(gate.fallback!);
  });

  it("points the caller at gitea_status for verification", () => {
    expect(formatVersionGateMessage("list_workflow_jobs", gate, "1.24.6")).toContain(
      "Call gitea_status",
    );
  });

  it("omits the fallback sentence when the gate has none", () => {
    const message = formatVersionGateMessage("t", { minVersion: "1.2.3", capability: "c" }, "1.0.0");
    // Exact shape: no fallback sentence sits between the capability and the
    // gitea_status pointer.
    expect(message).toBe(
      "t requires Gitea >= 1.2.3, but the connected server reports 1.0.0 (c). Call gitea_status to verify the detected server version.",
    );
  });

  it("reports an unknown version as such", () => {
    const message = formatVersionGateMessage("list_workflow_jobs", gate, null);
    expect(message).toContain("an unknown version");
    expect(message).toContain("1.25.0");
  });
});

describe("TOOL_VERSION_GATES registry", () => {
  it("carries the contract keys and minimum versions", () => {
    expect(Object.keys(TOOL_VERSION_GATES).sort()).toEqual(
      [
        "add_issue_assignees",
        "cherry_pick_commit",
        "delete_workflow_run",
        "get_project",
        "get_workflow_job_logs",
        "list_merge_queue",
        "list_projects",
        "list_pull_review_comments",
        "list_workflow_jobs",
        "remove_issue_assignees",
        "reply_review_comment",
        "resolve_review_comment",
        "revert_commit",
        "search_code",
        "update_pull_review",
      ].sort(),
    );
    expect(TOOL_VERSION_GATES["update_pull_review"].minVersion).toBe("29.0.0");
    expect(TOOL_VERSION_GATES["resolve_review_comment"].minVersion).toBe("1.26.0");
    expect(TOOL_VERSION_GATES["reply_review_comment"].minVersion).toBe("1.27.0");
    expect(TOOL_VERSION_GATES["list_pull_review_comments"].minVersion).toBe("29.0.0");
    expect(TOOL_VERSION_GATES["list_projects"].minVersion).toBe("28.0.0");
    expect(TOOL_VERSION_GATES["get_project"].minVersion).toBe("28.0.0");
    expect(TOOL_VERSION_GATES["add_issue_assignees"].minVersion).toBe("1.27.0");
    expect(TOOL_VERSION_GATES["remove_issue_assignees"].minVersion).toBe("1.27.0");
    expect(TOOL_VERSION_GATES["list_merge_queue"].minVersion).toBe("29.0.0");
    expect(TOOL_VERSION_GATES["get_workflow_job_logs"].minVersion).toBe("1.24.0");
    expect(TOOL_VERSION_GATES["list_workflow_jobs"].minVersion).toBe("1.25.0");
    expect(TOOL_VERSION_GATES["delete_workflow_run"].minVersion).toBe("1.25.0");
    expect(TOOL_VERSION_GATES["search_code"].minVersion).toBe("29.0.0");
    expect(TOOL_VERSION_GATES["cherry_pick_commit"].minVersion).toBe("29.0.0");
    expect(TOOL_VERSION_GATES["revert_commit"].minVersion).toBe("29.0.0");
  });

  it("does not gate endpoints that predate the supported version range", () => {
    expect("get_file_contents" in TOOL_VERSION_GATES).toBe(false);
  });

  it("every gate names its capability and a concrete fallback", () => {
    for (const [name, gate] of Object.entries(TOOL_VERSION_GATES)) {
      expect(gate.capability.length, `${name} capability`).toBeGreaterThan(0);
      expect(gate.fallback?.length, `${name} fallback`).toBeGreaterThan(0);
    }
  });
});

describe("versionGateHandler", () => {
  const gates = TOOL_VERSION_GATES;

  it("blocks a below-minimum version with an isError message and skips the handler", async () => {
    const handler = vi.fn(async () => HANDLER_RAN);
    const gated = versionGateHandler("gitea", async () => "1.24.6", "list_workflow_jobs", handler);
    const result = await gated({}, NOOP_EXTRA);
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("requires Gitea >= 1.25.0");
    expect(firstText(result)).toContain("1.24.6");
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets equal and higher versions through", async () => {
    for (const version of ["1.25.0", "1.26.4", "29.0.0"]) {
      const handler = vi.fn(async () => HANDLER_RAN);
      const gated = versionGateHandler("gitea", async () => version, "list_workflow_jobs", handler);
      await expect(gated({}, NOOP_EXTRA)).resolves.toBe(HANDLER_RAN);
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("fails open when the version is null or unparsable", async () => {
    for (const version of [null, "dev"]) {
      const handler = vi.fn(async () => HANDLER_RAN);
      const gated = versionGateHandler("gitea", async () => version, "list_workflow_jobs", handler);
      await expect(gated({}, NOOP_EXTRA)).resolves.toBe(HANDLER_RAN);
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("passes tools with no gate entry through, even on old servers, without a version probe", async () => {
    const handler = vi.fn(async () => HANDLER_RAN);
    const getServerVersion = vi.fn(async () => "1.10.0");
    const gated = versionGateHandler("gitea", getServerVersion, "list_issues", handler);
    await expect(gated({}, NOOP_EXTRA)).resolves.toBe(HANDLER_RAN);
    expect(handler).toHaveBeenCalledTimes(1);
    // Unregistered tool names skip the /version request entirely.
    expect(getServerVersion).not.toHaveBeenCalled();
  });

  it("passes every call through on the gitlab platform", async () => {
    for (const name of Object.keys(gates)) {
      const handler = vi.fn(async () => HANDLER_RAN);
      const gated = versionGateHandler("gitlab", async () => "1.10.0", name, handler);
      await expect(gated({}, NOOP_EXTRA)).resolves.toBe(HANDLER_RAN);
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });
});

describe("compile-level probe: gate handler fits registerTool (review r1 P1)", () => {
  /**
   * Pins the integration contract at compile time: a gate-wrapped handler
   * MUST satisfy `server.registerTool`'s callback type with a real
   * inputSchema — typed input access, the SDK `extra` parameter, and a
   * `CallToolResult`-shaped return — with no casts anywhere in the
   * registration below. This block mirrors the
   * `withVersionGate(toolName, handler)` binding inside `createServer`; if
   * the signature regresses, `npm run lint` (real emit) fails here instead
   * of the breakage surfacing in a follow-up tool task.
   */
  it("wraps a typed handler onto a real registerTool and still gates at runtime", async () => {
    const server = new McpServer({ name: "gitea-mcp-gate-probe", version: "0.0.0" });
    const getServerVersion = vi.fn(async () => "1.20.0");
    const withVersionGate = <I,>(
      toolName: string,
      handler: ToolCallHandler<I>,
    ): ToolCallHandler<I> => versionGateHandler("gitea", getServerVersion, toolName, handler);

    interface ResolveArgs {
      index: number;
    }
    server.registerTool(
      "resolve_review_comment_probe",
      {
        description: "Compile-level probe: gate-wrapped handler on a real inputSchema",
        inputSchema: { index: z.number().int().min(1).describe("Comment index") },
      },
      withVersionGate("resolve_review_comment", async (input: ResolveArgs, _extra) => ({
        content: [{ type: "text", text: `resolved comment ${input.index}` }],
      })),
    );

    // Runtime side of the same probe: an old server (1.20.0 < 1.26.0) gets
    // the gate message and the handler body stays untouched. The local record
    // type narrows the content union to the text block this probe returns.
    const registered = (
      server as unknown as {
        _registeredTools: Record<
          string,
          {
            handler: (
              input: ResolveArgs,
            ) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;
          }
        >;
      }
    )._registeredTools["resolve_review_comment_probe"];
    const result = await registered.handler({ index: 5 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("requires Gitea >= 1.26.0");
    expect(result.content[0].text).toContain("1.20.0");
  });
});
