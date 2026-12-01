#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["acp", "--sandbox"])) process.exit(2);

const sessions = new Map();
const active = new Map();
const permissionRequests = new Map();
const modeIds = process.env.BRIDGE_TEST_AUTO_SUPPORTED === "0"
  ? ["default", "accept-edits", "plan"] : ["default", "accept-edits", "auto", "plan"];
const modes = modeIds.map((id) => ({ id, name: id }));
const initialMode = process.env.BRIDGE_TEST_INITIAL_MODE ?? "auto";
let nextPermission = 10_000;

const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const update = (sessionId, item) => send({ method: "session/update", params: { sessionId, update: item } });
const text = (sessionId, role, value) => {
  update(sessionId, { sessionUpdate: role + "_message_chunk", content: { type: "text", text: value } });
};
const info = (sessionId) => {
  const session = sessions.get(sessionId);
  return {
    sessionId,
    modes: { currentModeId: session.mode, availableModes: modes },
    configOptions: [{ id: "model", category: "model", currentValue: session.model, type: "select" }],
  };
};
function finish(sessionId, response, stopReason = "end_turn") {
  const turn = active.get(sessionId);
  if (!turn) return;
  active.delete(sessionId);
  if (response) {
    sessions.get(sessionId).messages.push({ role: "agent", text: response });
    text(sessionId, "agent", response);
  }
  send({ id: turn.id, result: { stopReason } });
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const sessionId = params?.sessionId;
  if (!method) {
    const permission = permissionRequests.get(id);
    if (!permission) return;
    permissionRequests.delete(id);
    if (permission.cancelRequested && result.outcome.outcome === "cancelled") {
      finish(permission.sessionId, "", "cancelled");
      return;
    }
    finish(permission.sessionId, `permission:${result.outcome.optionId}`);
    return;
  }
  const reply = (value = {}) => send({ id, result: value });
  switch (method) {
    case "initialize": return reply({
      protocolVersion: 1, agentInfo: { name: "ACP fixture", version: "test" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {}, additionalDirectories: {} } },
    });
    case "session/new": {
      const session = { sessionId: randomUUID(), cwd: params.cwd, title: "Bridge task", mode: initialMode, model: "fixture-default", messages: [] };
      sessions.set(session.sessionId, session);
      return reply(info(session.sessionId));
    }
    case "session/list":
      return reply({ sessions: [
        ...[...sessions.values()].map(({ sessionId, cwd, title }) => ({ sessionId, cwd, title })),
        { sessionId: "foreign", cwd: process.env.BRIDGE_TEST_FOREIGN, title: "Foreign session" },
      ] });
    case "session/load":
    case "session/resume": {
      if (method === "session/load") {
        for (const entry of sessions.get(sessionId).messages) text(sessionId, entry.role, entry.text);
      }
      return reply(info(sessionId));
    }
    case "session/set_mode":
      sessions.get(sessionId).mode = params.modeId;
      return reply();
    case "session/set_config_option":
      sessions.get(sessionId).model = params.value;
      return reply();
    case "session/close":
      if (active.has(sessionId)) return send({ id, error: { code: -32000, message: "Cannot close an active test turn" } });
      return reply();
    case "session/prompt": {
      const prompt = params.prompt[0].text;
      if (prompt === "disconnect") process.exit(3);
      const session = sessions.get(sessionId);
      session.messages.push({ role: "user", text: prompt });
      active.set(sessionId, { id });
      if (prompt === "approval" || prompt === "cancel") {
        const toolCall = {
          toolCallId: "edit-fixture", title: "Write output.txt", kind: "edit", status: "pending",
          rawInput: { file: "output.txt", content: "data" },
        };
        const permissionId = ++nextPermission;
        permissionRequests.set(permissionId, { sessionId });
        update(sessionId, { sessionUpdate: "tool_call", ...toolCall });
        send({ id: permissionId, method: "session/request_permission", params: {
          sessionId, toolCall, options: [
            { optionId: "allow-fixture", kind: "allow_once", name: "Allow one time" },
            { optionId: "always-fixture", kind: "allow_always", name: "Allow always" },
            { optionId: "reject-fixture", kind: "reject_once", name: "Reject" },
          ],
        } });
        return;
      }
      if (prompt === "incomplete") return finish(sessionId, "partial", "max_tokens");
      return finish(sessionId, `${session.mode}/${session.model}: ${prompt}`);
    }
    case "session/cancel": {
      const pending = [...permissionRequests.values()].find((request) => request.sessionId === sessionId);
      if (pending) pending.cancelRequested = true;
      else finish(sessionId, "", "cancelled");
      return;
    }
    default:
      send({ id, error: { code: -32601, message: "Fixture method not found" } });
  }
});
