import { userInfo } from "node:os";
import type { Database } from "better-sqlite3";
import { captureScope, recordSessionScope, type ScopeSelection } from "../scopes.js";
import { type z, ZodError, type ZodType } from "zod";
import { deterministicEmbed } from "../embed/deterministicEmbed.js";
import { loadLocalSemanticEmbedder, type LocalSemanticEmbedder } from "../embed/localSemanticEmbedder.js";
import { indexSemanticMemories, searchSemanticMemories, type SemanticCandidate } from "../storage/semanticSearchRepo.js";
import { detectTemporalIntent } from "../retrieve/temporalIntent.js";
import { memoryIndexItem } from "../retrieve/memoryIndex.js";
import { memoryTimeline } from "../storage/timelineRepo.js";
import { retrieveMemories } from "../retrieve/retrieveMemories.js";
import { computeEffectiveImportance } from "../retrieve/score.js";
import { formatStartupInjection } from "../injection/formatStartupInjection.js";
import { applyRedaction, setCustomRedactionPatterns } from "../summarize/redaction.js";
import type { RetrievedMemoryCandidate } from "../retrieve/retrieveMemories.js";
import {
  countAllMemoriesByProject,
  countMemoriesBySession,
  countMemoriesOlderThan,
  deleteMemoriesOlderThan,
  deleteMemoryById,
  getMemoryOwnerProjectId,
  getMemoryRecordById,
  getSessionSummaryMemoryId,
  mergePulledImportance,
  incrementAccessCounts,
  insertMemory,
  listMemoriesByProject,
  resetAccessCounts,
  updateMemoryContent,
  updateMemoryImportance,
  updateMemoryMetadata,
  upsertImportedMemory,
  upsertPulledMemory,
  upsertSessionSummaryMemory,
} from "../storage/memoryRepo.js";
import {
  SESSION_WRITE_SOFT_LIMIT,
  configFilePath,
  DEEP_MODE_RETRIEVAL_CAP,
  readPolicyConfig,
  resolvePolicySettings,
} from "../config/policyConfig.js";
import { insertMemoryFeedbackEvent } from "../storage/memoryFeedbackRepo.js";
import {
  countAllSessionEvents,
  insertSessionEvent,
  nextSessionEventIndex,
  rewrittenSessionEventPayloads,
  updateSessionEventPayload,
} from "../storage/sessionEventsRepo.js";
import type { MemoryRecord } from "../storage/types.js";
import {
  batchStoreMemoryItemSchema,
  batchStoreMemoryRequestSchema,
  exportMemoriesRequestSchema,
  forgetMemoryRequestSchema,
  getMemoryRequestSchema,
  handleSessionEndRequestSchema,
  importMemoriesRequestSchema,
  pullMemoriesRequestSchema,
  ingestSessionEventsRequestSchema,
  LIST_MEMORIES_DEFAULT_LIMIT,
  listMemoriesRequestSchema,
  pruneMemoriesRequestSchema,
  redactExistingRequestSchema,
  resetAccessCountsRequestSchema,
  retrieveMemoriesRequestSchema,
  searchMemoryIndexRequestSchema,
  memoryTimelineRequestSchema,
  statsRequestSchema,
  storeMemoryRequestSchema,
  summarizeSessionToMemoryRequestSchema,
  updateMemoryRequestSchema,
  type ErrorResponseEnvelope,
  type MemoryCoreMethod,
  type MemoryCoreRequest,
  type MemoryCoreResponse,
  type MemoryCoreResponseMap,
} from "./contracts.js";
import { DomainError, toErrorEnvelope } from "./errors.js";
import {
  assertLocalOnlyPolicy,
  type LocalOnlyPolicyConfig,
} from "./localOnlyPolicy.js";
import { createSessionLifecycleService } from "./sessionLifecycleService.js";

const DEFAULT_EMBEDDING_DIMENSION = 32;

// Maximum length of a redactExisting preview entry. Previews are built from the
// REDACTED text (never the raw secret) and truncated so a long
// memory body cannot leak surrounding context in bulk.
const REDACT_PREVIEW_MAX_LENGTH = 120;

