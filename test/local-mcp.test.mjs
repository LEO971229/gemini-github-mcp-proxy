import { describe, expect, it } from "vitest";
import {
  formatOutput,
  handleRpcMessage,
  isBlockedWriteGhArgs,
  isReadOnlyGhArgs,
  stripAnsi,
  validateGitRemoteArgs,
} from "../scripts/gh-local-mcp.mjs";

describe("gh-local-mcp", () => {
  it("allows read-only gh subcommands and GET/query api calls", () => {
    expect(isReadOnlyGhArgs(["status"])).toBe(true);
    expect(isReadOnlyGhArgs(["pr", "checks", "42"])).toBe(true);
    expect(isReadOnlyGhArgs(["run", "view", "12345", "--log-failed"])).toBe(true);
    expect(isReadOnlyGhArgs(["release", "list"])).toBe(true);
    expect(isReadOnlyGhArgs(["api", "/repos/owner/repo/actions/workflows"])).toBe(
      true,
    );
    expect(
      isReadOnlyGhArgs([
        "api",
        "graphql",
        "-f",
        "query=query { viewer { login } }",
      ]),
    ).toBe(true);
  });

  it("blocks mutating subcommands and mutating api calls in gh_read", () => {
    expect(isReadOnlyGhArgs(["pr", "merge", "42"])).toBe(false);
    expect(isReadOnlyGhArgs(["pr", "checkout", "42"])).toBe(false);
    expect(isReadOnlyGhArgs(["release", "create", "v1.0.0"])).toBe(false);
    expect(isReadOnlyGhArgs(["api", "-X", "POST", "/repos/o/r/issues"])).toBe(
      false,
    );
    expect(
      isReadOnlyGhArgs(["api", "/repos/o/r/issues", "-f", "title=hello"]),
    ).toBe(false);
    expect(
      isReadOnlyGhArgs([
        "api",
        "graphql",
        "-f",
        "query=mutation { addStar(input:{starrableId:\"1\"}) { clientMutationId } }",
      ]),
    ).toBe(false);
    expect(isReadOnlyGhArgs(["auth", "token"])).toBe(false);
  });

  it("blocks credential commands in gh_write while allowing normal write commands", () => {
    expect(isBlockedWriteGhArgs(["auth", "token"])).toBe(true);
    expect(isBlockedWriteGhArgs(["auth", "login"])).toBe(true);
    expect(isBlockedWriteGhArgs(["auth", "logout"])).toBe(true);
    expect(isBlockedWriteGhArgs(["pr", "checkout", "42"])).toBe(false);
    expect(isBlockedWriteGhArgs(["release", "create", "v1.4.0"])).toBe(false);
  });

  it("validates git_remote actions and protects main/master from force push or deletion", () => {
    expect(validateGitRemoteArgs("fetch", ["origin"])).toEqual({
      ok: true,
      gitArgs: ["fetch", "origin"],
    });
    expect(validateGitRemoteArgs("pull", ["origin", "main"])).toEqual({
      ok: true,
      gitArgs: ["pull", "--ff-only", "origin", "main"],
    });
    expect(
      validateGitRemoteArgs("push", ["-u", "origin", "feat/compose-layout"]),
    ).toEqual({
      ok: true,
      gitArgs: ["push", "-u", "origin", "feat/compose-layout"],
    });
    expect(
      validateGitRemoteArgs("push", [
        "--force-with-lease",
        "origin",
        "feat/compose-layout",
      ]),
    ).toEqual({
      ok: true,
      gitArgs: ["push", "--force-with-lease", "origin", "feat/compose-layout"],
    });

    expect(validateGitRemoteArgs("push", ["--force", "origin", "main"]).ok).toBe(
      false,
    );
    expect(validateGitRemoteArgs("push", ["-f", "origin", "master"]).ok).toBe(
      false,
    );
    expect(
      validateGitRemoteArgs("push", ["origin", "+HEAD:refs/heads/main"]).ok,
    ).toBe(false);
    expect(validateGitRemoteArgs("push", ["--force", "origin"]).ok).toBe(false);
    expect(
      validateGitRemoteArgs("push", ["--delete", "origin", "main"]).ok,
    ).toBe(false);
    expect(validateGitRemoteArgs("push", ["--mirror", "origin"]).ok).toBe(false);
    expect(
      validateGitRemoteArgs("fetch", ["--upload-pack=evil", "origin"]).ok,
    ).toBe(false);
    expect(validateGitRemoteArgs("reset", ["--hard"]).ok).toBe(false);
  });

  it("strips ANSI codes, tails lines, and truncates overly long outputs", () => {
    expect(stripAnsi("\u001B[31mError\u001B[0m: failed")).toBe("Error: failed");
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n");
    const tailed = formatOutput(lines, { tailLines: 3 });
    expect(tailed).toContain("omitted 7 earlier lines");
    expect(tailed).toContain("line-10");
    expect(tailed).not.toContain("line-1\n");

    const truncated = formatOutput("a".repeat(2000), { maxChars: 1000 });
    expect(truncated).toContain("output truncated: 1000 more characters omitted");
  });

  it("handles MCP initialize, tools/list, and safety rejections over JSON-RPC", async () => {
    const init = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    expect(init?.result?.serverInfo?.name).toBe("gemini-github-local-mcp");

    const list = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const names = list?.result?.tools?.map((t) => t.name);
    expect(names).toEqual(["gh_read", "gh_write", "git_remote", "github_api"]);

    const blockedRead = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "gh_read", arguments: { args: ["pr", "merge", "1"] } },
    });
    expect(blockedRead?.result?.isError).toBe(true);
    expect(blockedRead?.result?.content?.[0]?.text).toContain("Blocked by gh_read");

    const blockedWrite = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "gh_write", arguments: { args: ["auth", "token"] } },
    });
    expect(blockedWrite?.result?.isError).toBe(true);
    expect(blockedWrite?.result?.content?.[0]?.text).toContain("Blocked command");

    const blockedForcePush = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "git_remote",
        arguments: {
          action: "push",
          args: ["--force", "origin", "main"],
          cwd: "/tmp",
        },
      },
    });
    expect(blockedForcePush?.result?.isError).toBe(true);
    expect(blockedForcePush?.result?.content?.[0]?.text).toContain(
      "Blocked force push to protected branch",
    );

    const blockedPath = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "github_api",
        arguments: {
          method: "GET",
          path: "https://other.invalid/test",
        },
      },
    });
    expect(blockedPath?.result?.isError).toBe(true);
    expect(blockedPath?.result?.content?.[0]?.text).toContain("Invalid REST path");
  });
});
