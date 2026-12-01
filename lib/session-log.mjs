const MAX_MESSAGE_CHARS = 48_000;
const MAX_HISTORY_MESSAGES = 32;
const MAX_TOOL_CALLS = 48;

export function createLog() {
  return { messages: [], truncated: false };
}

export function appendText(log, role, text, newMessage = false) {
  let message = log.messages.at(-1);
  if (newMessage || message?.role !== role) {
    message = { role, text: "", truncated: false };
    log.messages.push(message);
    if (log.messages.length > MAX_HISTORY_MESSAGES) {
      log.messages.shift();
      log.truncated = true;
    }
  }
  const remaining = MAX_MESSAGE_CHARS - message.text.length;
  if (remaining < text.length) {
    message.truncated = true;
    log.truncated = true;
  }
  message.text += text.slice(0, remaining);
}

export function appendResponse(turn, text) {
  const remaining = MAX_MESSAGE_CHARS - turn.response.length;
  if (remaining < text.length) turn.truncated = true;
  turn.response += text.slice(0, remaining);
}

export function updateToolCall(turn, update) {
  const { toolCallId } = update;
  if (typeof toolCallId !== "string") return;
  const previous = turn.toolCalls.get(toolCallId);
  if (!previous && turn.toolCalls.size >= MAX_TOOL_CALLS) {
    turn.truncated = true;
    turn.toolCalls.delete(turn.toolCalls.keys().next().value);
  }
  const call = { ...previous, toolCallId };
  for (const field of ["title", "kind", "status"]) {
    if (typeof update[field] === "string") call[field] = update[field].slice(0, 500);
  }
  const locations = Array.isArray(update.locations) ? update.locations : [];
  const content = Array.isArray(update.content) ? update.content : [];
  const paths = [...locations, ...content.filter((item) => item?.type === "diff")]
    .map((item) => item?.path).filter((value) => typeof value === "string")
    .map((value) => value.slice(0, 4_096));
  if (paths.length) call.paths = [...new Set([...(call.paths ?? []), ...paths])].slice(0, 24);
  turn.toolCalls.set(toolCallId, call);
}

export function turnStop(result) {
  const stopReason = result?.stopReason;
  switch (stopReason) {
    case "end_turn": return { status: "completed", stopReason };
    case "cancelled": return { status: "interrupted", stopReason };
    case "refusal":
    case "max_tokens":
    case "max_turn_requests":
      return { status: "incomplete", stopReason };
    default: return null;
  }
}
