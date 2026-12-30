// Keep the complete cross-tool policy within the first 512 characters.
// Tool descriptions cover individual operations even when hooks are off.
export function collaborationInstructions(mode) {
  const trigger = mode === "suggest"
    ? "Skip routine work unless asked. Seek design input before major decisions, diagnosis after two stalled rounds and one review of high-risk changes. Delegate with user consent to share. Otherwise ask once unless pending or declined."
    : "Do not proactively offer collaboration. Delegate only when the user requests or has authorized it.";
  return [
    "Use antigravity-collab.",
    trigger,
    "Pass absolute cwd. Never delegate back to the caller.",
    "Long-poll antigravity_turn_status on the same turnId while running. Pause for one-time user approvals. Never cancel for delay alone.",
    "Await and verify results before deciding or delivering. Report gaps.",
  ].join(" ");
}

// Each hook sees one event. Multiple patches can belong to one review.
const start = "Read short follow-ups in context. Skip routine work unless asked. Seek design input before the first edit on major decisions, diagnosis after two stalled rounds and one independent review of risky changes. Implementation consent alone cannot authorize sharing.";
const design = "Before major decisions, seek design input. Explain which choice advice could change.";
const review = "Before delivery, get one independent review of high-risk changes even after design input.";
const action = "When due, use antigravity-collab if authorized. Otherwise ask once unless pending or declined. Skip duplicate requests. Wait for results.";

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
