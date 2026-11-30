import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cliChildEnv } from "./env";

/** A subscription CLI that turns the homepage prompt into TSX source. */
export interface Builder {
  name: string;
  run(prompt: string): Promise<string>;
}

const CODE_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["code"],
  properties: { code: { type: "string" } },
});

const STDOUT_CAP = 8_000_000;

export class CliFailure extends Error {
  constructor(
    message: string,
    readonly stdout: string,
    readonly stderr: string,
    readonly timedOut: boolean,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "CliFailure";
  }
}

function commandExists(bin: string): boolean {
  if (bin.includes("/") || bin.includes("\\")) return existsSync(bin);
  const found = spawnSync("sh", ["-c", 'command -v "$1"', "sh", bin], { encoding: "utf8" });
  return found.status === 0 && found.stdout.trim().length > 0;
}

export function defaultBin(env: NodeJS.ProcessEnv, key: string, candidates: string[], fallback: string): string {
  const chosen = env[key]?.trim();
  if (chosen) return chosen;
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return fallback;
}

function refuseBare(args: string[]): void {
  if (args.includes("--bare")) throw new Error("refusing to pass --bare");
}

function runCli(bin: string, args: string[], prompt: string, timeoutMs: number, env: NodeJS.ProcessEnv): Promise<string> {
  refuseBare(args);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: cliChildEnv(env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new CliFailure(`${bin} timed out after ${timeoutMs}ms`, stdout, stderr, true, null)));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > STDOUT_CAP) {
        child.kill("SIGKILL");
        finish(() => reject(new CliFailure(`${bin} output exceeded ${STDOUT_CAP} bytes`, stdout.slice(0, 500), stderr, false, null)));
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > STDOUT_CAP) stderr = stderr.slice(-STDOUT_CAP);
    });
    child.on("error", (err) => {
      finish(() => reject(new CliFailure(`${bin} failed to start: ${err.message}`, stdout, stderr, false, null)));
    });
    child.on("close", (code) => {
      finish(() => {
        if (code === 0) resolve(stdout);
        else reject(new CliFailure(`${bin} exited ${code}`, stdout, stderr, false, code));
      });
    });
    child.stdin.on("error", () => {
      /* the process can exit before stdin finishes */
    });
    child.stdin.end(prompt);
  });
}

function unknownFlag(err: unknown): boolean {
  if (!(err instanceof CliFailure) || err.timedOut) return false;
  return /unknown option|unknown flag|unrecognized option|unexpected argument|flag provided but not defined|unknown command/i.test(
    `${err.stderr}\n${err.message}`,
  );
}

function mentionsFlag(err: unknown, flag: string): boolean {
  return err instanceof CliFailure && `${err.stderr}\n${err.message}`.includes(flag);
}

/**
 * `optional` flags (JSON schema, JSON output) may be dropped if the CLI rejects
 * them. The locked flags — no tools, dontAsk — are never removed. An unknown
 * lock flag fails the builder instead of retrying with tools enabled.
 */
async function runLocked(
  bin: string,
  locked: string[],
  optional: string[],
  prompt: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    return await runCli(bin, [...locked, ...optional], prompt, timeoutMs, env);
  } catch (err) {
    const named = optional.filter((flag) => flag.startsWith("--"));
    if (!unknownFlag(err) || !named.some((flag) => mentionsFlag(err, flag))) throw err;
    return runCli(bin, locked, prompt, timeoutMs, env);
  }
}

