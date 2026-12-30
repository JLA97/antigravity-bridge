import { BridgeError } from "./wire.mjs";

const cwd = { type: "string", description: "Absolute path to an existing working directory. Choose the project or worktree that matches the task." };
const model = { type: "string", maxLength: 120, description: "Model value from antigravity_session_options." };
const effort = { type: "string", maxLength: 80, description: "Thinking level offered for this model." };
const additionalDirectories = {
  type: "array", maxItems: 8, items: cwd, description: "Other directories needed for this turn. Use absolute paths and pass again when resuming.",
};
const images = { type: "array", maxItems: 4, items: { type: "string", maxLength: 4096 },
  description: "Absolute PNG, JPEG, GIF or WebP paths under cwd or additionalDirectories. Up to 4 MiB total." };
const sessionId = { type: "string", description: "Antigravity session ID." };
const turnId = { type: "string", description: "Turn ID returned by antigravity_delegate or antigravity_review_start." };
const wait = { type: "integer", minimum: 0, maximum: 30_000, description: "Per-call wait in ms. A timeout ends only this wait. Use 0 for immediate return when starting parallel work." };

function tool(name, description, properties, required = [], readOnlyHint = false) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, openWorldHint: true },
  };
}

export const tools = [
  tool("antigravity_capabilities", "Check ACP and supported operations. Supply cwd to check a specific project or worktree.", { cwd }, [], true),
  tool("antigravity_session_options", "Open and close an empty ACP session without a prompt to discover commands, models, modes and effort levels. Optionally select a model for its effort choices.", { cwd, model }),
  tool("antigravity_usage", "Check account quota without a model call. Supply sessionId for context and cumulative tokens including inherited history. Active sessions use live context only. Use turn_status for polling.", {
    cwd, sessionId,
    refresh: { type: "boolean", description: "Bypass the 60-second account quota cache." },
  }, [], true),
  tool("antigravity_session_list", "List saved Antigravity sessions scoped to one local working directory. Follow nextCursor for additional pages.", {
    cwd, cursor: { type: "string" }, searchTerm: { type: "string", maxLength: 200 },
  }, [], true),
  tool("antigravity_session_read", "Read text via ACP. Use an assistant messageId as forkFromMessageId. Check historyScope and truncated before relying on earlier messages.", {
    cwd, sessionId, messageLimit: { type: "integer", minimum: 1, maximum: 32 },
  }, ["sessionId"], true),
  tool("antigravity_delegate", "Delegate an authorized task via ACP. For advice set purpose. Start new for independent judgment and withhold your theory unless it is the proposal under test. Poll active work. Report empty answers or echoes as gaps. Do not repeat the request. Resume for a distinct follow-up on the idle session or fork for an alternative. Reuse cwd. Forks inherit history and share files.", {
    cwd, sessionId, waitTimeoutMs: wait,
    prompt: { type: "string", maxLength: 48_000,
      description: "For advice give the goal, constraints, observations, relevant file paths or diff baseline and a concrete question. Label proposals as unverified. On resume send only the new evidence, disagreement or clarification." },
    mode: { type: "string", enum: ["new", "resume", "fork"], default: "new" },
    forkFromMessageId: { type: "string", maxLength: 512, description: "Only for fork. Branch after the turn containing this assistant messageId from antigravity_session_read. Omit to fork at the end." },
    purpose: { type: "string", enum: ["implementation", "review", "diagnosis", "design"],
      description: "Set review, diagnosis or design explicitly for analysis. These stay in plan mode across resume and fork. New tasks default to implementation." },
    executionMode: {
      type: "string", enum: ["default", "plan", "accept-edits", "auto"],
      description: "New implementation tasks use auto in the plugin if offered, default in standalone MCP. Follow-ups inherit the recorded mode. Unknown history defaults to plan when purpose and mode are omitted.",
    },
    model, effort, images, additionalDirectories,
  }, ["prompt"]),
  tool("antigravity_turn_list", "List recent local turns for this cwd, including detached records after a restart. No prompt or answer text.", {
    cwd, limit: { type: "integer", minimum: 1, maximum: 64 },
  }, [], true),
  tool("antigravity_turn_status", "While running_in_background, repeat with the same turnId and waitTimeoutMs=30000. On awaiting_approval pause polling and ask the user. Relay their decision via antigravity_approval_respond. Omit sinceCursor to wait for completion or approval and get a full snapshot. Pass the last cursor for progress deltas. Replace your view on cursorReset.", {
    turnId, waitTimeoutMs: wait, sinceCursor: { type: "string", maxLength: 128 },
  }, ["turnId"], true),
  tool("antigravity_turn_interrupt", "Cancel a running turn and settle pending permission requests only at the user's direction or for a concrete safety risk. Elapsed time, silence and passing local tests do not justify cancellation. Verify the resulting status.", {
    turnId, waitTimeoutMs: wait,
  }, ["turnId"]),
  tool("antigravity_pending_approvals", "List pending Antigravity permission requests for the user to review.", {
    turnId,
  }, [], true),
  tool("antigravity_approval_respond", "Relay the user's explicit one-time approval or rejection for a pending Antigravity permission request.", {
    approvalId: { type: "string" },
    decision: { type: "string", enum: ["approve", "reject"] },
    waitTimeoutMs: wait,
  }, ["approvalId", "decision"]),
  tool("antigravity_review_start", "Start one authorized independent plan review of the finished change. Combine related patches. Poll an active review. Verify findings and report gaps before delivery. Do not repeat the same review via delegate. The bridge declines escalations. Plan mode is not OS read-only isolation.", {
    cwd, waitTimeoutMs: wait, model, effort, images, additionalDirectories,
    targetType: { type: "string", enum: ["uncommittedChanges", "baseBranch", "commit", "custom"], default: "uncommittedChanges" },
    ref: { type: "string", maxLength: 200, description: "Git base branch name or commit hash." },
    instructions: { type: "string", maxLength: 6_000 },
  }),
];

