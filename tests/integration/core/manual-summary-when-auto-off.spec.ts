import { describe, expect, it } from "vitest";
import { createMemoryCoreService } from "../../../src/core/api/memoryCoreService.js";
import { openDb } from "../../../src/core/storage/db.js";
import { insertMemory } from "../../../src/core/storage/memoryRepo.js";

describe("manual summary when autoSummarize=false", () => {
  it("autoSummarize=false returns skipped_disabled while manual summarize works", async () => {
    const db = openDb();
    const service = createMemoryCoreService({ db });

    const autoResult = await service.handleSessionEnd({
      projectId: "project-1",
      sessionId: "session-1",
      sourceAdapter: "codex",
      config: {
        autoSummarize: false,
      },
    });

    expect(autoResult.ok).toBe(true);
    expect(autoResult.status).toBe("skipped_disabled");

    const manualResult = await service.summarizeSessionToMemory({
      memoryId: "memory-1",
      projectId: "project-1",
      sessionId: "session-1",
      sourceAdapter: "codex",
      summary: "Manual summary",
      importance: 7,
    });

    expect(manualResult.ok).toBe(true);
    expect(manualResult.memoryId).toBe("memory-1");
    db.close();
  });

  it("manual summary rejects an id owned by another project", async () => {
    const db = openDb();
    const service = createMemoryCoreService({ db });
    insertMemory(db, {
      id: "other-project-memory",
      project_id: "project-2",
      session_id: "session-2",
      source_adapter: "test",
      kind: "fact",
      content: "Keep this content",
      normalized_content: "keep this content",
      importance: 5,
    });

    await expect(service.summarizeSessionToMemory({
      memoryId: "other-project-memory",
      projectId: "project-1",
      sessionId: "session-1",
      sourceAdapter: "codex",
      summary: "Manual summary",
      importance: 7,
    })).rejects.toMatchObject({ code: "CONFLICT" });

    const stored = db.prepare("SELECT project_id, kind, content FROM memories WHERE id = ?")
      .get("other-project-memory");
    expect(stored).toEqual({
      project_id: "project-2",
      kind: "fact",
      content: "Keep this content",
    });
    db.close();
  });
});
