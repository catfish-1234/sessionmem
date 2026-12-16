import { createCliContext, type CliContext } from "../context.js";
import { formatTable } from "../output.js";

export interface SearchOptions {
  // commander supplies option values as strings; the direct test-injection
  // callers pass numbers. Accept both and coerce at the call site.
  limit?: number | string;
  includeHistory?: boolean;
  scope?: string;
  scopeMode?: "filter" | "boost";
  tags?: string[];
  compact?: boolean;
  json?: boolean;
}

const DEFAULT_LIMIT = 10;

function coerceLimit(value: number | string | undefined, compact: boolean): number {
  if (value === undefined) return DEFAULT_LIMIT;
  const parsed = Number(value);
  const max = compact ? 50 : 100;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`Invalid --limit "${value}": expected an integer from 1 to ${max}.`);
  }
  return parsed;
}

export async function searchCommand(
  query: string,
  options: SearchOptions = {},
  ctx?: CliContext,
): Promise<void> {
  const limit = coerceLimit(options.limit, options.compact === true);
  const context = ctx ?? createCliContext();
  const input = {
    projectId: context.projectId,
    query,
    limit,
    includeHistory: options.includeHistory,
    tags: options.tags,
    scope: options.scope,
    scopeMode: options.scopeMode,
  };
  if (options.compact) {
    const result = await context.service.call("searchMemoryIndex", input);
    if (!result.ok) {
      console.error(result.error.message);
      process.exit(1);
    }
    if (options.json) {
      console.log(JSON.stringify({ query, memories: result.memories, hasMore: result.hasMore }, null, 2));
    } else {
      for (const memory of result.memories) {
        console.log(`${memory.id} | ${memory.kind} | ${memory.date} | ${memory.score ?? "-"} | ${memory.summary}`);
      }
      if (result.hasMore) {
        console.log(
          limit === 50
            ? "More matches available; refine your query."
            : "More matches available; increase --limit to see them.",
        );
      }
    }
    return;
  }

  const result = await context.service.call("retrieveMemories", {
    ...input,
    mode: "auto",
    depth: "default",
  });
  if (!result.ok) {
    console.error(result.error.message);
    process.exit(1);
  }

  if (options.json) {
    console.log(JSON.stringify({ query, memories: result.memories }, null, 2));
    return;
  }

  console.log(formatTable(result.memories));
  // Surface the pre-rendered startup-injection block so the
  // `author:` provenance annotation for teammate-authored memories is
  // observable in real `search` output. Already a rendered string; no ANSI
  // color.
  console.log(result.startupInjection);
}
