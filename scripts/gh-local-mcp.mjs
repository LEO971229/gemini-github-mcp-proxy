#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const SERVER_INFO = {
  name: "gemini-github-local-mcp",
  version: "1.4.0",
};

const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_MAX_CHARS = 24_000;
const HARD_MAX_CHARS = 100_000;
const DEFAULT_TIMEOUT_MS = 30_000;

const READONLY_TOP_LEVEL = new Set(["status", "search"]);

const READONLY_SUBCOMMANDS = new Map([
  ["auth", new Set(["status"])],
  ["cache", new Set(["list"])],
  ["gist", new Set(["list", "view"])],
  ["issue", new Set(["list", "view", "status"])],
  ["label", new Set(["list"])],
  ["org", new Set(["list"])],
  ["pr", new Set(["list", "view", "status", "checks", "diff"])],
  ["project", new Set(["list", "view", "field-list", "item-list"])],
  ["release", new Set(["list", "view"])],
  ["repo", new Set(["list", "view", "gitignore", "license"])],
  ["ruleset", new Set(["list", "view", "check"])],
  ["run", new Set(["list", "view"])],
  ["secret", new Set(["list"])],
  ["variable", new Set(["list", "get"])],
  ["workflow", new Set(["list", "view"])],
]);

const BLOCKED_AUTH_SUBCOMMANDS = new Set([
  "login",
  "logout",
  "token",
  "refresh",
]);

const ALLOWED_GIT_REMOTE_ACTIONS = new Set(["fetch", "pull", "push"]);
const PROTECTED_BRANCHES = new Set(["main", "master"]);

