#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["acp", "--sandbox"])) process.exit(2);

// Each bridge operation now has its own worker. Simulate the official saved
// session store in the disposable test workspace.
const sessions = new Map(existsSync(".fixture-sessions") ? JSON.parse(readFileSync(".fixture-sessions", "utf8")) : []);
const save = () => writeFileSync(".fixture-sessions", JSON.stringify([...sessions]));
const active = new Map();
const permissionRequests = new Map();
const modeIds = process.env.BRIDGE_TEST_AUTO_SUPPORTED === "0"
  ? ["default", "accept-edits", "plan"] : ["default", "accept-edits", "auto", "plan"];
const modes = modeIds.map((id) => ({ id, name: id }));
const initialMode = process.env.BRIDGE_TEST_INITIAL_MODE ?? "auto";
const legacy = process.env.BRIDGE_TEST_LEGACY;
let nextPermission = 10_000;

const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const update = (sessionId, item) => send({ method: "session/update", params: { sessionId, update: item } });
const text = (sessionId, role, value, messageId) => {
  update(sessionId, { sessionUpdate: role + "_message_chunk", messageId, content: { type: "text", text: value } });
};
const info = (sessionId) => {
  const session = sessions.get(sessionId);
  return {
    sessionId,
    modes: { currentModeId: session.mode, availableModes: modes },
    configOptions: [
      { id: "model", category: "model", currentValue: session.model, type: "select",
        options: ["fixture-default", "known-model"].map((value) => ({ value, name: value })) },
      { id: "level", category: "thought_level", currentValue: session.effort, type: "select",
        options: [{ value: session.model === "known-model" ? "high" : "low" }] },
      ...(process.env.BRIDGE_TEST_CONFIG_MODE ? [{
        id: "mode", category: "mode", currentValue: session.mode, type: "select",
        options: modeIds.map((value) => ({ value, name: value })),
      }] : []),
    ],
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
  save();
  send({ id: turn.id, result: { stopReason, usage: turn.usage } });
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
    const silent = process.env.BRIDGE_TEST_SILENT_DENIAL && result.outcome.optionId === "reject-fixture";
    finish(permission.sessionId, silent ? "" : `permission:${result.outcome.optionId ?? result.outcome.outcome}`);
    return;
  }
  const reply = (value = {}) => send({ id, result: value });
  switch (method) {
    case "initialize": return reply({
      protocolVersion: 1, agentInfo: { name: "ACP fixture", version: "test" },
      agentCapabilities: {
        loadSession: true, promptCapabilities: { image: !legacy },
        sessionCapabilities: { close: {}, list: {}, ...(!legacy && { resume: {}, additionalDirectories: {}, fork: {} }) },
      },
    });
    case "session/new": {
      if (process.env.BRIDGE_TEST_STALL_OPEN) return;
      if (params.cwd !== process.cwd()) process.exit(4);
      const session = {
        sessionId: randomUUID(), cwd: params.cwd, additionalDirectories: params.additionalDirectories,
        title: "Bridge task", mode: initialMode, model: "fixture-default", effort: "low", messages: [],
      };
      sessions.set(session.sessionId, session);
      return reply(info(session.sessionId));
    }
    case "session/fork": {
      const child = { ...structuredClone(sessions.get(sessionId)), sessionId: randomUUID(), mode: initialMode };
      sessions.set(child.sessionId, child);
      return reply(info(child.sessionId));
    }
    case "session/list":
      return reply({ sessions: [
        ...[...sessions.values()].map(({ sessionId, cwd, title }) => ({ sessionId, cwd, title })),
        { sessionId: "foreign", cwd: process.env.BRIDGE_TEST_FOREIGN, title: "Foreign session" },
      ] });
    case "session/load":
    case "session/resume": {
      if (method === "session/load") {
        for (const entry of sessions.get(sessionId).messages) {
          if (entry.sessionUpdate) update(sessionId, entry);
          else text(sessionId, entry.role, entry.text, entry.messageId);
        }
      } else sessions.get(sessionId).mode = initialMode;
      return reply(info(sessionId));
    }
    case "session/set_mode":
      sessions.get(sessionId).mode = params.modeId;
      return reply();
    case "session/set_config_option": {
      const session = sessions.get(sessionId);
      if (params.configId === "model") {
        session.model = params.value;
        session.effort = session.model === "known-model" ? "high" : "low";
      } else if (params.configId === "mode") session.mode = params.value;
      else session.effort = params.value;
      return reply({ configOptions: info(sessionId).configOptions });
    }
    case "session/close":
      if (active.has(sessionId)) return send({ id, error: { code: -32000, message: "Cannot close an active test turn" } });
      return reply();
    case "session/prompt": {
      const prompt = params.prompt[0].text;
      if (prompt.endsWith("unexpected mode change")) {
        update(sessionId, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
        return;
      }
      if (prompt === "disconnect") process.exit(3);
      const session = sessions.get(sessionId);
      session.messages.push({ role: "user", text: prompt });
      active.set(sessionId, { id });
      if (prompt.endsWith("workspace")) return finish(sessionId, JSON.stringify({ cwd: process.cwd(), additionalDirectories: session.additionalDirectories }));
      if (prompt.endsWith("empty answer")) return finish(sessionId, "");
      if (prompt.endsWith("blank answer")) return finish(sessionId, " \n\t");
      if (prompt === "evidence") {
        text(sessionId, "agent", "Working…");
        update(sessionId, { sessionUpdate: "plan", entries: [{ content: "Test", status: "in_progress", priority: "high" }] });
        update(sessionId, { sessionUpdate: "usage_update", used: 50, size: 200 });
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: "cmd", kind: "execute", rawInput: { command: "npm test" } });
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "completed", rawOutput: { exitCode: 0, stdout: "passed" } });
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: "edit", kind: "edit", status: "completed",
          content: [{ type: "diff", path: "foo", oldText: "a", newText: "b" }] });
        active.get(sessionId).usage = { inputTokens: 12, outputTokens: 23, totalTokens: 35 };
      }
      if (prompt === "long") return finish(sessionId, "a".repeat(64000) + "verdict");
      if (prompt === "picture") return finish(sessionId, params.prompt.slice(1).map((b) => b.type + "/" + b.mimeType + "/" + b.data.length).join(","));
      if (["approval", "evidence", "cancel", "unsupported options"].some((value) => prompt.endsWith(value))) {
        const toolCall = {
          toolCallId: "edit-" + session.messages.length, title: "Write output.txt", kind: "edit", status: "pending",
          rawInput: { file: "output.txt", content: "data" },
        };
        const permissionId = ++nextPermission;
        permissionRequests.set(permissionId, { sessionId });
        session.messages.push({ sessionUpdate: "tool_call", ...toolCall });
        update(sessionId, session.messages.at(-1));
        const options = [
          { optionId: "allow-fixture", kind: "allow_once", name: "Allow one time" },
          { optionId: "always-fixture", kind: "allow_always", name: "Allow always" },
          { optionId: "reject-fixture", kind: "reject_once", name: "Reject" },
        ];
        send({ id: permissionId, method: "session/request_permission", params: {
          sessionId, toolCall, options: prompt.endsWith("unsupported options") ? [options[1]] : options,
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