interface MemoryDto {
  scope?: string | null;
  id: string;
  projectId: string;
  sessionId: string;
  sourceAdapter: string;
  kind: string;
  content: string;
  normalizedContent: string;
  importance: number;
  embedding: string | null;
  embeddingDim: number | null;
  embeddingVersion: string | null;
  author: string;
  originProjectId: string | null;
  accessCount: number;
  lastAccessed: string | null;
  effectiveImportance: number;
  tags: string[] | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Resolve the local OS username for author stamping, sanitized to a
 * filename-safe token and falling back to "" when unavailable. Mirrors
 * cli/context.localUsername but without a "user" fallback so the service can be
 * driven with an explicit username dep in tests.
 */
function resolveServiceUsername(explicit: string | undefined): string {
  if (explicit !== undefined) {
    return explicit;
  }
  try {
    return (userInfo().username ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
  } catch {
    return "";
  }
}

interface RetrievedMemoryDto extends MemoryDto {
  semantic: number;
  score: RetrievedMemoryCandidate["score"];
}

export interface CreateMemoryCoreServiceDeps {
  workingDirectory?: string;
  scope?: string | null;
  db: Database;
  embeddingDimension?: number;
  /** Local inference test seam. null explicitly simulates unavailable optional packages. */
  semanticEmbedder?: LocalSemanticEmbedder | null;
  /**
   * Local author identity stamped on every locally-authored write.
   * Defaults to the sanitized OS username; an explicit value is the test seam.
   */
  username?: string;
  policyConfig?: LocalOnlyPolicyConfig;
  /** Path to the policy config driving the session-end light prune. Test seam. */
  policyConfigPath?: string;
  /** Explicit retentionDays for the session-end light prune. Test seam. */
  retentionDaysOverride?: number;
  /** Clock seam for memory capture, retrieval scoring, and session-end pruning. */
  now?: () => Date;
  /** Injection seam for the session-end hard-delete (forces a throw in tests). */
  deleteOldMemories?: (
    db: Database,
    projectId: string,
    cutoffIso: string,
  ) => number;
}

type MethodResult<M extends MemoryCoreMethod> =
  | MemoryCoreResponse<M>
  | ErrorResponseEnvelope;

// Maximum content length serialized into an MCP retrieve response. The full
// content remains in the DB; this only caps what is returned to the tool caller
// so a large result set cannot overflow the agent context (100 rows × 10k chars
// ≈ 1MB JSON).
const RETRIEVE_CONTENT_MAX_LENGTH = 2000;

/**
 * Clamp an imported/pulled timestamp to server time. A record carrying a future
 * createdAt/updatedAt would otherwise be immune to retention pruning (its age
 * never crosses the cutoff), so any value past `serverNow` is pulled back to it.
 */
function clampDateToNow(date: string | null | undefined): string | null {
  if (!date) return null;
  const epochMs = Date.parse(date);
  if (isNaN(epochMs)) return null; // invalid date → discard
  const nowMs = Date.now();
  // Parse to epoch (handles timezone offsets correctly), clamp future dates to
  // now, and normalize to a canonical UTC ISO string (no timezone offset) so
  // lexicographic comparison in the retention prune stays consistent.
  return new Date(Math.min(epochMs, nowMs)).toISOString();
}

function toMemoryDto(record: MemoryRecord): MemoryDto {
  return {
    id: record.id,
    projectId: record.project_id,
    sessionId: record.session_id,
    sourceAdapter: record.source_adapter,
    kind: record.kind,
    content: record.content.slice(0, RETRIEVE_CONTENT_MAX_LENGTH),
    normalizedContent: record.normalized_content?.slice(0, RETRIEVE_CONTENT_MAX_LENGTH) ?? null,
    importance: record.importance,
    embedding: null,
    embeddingDim: record.embedding_dim,
    embeddingVersion: record.embedding_version,
    author: record.author,
    originProjectId: record.origin_project_id,
    accessCount: record.access_count,
    lastAccessed: record.last_accessed,
    effectiveImportance: computeEffectiveImportance(record.importance, record.access_count),
    tags: record.tags ? (JSON.parse(record.tags) as string[]) : null,
    expiresAt: record.expires_at ?? null,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}

/**
 * Export/sync DTO: preserves FULL content and normalized_content, unlike
 * toMemoryDto which caps both at RETRIEVE_CONTENT_MAX_LENGTH (2000) to bound MCP
 * tool responses against context overflow. Export and team-push must round-trip
 * losslessly — importMemories/pullMemories re-embed from the exported `content`,
 * so truncating here would permanently lose any memory body over 2000 chars
 * (stored content can be up to MAX_CONTENT_LENGTH = 10000) on re-import.
 */
function toExportMemoryDto(record: MemoryRecord): MemoryDto {
  return {
    ...toMemoryDto(record),
    ...(record.scope != null ? { scope: record.scope } : {}),
    content: record.content,
    normalizedContent: record.normalized_content,
  };
}

function toRetrievedMemoryDto(record: RetrievedMemoryCandidate): RetrievedMemoryDto {
  return {
    id: record.id,
    projectId: record.project_id,
    sessionId: record.session_id,
    sourceAdapter: record.source_adapter,
    kind: record.kind,
    // Cap content for the MCP tool response to prevent context overflow; the
    // full content stays in the DB and is reachable via getMemory.
    content: record.content.slice(0, RETRIEVE_CONTENT_MAX_LENGTH),
    normalizedContent: record.normalized_content?.slice(0, RETRIEVE_CONTENT_MAX_LENGTH) ?? null,
    importance: record.importance,
    embedding: null,
    embeddingDim: record.embedding_dim,
    embeddingVersion: record.embedding_version,
    author: record.author,
    originProjectId: record.origin_project_id,
    accessCount: record.access_count,
    lastAccessed: null,
    effectiveImportance: computeEffectiveImportance(record.importance, record.access_count),
    // The semantic-search candidate projection does not carry tags/expires_at;
    // expired rows are already filtered out by the retrieval SQL.
    tags: null,
    expiresAt: null,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
    semantic: record.semantic,
    score: record.score,
  };
}

function parseRequest<T>(schema: ZodType<T>, request: unknown): T {
  try {
    return schema.parse(request);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new DomainError("VALIDATION", "Invalid request payload", error.issues);
    }
    throw error;
  }
}

function toErrorResponse(error: unknown): ErrorResponseEnvelope {
  return {
    ok: false,
    error: toErrorEnvelope(error),
  };
}

export function createMemoryCoreService(deps: CreateMemoryCoreServiceDeps) {
  assertLocalOnlyPolicy(deps.policyConfig ?? { localOnly: true });

  const dimension = deps.embeddingDimension ?? DEFAULT_EMBEDDING_DIMENSION;
  const { db } = deps;
  // Resolve the local author identity once per service instance.
  const localAuthor = resolveServiceUsername(deps.username);
  const policyConfigPath = deps.policyConfigPath ?? configFilePath();
  function resolveCaptureScope(request: { projectId: string; sessionId: string; scope?: string | null; workingDirectory?: string }) {
    return captureScope(db, request.projectId, request.sessionId, request.scope,
      request.workingDirectory ?? deps.workingDirectory,
      deps.scope !== undefined ? deps.scope : readPolicyConfig(policyConfigPath).scope);
  }
  let semanticWarningShown = false;
  async function semanticEmbedder(): Promise<LocalSemanticEmbedder | null> {
    if (!readPolicyConfig(policyConfigPath).semanticSearch) return null;
    const embedder = deps.semanticEmbedder === undefined ? await loadLocalSemanticEmbedder() : deps.semanticEmbedder;
    if (!embedder) semanticWarning();
    return embedder;
  }
  function semanticWarning() {
    if (!semanticWarningShown) {
      console.error("Local semantic retrieval unavailable; using BM25.");
      semanticWarningShown = true;
    }
  }

  /**
   * Resolve the effective redactionEnabled flag using precedence
   * override (explicit per-request value) > config.json > default,
   * mirroring resolveRetentionDays in sessionLifecycleService. An explicit
   * `false` or `true` on the request always wins; omission falls back to
   * `~/.sessionmem/config.json`'s redactionEnabled.
   */
  /** Load config.json's custom redaction patterns before a method that redacts. */
  function syncCustomRedaction(): void {
    setCustomRedactionPatterns(readPolicyConfig(policyConfigPath).redactionPatterns);
  }

  function resolveRedactionEnabled(explicit: boolean | undefined): boolean {
    const config = readPolicyConfig(policyConfigPath);
    // Write paths resolve redaction here first, so the configured custom
    // patterns are current for the applyRedaction calls that follow.
    setCustomRedactionPatterns(config.redactionPatterns);
    return resolvePolicySettings({
      override: explicit !== undefined ? { redactionEnabled: explicit } : undefined,
      config,
    }).redactionEnabled;
  }
  const lifecycleService = createSessionLifecycleService({
    db,
    workingDirectory: deps.workingDirectory,
    scope: deps.scope,
    embeddingDimension: dimension,
    username: localAuthor,
    policyConfigPath: deps.policyConfigPath,
    retentionDaysOverride: deps.retentionDaysOverride,
    now: deps.now,
    deleteOldMemories: deps.deleteOldMemories,
  });

  async function rankMemories(parsed: { projectId: string; query: string; includeHistory?: boolean; tags?: string[] } & ScopeSelection, limit: number) {
    if (parsed.scopeMode !== undefined && parsed.scope === undefined) throw new DomainError("VALIDATION", "scopeMode requires scope");
    const now = deps.now?.() ?? new Date();
    const config = readPolicyConfig(policyConfigPath);
    const intent = config.temporalRetrieval ? detectTemporalIntent(parsed.query, now) : { kind: "none" };
    const includeHistory = parsed.includeHistory ?? intent.kind === "past";
    let semanticCandidates: SemanticCandidate[] | undefined;
    try {
      const embedder = await semanticEmbedder();
      if (embedder) semanticCandidates = await searchSemanticMemories(db, parsed.projectId, parsed.query,
        now, includeHistory, embedder, parsed.scope !== undefined && parsed.scopeMode !== "boost" ? { scope: parsed.scope } : undefined, parsed.tags);
    } catch { semanticWarning(); }
    const rankedAll = retrieveMemories({
      db,
      projectId: parsed.projectId,
      queryText: parsed.query,
      scope: parsed.scope,
      scopeMode: parsed.scopeMode,
      includeHistory,
      temporalRetrieval: config.temporalRetrieval,
      // Measured mode-specific default: coverage helps BM25, but regresses
      // MiniLM recall. An explicit override always wins, including false.
      entityLinkBoost: config.entityLinkBoost ?? (!semanticCandidates?.length && (!config.retrievalRanking || config.retrievalRanking === "legacy")),
      // The positive boost improved hit rate, but lost precision and recall.
      // Keep the measured default ranking until all three metrics pass.
      entityBoost: config.entityBoost ?? false,
      ranking: config.retrievalRanking,
      limit,
      now,
      semanticCandidates,
      tags: parsed.tags,
    });

    return rankedAll.slice(0, limit);
  }

  const methods: {
    [M in MemoryCoreMethod]: (
      request: MemoryCoreRequest<M>,
    ) => Promise<MemoryCoreResponseMap[M]>;
  } = {
    async ingestSessionEvents(request) {
      const parsed = parseRequest(ingestSessionEventsRequestSchema, request);

      // Wrap the whole batch in a single transaction so a mid-loop failure rolls
      // back every insert (no partial ingestion). Inserts use INSERT OR IGNORE
      // on the (project_id, session_id, event_index) UNIQUE index, so the count
      // reflects rows actually written and re-ingestion is a no-op.
      // Redact each event's payload_json before persisting so secrets in tool
      // inputs/outputs never reach storage — same write-path guarantee as
      // storeMemory. Events carry no explicit redactionEnabled flag, so resolve
      // it from the policy config.
      const redactionEnabled = resolveRedactionEnabled(undefined);
      const ingest = db.transaction(() => {
        recordSessionScope(db, parsed.projectId, parsed.sessionId, resolveCaptureScope(parsed));
        let written = 0;
        // Events that omit eventIndex are appended after the session's current
        // maximum. Read it once inside the transaction and increment locally so
        // a multi-event batch stays contiguous.
        let nextIndex: number | undefined;
        let nextIndexExhausted = false;
        const reservedIndices = new Set(parsed.events.flatMap(event =>
          event.eventIndex === undefined ? [] : [event.eventIndex]));
        for (const event of parsed.events) {
          const redactedPayload = applyRedaction(event.payloadJson, {
            redactionEnabled,
          }).text;
          let eventIndex = event.eventIndex;
          if (eventIndex === undefined) {
            if (nextIndexExhausted) {
              throw new DomainError("VALIDATION", "No safe session event index remains");
            }
            nextIndex ??= nextSessionEventIndex(
              db,
              parsed.projectId,
              parsed.sessionId,
            );
            while (reservedIndices.has(nextIndex)) {
              if (nextIndex === Number.MAX_SAFE_INTEGER) {
                throw new DomainError("VALIDATION", "No safe session event index remains");
              }
              nextIndex += 1;
            }
            if (!Number.isSafeInteger(nextIndex)) {
              throw new DomainError("VALIDATION", "No safe session event index remains");
            }
            eventIndex = nextIndex;
            if (nextIndex === Number.MAX_SAFE_INTEGER) {
              nextIndexExhausted = true;
            } else {
              nextIndex += 1;
            }
          }
          written += insertSessionEvent(db, {
            id: event.id,
            project_id: parsed.projectId,
            session_id: parsed.sessionId,
            event_index: eventIndex,
            event_type: event.eventType,
            payload_json: redactedPayload,
            created_at: event.createdAt,
          }, parsed.replaceExisting);
        }
        return written;
      });

      // `immediate` takes the write lock up front so two concurrent hook
      // processes cannot both read the same next index and have one insert
      // silently ignored. busy_timeout (db.ts) makes the loser wait rather
      // than fail.
      const ingested = ingest.immediate();

      return {
        ok: true,
        ingested,
      };
    },

    async summarizeSessionToMemory(request) {
      const parsed = parseRequest(summarizeSessionToMemoryRequestSchema, request);

      // Redact before embedding/persisting so secrets in the summary text never
      // reach storage and the embedding is computed on the redacted text — same
      // write-path guarantee as storeMemory. The request carries no explicit
      // redactionEnabled flag, so resolve it from the policy config.
      const redaction = applyRedaction(parsed.summary, {
        redactionEnabled: resolveRedactionEnabled(undefined),
      });
      const embedding = deterministicEmbed(redaction.text, dimension);

      upsertSessionSummaryMemory(db, {
        scope: resolveCaptureScope(parsed),
        id: parsed.memoryId,
        project_id: parsed.projectId,
        session_id: parsed.sessionId,
        source_adapter: parsed.sourceAdapter,
        kind: "summary",
        content: redaction.text,
        normalized_content: embedding.normalizedText,
        importance: parsed.importance,
        embedding: JSON.stringify(embedding.vector),
        embedding_dim: embedding.dimension,
        embedding_version: embedding.embeddingVersion,
        author: localAuthor,
        origin_project_id: null,
      });

      return {
        ok: true,
        memoryId: parsed.memoryId,
      };
    },

    async handleSessionEnd(request) {
      const parsed = parseRequest(handleSessionEndRequestSchema, request);
      return lifecycleService.handleSessionEnd(parsed);
    },

    async storeMemory(request) {
      const parsed = parseRequest(storeMemoryRequestSchema, request);

      // Redact before embedding/persisting so secrets never reach storage and
      // the embedding is computed on the redacted text. warningCodes
      // reuse the existing redaction_partial_failure mechanism.
      const redaction = applyRedaction(parsed.content, {
        redactionEnabled: resolveRedactionEnabled(parsed.redactionEnabled),
      });
      const embedding = deterministicEmbed(redaction.text, dimension);
      const capturedAt = deps.now?.().toISOString();

      // Per-session write soft limit: warn the caller when the session has
      // already accumulated SESSION_WRITE_SOFT_LIMIT memories so the agent
      // gets feedback to stop storing excessively. The write still proceeds.
      const warningCodes = [...redaction.warningCodes];
      const sessionCount = countMemoriesBySession(db, parsed.sessionId, parsed.projectId);
      if (sessionCount >= SESSION_WRITE_SOFT_LIMIT) {
        warningCodes.push("session_write_limit_warning");
      }

      insertMemory(db, {
        scope: resolveCaptureScope(parsed),
        id: parsed.memoryId,
        project_id: parsed.projectId,
        session_id: parsed.sessionId,
        source_adapter: parsed.sourceAdapter,
        kind: parsed.kind,
        content: redaction.text,
        normalized_content: embedding.normalizedText,
        importance: parsed.importance,
        embedding: JSON.stringify(embedding.vector),
        embedding_dim: embedding.dimension,
        embedding_version: embedding.embeddingVersion,
        // Locally-authored row: stamp the local username; origin is null
        // because this row did not come from another project's store.
        author: localAuthor,
        origin_project_id: null,
        tags: JSON.stringify(parsed.tags ?? null),
        expires_at: parsed.expiresAt ?? null,
        created_at: capturedAt,
        updated_at: capturedAt,
      });

      const inserted = getMemoryRecordById(db, parsed.projectId, parsed.memoryId);
      if (!inserted) {
        throw new DomainError("INTERNAL", "Memory insert did not persist");
      }

      // Optional indexing never turns a successful durable capture into a failure.
      try {
        const embedder = await semanticEmbedder();
        if (embedder) await indexSemanticMemories(db, parsed.projectId, embedder, parsed.memoryId);
      } catch { semanticWarning(); }

      return {
        ok: true,
        // Single-record write echo-back: return the FULL stored body (uncapped),
        // mirroring getMemory's single-record read. A store response carries one
        // row bounded by MAX_CONTENT_LENGTH (10000), so it cannot overflow the
        // agent context the way a multi-row list can, and the caller may want to
        // verify the actual persisted (post-redaction) content. Contrast with
        // batchStoreMemory below, which keeps the cap because it returns many rows.
        memory: toExportMemoryDto(inserted),
        warningCodes,
      };
    },

    async retrieveMemories(request) {
      const parsed = parseRequest(retrieveMemoriesRequestSchema, request);
      const limit =
        parsed.depth === "deep" ? Math.min(parsed.limit * 2, DEEP_MODE_RETRIEVAL_CAP) : parsed.limit;
      const ranked = await rankMemories(parsed, limit);

      if (ranked.length > 0 && parsed.mode !== "on-demand") {
        // Only boost access counts for startup injection (mode='auto'), not for
        // explicit on-demand retrieval, so a mid-session lookup does not inflate
        // recall-frequency ranking.
        incrementAccessCounts(db, parsed.projectId, ranked.map((m) => m.id));
      }

      // Honor a user-configured injectionCap when present; otherwise
      // formatStartupInjection falls back to its built-in default cap.
      const injectionCap = readPolicyConfig(policyConfigPath).injectionCap;

      return {
        ok: true,
        memories: ranked.map(toRetrievedMemoryDto),
        total: ranked.length,
        startupInjection: formatStartupInjection(ranked, {
          localUsername: localAuthor,
          tokenCap: injectionCap,
        }),
      };
    },

    async searchMemoryIndex(request) {
      const parsed = parseRequest(searchMemoryIndexRequestSchema, request);
      const ranked = await rankMemories(parsed, parsed.limit + 1);
      return { ok: true, memories: ranked.slice(0, parsed.limit).map(row => memoryIndexItem(row, row.score.total)),
        hasMore: ranked.length > parsed.limit };
    },

    async memoryTimeline(request) {
      const parsed = parseRequest(memoryTimelineRequestSchema, request);
      const { rows, hasMore } = memoryTimeline(db, parsed, deps.now?.() ?? new Date());
      return { ok: true, memories: rows.map(row => memoryIndexItem(row)), hasMore };
    },

    async listMemories(request) {
      const parsed = parseRequest(listMemoriesRequestSchema, request);
      const all = listMemoriesByProject(db, parsed.projectId);
      // Rows arrive ordered by updated_at DESC, so slicing keeps the most
      // recently touched memories. `total` reports the full count; a shorter
      // `memories` array signals the caller that the list was truncated.
      const limit = parsed.limit ?? LIST_MEMORIES_DEFAULT_LIMIT;
      const memories = all.slice(0, limit);

      return {
        ok: true,
        memories: memories.map(toMemoryDto),
        total: all.length,
      };
    },

    async getMemory(request) {
      const parsed = parseRequest(getMemoryRequestSchema, request);
      const memory = getMemoryRecordById(db, parsed.projectId, parsed.memoryId);

      if (!memory || (parsed.scope !== undefined && memory.scope !== parsed.scope)) {
        throw new DomainError("NOT_FOUND", `Memory not found: ${parsed.memoryId}`);
      }

      return {
        ok: true,
        memory: toExportMemoryDto(memory),
      };
    },

    async forgetMemory(request) {
      const parsed = parseRequest(forgetMemoryRequestSchema, request);

      // Capture the memory's importance before deletion so we can record
      // it in the feedback table as an analytics signal.
      const existing = getMemoryRecordById(db, parsed.projectId, parsed.memoryId);

      const deleted = deleteMemoryById(db, parsed.projectId, parsed.memoryId);

      if (deleted === 0) {
        throw new DomainError("NOT_FOUND", `Memory not found: ${parsed.memoryId}`);
      }

      // Record the explicit user deletion as feedback. The FK on
      // memory_feedback no longer cascades (migration 007), so this row
      // survives the memory deletion and serves as an analytics signal.
      insertMemoryFeedbackEvent(db, {
        memory_id: parsed.memoryId,
        feedback_type: "manual_delete",
        previous_importance: existing?.importance ?? 0,
        new_importance: 0,
      });

      return {
        ok: true,
      };
    },

    async updateMemory(request) {
      const parsed = parseRequest(updateMemoryRequestSchema, request);
      const existing = getMemoryRecordById(db, parsed.projectId, parsed.memoryId);
      if (!existing || (parsed.scope !== undefined && existing.scope !== parsed.scope)) {
        throw new DomainError("NOT_FOUND", `Memory not found: ${parsed.memoryId}`);
      }

      // New text is redacted and re-embedded exactly as a stored memory is, and
      // re-indexed for entities and supersession, so an edit can neither carry a
      // secret in nor leave search ranking against the old wording.
      const warningCodes: string[] = [];
      const content = parsed.content === undefined ? undefined : applyRedaction(parsed.content, {
        redactionEnabled: resolveRedactionEnabled(parsed.redactionEnabled),
      });
      if (content) warningCodes.push(...content.warningCodes);

      db.transaction(() => {
        if (content && content.text !== existing.content) {
          const embedding = deterministicEmbed(content.text, dimension);
          updateMemoryContent(db, parsed.projectId, parsed.memoryId, content.text, embedding.normalizedText, {
            vector: embedding.vector,
            dimension: embedding.dimension,
            embeddingVersion: embedding.embeddingVersion,
          });
        }
        if (parsed.importance !== undefined && parsed.importance !== existing.importance) {
          updateMemoryImportance(db, parsed.projectId, parsed.memoryId, parsed.importance);
          // An explicit re-rating is the same feedback signal forgetMemory records for a deletion.
          insertMemoryFeedbackEvent(db, {
            memory_id: parsed.memoryId,
            feedback_type: "manual",
            previous_importance: existing.importance,
            new_importance: parsed.importance,
          });
        }
        if (parsed.kind !== undefined || parsed.tags !== undefined || parsed.expiresAt !== undefined) {
          updateMemoryMetadata(db, parsed.projectId, parsed.memoryId, {
            kind: parsed.kind,
            tags: parsed.tags,
            expiresAt: parsed.expiresAt,
          });
        }
      })();

      try {
        const embedder = await semanticEmbedder();
        if (embedder) await indexSemanticMemories(db, parsed.projectId, embedder, parsed.memoryId);
      } catch { semanticWarning(); }

      const updated = getMemoryRecordById(db, parsed.projectId, parsed.memoryId);
      if (!updated) throw new DomainError("NOT_FOUND", `Memory not found: ${parsed.memoryId}`);
      return { ok: true, memory: toExportMemoryDto(updated), warningCodes };
    },

    async exportMemories(request) {
      const parsed = parseRequest(exportMemoriesRequestSchema, request);
      const memories = listMemoriesByProject(db, parsed.projectId, parsed.includeExpired);

      return {
        ok: true,
        memories: memories.map(toExportMemoryDto),
      };
    },

    async importMemories(request) {
      const parsed = parseRequest(importMemoriesRequestSchema, request);
      syncCustomRedaction();

      // The upsert (upsertImportedMemory) reassigns project_id on ON CONFLICT(id).
      // Because `id` is a globally-unique PRIMARY KEY (not scoped by project_id),
      // a colliding id owned by a *different* project would otherwise be silently
      // overwritten and relocated. getMemoryOwnerProjectId resolves ownership per
      // id so we skip those rather than upsert them.

      // Aggregate redaction warnings across all imported records. A
      // Set de-duplicates the redaction_partial_failure code so the envelope
      // stays compact regardless of how many records tripped the same rule.
      const warningCodeSet = new Set<string>();
      const effectiveRedactionEnabled = resolveRedactionEnabled(
        parsed.redactionEnabled,
      );

      let imported = 0;
      let skippedCrossProject = 0;
      let skippedExisting = 0;

      // Wrap the whole batch in a single transaction so a mid-loop failure rolls
      // back every upsert (no partial import).
      const runImport = db.transaction(() => {
        for (const memory of parsed.memories) {
          const ownerProjectId = getMemoryOwnerProjectId(db, memory.id);
          if (ownerProjectId !== undefined) {
            if (ownerProjectId !== parsed.projectId) {
              // Another project already owns this id: skip rather than overwrite
              // and reassign ownership via ON CONFLICT(id).
              skippedCrossProject += 1;
            } else {
              // This project already owns this id: skip rather than overwrite the
              // existing memory's content/timestamps. Only brand-new ids import.
              skippedExisting += 1;
            }
            continue;
          }

          if (
            memory.kind === "summary" &&
            getSessionSummaryMemoryId(db, parsed.projectId, memory.sessionId) !== undefined
          ) {
            skippedExisting += 1;
            continue;
          }

          // Redact each record before embedding/upsert so secrets never persist
          // and the embedding reflects the redacted text.
          const redaction = applyRedaction(memory.content, {
            redactionEnabled: effectiveRedactionEnabled,
          });
          for (const code of redaction.warningCodes) {
            warningCodeSet.add(code);
          }

          const embedding = deterministicEmbed(redaction.text, dimension);
          upsertImportedMemory(db, {
            scope: memory.scope,
            id: memory.id,
            project_id: parsed.projectId,
            session_id: memory.sessionId,
            source_adapter: memory.sourceAdapter,
            kind: memory.kind,
            content: redaction.text,
            normalized_content: embedding.normalizedText,
            importance: memory.importance,
            embedding: JSON.stringify(embedding.vector),
            embedding_dim: embedding.dimension,
            embedding_version: embedding.embeddingVersion,
            // Plain import (not a team pull): preserve an incoming author when
            // the export carried one, else stamp the local username so the row
            // is never left with an empty author. origin_project_id is carried
            // through when present, else null for locally-originating rows.
            author:
              memory.author && memory.author.trim() !== ""
                ? memory.author
                : localAuthor,
            origin_project_id: memory.originProjectId ?? null,
            tags: memory.tags == null ? null : JSON.stringify(memory.tags),
            expires_at: memory.expiresAt ?? null,
            created_at: clampDateToNow(memory.createdAt) ?? undefined,
            updated_at: clampDateToNow(memory.updatedAt) ?? undefined,
          });
          imported += 1;
        }
      });

      runImport();

      return {
        ok: true,
        imported,
        skippedCrossProject,
        skippedExisting,
        warningCodes: [...warningCodeSet],
      };
    },

    async pullMemories(request) {
      const parsed = parseRequest(pullMemoriesRequestSchema, request);
      syncCustomRedaction();

      // Structural twin of importMemories with three team-pull changes:
      //  - importance uses MAX(local, incoming) so a teammate can never lower a
      //    locally-boosted importance (last-write-wins on content but
      //    importance-preserving). upsertPulledMemory carries that merge.
      //  - author/origin_project_id are stamped from the incoming record's
      //    provenance so pulled rows carry the teammate's identity and
      //    their source project_id.
      //  - cross-project id collisions are skipped, exactly as import.

      const warningCodeSet = new Set<string>();
      const effectiveRedactionEnabled = resolveRedactionEnabled(
        parsed.redactionEnabled,
      );

      let pulledNew = 0;
      let pulledUpdated = 0;
      let skippedCrossProject = 0;

      // Wrap the whole batch in a single transaction so a mid-loop failure rolls
      // back every upsert (no partial pull).
      const runPull = db.transaction(() => {
        for (const memory of parsed.memories) {
          const ownerProjectId = getMemoryOwnerProjectId(db, memory.id);
          if (ownerProjectId !== undefined && ownerProjectId !== parsed.projectId) {
            skippedCrossProject += 1;
            continue;
          }

          const existingSummaryId = memory.kind === "summary"
            ? getSessionSummaryMemoryId(db, parsed.projectId, memory.sessionId)
            : undefined;
          const targetId = existingSummaryId ?? memory.id;
          const existing = getMemoryRecordById(db, parsed.projectId, targetId);
          if (
            existing &&
            (existing.kind === "summary") !== (memory.kind === "summary")
          ) {
            continue;
          }

          // An id already owned by THIS project is an update; otherwise a
          // brand-new insert. Snapshotting per-id keeps the count correct even
          // when the same id appears across multiple teammate files.
          const isUpdate = existing !== undefined;

          const updatedAt = clampDateToNow(memory.updatedAt);
          if (existing && updatedAt !== null && updatedAt <= existing.updated_at) {
            mergePulledImportance(db, parsed.projectId, targetId, memory.importance);
            pulledUpdated += 1;
            continue;
          }

          // Re-run redaction on every pulled record regardless of the
          // teammate's redaction setting (4th write path), then re-embed the
          // redacted text so secrets never persist and the embedding matches.
          const redaction = applyRedaction(memory.content, {
            redactionEnabled: effectiveRedactionEnabled,
          });
          for (const code of redaction.warningCodes) {
            warningCodeSet.add(code);
          }

          const embedding = deterministicEmbed(redaction.text, dimension);
          upsertPulledMemory(db, {
            scope: memory.scope,
            id: targetId,
            // LOCAL project_id so merged rows are retrievable in the pulling
            // user's project (Open Q4).
            project_id: parsed.projectId,
            session_id: memory.sessionId,
            source_adapter: memory.sourceAdapter,
            kind: memory.kind,
            content: redaction.text,
            normalized_content: embedding.normalizedText,
            importance: memory.importance,
            embedding: JSON.stringify(embedding.vector),
            embedding_dim: embedding.dimension,
            embedding_version: embedding.embeddingVersion,
            // Stamp the teammate's provenance. author falls back to the
            // local username only when the incoming record carries none.
            author:
              memory.author && memory.author.trim() !== ""
                ? memory.author
                : localAuthor,
            // origin_project_id records the record's source-machine project_id:
            // its explicit originProjectId if present, else the record's own
            // incoming projectId (Open Q4).
            origin_project_id: memory.originProjectId ?? memory.projectId,
            tags: memory.tags == null ? null : JSON.stringify(memory.tags),
            expires_at: memory.expiresAt ?? null,
            created_at: clampDateToNow(memory.createdAt) ?? undefined,
            updated_at: updatedAt ?? undefined,
          });

          if (isUpdate) {
            pulledUpdated += 1;
          } else {
            pulledNew += 1;
          }
        }
      });

      runPull();

      return {
        ok: true,
        pulledNew,
        pulledUpdated,
        skippedCrossProject,
        warningCodes: [...warningCodeSet],
      };
    },

    async pruneMemories(request) {
      const parsed = parseRequest(pruneMemoriesRequestSchema, request);

      // retentionDays <= 0 disables pruning entirely. A non-positive
      // window must never translate into a future cutoff that could delete
      // everything.
      if (parsed.retentionDays <= 0) {
        return { ok: true, deleted: 0, eligible: 0 };
      }

      const cutoffMs =
        Date.now() - parsed.retentionDays * 24 * 60 * 60 * 1000;
      // ISO-8601 UTC with millisecond precision matches the stored created_at
      // format (strftime('%Y-%m-%dT%H:%M:%fZ')), enabling lexicographic compare.
      const cutoffIso = new Date(cutoffMs).toISOString();

      const eligible = countMemoriesOlderThan(db, parsed.projectId, cutoffIso);

      if (parsed.dryRun) {
        return { ok: true, deleted: 0, eligible };
      }

      const deleted = deleteMemoriesOlderThan(db, parsed.projectId, cutoffIso);
      return { ok: true, deleted, eligible };
    },

    async redactExisting(request) {
      const parsed = parseRequest(redactExistingRequestSchema, request);
      syncCustomRedaction();

      // One-time scrub of pre-existing rows. Dry-run by default:
      // apply=false reports matches and previews but writes nothing.
      const memories = listMemoriesByProject(db, parsed.projectId, true);

      let matched = 0;
      let updated = 0;
      let skipped = 0;
      const previews: string[] = [];

      for (const memory of memories) {
        const redaction = applyRedaction(memory.content, {
          redactionEnabled: true,
        });

        // A "match" is a row whose content changes under the rule set.
        if (redaction.text === memory.content) {
          continue;
        }
        matched += 1;

        // Preview is built from the REDACTED text and length-bounded so no raw
        // secret is echoed and no large body leaks in bulk.
        // Truncate on Unicode code-point boundaries (Array.from
        // iterates by code point) rather than String.slice's UTF-16 code-unit
        // boundaries, so a multi-byte character (emoji, non-BMP) straddling
        // the limit isn't split into an unpaired surrogate.
        previews.push(
          Array.from(redaction.text).slice(0, REDACT_PREVIEW_MAX_LENGTH).join(""),
        );

        if (parsed.apply) {
          // Recompute the embedding on the redacted content so BOTH the stored
          // normalized_content AND the embedding vector track the scrub. Without
          // re-embedding, the vector would remain a hash of the pre-redaction
          // (secret-bearing) text — inconsistent with normalized_content and
          // still ranking against the un-redacted body in semantic retrieval,
          // defeating the purpose of the scrub.
          const embedding = deterministicEmbed(redaction.text, dimension);
          // A single row that was deleted concurrently between the
          // initial listMemoriesByProject snapshot and this update would
          // otherwise throw and abort the whole scrub, discarding the
          // scanned/matched/updated counts and previews accumulated so far
          // (and any prior updates already committed, since the loop is not
          // wrapped in a transaction). Catch per-row and report it as
          // skipped instead.
          try {
            updateMemoryContent(
              db,
              parsed.projectId,
              memory.id,
              redaction.text,
              embedding.normalizedText,
              {
                vector: embedding.vector,
                dimension: embedding.dimension,
                embeddingVersion: embedding.embeddingVersion,
              },
            );
            updated += 1;
          } catch {
            skipped += 1;
          }
        }
      }

      // Session events: the raw tool and transcript payloads summaries are built from, kept until
      // retention prunes them. They are redacted when ingested, but only by the rules of the
      // version that ingested them, so a format added later (a PGP key, a key cut off before its
      // END line, a new token prefix) stays on disk until this scrub. A payload is rewritten only
      // when it is still valid JSON afterwards, so the scrub can never corrupt an event.
      const changedEvents = rewrittenSessionEventPayloads(db, parsed.projectId, (payload) => {
        const redacted = applyRedaction(payload, { redactionEnabled: true }).text;
        if (redacted === payload) return payload;
        try { JSON.parse(payload); } catch { return redacted; }
        try { JSON.parse(redacted); return redacted; } catch { return payload; }
      });
      let eventsUpdated = 0;
      if (parsed.apply && changedEvents.length > 0) {
        db.transaction(() => {
          for (const event of changedEvents) {
            eventsUpdated += updateSessionEventPayload(db, parsed.projectId, event.id, event.payload);
          }
        })();
      }

      return {
        ok: true,
        scanned: memories.length,
        matched,
        updated,
        skipped,
        previews,
        eventsMatched: changedEvents.length,
        eventsUpdated,
      };
    },

    async batchStoreMemory(request) {
      const parsed = parseRequest(batchStoreMemoryRequestSchema, request);
      syncCustomRedaction();

      const sessionWriteCounts = new Map<string, number>();
      for (const item of parsed.memories) {
        if (!sessionWriteCounts.has(item.sessionId)) {
          sessionWriteCounts.set(item.sessionId, countMemoriesBySession(db, item.sessionId, parsed.projectId));
        }
      }

      interface BatchResult {
        memoryId: string;
        ok: boolean;
        memory?: ReturnType<typeof toMemoryDto>;
        warningCodes?: string[];
        error?: string;
      }

      const results: BatchResult[] = [];
      let stored = 0;
      let failed = 0;

      // Validate each item individually before entering the transaction so
      // validation errors are reported per-item without aborting the whole batch.
      const validatedItems: {
        index: number;
        item: z.infer<typeof batchStoreMemoryItemSchema>;
      }[] = [];

      for (let i = 0; i < parsed.memories.length; i++) {
        const raw = parsed.memories[i];
        try {
          // The array items were already parsed by batchStoreMemoryRequestSchema,
          // but we re-validate with the item schema so per-item errors are
          // captured individually (e.g. if a caller bypasses the outer schema).
          const item = batchStoreMemoryItemSchema.parse(raw);
          validatedItems.push({ index: i, item });
        } catch (err) {
          results.push({
            memoryId: raw.memoryId ?? `<index-${i}>`,
            ok: false,
            error:
              err instanceof ZodError
                ? err.issues.map((issue) => issue.message).join("; ")
                : String(err),
          });
          failed += 1;
        }
      }

      // Wrap all valid inserts in a single SQLite transaction for atomicity
      // and performance (better-sqlite3 transactions avoid per-statement
      // fsync, making batch inserts significantly faster).
      if (validatedItems.length > 0) {
        const runTransaction = db.transaction(() => {
          for (const { item } of validatedItems) {
            // Each insert is guarded individually so a duplicate-id (or other
            // constraint) collision fails only that item instead of aborting the
            // whole batch. A SQLite constraint violation rolls back only the
            // current statement, not the surrounding transaction, so the loop can
            // continue and the transaction still commits the successful inserts.
            try {
              const redaction = applyRedaction(item.content, {
                redactionEnabled: resolveRedactionEnabled(item.redactionEnabled),
              });
              const embedding = deterministicEmbed(redaction.text, dimension);
              const capturedAt = deps.now?.().toISOString();

              insertMemory(db, {
                scope: resolveCaptureScope({ ...item, projectId: parsed.projectId }),
                id: item.memoryId,
                project_id: parsed.projectId,
                session_id: item.sessionId,
                source_adapter: item.sourceAdapter,
                kind: item.kind,
                content: redaction.text,
                normalized_content: embedding.normalizedText,
                importance: item.importance,
                embedding: JSON.stringify(embedding.vector),
                embedding_dim: embedding.dimension,
                embedding_version: embedding.embeddingVersion,
                author: localAuthor,
                origin_project_id: null,
                tags: JSON.stringify(item.tags ?? null),
                expires_at: item.expiresAt ?? null,
                created_at: capturedAt,
                updated_at: capturedAt,
              });

              const inserted = getMemoryRecordById(db, parsed.projectId, item.memoryId);
              if (!inserted) {
                throw new DomainError("INTERNAL", `Memory insert did not persist: ${item.memoryId}`);
              }

              const itemWarningCodes = [...redaction.warningCodes];
              const sessionWriteCount = sessionWriteCounts.get(item.sessionId)!;
              if (sessionWriteCount >= SESSION_WRITE_SOFT_LIMIT) {
                itemWarningCodes.push("session_write_limit_warning");
              }
              sessionWriteCounts.set(item.sessionId, sessionWriteCount + 1);

              results.push({
                memoryId: item.memoryId,
                ok: true,
                // Capped echo-back (unlike single-record storeMemory): a batch
                // returns up to MAX_BATCH_SIZE rows, so returning full content per
                // row could overflow the agent context (parallel to listMemories).
                // The caller already holds each original body; full content stays
                // in the DB and is reachable via getMemory.
                memory: toMemoryDto(inserted),
                warningCodes: itemWarningCodes,
              });
              stored += 1;
            } catch (err) {
              const code = (err as { code?: string }).code ?? "";
              const message = err instanceof Error ? err.message : String(err);
              const isConstraint =
                code.startsWith("SQLITE_CONSTRAINT") ||
                /constraint failed/i.test(message);
              if (!isConstraint) {
                // Unexpected (non-constraint) failure — abort the whole
                // transaction so we don't silently commit a corrupt partial batch.
                throw err;
              }
              // Two constraints can refuse a row, and they need different fixes: the ID is
              // taken, or the session already has its one summary (the partial unique index
              // on project, session and kind). Reporting both as "duplicate id" sent agents
              // looking for an ID collision that did not exist.
              const summaryTaken = item.kind === "summary"
                && (/memories\.kind\b/.test(message) || code === "SQLITE_CONSTRAINT_UNIQUE");
              const idTaken = code === "SQLITE_CONSTRAINT_PRIMARYKEY" || /memories\.id\b/.test(message);
              results.push({
                memoryId: item.memoryId,
                ok: false,
                error: idTaken
                  ? "duplicate id"
                  : summaryTaken
                    ? "this session already has a summary memory; store another summary under its own sessionId, or use a different kind"
                    : "conflicts with an existing memory",
              });
              failed += 1;
            }
          }
        });

        runTransaction();
      }

      // Sort results back into original input order: validated items were
      // processed in order but failed items were pushed first. Re-sort by
      // the memoryId to maintain a predictable output. Since memoryIds are
      // unique, use the input array order as the canonical sort key.
      const inputOrder = new Map(
        parsed.memories.map((m, i) => [m.memoryId, i]),
      );
      results.sort(
        (a, b) =>
          (inputOrder.get(a.memoryId) ?? 0) - (inputOrder.get(b.memoryId) ?? 0),
      );

      return {
        ok: true as const,
        results,
        stored,
        failed,
      };
    },

    async stats(request) {
      const parsed = parseRequest(statsRequestSchema, request);
      const totalMemories = countAllMemoriesByProject(db, parsed.projectId);
      const totalSessionEvents = countAllSessionEvents(db, parsed.projectId);

      return {
        ok: true,
        totalMemories,
        totalSessionEvents,
      };
    },

    async resetAccessCounts(request) {
      const parsed = parseRequest(resetAccessCountsRequestSchema, request);
      const affected = resetAccessCounts(db, parsed.projectId);
      return {
        ok: true,
        affected,
      };
    },
  };

  async function call<M extends MemoryCoreMethod>(
    method: M,
    request: MemoryCoreRequest<M>,
  ): Promise<MethodResult<M>> {
    try {
      return await methods[method](request);
    } catch (error) {
      return toErrorResponse(error);
    }
  }

  return {
    ...methods,
    call,
  };
}
