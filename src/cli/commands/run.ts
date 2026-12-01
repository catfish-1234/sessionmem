import { AdapterFactory } from "../../adapters/factory.js";
import { mkdirSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { homedir } from "os";
import { repairLegacyClaudeHooks } from "../../adapters/ide/installer.js";
import { deriveProjectId } from "../projectId.js";
import { resolveDbPath } from "../context.js";

export async function runMcpServer() {
  const adapter = AdapterFactory.detectAdapter();

  // Keep diagnostics beside the selected database so an override never
  // creates the default home directory just to write a log.
  const dbPath = resolveDbPath();
  const logDir = join(dirname(dbPath), "logs");
  const logPath = join(logDir, "mcp.log");

  // Derive project ID for diagnostics. Shares the exact derivation the server
  // uses (createCliContext → deriveProjectId) so the logged id never diverges
  // from the bucket the server actually serves.
  const projectId = deriveProjectId();

  const adapterName = adapter.name;
  const logMessage = `[${new Date().toISOString()}] Started sessionmem | adapter=${adapterName} db=${dbPath} project=${projectId}\n`;

  try {
    if (dbPath !== ":memory:") {
      mkdirSync(logDir, { recursive: true });
      writeFileSync(logPath, logMessage, { flag: "a" });
    }
  } catch {
    // best-effort logging; ignore failures
  }

  // Hooks written by 1.2.0–2.3.2 on Windows as `cmd /c sessionmem …` ran their
  // input as cmd commands under Git Bash. Replace them even if install is not rerun.
  try {
    const repaired = repairLegacyClaudeHooks(join(homedir(), ".claude", "settings.json"));
    if (repaired.length) {
      const message = `Replaced Claude Code hooks that started with "cmd /c" (${repaired.join(", ")}); see the 2.3.3 security note in the changelog`;
      process.stderr.write(`[sessionmem] ${message}\n`);
      if (dbPath !== ":memory:") writeFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, { flag: "a" });
    }
  } catch {
    // An unreadable settings file is reported by doctor; never block the server.
  }

  // Debug output to stderr (never stdout — that's the MCP protocol channel)
  if (process.env.SESSIONMEM_DEBUG === "1") {
    process.stderr.write(
      `[sessionmem] db=${dbPath} project=${projectId} adapter=${adapterName}\n`,
    );
  }

  // Start the server
  if (adapter.startMcpServer) {
    await adapter.startMcpServer();
  } else {
    console.error(`Adapter ${adapter.name} does not implement startMcpServer.`);
    process.exit(1);
  }
}

