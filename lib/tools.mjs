import { BridgeError } from "./wire.mjs";

const cwd = { type: "string", description: "Absolute working directory under a configured local root. Defaults to the first root." };
const sessionId = { type: "string", description: "Antigravity session ID." };
const turnId = { type: "string", description: "Turn ID returned by antigravity_delegate or antigravity_review_start." };
const wait = { type: "integer", minimum: 0, maximum: 30_000, description: "Wait for a result or permission request. Use 0 to return immediately." };

function tool(name, description, properties, required = [], readOnlyHint = false) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, openWorldHint: true },
  };
}

export const tools = [
  tool("antigravity_capabilities", "Check local Antigravity ACP availability, authorized bridge roots and supported session operations.", {}, [], true),
  tool("antigravity_session_list", "List saved Antigravity sessions scoped to one local working directory. Follow nextCursor for additional pages.", {
    cwd, cursor: { type: "string" }, searchTerm: { type: "string", maxLength: 200 },
  }, [], true),
  tool("antigravity_session_read", "Read text messages in a live or saved Antigravity session via ACP.", {
    cwd, sessionId, messageLimit: { type: "integer", minimum: 1, maximum: 32 },
  }, ["sessionId"], true),
  tool("antigravity_delegate", "Delegate a user-authorized task to the official local Antigravity agent. Use a new session or resume by ID. Poll the returned turn ID until terminal and ask the user about any pending permission.", {
    cwd, sessionId, waitTimeoutMs: wait,
    prompt: { type: "string", maxLength: 48_000 },
    mode: { type: "string", enum: ["new", "resume"], default: "new" },
    executionMode: {
      type: "string", enum: ["default", "plan", "accept-edits", "auto"],
      description: "Explicit execution mode. When omitted, the installed plugin uses auto if available and falls back to default. Standalone MCP uses default.",
    },
    model: { type: "string", maxLength: 120, description: "Model value exposed by the installed Antigravity agent." },
    effort: { type: "string", maxLength: 80, description: "Thinking-level value exposed by the installed Antigravity agent." },
    additionalDirectories: {
      type: "array", maxItems: 8, items: cwd, description: "Other authorized workspace directories for this turn. Pass again when resuming.",
    },
  }, ["prompt"]),
  tool("antigravity_turn_status", "Return partial output, tool-call status, and pending approvals, or wait for a terminal result.", {
    turnId, waitTimeoutMs: wait,
  }, ["turnId"], true),
  tool("antigravity_turn_interrupt", "Cancel a running Antigravity turn and settle its pending permission requests.", {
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
  tool("antigravity_review_start", "Ask Antigravity to inspect changes and report findings in plan mode. User approval still applies to any Antigravity tool request.", {
    cwd, waitTimeoutMs: wait,
    targetType: { type: "string", enum: ["uncommittedChanges", "baseBranch", "commit", "custom"], default: "uncommittedChanges" },
    ref: { type: "string", maxLength: 200, description: "Git base branch name or commit hash." },
    instructions: { type: "string", maxLength: 6_000 },
  }),
];

export const readOnlyToolNames = new Set(tools.filter(({ annotations }) => annotations.readOnlyHint)
  .map(({ name }) => name).filter((name) => !["antigravity_turn_status", "antigravity_pending_approvals"].includes(name)));

const definitionsByName = new Map(tools.map((definition) => [definition.name, definition]));

function invalid(message) {
  throw new BridgeError("INVALID_INPUT", message);
}

function validateValue(name, value, schema) {
  switch (schema.type) {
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
    "Perform a code review in the current workspace. Inspect the relevant code and diff.",
    "Keep the workspace read-only. Report actionable findings with severity, file, line, and impact. State if you found none.",
    target,
    instructions,
  ].filter(Boolean).join("\n\n");
}

export async function callTool(bridge, name, input = {}, confirmApproval) {
  const args = validate(name, input);
  switch (name) {
    case "antigravity_capabilities": return bridge.capabilities();
    case "antigravity_session_list": return bridge.listSessions(args);
    case "antigravity_session_read": return bridge.readSession(args);
    case "antigravity_delegate": return bridge.send(args);
    case "antigravity_turn_status": return bridge.wait(bridge.getTurn(args.turnId), args.waitTimeoutMs);
    case "antigravity_turn_interrupt": return bridge.interrupt(args);
    case "antigravity_pending_approvals": return { approvals: bridge.pending(args) };
    case "antigravity_approval_respond":
      if (args.decision === "approve" && confirmApproval) {
        const { info } = bridge.getApproval(args.approvalId);
        if (!info.options.some((option) => option.kind === "allow_once")) {
          throw new BridgeError("INVALID_APPROVAL_DECISION", "Antigravity did not offer one-time approval for this request.");
        }
        await confirmApproval(info);
        return bridge.respond({ ...args, waitTimeoutMs: 0 });
      }
      return bridge.respond(args);
    case "antigravity_review_start":
      return bridge.send({ cwd: args.cwd, prompt: reviewPrompt(args), executionMode: "plan", waitTimeoutMs: args.waitTimeoutMs });
  }
}