export const readOnlyToolNames = new Set(["antigravity_capabilities", "antigravity_usage", "antigravity_session_list", "antigravity_session_read"]);

export function toolDefinitions(requiresCwd) {
  if (!requiresCwd) return tools;
  return tools.map((tool) => {
    const schema = tool.inputSchema;
    if (!schema.properties.cwd || tool.name === "antigravity_capabilities") return tool;
    return { ...tool, inputSchema: { ...schema, required: [...schema.required, "cwd"] } };
  });
}

const definitionsByName = new Map(tools.map((definition) => [definition.name, definition]));

function invalid(message) {
  throw new BridgeError("INVALID_INPUT", message);
}

function validateValue(name, value, schema) {
  switch (schema.type) {
    case "boolean":
      if (typeof value !== "boolean") invalid(`${name} must be a boolean.`);
      break;
    case "integer":
      if (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum) {
        invalid(`${name} must be an integer between ${schema.minimum} and ${schema.maximum}.`);
      }
      break;
    case "string":
      if (typeof value !== "string" || !value.trim() || (schema.maxLength && value.length > schema.maxLength)) {
        invalid(`${name} must be a non-empty string within its length limit.`);
      }
      break;
    case "array":
      if (!Array.isArray(value) || value.length > schema.maxItems) invalid(`${name} must be an array with at most ${schema.maxItems} items.`);
      for (const item of value) validateValue(name, item, schema.items);
      break;
  }
  if (schema.enum && !schema.enum.includes(value)) invalid(`${name} must be one of ${schema.enum.join(", ")}.`);
}

function validate(name, args) {
  const definition = definitionsByName.get(name);
  if (!definition) throw new BridgeError("UNKNOWN_TOOL", `Unknown tool '${name}'. List available tools and retry.`);
  if (!args || typeof args !== "object" || Array.isArray(args)) invalid("Tool arguments must be a JSON object.");
  const { required, properties } = definition.inputSchema;
  for (const key of required) {
    if (!Object.hasOwn(args, key)) invalid(`Missing required argument '${key}'.`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) invalid(`Unknown argument '${key}'.`);
    validateValue(key, value, properties[key]);
  }
  return args;
}

function reviewPrompt({ targetType = "uncommittedChanges", ref, instructions }) {
  let target;
  switch (targetType) {
    case "uncommittedChanges":
      if (ref) invalid("ref applies only to baseBranch and commit reviews.");
      target = "Review staged, unstaged, and untracked changes in the worktree.";
      break;
    case "baseBranch":
      if (!ref || !/^[a-zA-Z0-9][a-zA-Z0-9/._-]*$/.test(ref)) invalid("baseBranch requires a valid Git branch name in ref.");
      target = `Review the current branch's changes since its merge base with ${JSON.stringify(ref)}.`;
      break;
    case "commit":
      if (!ref || !/^[0-9a-f]{7,64}$/i.test(ref)) invalid("commit requires a Git commit hash in ref.");
      target = `Review the changes introduced by commit ${ref}.`;
      break;
    case "custom":
      if (!instructions || ref) invalid("custom requires instructions and takes no ref.");
      target = "Follow the requested review scope below.";
      break;
  }
  return [
    "Perform a code review in the current workspace. Inspect the relevant code and diff. Identify the baseline and scope you actually checked, including any gaps.",
    "Report actionable defects with severity, file, line, trigger and impact. Separate suggestions from defects. If no defects were found, say what you verified.",
    "For routine change reviews, skip unrelated pre-existing debt. Include legacy code when the change directly depends on it, triggers or exposes a defect there, or breaks its invariants. Honor an explicitly requested refactor or broader review scope.",
    target,
    instructions,
  ].filter(Boolean).join("\n\n");
}

export async function callTool(bridge, name, input = {}, confirmApproval) {
  const args = validate(name, input);
  switch (name) {
    case "antigravity_capabilities": return bridge.capabilities(args);
    case "antigravity_session_options": return bridge.sessionOptions(args);
    case "antigravity_usage": return bridge.usage(args);
    case "antigravity_session_list": return bridge.listSessions(args);
    case "antigravity_session_read": return bridge.readSession(args);
    case "antigravity_delegate": return bridge.send(args);
    case "antigravity_turn_list": return bridge.listTurns(args);
    case "antigravity_turn_status": return bridge.status(args);
    case "antigravity_turn_interrupt": return bridge.interrupt(args);
    case "antigravity_pending_approvals": return { approvals: bridge.pending(args) };
    case "antigravity_approval_respond":
      if (args.decision === "approve" && confirmApproval) {
        const { info, turn } = bridge.getApproval(args.approvalId);
        bridge.checkTurnScope(turn);
        if (!info.options.some((option) => option.kind === "allow_once")) {
          throw new BridgeError("INVALID_APPROVAL_DECISION", "Antigravity did not offer one-time approval for this request.");
        }
        const decision = await confirmApproval(info);
        return bridge.respond({ approvalId: args.approvalId, decision, waitTimeoutMs: 0 });
      }
      return bridge.respond(args);
    case "antigravity_review_start":
      return bridge.send({ cwd: args.cwd, prompt: reviewPrompt(args), purpose: "review", model: args.model,
        effort: args.effort, images: args.images, additionalDirectories: args.additionalDirectories, waitTimeoutMs: args.waitTimeoutMs });
  }
}
