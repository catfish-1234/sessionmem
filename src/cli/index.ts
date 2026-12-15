#!/usr/bin/env node
import { autostartCommand } from "./commands/autostart.js";
import { Command } from "commander";
import { createRequire } from "node:module";
import { runMcpServer } from "./commands/run.js";
import { promptSubmitCommand } from "./commands/promptSubmit.js";
import { sessionStartCommand } from "./commands/sessionStart.js";
import { sessionEndCommand } from "./commands/sessionEnd.js";
import { installCommand } from "./commands/install.js";
import { doctorCommand } from "./commands/doctor.js";
import { uninstallCommand } from "./commands/uninstall.js";
import { pingCommand } from "./commands/ping.js";
import { searchCommand } from "./commands/search.js";
import { scopesCommand } from "./commands/scopes.js";
import { listCommand } from "./commands/list.js";
import { showCommand } from "./commands/show.js";
import { forgetCommand } from "./commands/forget.js";
import { editCommand } from "./commands/edit.js";
import { rememberCommand } from "./commands/remember.js";
import { exportCommand } from "./commands/export.js";
import { importCommand } from "./commands/import.js";
import { statsCommand } from "./commands/stats.js";
import { savingsCommand } from "./commands/savings.js";
import { redactScanCommand } from "./commands/redactScan.js";
import { retentionPruneCommand } from "./commands/retention.js";
import { configGetCommand, configSetCommand } from "./commands/config.js";
import {
  teamEnableCommand,
  teamDisableCommand,
  teamStatusCommand,
} from "./commands/team.js";
import { syncCommand } from "./commands/sync.js";
import { reEmbedCommand } from "./commands/reEmbed.js";
import { ingestHookCommand } from "./commands/ingestHook.js";
import { dedupeCommand } from "./commands/dedupe.js";
import { browseCommand } from "./commands/browse.js";
import { scanCommand } from "./commands/scan.js";
import { watchCommand } from "./commands/watch.js";
import { entitiesCommand } from "./commands/entities.js";
import { historyCommand } from "./commands/history.js";
import { uiCommand } from "./commands/ui.js";
import { serveCommand } from "./commands/serve.js";

// Source the version from package.json (single source of truth) so `--version`
// never drifts from the published manifest. createRequire + resolveJsonModule
// reads the manifest relative to this module; from dist/cli/index.js the
// "../../package.json" specifier resolves to the package root.
const pkg = createRequire(import.meta.url)("../../package.json") as {
  version: string;
};

const program = new Command();
program.name("sessionmem").description("Local-first memory for MCP coding agents").version(pkg.version);

program
  .command("run")
  .description("Start the sessionmem MCP server")
  .action(runMcpServer);

program
  .command("serve")
  .description("Start the local single-user REST API")
  .option("--api", "Enable REST API routes")
  .option("--port <N>", "Local port (default: 3778; 0 selects a free port)")
  .option("--host <IP>", "Bind address (default: 127.0.0.1)")
  .option("--allow-remote", "Explicitly allow a non-loopback bind")
  .option("--token <token>", "Bearer token (or SESSIONMEM_API_TOKEN)")
  .action((options) => serveCommand(options));

program
  .command("ui")
  .description("Open a local read-only web viewer for the memory store")
  .option("--port <N>", "Local port (default: 3777; 0 selects a free port)")
  .action((options) => uiCommand(options));

program
  .command("session-start")
  .description(
    "Print prior memory context for the current project as Claude Code SessionStart hook output (invoked automatically by the hook installed during `sessionmem install`)",
  )
  .action(() => sessionStartCommand());

program.command("prompt-submit").description("Inject relevant context for a UserPromptSubmit hook").action(() => promptSubmitCommand());

program
  .command("session-end")
  .description(
    "Run the session-end pipeline (auto-summarize ingested session events + light retention prune) for the current project (invoked automatically by the SessionEnd hook installed during `sessionmem install`)",
  )
  .action(() => sessionEndCommand());

program
  .command("ingest-hook")
  .description(
    "Process a Claude Code PostToolUse hook payload from stdin and store it as a session event (invoked automatically by the hook installed during `sessionmem install`)",
  )
  .action(() => ingestHookCommand());

program
  .command("scan")
  .option("--scope <name>", "Override the captured context label")
  .description("Import Claude Code, Codex, and Cursor transcripts using local capture and summarization")
  .option("--transcripts-dir <path>", "Override transcript roots (Cursor: User directory or state.vscdb)")
  .option("--host <host>", "Select a transcript host: claude-code, codex, or cursor")
  .action(async (options) => { await scanCommand(options); });

