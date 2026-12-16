import { describe, expect, it } from "vitest";
import { createMemoryCoreService } from "../../../src/core/api/memoryCoreService.js";
import { searchMemoryCandidates, searchMemoryCandidatesFTS } from "../../../src/core/storage/memorySearchRepo.js";
import { openDb } from "../../../src/core/storage/db.js";

/**
 * HIGH-1 regression guard: when FTS5 returns fewer than the fallback threshold
 * (5) matches, those matches must be UNIONed with the recency/importance
 * fallback scan — never replaced by it. Old/low-importance rows that match the
 * query but fall outside the fallback filter (updated_at <= now-90d AND
 * importance < 8) were previously dropped, returning zero results.
 */
describe("FTS fallback unions matches instead of replacing them", () => {
  it("returns old, low-importance memories that match the query", async () => {
    const db = openDb();
    const service = createMemoryCoreService({ db });

    const projectId = "proj-fts-fallback";
    const ids = ["old-1", "old-2", "old-3"];

    for (const id of ids) {
      await service.storeMemory({
        memoryId: id,
        projectId,
        sessionId: "s-fts",
        sourceAdapter: "test",
        kind: "fact",
        // Distinctive token so FTS matches exactly these rows (< 5 hits).
        content: `zorptoken marker content for ${id}`,
        importance: 3, // below the importance>=8 fallback floor
      });
    }

    // Age the rows well past the 90-day fallback window so the
    // recency/importance fallback scan would EXCLUDE them.
    db.prepare(
      "UPDATE memories SET updated_at = ?, created_at = ? WHERE project_id = ?",
    ).run("2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", projectId);

    const result = await service.retrieveMemories({
      projectId,
      query: "zorptoken",
      limit: 20,
      mode: "auto",
      depth: "default",
    });

    expect(result.ok).toBe(true);
    const returnedIds = result.memories.map((m) => m.id).sort();
    expect(returnedIds).toEqual(ids);

    db.close();
  });

  it("bounds sparse-hit fallback after applying eligibility filters and deduplication", async () => {
    const db = openDb();
    try {
      const service = createMemoryCoreService({ db });
      const projectId = "proj-fts-sparse-limit";
      const now = new Date("2026-01-01T00:00:00.000Z");
      const store = (memoryId: string, content: string, options: { scope?: string; tags?: string[]; projectId?: string } = {}) =>
        service.storeMemory({
          memoryId, projectId: options.projectId ?? projectId, sessionId: "s", sourceAdapter: "test",
          kind: "fact", content, importance: 5, scope: options.scope ?? "workspace", tags: options.tags ?? ["keep"],
        });

      await store("fts-old-a", "sparsequery unique old A");
      await store("fts-old-b", "sparsequery unique old B");
      await store("fts-overlap", "sparsequery unique recent overlap", { tags: ["keep", "mixed"] });
      for (let i = 0; i < 60; i++) await store(`fallback-${i}`, `ordinary fallback ${i}`);
      await store("wrong-tag", "ordinary fallback wrong tag", { tags: ["skip"] });
      await store("wrong-scope", "ordinary fallback wrong scope", { scope: "other" });
      await store("wrong-project", "ordinary fallback foreign project", { projectId: "foreign" });
      await store("expired", "ordinary fallback expired");
      db.prepare("UPDATE memories SET updated_at = '2020-01-01T00:00:00.000Z', created_at = '2020-01-01T00:00:00.000Z' WHERE id IN ('fts-old-a', 'fts-old-b')").run();
      db.prepare("UPDATE memories SET expires_at = '2025-01-01T00:00:00.000Z' WHERE id = 'expired'").run();

      const fallback = searchMemoryCandidates(db, projectId, now, false, { scope: "workspace" }, ["keep"]).map(row => row.id);
      const hits = searchMemoryCandidatesFTS(db, projectId, "sparsequery", now, false, { scope: "workspace" }, ["keep"]).slice(0, 3).map(row => row.id);
      const expected = [...hits, ...fallback.filter(id => !hits.includes(id))].slice(0, 50);
      const actual = searchMemoryCandidatesFTS(db, projectId, "sparsequery", now, false, { scope: "workspace" }, ["keep"]).map(row => row.id);

      expect(hits).toHaveLength(3);
      expect(actual).toEqual(expected);
      expect(actual).not.toContain("wrong-tag");
      expect(actual).not.toContain("wrong-scope");
      expect(actual).not.toContain("wrong-project");
      expect(actual).not.toContain("expired");

      const zeroHitFallback = searchMemoryCandidatesFTS(db, projectId, "no-match-at-all", now, false, { scope: "workspace" }, ["keep"]);
      expect(zeroHitFallback.map(row => row.id)).toEqual(fallback);
    } finally {
      db.close();
    }
  });
});