export function resolveGhBinary(env = process.env) {
  const candidates = [
    env.GH_BIN,
    "/opt/homebrew/bin/gh",
    "/usr/local/bin/gh",
    "/usr/bin/gh",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "gh";
}

export function resolveGitBinary(env = process.env) {
  const candidates = [
    env.GIT_BIN,
    "/opt/homebrew/bin/git",
    "/usr/local/bin/git",
    "/usr/bin/git",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "git";
}

function isProtectedBranchRef(token) {
  const clean = String(token ?? "").replace(/^\+/, "");
  const target = clean.includes(":") ? clean.split(":").pop() : clean;
  const stripped = String(target ?? "").replace(/^refs\/heads\//, "");
  return PROTECTED_BRANCHES.has(stripped);
}

export function validateGitRemoteArgs(action, rawArgs = []) {
  if (!ALLOWED_GIT_REMOTE_ACTIONS.has(action)) {
    return {
      ok: false,
      reason: `Unsupported git_remote action: "${action}". Allowed actions: fetch, pull, push.`,
    };
  }
  if (!Array.isArray(rawArgs)) {
    return {
      ok: false,
      reason: "Invalid arguments: args must be a string array.",
    };
  }
  if (rawArgs.some((item) => typeof item !== "string" || item.length === 0)) {
    return {
      ok: false,
      reason: "Invalid arguments: every item in args must be a non-empty string.",
    };
  }

  for (const arg of rawArgs) {
    if (
      arg === "-c" ||
      arg === "--config-env" ||
      arg === "--upload-pack" ||
      arg === "--receive-pack" ||
      arg === "--exec" ||
      arg.startsWith("--upload-pack=") ||
      arg.startsWith("--receive-pack=") ||
      arg.startsWith("--exec=") ||
      arg.startsWith("--config-env=")
    ) {
      return { ok: false, reason: `Blocked git option: "${arg}".` };
    }
  }

  if (action === "push") {
    let isForce = false;
    let isDelete = false;
    const positionals = [];

    for (const arg of rawArgs) {
      if (arg === "--mirror") {
        return { ok: false, reason: "Blocked git push --mirror for safety." };
      }
      if (
        arg === "--force" ||
        arg === "-f" ||
        arg === "--force-with-lease" ||
        arg.startsWith("--force-with-lease=") ||
        arg === "--force-if-includes"
      ) {
        isForce = true;
        continue;
      }
      if (arg === "--delete" || arg === "-d") {
        isDelete = true;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if (arg.startsWith("+")) isForce = true;
      positionals.push(arg);
    }

    const refspecs = positionals.slice(1);
    if (isDelete && refspecs.some((ref) => isProtectedBranchRef(ref))) {
      return {
        ok: false,
        reason: "Blocked deleting protected branch (main/master).",
      };
    }
    if (isForce) {
      if (refspecs.length === 0) {
        return {
          ok: false,
          reason:
            "Force push requires an explicit non-protected branch refspec (main/master are blocked).",
        };
      }
      if (refspecs.some((ref) => isProtectedBranchRef(ref))) {
        return {
          ok: false,
          reason: "Blocked force push to protected branch (main/master).",
        };
      }
    }
    return { ok: true, gitArgs: ["push", ...rawArgs] };
  }

  if (action === "pull") {
    const hasStrategy = rawArgs.some(
      (arg) =>
        arg === "--ff-only" ||
        arg === "--rebase" ||
        arg.startsWith("--rebase=") ||
        arg === "--no-rebase",
    );
    return {
      ok: true,
      gitArgs: hasStrategy
        ? ["pull", ...rawArgs]
        : ["pull", "--ff-only", ...rawArgs],
    };
  }

  return { ok: true, gitArgs: ["fetch", ...rawArgs] };
}

function isGraphqlMutation(query) {
  const cleaned = String(query ?? "")
    .replace(/#[^\n]*/g, "")
    .trim();
  return /^mutation\b/i.test(cleaned);
}

export function isReadOnlyGhArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return false;
  if (args.some((item) => typeof item !== "string" || item.length === 0)) {
    return false;
  }

  const [cmd, sub] = args;
  if (cmd.startsWith("-")) return false;

  if (READONLY_TOP_LEVEL.has(cmd)) return true;

  if (cmd === "api") {
    let explicitMethod = "GET";
    let isGraphql = false;
    let hasMutationField = false;

    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "graphql" || arg === "/graphql") {
        isGraphql = true;
        continue;
      }
      if (arg === "-X" || arg === "--method") {
        explicitMethod = String(args[i + 1] ?? "").toUpperCase();
        i += 1;
        continue;
      }
      if (arg.startsWith("--method=")) {
        explicitMethod = arg.slice("--method=".length).toUpperCase();
        continue;
      }
      if (arg.startsWith("-X") && arg.length > 2) {
        explicitMethod = arg.slice(2).toUpperCase();
        continue;
      }
      if (
        arg === "-f" ||
        arg === "-F" ||
        arg === "--field" ||
        arg === "--raw-field" ||
        arg === "--input" ||
        arg.startsWith("--field=") ||
        arg.startsWith("--raw-field=") ||
        arg.startsWith("--input=")
      ) {
        const value = arg.includes("=")
          ? arg.slice(arg.indexOf("=") + 1)
          : String(args[i + 1] ?? "");
        if (!arg.includes("=")) i += 1;
        if (isGraphql && value.startsWith("query=")) {
          if (isGraphqlMutation(value.slice("query=".length))) {
            return false;
          }
          continue;
        }
        hasMutationField = true;
      }
    }

    if (isGraphql) {
      return explicitMethod === "GET" || explicitMethod === "POST";
    }
    return explicitMethod === "GET" && !hasMutationField;
  }

  const allowedSubs = READONLY_SUBCOMMANDS.get(cmd);
  return Boolean(sub && allowedSubs?.has(sub));
}

export function isBlockedWriteGhArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return true;
  if (args.some((item) => typeof item !== "string" || item.length === 0)) {
    return true;
  }
  if (args[0] === "auth" && BLOCKED_AUTH_SUBCOMMANDS.has(args[1])) {
    return true;
  }
  return false;
}

export function stripAnsi(text) {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /\u001B\[[0-9;?]*[ -/]*[@-~]/g,
    "",
  );
}

export function formatOutput(text, { maxChars = DEFAULT_MAX_CHARS, tailLines } = {}) {
  let cleaned = stripAnsi(text ?? "");
  if (Number.isInteger(tailLines) && tailLines > 0) {
    const lines = cleaned.split(/\r?\n/);
    if (lines.length > tailLines) {
      cleaned = `[... omitted ${lines.length - tailLines} earlier lines ...]\n${lines
        .slice(-tailLines)
        .join("\n")}`;
    }
  }
  const limit = Math.min(
    Math.max(Number(maxChars) || DEFAULT_MAX_CHARS, 1000),
    HARD_MAX_CHARS,
  );
  if (cleaned.length > limit) {
    const omitted = cleaned.length - limit;
    return `${cleaned.slice(0, limit)}\n\n[... output truncated: ${omitted} more characters omitted ...]`;
  }
  return cleaned;
}

const TOOLS = [
  {
    name: "gh_read",
    description:
      "Execute a read-only GitHub CLI (gh) command using the local host gh binary and Keychain authentication. Use for CI logs (gh run view --log-failed), PR checks/diffs, releases, projects, or read-only gh api queries when remote GitHub MCP does not cover the task or is not attached.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      required: ["args"],
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description:
            'Arguments passed to gh without the leading "gh", e.g. ["run", "view", "12345", "--log-failed"].',
        },
        cwd: {
          type: "string",
          description:
            "Optional local repository working directory so gh can infer owner/repo.",
        },
        tail_lines: {
          type: "integer",
          minimum: 10,
          maximum: 1000,
          description:
            "Optional: keep only the last N lines of stdout (recommended for CI logs).",
        },
        max_chars: {
          type: "integer",
          minimum: 1000,
          maximum: HARD_MAX_CHARS,
          default: DEFAULT_MAX_CHARS,
          description: "Maximum characters to return before truncating.",
        },
      },
    },
  },
  {
    name: "gh_write",
    description:
      "Execute a mutating or workspace-changing GitHub CLI (gh) command (e.g. pr create, pr checkout, release create/upload, run rerun, api -X POST). Auth token export/login/logout commands are blocked.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["args"],
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description:
            'Arguments passed to gh without the leading "gh", e.g. ["pr", "create", "--fill"].',
        },
        cwd: {
          type: "string",
          description: "Optional local repository working directory.",
        },
        max_chars: {
          type: "integer",
          minimum: 1000,
          maximum: HARD_MAX_CHARS,
          default: DEFAULT_MAX_CHARS,
        },
      },
    },
  },
  {
    name: "git_remote",
    description:
      "Run a controlled host git remote sync command (fetch, pull, or push) using the local macOS Keychain / SSH credentials so sandboxed agents can push local commits cleanly. Blocks force-pushing or deleting main/master.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["action", "cwd"],
      properties: {
        action: {
          type: "string",
          enum: ["fetch", "pull", "push"],
          description: "Remote git sync action to perform.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          default: [],
          description:
            'Additional arguments passed after the action, e.g. ["-u", "origin", "feat/my-branch"].',
        },
        cwd: {
          type: "string",
          description: "Absolute path to the local git repository working directory.",
        },
        max_chars: {
          type: "integer",
          minimum: 1000,
          maximum: HARD_MAX_CHARS,
          default: DEFAULT_MAX_CHARS,
        },
      },
    },
  },
];

