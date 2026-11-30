/**
 * Build today's homepage with a subscription CLI and publish it to Amber.
 *
 * No paid API: the child process does not receive ANTHROPIC_API_KEY,
 * OPENAI_API_KEY, or XAI_API_KEY. Claude Code then uses CLAUDE_CODE_OAUTH_TOKEN.
 *
 *   env -u ANTHROPIC_API_KEY \
 *     CLAUDE_CODE_OAUTH_TOKEN=... \
 *     CLAUDE_BIN=/home/jerem/.local/bin/claude \
 *     GROK_BIN=/home/jerem/.grok/bin/grok \
 *     AMBER_URL=http://127.0.0.1:8084 \
 *     AMBER_PASSWORD_FILE=$HOME/.config/amber/reader.password \
 *     pnpm today:build
 *
 * --dry-run builds and verifies, and does not PUT.
 * One JSON status line on stdout. Progress goes to stderr.
 */
import { runToday } from "./today/run";

const dryRun = process.argv.includes("--dry-run");
let status;
try {
  status = await runToday({ dryRun });
} catch (err) {
  status = { ok: false, dryRun, error: err instanceof Error ? err.message : String(err) };
}
process.stdout.write(`${JSON.stringify(status)}\n`);
process.exit(status.ok ? 0 : 1);