program
  .command("watch")
  .option("--scope <name>", "Override the captured context label")
  .description("Poll Claude Code, Codex, and Cursor transcripts and capture sessions offline")
  .option("--transcripts-dir <path>", "Override transcript roots (Cursor: User directory or state.vscdb)")
  .option("--host <host>", "Select a transcript host: claude-code, codex, or cursor")
  .option("--db-path <path>", "Database file for headless capture")
  .option("--log-file <path>", "Append timestamped stdout, stderr and startup failures to a file")
  .option("--once", "Run one sweep and exit")
  .option("--interval <seconds>", "Seconds between sweeps", "5")
  .action((options) => watchCommand(options));

program
  .command("install")
  .description("Install integrations and enable login transcript capture")
  .option(
    "--adapter <name>",
    "Force a host adapter instead of auto-detecting (claude-code, cursor, windsurf, cline, codex, antigravity, qcoder, generic)",
  )
  .action((options) => installCommand(options));

program
  .command("autostart <action>")
  .description("Control login capture: enable, disable, or status")
  .action((action) => autostartCommand(action));

program
  .command("doctor")
  .description("Check login capture, storage, transcripts, hooks, MCP wiring, and recall offline")
  .option("--adapter <name>", "Check a specific host instead of installed-host detection")
  .action(async (options) => { await doctorCommand(options); });

program
  .command("uninstall")
  .description("Stop login capture and remove sessionmem from the current MCP host")
  .option("--purge", "Also delete the local memories database")
  .option(
    "--adapter <name>",
    "Force a host adapter instead of auto-detecting (claude-code, cursor, windsurf, cline, codex, antigravity, qcoder, generic)",
  )
  .action((options) => uninstallCommand(options));

program
  .command("ping")
  .description("Check sessionmem version and local database reachability")
  .action(() => pingCommand());

// NOTE: commander always appends its own Command instance as the final
// argument to .action() callbacks. The search/list/show/forget/export/import/
// stats commands all declare a trailing `ctx?: CliContext` parameter (the
// test-injection seam). Passing a bare function reference would let commander's
// Command object land in the ctx slot, so `ctx ?? createCliContext()` resolves
// to a Command (which has no `.service`) and every command crashes at runtime.
// Arrow-wrap each handler to forward ONLY the real positional args/options and
// drop commander's trailing Command argument, leaving ctx undefined in
// production so each command falls through to createCliContext().
program
  .command("search <query>")
  .option("--scope <name>", "Select a context label (default: all scopes)")
  .option("--scope-mode <mode>", "Scope selection: filter or boost (default: filter)")
  .description("Search memories by semantic query")
  .option("--limit <n>", "Maximum number of results (1-100; compact: 1-50)", "10")
  .option("--include-history", "Include superseded facts")
  .option("--tag <tag>", "Filter by tag; repeat to require all tags (up to 10)", (tag: string, tags: string[] = []) => [...tags, tag])
  .option("--compact", "Show index rows (ID, kind, date, score, summary) without full content")
  .option("--json", "Output query and matches as JSON; compact results include hasMore")
  .action((query, options) => searchCommand(query, { ...options, tags: options.tag }));

program
  .command("list")
  .description("List up to 200 recent memories for the current project")
  .option("--json", "Output the memories and the project total as JSON")
  .action((options) => listCommand(undefined, options));

program
  .command("scopes")
  .description("List local context labels and metadata counts for the current project")
  .option("--json", "Output labels and counts as JSON")
  .action((options) => scopesCommand(options));

program
  .command("entities")
  .option("--scope <name>", "Filter entity associations by context label")
  .description("List extracted entities, typed relations, and source memory IDs for a project")
  .option("--project <id>", "Project ID (default: current project)")
  .option("--json", "Output entities and relations as JSON")
  .action((options) => entitiesCommand(options));

program
  .command("history")
  .description("List supersession chains, source memory IDs, and timestamps")
  .option("--project <id>", "Project ID (default: current project)")
  .option("--json", "Output supersession links as JSON")
  .action((options) => historyCommand(options));

program
  .command("show <id>")
  .description("Show memory details by ID")
  .option("--json", "Output the memory as JSON")
  .action((id, options) => showCommand(id, undefined, options));

program
  .command("remember <text...>")
  .description("Store a memory by hand for the current project (use - to read the text from stdin)")
  .option("--kind <kind>", "decision, fact, warning, preference or summary (default: fact)")
  .option("--importance <n>", "1-10 (default: 7)")
  .option("--tag <tag>", "Tag the memory; repeat for more (up to 10)", (tag: string, tags: string[] = []) => [...tags, tag])
  .option("--expires <when>", "Forget it after a duration (12h, 30d, 2w) or on a date (2026-12-31)")
  .option("--scope <name>", "Context label (default: the working directory name)")
  .option("--json", "Print the stored memory as JSON")
  .action((text, options) => rememberCommand(text, options));

