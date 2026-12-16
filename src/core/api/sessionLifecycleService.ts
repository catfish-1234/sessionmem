import type { Database } from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { DomainError } from "./errors.js";
import { captureScope } from "../scopes.js";
import { deterministicEmbed } from "../embed/deterministicEmbed.js";
import {
  deleteMemoriesOlderThan as deleteMemoriesOlderThanDefault,
  getMemoryOwnerProjectId,
  getSessionSummaryMemoryId,
  upsertSessionSummaryMemory,
} from "../storage/memoryRepo.js";
import {
  configFilePath,
  DEFAULT_POLICY_CONFIG,
  readPolicyConfig,
  resolvePolicySettings,
} from "../config/policyConfig.js";
import { listSessionEventsBySession } from "../storage/sessionEventsRepo.js";
import { insertSummarizationFailure } from "../storage/summarizationFailuresRepo.js";
import type {
  HandleSessionEndRequest,
  HandleSessionEndResponse,
} from "./contracts.js";
import { CLOUD_REQUEST_TIMEOUT_MS, summarizeWithCloud, type CloudSummarizeInput } from "../summarize/cloudSummarizer.js";
import {
  summarizeLocalSessionEvents,
  type LocalSummarizeInput,
  type SummarizerResult,
} from "../summarize/localSummarizer.js";
import { resolveSummarizerMode } from "../summarize/strategySelector.js";
import { extractEventText } from "../summarize/summaryShape.js";
import { extractKnowledge, type Knowledge } from "../extract/knowledge.js";
import type { TimedFactSource } from "../extract/factClaims.js";

const DEFAULT_EMBEDDING_DIMENSION = 32;

interface LifecycleRetryConfig {
  retries: number;
}

const CLOUD_RETRY_CONFIG: LifecycleRetryConfig = {
  retries: 2,
};
const CLOUD_ENABLED_MESSAGE =
  "Cloud summarization active: allowCloudSummarization=true and ANTHROPIC_API_KEY present";

