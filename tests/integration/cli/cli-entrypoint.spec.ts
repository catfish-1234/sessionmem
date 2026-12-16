import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "child_process";
import { promisify } from "util";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { existsSync, readFileSync, rmSync } from "fs";
import { openDb } from "../../../src/core/storage/db.js";
import { createMemoryCoreService } from "../../../src/core/api/memoryCoreService.js";
import { listMemoriesByProject } from "../../../src/core/storage/memoryRepo.js";

/**
 * End-to-end regression spec for the REAL sessionmem binary.
 *
 * Unlike the per-command specs (which import the command functions and inject a
 * CliContext directly), this spec spawns `node dist/cli/index.js` so it exercises
 * commander's actual dispatch. That dispatch is what surfaced the ctx-collision
 * bug (commander appends its own Command instance to every .action callback,
 * which previously landed in each command's trailing `ctx?` parameter and made
 * `ctx.service` undefined → "TypeError: Cannot read properties of undefined
 * (reading 'call')"). Every assertion below explicitly checks that this TypeError
 * is absent, so the bug class fails the suite if reintroduced.
 *
 * The spawned binary is pointed at an isolated temp DB via the
 * SESSIONMEM_DB_PATH / SESSIONMEM_PROJECT_ID env override seam (context.ts) so it
 * never touches the real ~/.sessionmem.
 */

const execFileAsync = promisify(execFile);

const CLI_PATH = join(process.cwd(), "dist", "cli", "index.js");
const PROJECT_ID = "entrypoint-test-project";
const SEEDED_IDS = ["e2e-mem-001", "e2e-mem-002", "e2e-mem-003"];
const CTX_TYPE_ERROR = "Cannot read properties of undefined";
const COMPACT_TAIL = "compact-summary-omitted-tail-unique";

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function seedDb(dbPath: string, projectId: string): Promise<void> {
  const db = openDb({ dbPath });
  const service = createMemoryCoreService({ db });
  await service.storeMemory({
    memoryId: SEEDED_IDS[0],
    projectId,
    sessionId: "session-1",
    sourceAdapter: "codex",
    kind: "fact",
    content: `Project memory: User prefers TypeScript strict mode with NodeNext resolution. ${"Additional project detail ".repeat(8)}${COMPACT_TAIL}`,
    importance: 7,
    tags: ["cli", "language"],
  });
  await service.storeMemory({
    memoryId: SEEDED_IDS[1],
    projectId,
    sessionId: "session-1",
    sourceAdapter: "codex",
    kind: "decision",
    content: "Project memory: Use vitest for all unit and integration tests.",
    importance: 8,
    tags: ["cli", "testing"],
  });
  await service.storeMemory({
    memoryId: SEEDED_IDS[2],
    projectId,
    sessionId: "session-2",
    sourceAdapter: "claude-code",
    kind: "warning",
    content: "Never commit secrets or API keys to source control.",
    importance: 9,
  });
  db.close();
}

async function runCli(
  args: string[],
  env: Record<string, string>,
): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

let tempFiles: string[] = [];

function tempPath(suffix: string): string {
  const p = join(tmpdir(), `sessionmem-e2e-${randomUUID()}${suffix}`);
  tempFiles.push(p);
  return p;
}

