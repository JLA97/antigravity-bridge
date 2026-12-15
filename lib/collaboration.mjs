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

export function checkpoint(event) {
  if (event?.agent_id || event?.agent_type) return;
  const { hook_event_name: hookEventName, tool_name: tool, tool_input: input } = event ?? {};
  let reminder;
  if (hookEventName === "UserPromptSubmit" && typeof event.prompt === "string" && event.prompt.trim()) {
    reminder = [planning, diagnosis, delivery].join(" ");
  } else if (hookEventName === "PostToolUse") {
    if (tool === "update_plan" && Array.isArray(input?.plan) && input.plan.length) {
      if (input.plan.every((step) => step?.status === "completed")) reminder = delivery;
      else if (!input.plan.some((step) => step?.status === "completed")) reminder = planning;
    } else if (tool === "apply_patch" && typeof input?.command === "string") {
      for (const [, file] of input.command.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
        if (!/\.(?:md|mdx|rst|txt)$/i.test(file.trim())) {
          reminder = delivery;
          break;
        }
      }
    }
  }
  if (!reminder) return;
  return { hookSpecificOutput: {
    hookEventName,
    additionalContext: `Antigravity Bridge (suggest). ${reminder} ${consent} Use antigravity-collab when applicable. Never delegate back to a calling agent.`,
  } };
}