function runBinary(binary, args, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      {
        cwd: cwd || process.cwd(),
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: "1",
          GH_PAGER: "cat",
          GIT_TERMINAL_PROMPT: "0",
          NO_COLOR: "1",
          CLICOLOR: "0",
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, code: 0, stdout, stderr });
          return;
        }
        resolve({
          ok: false,
          code: typeof error.code === "number" ? error.code : 1,
          stdout: stdout || "",
          stderr: stderr || error.message,
        });
      },
    );
  });
}

export async function handleToolCall(name, argsObj = {}) {
  const cwd =
    typeof argsObj?.cwd === "string" && argsObj.cwd.trim()
      ? argsObj.cwd.trim()
      : undefined;
  const maxChars = argsObj?.max_chars;
  const tailLines = argsObj?.tail_lines;

  if (name === "git_remote") {
    if (!cwd) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Invalid arguments: cwd is required for git_remote.",
          },
        ],
      };
    }
    const validation = validateGitRemoteArgs(
      argsObj?.action,
      argsObj?.args ?? [],
    );
    if (!validation.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: validation.reason }],
      };
    }
    const result = await runBinary(resolveGitBinary(), validation.gitArgs, {
      cwd,
    });
    const combined = [
      result.stdout ? formatOutput(result.stdout, { maxChars }) : "",
      result.stderr
        ? `[stderr]\n${formatOutput(result.stderr, { maxChars: 8000 })}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return {
      isError: !result.ok,
      content: [
        {
          type: "text",
          text:
            combined ||
            (result.ok ? "(no output)" : `git exited with code ${result.code}`),
        },
      ],
    };
  }

  const args = argsObj?.args;
  if (!Array.isArray(args) || args.length === 0) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Invalid arguments: args must be a non-empty string array.",
        },
      ],
    };
  }

  if (name === "gh_read") {
    if (!isReadOnlyGhArgs(args)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Blocked by gh_read allowlist: "${args.join(" ")}". Use gh_write for mutating or workspace-changing commands.`,
          },
        ],
      };
    }
  } else if (name === "gh_write") {
    if (isBlockedWriteGhArgs(args)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Blocked command: "${args.join(" ")}". Auth credential commands are not permitted via MCP.`,
          },
        ],
      };
    }
  } else {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  }

  const result = await runBinary(resolveGhBinary(), args, { cwd });
  const combined = [
    result.stdout ? formatOutput(result.stdout, { maxChars, tailLines }) : "",
    result.stderr
      ? `[stderr]\n${formatOutput(result.stderr, { maxChars: 8000 })}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    isError: !result.ok,
    content: [
      {
        type: "text",
        text:
          combined ||
          (result.ok ? "(no output)" : `gh exited with code ${result.code}`),
      },
    ],
  };
}

export async function handleRpcMessage(message) {
  if (!message || typeof message !== "object") return null;
  const { id, method, params } = message;

  if (method === "notifications/initialized" || id === undefined) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === "tools/call") {
    const result = await handleToolCall(params?.name, params?.arguments);
    return {
      jsonrpc: "2.0",
      id,
      result,
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

function startStdioServer() {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const request = JSON.parse(trimmed);
      const response = await handleRpcMessage(request);
      if (response) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (error) {
      const failure = {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: error instanceof Error ? error.message : "Parse error",
        },
      };
      process.stdout.write(`${JSON.stringify(failure)}\n`);
    }
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startStdioServer();
}