/** Pull TSX out of a CLI's stdout: JSON `{code}`, Claude's `{result}`, or a fence. */
export function extractCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fromValue = (value: unknown, depth: number): string | null => {
    if (depth > 4 || value == null) return null;
    if (typeof value === "string") {
      const inner = value.trim();
      if (inner.startsWith("{") || inner.startsWith("[")) {
        try {
          return fromValue(JSON.parse(inner), depth + 1);
        } catch {
          /* the string itself may be the source */
        }
      }
      if (inner.includes("PersonalizedHomepage")) return stripFence(inner);
      return null;
    }
    if (typeof value !== "object") return null;
    const obj = value as Record<string, unknown>;
    if (typeof obj.code === "string" && obj.code.includes("PersonalizedHomepage")) return obj.code;
    for (const key of ["result", "structured_output", "output", "message"]) {
      const found = fromValue(obj[key], depth + 1);
      if (found) return found;
    }
    return null;
  };
  try {
    const parsed = fromValue(JSON.parse(trimmed), 0);
    if (parsed) return parsed;
  } catch {
    /* plain text */
  }
  const fence = /```(?:tsx|typescript|jsx|ts)\s*([\s\S]*?)```/.exec(trimmed);
  if (fence && fence[1].includes("PersonalizedHomepage")) return fence[1].trim();
  return null;
}

function stripFence(text: string): string {
  const fence = /```(?:tsx|typescript|jsx|ts)?\s*([\s\S]*?)```/.exec(text);
  return (fence ? fence[1] : text).trim();
}

/** Grok tool ids that can read, write, run, or fetch. `--tools ""` is not "none" on this CLI. */
const GROK_DENIED = [
  "run_terminal_cmd",
  "run_terminal_command",
  "search_replace",
  "write",
  "write_file",
  "create_file",
  "apply_patch",
  "delete_file",
  "search_tool",
  "use_tool",
  "Agent",
  "read_file",
  "grep",
  "list_dir",
  "web_search",
  "web_fetch",
].join(",");

function cliBuilder(
  name: string,
  bin: string,
  locked: string[],
  optional: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Builder {
  return {
    name,
    async run(prompt: string) {
      const stdout = await runLocked(bin, locked, optional, prompt, timeoutMs, env);
      const code = extractCode(stdout);
      if (!code) throw new CliFailure(`${name} produced no homepage source`, stdout, "", false, 0);
      return code;
    },
  };
}

export function createBuilders(env: NodeJS.ProcessEnv = process.env, timeoutMs = 8 * 60_000): Builder[] {
  const claude = defaultBin(env, "CLAUDE_BIN", ["/home/jerem/.local/bin/claude"], "claude");
  const grok = defaultBin(env, "GROK_BIN", ["/home/jerem/.grok/bin/grok"], "grok");
  const builders: Builder[] = [
    cliBuilder(
      "claude",
      claude,
      [
        "-p",
        "--output-format",
        "json",
        "--permission-mode",
        "dontAsk",
        "--tools",
        "",
        "--disallowedTools",
        "*",
        "--disallowedTools",
        "mcp__*",
        "--strict-mcp-config",
      ],
      ["--json-schema", CODE_SCHEMA],
      timeoutMs,
      env,
    ),
    cliBuilder(
      "grok",
      grok,
      ["-p", "--permission-mode", "dontAsk", "--disallowed-tools", GROK_DENIED, "--disable-web-search"],
      ["--output-format", "json"],
      timeoutMs,
      env,
    ),
  ];
  const codex = env.CODEX_BIN?.trim() || "codex";
  if (commandExists(codex)) {
    builders.push(cliBuilder("codex", codex, ["exec", "--sandbox", "read-only"], [], timeoutMs, env));
  }
  return builders;
}

/** First builder that returns source. Later builders run only when an earlier one throws. */
export async function runBuilders(
  builders: Builder[],
  prompt: string,
  log: (line: string) => void,
): Promise<{ name: string; code: string }> {
  let last = "no builder ran";
  for (const builder of builders) {
    log(`today: running ${builder.name}`);
    try {
      const code = await builder.run(prompt);
      log(`today: ${builder.name} produced the page (${code.length} bytes)`);
      return { name: builder.name, code };
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
      const detail = err instanceof CliFailure && err.stderr.trim() ? `: ${err.stderr.trim().slice(0, 300)}` : "";
      log(`today: ${builder.name} failed (${last}${detail})`);
    }
  }
  throw new Error(last);
}