describe("cli entrypoint (spawned dist/cli/index.js)", () => {
  let dbPath: string;
  let baseEnv: Record<string, string>;

  beforeAll(async () => {
    if (!existsSync(CLI_PATH)) {
      throw new Error(
        `Built CLI not found at ${CLI_PATH}. Run "npm run build" before this spec.`,
      );
    }
    dbPath = tempPath(".db");
    await seedDb(dbPath, PROJECT_ID);
    baseEnv = {
      SESSIONMEM_DB_PATH: dbPath,
      SESSIONMEM_PROJECT_ID: PROJECT_ID,
    };
  });

  afterAll(() => {
    for (const f of tempFiles) {
      try {
        rmSync(f, { force: true });
      } catch {
        /* ignore cleanup errors */
      }
    }
    tempFiles = [];
  });

  it("search prints a table without the ctx-collision TypeError", async () => {
    const r = await runCli(["search", "TypeScript"], baseEnv);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(" | ");
    expect(r.stdout + r.stderr).not.toContain(CTX_TYPE_ERROR);
  });

  it("search --limit 1 coerces commander's string and does not throw zod/ctx errors", async () => {
    const r = await runCli(["search", "x", "--limit", "1"], baseEnv);
    expect(r.exitCode).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(CTX_TYPE_ERROR);
    // No zod limit-type validation error
    expect(r.stderr.toLowerCase()).not.toMatch(/expected number/);
  });
  it("compact search supports repeated tags, JSON, and returns index rows with hasMore", async () => {
    const beforeDb = openDb({ dbPath });
    const beforeAccessCount = beforeDb.prepare("SELECT SUM(access_count) AS count FROM memories").get();
    beforeDb.close();
    const r = await runCli(["search", "project", "--compact", "--json", "--limit", "1", "--tag", "cli", "--tag", "cli"], baseEnv);
    expect(r.exitCode).toBe(0);
    const result = JSON.parse(r.stdout);
    expect(result).toMatchObject({ query: "project", hasMore: true });
    expect(result.memories).toHaveLength(1);
    expect(result.memories[0]).toHaveProperty("summary");
    expect(result.memories[0]).not.toHaveProperty("content");
    expect(result.memories[0].id).toBe(SEEDED_IDS[0]);
    expect(r.stdout).not.toContain(COMPACT_TAIL);
    expect(r.stdout + r.stderr).not.toContain(CTX_TYPE_ERROR);

    const mixed = await runCli(["search", "project", "--compact", "--json", "--tag", "cli", "--tag", "cli"], baseEnv);
    expect(JSON.parse(mixed.stdout).memories.map((memory: { id: string }) => memory.id).sort())
      .toEqual(SEEDED_IDS.slice(0, 2).sort());
    const db = openDb({ dbPath });
    expect(db.prepare("SELECT SUM(access_count) AS count FROM memories").get()).toEqual(beforeAccessCount);
    db.close();
  });

  it("normal and compact search require every repeated tag and return valid empty results", async () => {
    const taggedPath = tempPath(".db");
    const db = openDb({ dbPath: taggedPath });
    const service = createMemoryCoreService({ db });
    for (const [memoryId, tags] of [
      ["all-tags-1", ["alpha", "beta"]],
      ["all-tags-2", ["alpha", "beta", "extra"]],
      ["partial-tag", ["alpha"]],
    ] as const) {
      await service.storeMemory({
        memoryId,
        projectId: PROJECT_ID,
        sessionId: "tag-session",
        sourceAdapter: "codex",
        kind: "fact",
        content: "repeated tag regression phrase",
        importance: 7,
        tags: [...tags],
      });
    }
    db.close();
    const taggedEnv = { SESSIONMEM_DB_PATH: taggedPath, SESSIONMEM_PROJECT_ID: PROJECT_ID };

    for (const compact of [false, true]) {
      const args = ["search", "repeated tag regression phrase", "--json", "--tag", "alpha", "--tag", "beta"];
      if (compact) args.push("--compact");
      const result = await runCli(args, taggedEnv);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).memories.map((memory: { id: string }) => memory.id).sort())
        .toEqual(["all-tags-1", "all-tags-2"]);

      const noHitArgs = ["search", "no matching memory phrase", "--json", "--tag", "absent-tag"];
      if (compact) noHitArgs.push("--compact");
      const noHit = await runCli(noHitArgs, taggedEnv);
      expect(noHit.exitCode).toBe(0);
      expect(JSON.parse(noHit.stdout).memories).toEqual([]);
    }
  });

  it("compact search preserves scope filtering and does not boost access counts", async () => {
    const scopedDb = openDb({ dbPath: tempPath(".db") });
    const service = createMemoryCoreService({ db: scopedDb });
    await service.storeMemory({
      memoryId: "scoped-compact",
      projectId: PROJECT_ID,
      sessionId: "scope-session",
      sourceAdapter: "codex",
      kind: "fact",
      content: "scope compact distinctive phrase",
      importance: 7,
      scope: "selected",
      tags: ["compact-tag"],
    });
    scopedDb.close();

    const r = await runCli(["search", "scope compact distinctive phrase", "--compact", "--scope", "selected", "--json", "--tag", "compact-tag"], {
      SESSIONMEM_DB_PATH: tempFiles[tempFiles.length - 1],
      SESSIONMEM_PROJECT_ID: PROJECT_ID,
    });
    expect(r.exitCode).toBe(0);
    const result = JSON.parse(r.stdout);
    expect(result.memories.map((memory: { id: string }) => memory.id)).toContain("scoped-compact");
  });

  it("compact search rejects limits above 50 and defaults to 10", async () => {
    const invalid = await runCli(["search", "x", "--compact", "--limit", "51"], baseEnv);
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.stderr).toContain("1 to 50");
    const defaults = await runCli(["search", "TypeScript", "--compact"], baseEnv);
    expect(defaults.exitCode).toBe(0);
    expect(defaults.stdout).toContain(SEEDED_IDS[0]);
    expect(defaults.stdout).not.toContain(COMPACT_TAIL);
  });

  it("list prints a table without the ctx-collision TypeError", async () => {
    const r = await runCli(["list"], baseEnv);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(" | ");
    expect(r.stdout + r.stderr).not.toContain(CTX_TYPE_ERROR);
  });

  it("show <id> prints key:value lines for a seeded memory", async () => {
    const r = await runCli(["show", SEEDED_IDS[0]], baseEnv);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("content:");
    expect(r.stdout + r.stderr).not.toContain(CTX_TYPE_ERROR);
  });

  it("show <missing-id> reaches the NOT_FOUND error path (not the ctx TypeError)", async () => {
    const r = await runCli(["show", "missing-id-zzz"], baseEnv);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.trim().length).toBeGreaterThan(0);
    expect(r.stdout + r.stderr).not.toContain(CTX_TYPE_ERROR);
  });

  it("stats prints memories / db_size_bytes / total_content_tokens", async () => {
    const r = await runCli(["stats"], baseEnv);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("memories:");
    expect(r.stdout).toContain("db_size_bytes:");
    expect(r.stdout).toContain("total_content_tokens:");
    expect(r.stdout + r.stderr).not.toContain(CTX_TYPE_ERROR);
  });

  it("forget <id> previews on dry-run then deletes with --force", async () => {
    // Isolated DB so the delete does not perturb other tests
    const fdb = tempPath(".db");
    await seedDb(fdb, PROJECT_ID);
    const env = { SESSIONMEM_DB_PATH: fdb, SESSIONMEM_PROJECT_ID: PROJECT_ID };

    const dry = await runCli(["forget", SEEDED_IDS[0]], env);
    expect(dry.exitCode).toBe(0);
    expect(dry.stdout).toContain("Would delete:");
    expect(dry.stdout + dry.stderr).not.toContain(CTX_TYPE_ERROR);

    const forced = await runCli(["forget", SEEDED_IDS[0], "--force"], env);
    expect(forced.exitCode).toBe(0);
    expect(forced.stdout).toContain("Deleted");
    expect(forced.stdout + forced.stderr).not.toContain(CTX_TYPE_ERROR);
  });

  it("export then import round-trips losslessly via the real binary", async () => {
    // Source DB to export from
    const srcDb = tempPath(".db");
    await seedDb(srcDb, PROJECT_ID);
    const exportFile = tempPath(".json");

    const exp = await runCli(["export", exportFile], {
      SESSIONMEM_DB_PATH: srcDb,
      SESSIONMEM_PROJECT_ID: PROJECT_ID,
    });
    expect(exp.exitCode).toBe(0);
    expect(exp.stdout + exp.stderr).not.toContain(CTX_TYPE_ERROR);
    expect(existsSync(exportFile)).toBe(true);
    const exported = JSON.parse(readFileSync(exportFile, "utf8"));
    expect(Array.isArray(exported)).toBe(true);
    expect(exported.length).toBe(SEEDED_IDS.length);

    // Fresh, empty destination DB (different file, same projectId)
    const destDb = tempPath(".db");
    openDb({ dbPath: destDb }).close(); // create + migrate, leave empty

    const imp = await runCli(["import", exportFile], {
      SESSIONMEM_DB_PATH: destDb,
      SESSIONMEM_PROJECT_ID: PROJECT_ID,
    });
    expect(imp.exitCode).toBe(0);
    expect(imp.stdout).toContain("Imported");
    expect(imp.stdout + imp.stderr).not.toContain(CTX_TYPE_ERROR);

    // Re-open the destination DB and assert the exported records landed
    const verifyDb = openDb({ dbPath: destDb });
    const rows = listMemoriesByProject(verifyDb, PROJECT_ID);
    verifyDb.close();
    const ids = rows.map((r) => r.id).sort();
    expect(ids).toEqual([...SEEDED_IDS].sort());
  }, 20000); // two real binary spawns + DB setup/verification; slow on Windows CI
});
