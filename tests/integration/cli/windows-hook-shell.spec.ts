import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const cli = join(process.cwd(), "dist/cli/index.js");
const preload = join(process.cwd(), "scripts/lib/autostart-test-preload.cjs");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";

// Claude Code on Windows runs hook commands through Git Bash. A hook written as
// `cmd /c sessionmem …` became an interactive cmd there (Git Bash rewrites `/c`
// into `C:/`), which ran the hook's JSON input as commands.
describe.runIf(process.platform === "win32" && existsSync(gitBash))("installed Claude Code hooks under Git Bash", () => {
  let home: string, project: string, env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sessionmem-hook-shell-"));
    project = join(home, "project"); mkdirSync(project);
    const bin = join(home, "bin"); mkdirSync(bin);
    // The two shims npm writes for a global install: one for cmd/PowerShell, one for Git Bash.
    writeFileSync(join(bin, "sessionmem.cmd"), `@"${process.execPath}" "${cli}" %*\r\n`);
    const posix = (path: string) => path.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
    writeFileSync(join(bin, "sessionmem"), `#!/bin/sh\nexec "${posix(process.execPath)}" "${posix(cli)}" "$@"\n`);
    env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home,
      PATH: bin + delimiter + process.env.PATH,
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}` };
    for (const key of ["SESSIONMEM_PROJECT_ID", "SESSIONMEM_DB_PATH", "SESSIONMEM_ADAPTER", "SESSIONMEM_DIAGNOSTIC_PROBE"]) delete env[key];
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("runs sessionmem for every hook and never executes text from the hook input", () => {
    const install = spawnSync(process.execPath, [cli, "install", "--adapter", "claude-code"], { cwd: project, env, encoding: "utf8", timeout: 20000 });
    expect(install.status, install.stdout + install.stderr).toBe(0);
    const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    const injected = "\r\necho injected> marker.txt\r\n";
    const payloads: Record<string, unknown> = {
      PostToolUse: { session_id: "s", cwd: project, tool_name: "Bash",
        // JSON escapes the quote as \", which ends a cmd quoted region, so the
        // `&` after it would start a new cmd command.
        tool_input: { command: `echo a" & echo injected> marker-input.txt & rem "` },
        tool_response: { stdout: injected, stderr: "" } },
      SessionEnd: { session_id: "s", cwd: project, reason: injected },
      SessionStart: { session_id: "t", cwd: project, source: injected },
      UserPromptSubmit: { session_id: "t", cwd: project, prompt: `which database? ${injected}` },
    };
    const results = Object.entries(payloads).map(([event, payload]) => {
      const command = settings.hooks[event][0].hooks[0].command as string;
      const input = `${JSON.stringify(payload)}\n`;
      return { event, command, result: spawnSync(gitBash, ["-c", command], { cwd: project, env, encoding: "utf8", input, timeout: 20000 }) };
    });
    expect(readdirSync(project).filter(name => name.startsWith("marker"))).toEqual([]);
    for (const { event, command, result } of results) {
      expect(result.stdout, event).not.toMatch(/Microsoft Windows|injected>/);
      expect(result.status, `${event}: ${result.stdout}${result.stderr}`).toBe(0);
      expect(command, event).toMatch(/^sessionmem /);
    }
  }, 90000);
});

describe("MCP server start", () => {
  it("replaces Claude Code hooks that an older Windows install wrote with cmd /c", () => {
    const home = mkdtempSync(join(tmpdir(), "sessionmem-run-repair-"));
    try {
      mkdirSync(join(home, ".claude"));
      const settingsPath = join(home, ".claude", "settings.json");
      writeFileSync(settingsPath, JSON.stringify({ hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "cmd /c sessionmem session-start" }] }],
        PostToolUse: [{ matcher: "Bash|Edit|Write|MultiEdit", hooks: [{ type: "command", command: "cmd /c sessionmem ingest-hook" }] }],
      } }));
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, SESSIONMEM_DB_PATH: join(home, "memories.db") };
      for (const key of ["SESSIONMEM_PROJECT_ID", "SESSIONMEM_ADAPTER"]) delete env[key];
      // stdin closes at once, so the server stops after startup.
      const result = spawnSync(process.execPath, [cli, "run"], { cwd: home, env, encoding: "utf8", input: "", timeout: 15000 });
      expect(result.stderr).toContain('Replaced Claude Code hooks that started with "cmd /c" (SessionStart, PostToolUse)');
      const hooks = JSON.parse(readFileSync(settingsPath, "utf8")).hooks;
      expect(hooks.SessionStart[0].hooks[0].command).toBe("sessionmem session-start");
      expect(hooks.PostToolUse[0]).toEqual({ matcher: "Bash|Edit|Write|MultiEdit", hooks: [{ type: "command", command: "sessionmem ingest-hook" }] });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30000);
});
