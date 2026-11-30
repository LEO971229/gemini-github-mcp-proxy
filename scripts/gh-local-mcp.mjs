#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
const GITHUB_API_ORIGIN = "https://api.github.com";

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
const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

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

export function parseGhHostsYamlToken(yamlText, targetHost = "github.com") {
  const lines = String(yamlText ?? "").split(/\r?\n/);
  let inTargetHost = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Top-level host entry (no leading whitespace)
    if (!/^\s/.test(rawLine) && trimmed.endsWith(":")) {
      const host = trimmed.slice(0, -1).replace(/^['"]|['"]$/g, "");
      inTargetHost = host === targetHost;
      continue;
    }

    if (!inTargetHost) continue;

    const match = trimmed.match(/^oauth_token\s*:\s*(.+)$/);
    if (match) {
      const value = match[1].trim().replace(/^['"]|['"]$/g, "");
      if (value) return value;
    }
  }

  return null;
}

export function resolveGitHubToken(env = process.env) {
  const fromEnv = (env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
  if (fromEnv) return fromEnv;

  const configDir =
    env.GH_CONFIG_DIR?.trim() || join(homedir(), ".config", "gh");
  const hostsFile = join(configDir, "hosts.yml");
  if (existsSync(hostsFile)) {
    try {
      const content = readFileSync(hostsFile, "utf8");
      const token = parseGhHostsYamlToken(content, "github.com");
      if (token) return token;
    } catch {
      // Fall through to gh auth token fallback
    }
  }

  try {
    const token = execFileSync(resolveGhBinary(env), ["auth", "token"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (token) return token;
  } catch {
    // No token available
  }

  return null;
}

export function isTrustedRedirectUrl(location) {
  try {
    const parsed = new URL(location);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "api.github.com" ||
      host.endsWith(".githubusercontent.com") ||
      host.endsWith(".blob.core.windows.net")
    );
  } catch {
    return false;
  }
}

export function validateGitHubApiArgs(argsObj = {}) {
  const protocol = String(argsObj?.protocol ?? "rest").toLowerCase();
  if (protocol !== "rest" && protocol !== "graphql") {
    return {
      ok: false,
      reason: `Unsupported protocol: "${protocol}". Use "rest" or "graphql".`,
    };
  }

  if (protocol === "graphql") {
    const graphqlQuery = String(argsObj?.graphql_query ?? "").trim();
    if (!graphqlQuery) {
      return {
        ok: false,
        reason: "graphql_query is required when protocol is graphql.",
      };
    }
    const variables = argsObj?.variables;
    if (
      variables !== undefined &&
      (typeof variables !== "object" ||
        variables === null ||
        Array.isArray(variables))
    ) {
      return {
        ok: false,
        reason: "variables must be a JSON object.",
      };
    }
    return {
      ok: true,
      protocol: "graphql",
      method: "POST",
      url: `${GITHUB_API_ORIGIN}/graphql`,
      body: {
        query: graphqlQuery,
        ...(variables ? { variables } : {}),
      },
    };
  }

  const method = String(argsObj?.method ?? "GET").toUpperCase();
  if (!ALLOWED_HTTP_METHODS.has(method)) {
    return {
      ok: false,
      reason: `Unsupported HTTP method: "${method}". Allowed: GET, POST, PUT, PATCH, DELETE.`,
    };
  }

  const rawPath = String(argsObj?.path ?? "").trim();
  if (
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    rawPath.includes("://") ||
    rawPath.includes("..") ||
    rawPath.includes("\\") ||
    rawPath.includes("@") ||
    /[\s\r\n\0]/.test(rawPath)
  ) {
    return {
      ok: false,
      reason: `Invalid REST path: "${rawPath}". Must start with "/" and contain no protocol, "..", "@", or whitespace.`,
    };
  }

  const url = new URL(`${GITHUB_API_ORIGIN}${rawPath}`);
  if (url.origin !== GITHUB_API_ORIGIN) {
    return {
      ok: false,
      reason: "Blocked non-GitHub API origin.",
    };
  }

  if (argsObj?.query !== undefined) {
    if (
      typeof argsObj.query !== "object" ||
      argsObj.query === null ||
      Array.isArray(argsObj.query)
    ) {
      return { ok: false, reason: "query must be a key-value object." };
    }
    for (const [key, value] of Object.entries(argsObj.query)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  return {
    ok: true,
    protocol: "rest",
    method,
    url: url.toString(),
    body: argsObj?.body,
  };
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
      "Execute a read-only GitHub CLI (gh) command using the local host gh binary. Note: under macOS Seatbelt sandboxes where Go/trustd TLS is blocked (OSStatus -26276), prefer github_api instead.",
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
      "Execute a mutating or workspace-changing GitHub CLI (gh) command (e.g. pr checkout, release create/upload, run rerun). Auth token export/login/logout commands are blocked. Prefer github_api for API writes if macOS sandbox blocks Go TLS.",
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
            'Arguments passed to gh without the leading "gh", e.g. ["pr", "checkout", "42"].',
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
      "Run a controlled host git remote sync command (fetch, pull, or push) using local macOS Keychain / SSH credentials so sandboxed agents can push local commits cleanly. Blocks force-pushing or deleting main/master.",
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
  {
    name: "github_api",
    description:
      "Call GitHub REST or GraphQL API directly using Node.js built-in fetch (in-process TLS, immune to macOS Seatbelt trustd/OSStatus -26276 errors) with credentials from GH_TOKEN, GITHUB_TOKEN, or ~/.config/gh/hosts.yml. Use for creating PRs (POST /repos/{owner}/{repo}/pulls), fetching Actions job logs (GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs with tail_lines), creating releases, or GraphQL queries.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        protocol: {
          type: "string",
          enum: ["rest", "graphql"],
          default: "rest",
          description: 'API protocol: "rest" (default) or "graphql".',
        },
        method: {
          type: "string",
          enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
          default: "GET",
          description: "HTTP method for REST requests.",
        },
        path: {
          type: "string",
          description:
            'GitHub REST API path starting with "/", e.g. "/repos/owner/repo/pulls" or "/repos/owner/repo/actions/jobs/123/logs".',
        },
        query: {
          type: "object",
          description: "Optional query string parameters for REST requests.",
        },
        body: {
          description: "Optional JSON body for REST write requests.",
        },
        graphql_query: {
          type: "string",
          description: "GraphQL query or mutation string (when protocol=graphql).",
        },
        variables: {
          type: "object",
          description: "Optional GraphQL variables object.",
        },
        tail_lines: {
          type: "integer",
          minimum: 10,
          maximum: 1000,
          description:
            "Optional: keep only the last N lines of text output (recommended for Actions job logs).",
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

async function runGitHubApi(argsObj = {}) {
  const validation = validateGitHubApiArgs(argsObj);
  if (!validation.ok) {
    return {
      isError: true,
      content: [{ type: "text", text: validation.reason }],
    };
  }

  const token = resolveGitHubToken();
  if (!token) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "No GitHub token found. Set GH_TOKEN/GITHUB_TOKEN or authenticate via gh (~/.config/gh/hosts.yml).",
        },
      ],
    };
  }

  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": `${SERVER_INFO.name}/${SERVER_INFO.version}`,
    "x-github-api-version": "2022-11-28",
  };
  let body;
  if (validation.body !== undefined && validation.method !== "GET") {
    headers["content-type"] = "application/json";
    body =
      typeof validation.body === "string"
        ? validation.body
        : JSON.stringify(validation.body);
  }

  try {
    let response = await fetch(validation.url, {
      method: validation.method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });

    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get("location")
    ) {
      const location = response.headers.get("location");
      if (!isTrustedRedirectUrl(location)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Blocked redirect to untrusted host (${response.status}).`,
            },
          ],
        };
      }
      // Follow single trusted redirect (e.g. Actions job logs) without Authorization header
      response = await fetch(location, {
        method: "GET",
        headers: { "user-agent": `${SERVER_INFO.name}/${SERVER_INFO.version}` },
        redirect: "manual",
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    }

    const rawText = await response.text();
    let displayText = rawText;
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/json") && rawText) {
      try {
        displayText = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch {
        displayText = rawText;
      }
    }

    const formatted = formatOutput(displayText, {
      maxChars: argsObj?.max_chars,
      tailLines: argsObj?.tail_lines,
    });

    return {
      isError: !response.ok,
      content: [
        {
          type: "text",
          text: `HTTP ${response.status}\n${formatted || "(empty response)"}`,
        },
      ],
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `GitHub API request failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
}

export async function handleToolCall(name, argsObj = {}) {
  const cwd =
    typeof argsObj?.cwd === "string" && argsObj.cwd.trim()
      ? argsObj.cwd.trim()
      : undefined;
  const maxChars = argsObj?.max_chars;
  const tailLines = argsObj?.tail_lines;

  if (name === "github_api") {
    return runGitHubApi(argsObj);
  }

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
