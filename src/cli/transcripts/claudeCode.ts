import { basename } from "node:path";
import { buildToolEvent } from "../../core/capture/toolEvent.js";
import { createdAt, object, unsupported, type Transcript, type TranscriptRecord } from "./types.js";

const METADATA_TYPES = new Set([
  "file-history-snapshot", "queue-operation", "summary", "system", "progress",
  "last-prompt", "pr-link", "custom-title", "agent-name", "agent-color",
  "mode", "permission-mode", "session-owner", "attachment", "ai-title", "tools-used",
  "file-history-delta", "relocated", "derived-from", "cost-state", "bridge-session",
  "api-request", "api-request-shape", "api-request-blob", "atis-latch",
  "data-flow-records", "data-flow-incomplete",
]);

export function isClaudeRecord(record: Record<string, unknown>): boolean {
  return ((record.type === "user" || record.type === "assistant") && !!object(record.message))
    || METADATA_TYPES.has(String(record.type));
}

/**
 * A record Claude Code adds to a transcript besides the conversation, including types newer
 * than this list. Claude Code adds such types often, and refusing the whole transcript for one
 * stopped capture for every session until sessionmem learned its name. A Codex rollout record
 * (an envelope with a `payload`) is not one, so a wrong host claim is still reported.
 */
function isClaudeMetadata(record: Record<string, unknown>): boolean {
  return typeof record.type === "string" && /^[a-z][a-z0-9-]*$/.test(record.type)
    && record.type !== "user" && record.type !== "assistant" && !("payload" in record);
}

// Claude Code writes these into user turns: reminders, background-task notices and
// the caveat and output around commands the user ran locally.
const HOST_BLOCKS = /<(system-reminder|task-notification|local-command-caveat|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g;

export function parseClaudeTranscript(path: string, records: TranscriptRecord[]): Transcript {
  const result: Transcript = { host: "claude-code", sessionId: basename(path, ".jsonl"), events: [], malformed: false };
  for (const { value: record, line } of records) {
    if (!isClaudeRecord(record) && !isClaudeMetadata(record)) {
      unsupported(result.host, `unrecognized record on line ${line + 1}`);
    }
    if (!result.cwd && typeof record.cwd === "string" && record.cwd.trim()) result.cwd = record.cwd;
    // Claude subagent files reuse the parent's session ID.
    if (!basename(path).startsWith("agent-") && typeof record.sessionId === "string") {
      result.sessionId = record.sessionId;
    }
    if (record.type !== "user" && record.type !== "assistant") continue;
    // Usage-limit notices, loaded skill text and image notes; the user wrote none of them.
    if (record.type === "user" && record.isMeta === true) continue;
    const content = object(record.message)?.content;
    if (typeof content !== "string" && !Array.isArray(content)) {
      unsupported(result.host, `invalid message content on line ${line + 1}`);
    }
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    for (const [blockIndex, rawBlock] of blocks.entries()) {
      const block = object(rawBlock);
      if (!block) unsupported(result.host, `invalid message block on line ${line + 1}`);
      const key = typeof record.uuid === "string" ? record.uuid : `line-${line}`;
      const timestamp = createdAt(record.timestamp);
      if (block.type === "tool_use") {
        if (typeof block.name !== "string") unsupported(result.host, `invalid tool use on line ${line + 1}`);
        const event = buildToolEvent(block.name, object(block.input), result.cwd);
        if (event) result.events.push({
          id: typeof block.id === "string" ? `tool-${block.id}` : `${key}-${blockIndex}`,
          ...event, createdAt: timestamp,
        });
      } else if (block.type === "text") {
        if (typeof block.text !== "string") unsupported(result.host, `invalid text on line ${line + 1}`);
        const text = record.type === "user" ? block.text.replace(HOST_BLOCKS, "").trim() : block.text;
        if (text.trim()) result.events.push({
          id: `${key}-${blockIndex}`, eventType: `message:${record.type}`, createdAt: timestamp,
          payloadJson: JSON.stringify({ text: text.slice(0, 4000) }),
        });
      } else if (!["tool_result", "image", "document", "thinking", "redacted_thinking",
        "server_tool_use", "web_search_tool_result", "web_fetch_tool_result"].includes(String(block.type))) {
        unsupported(result.host, `unrecognized message block on line ${line + 1}`);
      }
    }
  }
  return result;
}