program
  .command("edit <id> [text...]")
  .description("Correct a memory in place: new text (or - for stdin), kind, importance, tags or expiry")
  .option("--kind <kind>", "decision, fact, warning, preference or summary")
  .option("--importance <n>", "1-10")
  .option("--tag <tag>", "Replace its tags; repeat for more (up to 10)", (tag: string, tags: string[] = []) => [...tags, tag])
  .option("--clear-tags", "Remove all its tags")
  .option("--expires <when>", "Forget it after a duration (12h, 30d, 2w), on a date (2026-12-31), or never")
  .option("--json", "Print the updated memory and the one it replaced as JSON")
  .action((id, text, options) => editCommand(id, text ?? [], options));

program
  .command("forget <id>")
  .description("Delete a memory by ID")
  .option("--force", "Confirm deletion without dry-run prompt")
  .action((id, options) => forgetCommand(id, options));

program
  .command("export [path]")
  .description("Export memories to a JSON file, or a readable Markdown summary (use - for stdout)")
  .option("--format <format>", "json (default, re-importable) or markdown; inferred from a .md path")
  .option("--min-importance <n>", "markdown only: leave out memories below this importance (1-10)")
  .option("--include-expired", "markdown only: keep memories whose expiry has passed")
  .action((path, options) => exportCommand(path, undefined, options));

program
  .command("import <path>")
  .description("Import memories from a JSON file")
  .option("--merge", "Merge new records; existing IDs are preserved")
  .action((path, options) => importCommand(path, options));

program
  .command("stats")
  .description("Show memory statistics for the current project")
  .action(() => statsCommand());

program
  .command("savings")
  .description("Show token savings from sessionmem compression and injection")
  .option("--json", "Output raw metrics as JSON")
  .action((options) => savingsCommand(undefined, options));

// redact-scan — one-time scrub over existing memories. Scan is the
// non-destructive default; --apply redacts matching rows in place.
program
  .command("redact-scan")
  .description("Scan existing memories for secrets (dry-run by default)")
  .option("--apply", "Redact matching memories in place")
  .action((options) => redactScanCommand(options));

// retention command group — room for future subcommands. The "prune"
// subcommand is dry-run by default; --force confirms the hard delete.
const retention = program
  .command("retention")
  .description("Retention policy operations");

retention
  .command("prune")
  .description("Delete memories older than the retention window (dry-run by default)")
  .option("--force", "Confirm deletion without dry-run")
  .option("--days <n>", "Override the retention window in days")
  .action((options) => retentionPruneCommand(options));

// config command group — generic get/set over ~/.sessionmem/config.json.
const config = program
  .command("config")
  .description("Read and write sessionmem policy config");

config
  .command("get <key>")
  .description("Print the effective value of a config key")
  .action((key) => configGetCommand(key));

config
  .command("set <key> <value>")
  .description("Persist a config key to ~/.sessionmem/config.json")
  .action((key, value) => configSetCommand(key, value));

// team command group — turn shared-memory mode on/off and inspect it.
const team = program
  .command("team")
  .description("Manage shared-path team memory mode");

team
  .command("enable <path>")
  .description("Enable team mode and record the shared memory path")
  .action((path) => teamEnableCommand(path));

team
  .command("disable")
  .description("Disable team mode (teammate memories preserved by default)")
  .option(
    "--remove-team-memories",
    "Also delete teammate-authored memories for this project (local-only revert)",
  )
  .action((options) => teamDisableCommand(options));

team
  .command("status")
  .description("Show team mode state and shared-path availability")
  .action(() => teamStatusCommand());

// re-embed — bulk-update stale embeddings to the current version.
program
  .command("re-embed")
  .description("Re-embed all memories with stale embedding versions")
  .action(() => reEmbedCommand());

// sync — push a local snapshot to the shared path and pull every teammate
// snapshot back.
program
  .command("sync")
  .description("Push local memories and pull teammate memories via the shared path")
  .action(() => syncCommand());

// dedupe — find near-duplicate memories by embedding cosine similarity.
// Dry-run by default; --apply deletes the lower-importance duplicate per pair.
program
  .command("dedupe")
  .description("Find and optionally remove near-duplicate memories")
  .option("--apply", "Delete the lower-importance duplicate in each pair (default: dry-run)")
  .option("--threshold <n>", "Cosine similarity threshold >0 to 1 (default: 0.85)")
  .action((options) => dedupeCommand({ dry: !options.apply, threshold: options.threshold }));

// browse — cross-project memory viewer.
program
  .command("browse")
  .description("List all projects with memories, or browse a specific project")
  .option("--project <id>", "Show memories for a specific project ID")
  .action((options) => browseCommand({ project: options.project }));

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
