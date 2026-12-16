// Keep the MCP fallback and the plugin hooks aligned. Hooks provide context
// only. A short "go ahead" can refer to the implementation alone.
const planning = "Check the full task, including short follow-ups. Offer Antigravity design input before major decisions and before the first edit when APIs, concurrency, permissions, or risky refactors involve trade-offs.";
const diagnosis = "After two inconclusive investigations, offer a second diagnosis.";
const delivery = "Before delivery, check the whole change. Offer an independent review after risky changes to core logic, concurrency, permissions, or protocol contracts, even if design was discussed.";
const consent = "Skip routine edits. Use existing authorization within scope. Otherwise offer once and do not repeat a declined offer. Delegate only with user authorization. Approval to implement alone does not authorize sharing.";

export function collaborationInstructions(mode) {
  return mode === "suggest"
    ? [planning, diagnosis, delivery, consent].join(" ")
    : "Do not proactively offer collaboration. Delegate only when the user requests or has authorized it.";
}

// Each invocation sees only one event. Keep the full fallback above for hosts
// without hooks, but repeat only the relevant action at each checkpoint.
const start = "Read short follow-ups in context. Skip routine edits. Seek Antigravity design input for major trade-offs before the first edit, diagnosis after two stalled rounds, and independent review before delivering risky changes. Implementation consent alone doesn't authorize sharing.";
const design = "For major trade-offs, seek Antigravity design input before deciding or editing.";
const review = "Before delivery, get independent review of risky changes across the whole task, even after design discussion.";
const action = "When due, you must call Antigravity via antigravity-collab if authorized. Otherwise ask once unless pending or declined.";

function needsReviewReminder(command) {
  for (const [, file] of command.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
    const name = file.trim();
    if (/\.(?:md|mdx|rst|txt)$/i.test(name)) continue;
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(name)) continue;
    return true;
  }
  return false;
}

export function checkpoint(event) {
  if (event?.agent_id || event?.agent_type) return;
  const { hook_event_name: hookEventName, tool_name: tool, tool_input: input } = event ?? {};
  let reminder;
  if (hookEventName === "UserPromptSubmit" && typeof event.prompt === "string" && event.prompt.trim()) {
    reminder = start;
  } else if (hookEventName === "PostToolUse" && event.tool_response?.success !== false) {
    if (tool === "update_plan" && Array.isArray(input?.plan) && input.plan.length) {
      const statuses = input.plan.map((step) => step?.status);
      if (statuses.every((status) => status === "completed")) reminder = review;
      else if (statuses.includes("in_progress") && !statuses.includes("completed")) reminder = design;
    } else if (tool === "apply_patch" && typeof input?.command === "string" && needsReviewReminder(input.command)) {
      reminder = review;
    }
  }
  if (!reminder) return;
  return { hookSpecificOutput: {
    hookEventName,
    additionalContext: `${reminder} ${action}`,
  } };
}
