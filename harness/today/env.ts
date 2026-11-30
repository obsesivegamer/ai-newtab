import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Keys that make a subscription CLI bill a paid API instead of the login. */
const PAID_API_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY"] as const;

/** The parent already read these. The CLI does not need them, and a tool must not either. */
const SECRET_PATH_KEYS = ["AMBER_PASSWORD_FILE", "AMBER_READER_PASSWORD", "AMBER_PASSWORD"] as const;

/**
 * Env for a child CLI. Paid API keys and the password file path are always
 * removed. `CLAUDE_CODE_OAUTH_TOKEN` is kept only for the Claude process,
 * which needs it for the subscription login. Grok does not receive it.
 */
export function cliChildEnv(
  parent: NodeJS.ProcessEnv = process.env,
  opts: { keepOAuth?: boolean } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent };
  for (const key of PAID_API_KEYS) delete env[key];
  for (const key of SECRET_PATH_KEYS) delete env[key];
  if (!opts.keepOAuth) delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
}

export function defaultPasswordFile(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AMBER_PASSWORD_FILE?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), ".config", "amber", "reader.password");
}

/** One line from a regular file that group and other cannot read. */
export function readPasswordFile(path: string): string {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(path);
  } catch {
    throw new Error(`password file is missing (${path})`);
  }
  if (!info.isFile()) throw new Error("password file must be a regular file");
  if (info.mode & 0o077) throw new Error("password file must be mode 0600");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error("password file could not be read");
  }
  if (text.endsWith("\n")) text = text.slice(0, -1);
  if (text.endsWith("\r")) text = text.slice(0, -1);
  if (text === "" || text.includes("\n") || text.includes("\r")) {
    throw new Error("password file must be one non-empty line");
  }
  return text;
}

/** Amber's Basic user. The server compares it to AMBER_READER_USERNAME, default "amber". */
export function amberUser(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.AMBER_USERNAME?.trim();
  return name || "amber";
}

export function basicAuthorization(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}
