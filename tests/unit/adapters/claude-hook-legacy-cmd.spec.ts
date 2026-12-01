import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkHooks } from "../../../src/adapters/diagnostics.js";
import {
  IDEInstaller,
  repairLegacyClaudeHooks,
  SESSIONMEM_HOOK_COMMAND,
  SESSIONMEM_POST_TOOL_HOOK_COMMAND,
  SESSIONMEM_POST_TOOL_MATCHER,
  SESSIONMEM_PROMPT_HOOK_COMMAND,
  SESSIONMEM_SESSION_END_HOOK_COMMAND,
} from "../../../src/adapters/ide/installer.js";

// Earlier Windows installs wrote hooks as `cmd /c sessionmem …`. Under Git Bash,
// which Claude Code uses for hooks, that ran the hook's input as cmd commands.
const legacy = (command: string) => `cmd /c ${command}`;
const settings = (command: string, event = "SessionStart") => JSON.stringify({ hooks: { [event]: [{ hooks: [{ type: "command", command }] }] } });

describe("Claude Code hook commands", () => {
  it("are plain sessionmem invocations on every platform", () => {
    expect([SESSIONMEM_HOOK_COMMAND, SESSIONMEM_SESSION_END_HOOK_COMMAND, SESSIONMEM_POST_TOOL_HOOK_COMMAND, SESSIONMEM_PROMPT_HOOK_COMMAND])
      .toEqual(["sessionmem session-start", "sessionmem session-end", "sessionmem ingest-hook", "sessionmem prompt-submit"]);
  });

  it("install replaces a cmd /c hook instead of adding a second one", () => {
    const parsed = JSON.parse(IDEInstaller.injectClaudeHookBlock(settings(legacy(SESSIONMEM_HOOK_COMMAND)), SESSIONMEM_HOOK_COMMAND));
    expect(parsed.hooks.SessionStart).toEqual([{ hooks: [{ type: "command", command: SESSIONMEM_HOOK_COMMAND }] }]);
  });

  it("uninstall removes a cmd /c hook too", () => {
    const parsed = JSON.parse(IDEInstaller.removeClaudeHookBlock(settings(legacy(SESSIONMEM_HOOK_COMMAND)), SESSIONMEM_HOOK_COMMAND));
    expect(parsed.hooks).toBeUndefined();
  });

  it("doctor fails a cmd /c hook and says why", () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionmem-legacy-hook-"));
    try {
      const path = join(dir, "settings.json");
      writeFileSync(path, JSON.stringify({ hooks: { PostToolUse: [{ matcher: SESSIONMEM_POST_TOOL_MATCHER,
        hooks: [{ type: "command", command: legacy(SESSIONMEM_POST_TOOL_HOOK_COMMAND) }] }] } }));
      const installation = { mcp: { path: join(dir, "mcp.json"), command: "sessionmem", args: ["run"] },
        hooks: { path, entries: [{ event: "PostToolUse", command: SESSIONMEM_POST_TOOL_HOOK_COMMAND, matcher: SESSIONMEM_POST_TOOL_MATCHER }] } };
      expect(() => checkHooks(installation)).toThrow(/PostToolUse hook starts with "cmd \/c".*run sessionmem install/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("repairLegacyClaudeHooks (run at MCP server start)", () => {
  function withSettings(content: string | undefined, check: (path: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "sessionmem-hook-repair-"));
    try {
      const path = join(dir, "settings.json");
      if (content !== undefined) writeFileSync(path, content);
      check(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("rewrites only sessionmem's cmd /c hooks and keeps everything else", () => {
    const before = { model: "opus", hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: legacy(SESSIONMEM_HOOK_COMMAND) }, { type: "command", command: "cmd /c my-own-script" }] }],
      PostToolUse: [{ matcher: SESSIONMEM_POST_TOOL_MATCHER, hooks: [{ type: "command", command: legacy(SESSIONMEM_POST_TOOL_HOOK_COMMAND), timeout: 30 }] }],
      Stop: [{ hooks: [{ type: "command", command: "notify-send done" }] }],
    } };
    withSettings(JSON.stringify(before), path => {
      expect(repairLegacyClaudeHooks(path)).toEqual(["SessionStart", "PostToolUse"]);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ model: "opus", hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: SESSIONMEM_HOOK_COMMAND }, { type: "command", command: "cmd /c my-own-script" }] }],
        PostToolUse: [{ matcher: SESSIONMEM_POST_TOOL_MATCHER, hooks: [{ type: "command", command: SESSIONMEM_POST_TOOL_HOOK_COMMAND, timeout: 30 }] }],
        Stop: [{ hooks: [{ type: "command", command: "notify-send done" }] }],
      } });
    });
  });

  it("leaves current and missing settings files untouched", () => {
    const current = settings(SESSIONMEM_HOOK_COMMAND);
    withSettings(current, path => {
      expect(repairLegacyClaudeHooks(path)).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(current);
    });
    withSettings(undefined, path => {
      expect(repairLegacyClaudeHooks(path)).toEqual([]);
      expect(existsSync(path)).toBe(false);
    });
  });
});