export interface SessionLifecycleServiceDeps {
  workingDirectory?: string;
  scope?: string | null;
  db: Database;
  embeddingDimension?: number;
  /** Local author identity stamped on session-summary writes. */
  username?: string;
  summarizeLocal?: (input: LocalSummarizeInput) => Promise<SummarizerResult>;
  summarizeCloud?: (input: CloudSummarizeInput) => Promise<SummarizerResult>;
  createFailureId?: () => string;
  /**
   * Path to the policy config used to resolve the effective retentionDays for
   * the session-end light prune. Defaults to {@link configFilePath}. Test seam.
   */
  policyConfigPath?: string;
  /**
   * Explicit retentionDays override. When provided it takes precedence over the
   * policy config (test seam so integration tests can drive the prune
   * deterministically without writing to the real `~/.sessionmem` config).
   */
  retentionDaysOverride?: number;
  /** Clock seam for computing the prune cutoff. Defaults to {@link Date}. */
  now?: () => Date;
  /**
   * Injection seam for the hard-delete. Defaults to the real
   * {@link deleteMemoriesOlderThanDefault}; tests force a throw to prove the
   * prune failure is swallowed.
   */
  deleteOldMemories?: (
    db: Database,
    projectId: string,
    cutoffIso: string,
  ) => number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function defaultFailureId(): string {
  return `sumfail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function toErrorJson(error: unknown): string {
  if (error instanceof Error) {
    return JSON.stringify({
      message: error.message,
      name: error.name,
    });
  }
  return JSON.stringify({ message: "Unknown error" });
}

/**
 * The whole cloud step, retries included. It runs inside the SessionEnd hook, which the host
 * stops after a minute by default; whatever is left after this is for the local fallback, so a
 * slow API still leaves a summary behind instead of a killed hook and none.
 */
export const CLOUD_DEADLINE_MS = 45_000;

/**
 * Whether another attempt could succeed. A bad request, an auth failure, a refusal or a missing
 * key fails the same way every time, so retrying only spends the deadline; a timeout, a dropped
 * connection, a rate limit or a server error may not.
 */
export function isRetryableCloudError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return status === 408 || status === 409 || status === 429 || status >= 500;
  const message = error instanceof Error ? error.message : String(error);
  return !/declined the request|Missing anthropicApiKey/.test(message);
}

async function retryCloud(
  fn: () => Promise<SummarizerResult>,
  clock: () => number = Date.now,
): Promise<SummarizerResult> {
  const start = clock();
  let attempt = 0;
  let lastError: unknown;
  while (attempt <= CLOUD_RETRY_CONFIG.retries) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      attempt += 1;
      const outOfTime = clock() - start + CLOUD_REQUEST_TIMEOUT_MS > CLOUD_DEADLINE_MS;
      if (attempt > CLOUD_RETRY_CONFIG.retries || !isRetryableCloudError(error) || outOfTime) {
        break;
      }
    }
  }

  throw lastError;
}

function storeSummaryMemory(
  db: Database,
  embeddingDimension: number,
  input: {
    memoryId?: string;
    projectId: string;
    sessionId: string;
    sourceAdapter: string;
    summary: string;
    author: string;
    knowledge: Knowledge;
    factSource: TimedFactSource[];
    scope: string | null;
  },
): string {
  const embedding = deterministicEmbed(input.summary, embeddingDimension);
  return db.transaction(() => {
    let memoryId = input.memoryId;
    if (!memoryId) {
      memoryId = getSessionSummaryMemoryId(db, input.projectId, input.sessionId);
      if (!memoryId) {
        const preferredId = `${input.sessionId}-summary`.slice(0, 200);
        memoryId = getMemoryOwnerProjectId(db, preferredId) ? `summary-${randomUUID()}` : preferredId;
        while (getMemoryOwnerProjectId(db, memoryId)) memoryId = `summary-${randomUUID()}`;
      }
    }
    upsertSessionSummaryMemory(db, {
      scope: input.scope,
      id: memoryId,
      project_id: input.projectId,
      session_id: input.sessionId,
      source_adapter: input.sourceAdapter,
      kind: "summary",
      content: input.summary,
      normalized_content: embedding.normalizedText,
      importance: 7,
      embedding: JSON.stringify(embedding.vector),
      embedding_dim: embedding.dimension,
      embedding_version: embedding.embeddingVersion,
      // Session summaries are locally authored.
      author: input.author,
      origin_project_id: null,
    }, input.knowledge, input.factSource);
    return getSessionSummaryMemoryId(db, input.projectId, input.sessionId)!;
  }).immediate();
}




export function createSessionLifecycleService(deps: SessionLifecycleServiceDeps) {
  const summarizeLocal = deps.summarizeLocal ?? summarizeLocalSessionEvents;
  const summarizeCloud = deps.summarizeCloud ?? summarizeWithCloud;
  const embeddingDimension =
    deps.embeddingDimension ?? DEFAULT_EMBEDDING_DIMENSION;
  const createFailureId = deps.createFailureId ?? defaultFailureId;
  const author = deps.username ?? "";
  const policyConfigPath = deps.policyConfigPath ?? configFilePath();
  const now = deps.now ?? (() => new Date());
  const deleteOldMemories =
    deps.deleteOldMemories ?? deleteMemoriesOlderThanDefault;

  /**
   * Resolve the effective retentionDays for a session-end prune. An explicit
   * override wins (test seam); otherwise read the validated policy config, which
   * itself falls back to the 90-day default on any failure.
   */
  function resolveRetentionDays(): number {
    if (deps.retentionDaysOverride !== undefined) {
      return deps.retentionDaysOverride;
    }
    try {
      return readPolicyConfig(policyConfigPath).retentionDays;
    } catch {
      return DEFAULT_POLICY_CONFIG.retentionDays;
    }
  }

  /**
   * Resolve the effective redactionEnabled flag for the session-end
   * auto-summarize redaction step using precedence override (explicit
   * request.config.redactionEnabled) > config.json > default, mirroring
   * resolveRetentionDays. Falls back to the built-in default on any read
   * failure.
   */
  function resolveRedactionEnabled(explicit: boolean | undefined): boolean {
    try {
      return resolvePolicySettings({
        override: explicit !== undefined ? { redactionEnabled: explicit } : undefined,
        config: readPolicyConfig(policyConfigPath),
      }).redactionEnabled;
    } catch {
      return explicit ?? DEFAULT_POLICY_CONFIG.redactionEnabled;
    }
  }

  /**
   * Light, non-blocking retention prune executed once at session-end.
   * Hard-deletes memories older than the effective retentionDays for this
   * project. retentionDays<=0 disables pruning. Any failure is swallowed
   * so it can never block or fail summarization.
   *
   * IMPORTANT: retention pruning fires INDEPENDENTLY of summarization. It runs
   * on every handleSessionEnd path — including the `skipped_disabled`
   * (autoSummarize=false) and `skipped_threshold` (too few events) early
   * returns — because retention is a time-based policy that must apply whether
   * or not a summary was produced this session. It is gated only by the
   * retentionDays config (retentionDays<=0 disables it), not by whether the
   * lifecycle proceeded past the summarization threshold.
   */
  function runLightPrune(projectId: string): void {
    try {
      const retentionDays = resolveRetentionDays();
      if (retentionDays <= 0) {
        return;
      }
      const cutoffMs = now().getTime() - retentionDays * MS_PER_DAY;
      // ISO-8601 UTC with millisecond precision matches the stored created_at
      // format (strftime('%Y-%m-%dT%H:%M:%fZ')) for lexicographic comparison.
      const cutoffIso = new Date(cutoffMs).toISOString();
      deleteOldMemories(deps.db, projectId, cutoffIso);
    } catch {
      // Light prune is best-effort: never block or fail summarization.
    }
  }

  async function handleSessionEnd(
    request: HandleSessionEndRequest,
  ): Promise<HandleSessionEndResponse> {
    const events = listSessionEventsBySession(
      deps.db,
      request.projectId,
      request.sessionId,
    );

    if (!request.config.autoSummarize) {
      runLightPrune(request.projectId);
      return {
        ok: true,
        status: "skipped_disabled",
        usedMode: "local",
        warningCodes: [],
        warningMessages: [],
      };
    }

    if (events.length < request.config.minimumEventThreshold) {
      runLightPrune(request.projectId);
      return {
        ok: true,
        status: "skipped_threshold",
        usedMode: "local",
        warningCodes: [],
        warningMessages: [],
      };
    }

    const mode = resolveSummarizerMode(request.config);
    // Extract from the same event text as the summarizer, before its line/token
    // caps. This remains deterministic even when cloud summaries are opted in.
    const factSource = events.map(event => ({ text: extractEventText(event), observedAt: event.created_at }));
    const knowledge = extractKnowledge(factSource.map(source => source.text).join("\n"));
    const scope = captureScope(deps.db, request.projectId, request.sessionId, request.scope,
      request.workingDirectory ?? deps.workingDirectory,
      deps.scope !== undefined ? deps.scope : readPolicyConfig(policyConfigPath).scope);
    const baseInput = {
      events,
      summaryTokenCap: request.config.summaryTokenCap,
      redactionEnabled: resolveRedactionEnabled(request.config.redactionEnabled),
      factMode: request.config.factMode,
    };

    if (mode === "cloud") {
      try {
        const cloudResult = await retryCloud(() =>
          summarizeCloud({
            ...baseInput,
            anthropicApiKey: request.config.anthropicApiKey ?? "",
          }),
          () => now().getTime(),
        );
        const memoryId = storeSummaryMemory(deps.db, embeddingDimension, {
          memoryId: request.memoryId,
          projectId: request.projectId,
          sessionId: request.sessionId,
          sourceAdapter: request.sourceAdapter,
          summary: cloudResult.summary,
          author,
          knowledge,
          factSource,
          scope,
        });

        runLightPrune(request.projectId);
        return {
          ok: true,
          status: "stored",
          usedMode: "cloud",
          warningCodes: [
            "cloud_summarization_enabled",
            ...cloudResult.warningCodes,
          ],
          warningMessages: [CLOUD_ENABLED_MESSAGE],
          memoryId,
        };
      } catch (cloudError) {
        if (cloudError instanceof DomainError && cloudError.code === "CONFLICT") throw cloudError;
        const failureRecordId = createFailureId();
        insertSummarizationFailure(deps.db, {
          id: failureRecordId,
          project_id: request.projectId,
          session_id: request.sessionId,
          source_adapter: request.sourceAdapter,
          reason: "cloud_failed",
          attempt_count: CLOUD_RETRY_CONFIG.retries + 1,
          last_error_json: toErrorJson(cloudError),
        });
        // fall through to local summarizer
      }

      try {
        const fallbackResult = await summarizeLocal(baseInput);
        const memoryId = storeSummaryMemory(deps.db, embeddingDimension, {
          memoryId: request.memoryId,
          projectId: request.projectId,
          sessionId: request.sessionId,
          sourceAdapter: request.sourceAdapter,
          summary: fallbackResult.summary,
          author,
          knowledge,
          factSource,
          scope,
        });

        runLightPrune(request.projectId);
        return {
          ok: true,
          status: "stored",
          usedMode: "local",
          warningCodes: [
            "cloud_summarization_enabled",
            "cloud_fallback_to_local",
            ...fallbackResult.warningCodes,
          ],
          warningMessages: [
            CLOUD_ENABLED_MESSAGE,
            "Cloud summarization failed; fallback to local summarizer succeeded.",
          ],
          memoryId,
        };
      } catch (localError) {
        if (localError instanceof DomainError && localError.code === "CONFLICT") throw localError;
        const failureRecordId = createFailureId();
        insertSummarizationFailure(deps.db, {
          id: failureRecordId,
          project_id: request.projectId,
          session_id: request.sessionId,
          source_adapter: request.sourceAdapter,
          reason: "cloud_and_local_failed",
          attempt_count: CLOUD_RETRY_CONFIG.retries + 2,
          last_error_json: toErrorJson(localError),
        });

        return {
          ok: true,
          status: "failed",
          usedMode: "local",
          warningCodes: [
            "cloud_summarization_enabled",
            "cloud_fallback_to_local_failed",
          ],
          warningMessages: [
            CLOUD_ENABLED_MESSAGE,
            "Cloud summarization failed; local fallback also failed.",
          ],
          failureRecordId,
        };
      }
    }

    try {
      const localResult = await summarizeLocal(baseInput);
      const memoryId = storeSummaryMemory(deps.db, embeddingDimension, {
        memoryId: request.memoryId,
        projectId: request.projectId,
        sessionId: request.sessionId,
        sourceAdapter: request.sourceAdapter,
        summary: localResult.summary,
        author,
        knowledge,
        factSource,
        scope,
      });

      runLightPrune(request.projectId);
      return {
        ok: true,
        status: "stored",
        usedMode: "local",
        warningCodes: localResult.warningCodes,
        warningMessages: [],
        memoryId,
      };
    } catch (error) {
      if (error instanceof DomainError && error.code === "CONFLICT") throw error;
      const failureRecordId = createFailureId();
      insertSummarizationFailure(deps.db, {
        id: failureRecordId,
        project_id: request.projectId,
        session_id: request.sessionId,
        source_adapter: request.sourceAdapter,
        reason: "local_failed",
        attempt_count: 1,
        last_error_json: toErrorJson(error),
      });

      return {
        ok: true,
        status: "failed",
        usedMode: "local",
        warningCodes: ["local_summarization_failed"],
        warningMessages: [],
        failureRecordId,
      };
    }
  }

  return {
    handleSessionEnd,
  };
}
