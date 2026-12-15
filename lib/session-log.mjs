import { BridgeError } from "./wire.mjs";

const MAX_MESSAGE_CHARS = 48_000;
const MAX_HISTORY_MESSAGES = 32;
const MAX_TOOL_CALLS = 48;

export function createLog() {
  return { messages: [], truncated: false, toolCalls: new Map(), revision: 0 };
}

// Keep the final verdict and avoid splitting a surrogate pair at the boundary.
function tail(text) {
  return text.length <= MAX_MESSAGE_CHARS ? text : text.slice(-MAX_MESSAGE_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
}

export function appendText(log, role, text, { messageId, newMessage = false } = {}) {
  let message = log.messages.at(-1);
  // A tool call between two anonymous user inputs separates them even after a silent
  // turn. Assistant text can continue across many tool updates in a single turn.
  const id = typeof messageId === "string" ? messageId : undefined;
  if (newMessage || message?.role !== role || message.messageId !== id || (!id && role === "user" && log.afterTool)) {
    message = { role, messageId: id, text: "", truncated: false };
    log.messages.push(message);
    if (log.messages.length > MAX_HISTORY_MESSAGES) {
      log.messages.shift();
      log.truncated = true;
    }
  }
  log.afterTool = false;
  if (message.text.length + text.length > MAX_MESSAGE_CHARS) {
    message.truncated = true;
    log.truncated = true;
  }
  message.text = tail(message.text + text);
}

export function appendResponse(turn, text) {
  turn.hasResponseText ||= /\S/.test(text);
  turn.responseChars += text.length;
  turn.response = tail(turn.response + text);
  if (turn.responseChars > turn.response.length) turn.truncated = true;
}

function preview(value, limit) {
  if (typeof value !== "string") return undefined;
  return value.length <= limit ? value : value.slice(0, limit) + "…";
}

export function updateToolCall(log, update) {
  const { toolCallId } = update;
  if (typeof toolCallId !== "string") return;
  const previous = log.toolCalls.get(toolCallId);
  if (!previous && log.toolCalls.size >= MAX_TOOL_CALLS) {
    log.truncated = true;
    log.resetBefore = log.revision;
    log.toolCalls.delete(log.toolCalls.keys().next().value);
  }
  const call = { ...previous, toolCallId, revision: log.revision };
  for (const field of ["title", "kind", "status"]) {
    if (typeof update[field] === "string") call[field] = preview(update[field], 500);
  }
  const locations = Array.isArray(update.locations) ? update.locations : [];
  const content = Array.isArray(update.content) ? update.content : [];
  const diffs = content.filter((item) => item?.type === "diff" && typeof item.path === "string");
  const paths = [...locations, ...diffs].map((item) => item?.path).filter((value) => typeof value === "string")
    .map((value) => value.slice(0, 4096));
  if (paths.length) {
    const combined = [...new Set([...(call.paths ?? []), ...paths])];
    if (combined.length > 24) log.truncated = true;
    call.paths = combined.slice(0, 24);
  }
  if (diffs.length) {
    call.changes = diffs.slice(0, 8).map(({ path, oldText, newText }) => ({
      path: path.slice(0, 4096), before: preview(oldText, 500), after: preview(newText, 500),
    }));
    if (diffs.length > 8) log.truncated = true;
  }
  if (call.kind === "execute") {
    const input = update.rawInput;
    const output = update.rawOutput;
    const command = preview(input?.command ?? input?.CommandLine, 1000);
    if (command) call.command = command;
    const code = output?.exitCode ?? output?.exit_code;
    if (Number.isInteger(code)) call.exitCode = code;
    const text = output?.stdout ?? output?.output ?? content.find((part) => part?.content?.type === "text")?.content?.text;
    if (typeof text === "string") call.outputPreview = preview(text, 1000);
  }
  log.toolCalls.set(toolCallId, call);
}

function evidence(calls) {
  const commands = [], fileChanges = [], toolCalls = [];
  for (const { revision, command, exitCode, outputPreview, changes, ...call } of calls) {
    toolCalls.push(call);
    const { toolCallId, status } = call;
    if (call.kind === "execute") commands.push({ toolCallId, status, command, exitCode, outputPreview });
    if (changes || ["edit", "delete", "move"].includes(call.kind)) {
      fileChanges.push({ toolCallId, status, paths: call.paths, diffPreview: changes });
    }
  }
  return { toolCalls, commands, fileChanges };
}

export function sessionHistory({ id, cwd, log, turn, currentTurnOnly }, messageLimit, source) {
  // A resume via session/load can have both replayed calls and a live turn.
  const calls = [...log.toolCalls.values()];
  if (turn) calls.push(...turn.toolCalls.values());
  return {
    sessionId: id, cwd, source, historyScope: currentTurnOnly ? "current_turn" : "session",
    messages: log.messages.slice(-messageLimit),
    ...evidence(calls.slice(-MAX_TOOL_CALLS)),
    truncated: Boolean(currentTurnOnly || log.truncated || turn?.truncated ||
      log.messages.length > messageLimit || calls.length > MAX_TOOL_CALLS),
  };
}

export function contextUsage(update) {
  const { used, size } = update;
  if (![used, size].every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  return { used, size, contextUsageRatio: size ? used / size : null };
}

export function promptUsage(usage) {
  if (!usage) return null;
  const fields = ["inputTokens", "outputTokens", "totalTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens"];
  const values = fields.filter((key) => Number.isSafeInteger(usage[key]) && usage[key] >= 0);
  return values.length ? Object.fromEntries(values.map((key) => [key, usage[key]])) : null;
}

function cursorFor(turn) {
  return [turn.turnId, turn.revision, turn.responseChars].join(":");
}

export function parseCursor(turn, cursor) {
  if (cursor === undefined) return;
  const [id, revision, offset, ...rest] = cursor.split(":");
  const valid = (text, max) => /^\d+$/.test(text) && Number.isSafeInteger(+text) && +text <= max;
  if (id !== turn.turnId || rest.length || !valid(revision, turn.revision) || !valid(offset, turn.responseChars)) {
    throw new BridgeError("INVALID_CURSOR", "Use a cursor returned for this exact turn.");
  }
  return { revision: +revision, offset: +offset };
}

export function progress(turn, cursor) {
  const start = turn.responseChars - turn.response.length;
  const reset = cursor && (cursor.offset < start || cursor.revision < turn.resetBefore);
  const delta = cursor && !reset;
  const since = delta ? cursor.revision : -1;
  return {
    cursor: cursorFor(turn), cursorReset: Boolean(reset), incremental: Boolean(delta),
    response: delta ? turn.response.slice(cursor.offset - start) : turn.response,
    hasResponseText: Boolean(turn.hasResponseText),
    lastAssistantMessageId: turn.lastAssistantMessageId,
    ...evidence([...turn.toolCalls.values()].filter((call) => call.revision > since)),
    plan: turn.planRevision > since ? turn.plan : undefined,
    tokenUsage: turn.tokenUsage ?? null,
    truncated: Boolean(turn.truncated),
  };
}

export function turnStop(result, turn) {
  const stopReason = result?.stopReason;
  switch (stopReason) {
    case "end_turn":
      // A plan needs a textual answer. Implementation can end after a tool call.
      if (turn.protected && !turn.hasResponseText) {
        return { status: "incomplete", stopReason, incompleteReason: "empty_response" };
      }
      return { status: "completed", stopReason };
    case "cancelled": return { status: "interrupted", stopReason };
    case "refusal":
    case "max_tokens":
    case "max_turn_requests":
      return { status: "incomplete", stopReason };
    default: return null;
  }
}
