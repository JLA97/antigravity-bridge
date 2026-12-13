import { callTool, toolDefinitions } from "./tools.mjs";
import { BridgeError, errorDetails, readFrames, writeFrame } from "./wire.mjs";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const FORM_TIMEOUT_MS = 40_000;

function toolResult(output, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(output) }],
    isError,
  };
}

export function serveMcp(bridge, {
  input = process.stdin, output = process.stdout, confirmApprovals = false,
} = {}) {
  const forms = new Map();
  let formSequence = 0;
  let formSupported = false;
  let closing = false;

  function shutdown() {
    if (closing) return;
    closing = true;
    for (const form of forms.values()) {
      form.finish(new BridgeError("CONFIRMATION_CANCELLED", "Codex disconnected before confirmation."));
    }
    bridge.close();
    input.pause();
  }

  function reply(id, body) {
    if (!closing) writeFrame(output, { id, ...body });
  }

  function confirmApproval(approval, parentId) {
    if (!formSupported) {
      throw new BridgeError("CONFIRMATION_UNAVAILABLE", "Use a Codex client that can display an MCP confirmation form, or reject the permission.");
    }
    if ([...forms.values()].some((form) => form.approvalId === approval.approvalId)) {
      throw new BridgeError("CONFIRMATION_PENDING", "Codex is already displaying this permission request.");
    }
    const id = "antigravity-approval-" + ++formSequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(new BridgeError("CONFIRMATION_TIMED_OUT", "The permission is still pending. Confirm again or reject it."));
      }, FORM_TIMEOUT_MS);
      function finish(error, decision) {
        clearTimeout(timer);
        forms.delete(id);
        if (error) reject(error);
        else resolve(decision);
      }
      forms.set(id, { finish, parentId, approvalId: approval.approvalId });
      const { toolCall } = approval;
      const message = [
        "Allow this Antigravity operation once?",
        approval.cwd,
        toolCall.title || toolCall.kind,
        toolCall.paths?.join("\n"),
        toolCall.input === undefined ? undefined : JSON.stringify(toolCall.input),
        toolCall.inputTruncated ? "Input truncated. Reject if you cannot verify the full operation." : undefined,
      ].filter(Boolean).join("\n\n");
      writeFrame(output, {
        id, method: "elicitation/create",
        params: {
          message,
          requestedSchema: {
            type: "object",
            properties: { confirm: { type: "boolean", title: "Allow once", default: false } },
            required: ["confirm"],
          },
        },
      });
    });
  }

  async function receive(message) {
    if (closing) return;
    if (message?.jsonrpc === "2.0" && typeof message.method !== "string" && ("result" in message || "error" in message)) {
      const form = forms.get(message.id);
      if (!form) return;
      if (message.error) {
        const reason = typeof message.error.message === "string" ? " " + message.error.message.slice(0, 500) : "";
        form.finish(new BridgeError("CONFIRMATION_UNAVAILABLE", "Codex could not open the confirmation form." + reason));
      } else if (message.result?.action === "accept" && message.result.content?.confirm === true) {
        form.finish(null, "approve");
      } else if (message.result?.action === "decline"
          || (message.result?.action === "accept" && message.result.content?.confirm === false)) {
        form.finish(null, "reject");
      } else {
        form.finish(new BridgeError("CONFIRMATION_CANCELLED", "Confirmation cancelled. The permission is still pending."));
      }
      return;
    }
    if (!message || typeof message.method !== "string" || message.jsonrpc !== "2.0") {
      reply(message?.id ?? null, { error: { code: -32600, message: "Invalid JSON-RPC request." } });
      return;
    }
    if (message.id === undefined) {
      if (message.method === "notifications/cancelled") {
        for (const form of forms.values()) {
          if (form.parentId === message.params?.requestId) {
            form.finish(new BridgeError("CONFIRMATION_CANCELLED", "Codex cancelled this confirmation."));
          }
        }
      }
      return;
    }
    const { id, method, params } = message;
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        const elicitation = params?.capabilities?.elicitation;
        formSupported = Boolean(elicitation && (elicitation.form || Object.keys(elicitation).length === 0));
        reply(id, {
          result: {
            protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
            serverInfo: { name: "antigravity-bridge", version: bridge.version },
            capabilities: { tools: {} },
            instructions: [
              "Use antigravity-collab for Antigravity collaboration. Pass the task's absolute cwd. Never delegate back to a calling agent.",
              bridge.collaboration === "suggest"
                ? "Offer an independent review after risky changes, a second diagnosis after two inconclusive investigations, or design input before major decisions. Skip routine edits. Delegate only with user authorization. Honor existing scope and do not repeat a declined offer."
                : "Do not proactively offer collaboration. Delegate only when the user requests or has authorized it.",
              "For advice, specify review, diagnosis or design. Withhold your theory on the first pass. Poll via antigravity_turn_status. Relay only the user's one-time permission decisions. Verify key findings and report gaps.",
            ].join(" "),
          },
        });
        break;
      }
      case "ping":
        reply(id, { result: {} });
        break;
      case "tools/list":
        reply(id, { result: { tools: toolDefinitions(bridge.requiresCwd) } });
        break;
      case "tools/call":
        try {
          const confirm = confirmApprovals ? (approval) => confirmApproval(approval, id) : undefined;
          reply(id, { result: toolResult(await callTool(bridge, params?.name, params?.arguments, confirm)) });
        } catch (error) {
          reply(id, { result: toolResult({ error: errorDetails(error) }, true) });
        }
        break;
      case "resources/list":
        reply(id, { result: { resources: [] } });
        break;
      case "prompts/list":
        reply(id, { result: { prompts: [] } });
        break;
      default:
        reply(id, { error: { code: -32601, message: "Unknown MCP method." } });
    }
  }

  readFrames(input, (message) => { void receive(message); }, () => {
    reply(null, { error: { code: -32700, message: "Invalid JSON." } });
  }, () => {
    reply(null, { error: { code: -32700, message: "MCP frame exceeded 8 MiB." } });
    shutdown();
  });
  input.on("end", shutdown);
  input.on("error", shutdown);
  output.on("error", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
