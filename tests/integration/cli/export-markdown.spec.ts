import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tmpdir } from "os";
import { join } from "path";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { exportCommand } from "../../../src/cli/commands/export.js";
import { createTestCliContext } from "../../helpers/cliTestContext.js";

const testHome = vi.hoisted(() => ({ path: "" }));
vi.mock("os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("os")>()),
  homedir: () => testHome.path,
}));

describe("export --format markdown", () => {
  let ctx: Awaited<ReturnType<typeof createTestCliContext>> | undefined;

  beforeEach(() => {
    testHome.path = mkdtempSync(join(tmpdir(), "sessionmem-md-home-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx?.cleanup?.();
    ctx = undefined;
    rmSync(testHome.path, { recursive: true, force: true });
  });

  it("infers markdown from a .md path and writes a grouped document", async () => {
    ctx = await createTestCliContext();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const outPath = join(testHome.path, "memory.md");
    await exportCommand(outPath, ctx);
    const text = readFileSync(outPath, "utf8");
    expect(text).toMatch(/^# Project memory: /);
    expect(text).toContain("3 of 3 memories shown");
    expect(text).toMatch(/^## .+ \(\d+\)$/m);
    expect(logSpy.mock.calls.flat().join(" ")).toContain(`Exported 3 memories to ${outPath}`);
  });

  it("writes to stdout for -, and the default path gets a .md extension", async () => {
    ctx = await createTestCliContext();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const writes: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    await exportCommand("-", ctx, { format: "markdown" });
    expect(writes.join("")).toMatch(/^# Project memory: /);

    await exportCommand(undefined, ctx, { format: "md" });
    const expected = join(testHome.path, ".sessionmem", `export-${new Date().toISOString().slice(0, 10)}.md`);
    expect(existsSync(expected)).toBe(true);
  });

  it("includes expired memories only when requested, scoped to the project and importance filter", async () => {
    ctx = await createTestCliContext();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const expiry = "2000-01-01T00:00:00.000Z";
    for (const [memoryId, projectId, content, importance] of [
      ["expired-important", ctx.projectId, "expired important note", 8],
      ["expired-low", ctx.projectId, "expired low note", 2],
      ["other-project-expired", "other-project", "other project note", 9],
    ] as const) {
      await ctx.service.storeMemory({
        memoryId,
        projectId,
        sessionId: "session",
        sourceAdapter: "test",
        kind: "fact",
        content,
        importance,
        expiresAt: expiry,
      });
    }

    const defaultPath = join(testHome.path, "default.md");
    await exportCommand(defaultPath, ctx);
    const defaultText = readFileSync(defaultPath, "utf8");
    expect(defaultText).not.toContain("expired important note");
    expect(defaultText).not.toContain("expired low note");
    expect(defaultText).not.toContain("other project note");

    const includedPath = join(testHome.path, "included.md");
    await exportCommand(includedPath, ctx, { includeExpired: true, minImportance: "5" });
    const includedText = readFileSync(includedPath, "utf8");
    expect(includedText).toContain("expired important note");
    expect(includedText).not.toContain("expired low note");
    expect(includedText).not.toContain("other project note");
  });

  it("refuses markdown-only filters on the complete JSON export, and bad values", async () => {
    ctx = await createTestCliContext();
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((message: string) => { errors.push(message); });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await exportCommand(join(testHome.path, "out.json"), ctx, { minImportance: "5" });
    await exportCommand(join(testHome.path, "out.md"), ctx, { minImportance: "11" });
    await exportCommand(join(testHome.path, "out.txt"), ctx, { format: "yaml" });
    expect(exit).toHaveBeenCalledTimes(3);
    expect(errors[0]).toMatch(/markdown only/);
    expect(errors[1]).toMatch(/1 to 10/);
    expect(errors[2]).toMatch(/Unknown export format/);
    expect(existsSync(join(testHome.path, "out.json"))).toBe(false);
  });
});
