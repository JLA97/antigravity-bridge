import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { startRpc } from "./rpc-client.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url));

async function startPlugin(t, { configure, collaboration, handleRequest, supportsForm = false, supportsAuto = true, reuse } = {}) {
  const cwd = reuse ?? await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-plugin-test-")));
  const configPath = path.join(cwd, "config.json");
  if (configure || collaboration !== undefined) await writeFile(configPath, JSON.stringify({ agy: fixture, collaboration }));

  const manifest = JSON.parse(await readFile(path.join(root, "mcp.json")));
  const entry = manifest.mcpServers.antigravity_bridge;
  assert.equal(entry.type, "stdio");
  const expand = (value) => value.replaceAll("${PLUGIN_ROOT}", root);
  const rpc = startRpc(entry.command, entry.args.map(expand), {
    cwd: expand(entry.cwd),
    env: {
      ...process.env, ANTIGRAVITY_BRIDGE_CONFIG: configPath, ANTIGRAVITY_BIN: fixture,
      BRIDGE_TEST_INITIAL_MODE: "default", BRIDGE_TEST_AUTO_SUPPORTED: supportsAuto ? "1" : "0",
    },
    handleRequest,
  });
  t.after(async () => {
    await rpc.stop();
    if (!reuse) await rm(cwd, { recursive: true, force: true });
  });
  const { instructions } = await rpc.request("initialize", {
    protocolVersion: "2025-11-25", capabilities: supportsForm ? { elicitation: { form: {} } } : {},
    clientInfo: { name: "plugin test", version: "1" },
  });
  rpc.notify("notifications/initialized");

  return {
    cwd, configPath, rpc, instructions,
    async call(tool, args = {}, error) {
      if (["delegate", "review_start", "session_list", "turn_list"].includes(tool)) args = { cwd, ...args };
      const result = await rpc.request("tools/call", { name: "antigravity_" + tool, arguments: args }, 6_000);
      const value = JSON.parse(result.content[0].text);
      assert.equal(result.isError, Boolean(error), JSON.stringify(value));
      if (error) assert.equal(value.error.code, error);
      return value;
    },
  };
}

test("the marketplace plugin can probe ACP and delegate without a config file", async (t) => {
  const marketplace = JSON.parse(await readFile(path.join(root, ".agents/plugins/marketplace.json")));
  const [{ name, source }] = marketplace.plugins;
  const manifest = JSON.parse(await readFile(path.join(root, source.path, "plugin.json")));
  assert.equal(manifest.name, name);
  const { version } = JSON.parse(await readFile(path.join(root, "package.json")));
  assert.equal(manifest.version, version);
  assert.equal(manifest.extensions["com.openai"].requires_local_executor, true);
  const { call, cwd } = await startPlugin(t);
  const capabilities = await call("capabilities");
  assert.equal(capabilities.configured, true);
  assert.equal(capabilities.requiresCwd, true);
  assert.equal(capabilities.roots, undefined);
  assert.equal(capabilities.protocolVersion, 1);
  const task = await call("delegate", { cwd, prompt: "task" });
  assert.equal(task.status, "completed");
  assert.equal(task.cwd, cwd);
});

test("plugin suggests collaboration by default and honors an explicit on-request setting", async (t) => {
  for (const options of [{}, { configure: true }, { collaboration: "suggest" }]) {
    const { instructions } = await startPlugin(t, options);
    assert.match(instructions, /Offer an independent review/);
    assert.match(instructions, /two inconclusive investigations/);
    assert.match(instructions, /before major decisions/);
    assert.match(instructions, /do not repeat a declined offer/);
    assert.match(instructions, /Delegate only with user authorization/);
  }
  const { instructions } = await startPlugin(t, { collaboration: "on-request" });
  assert.doesNotMatch(instructions, /Offer an independent review/);
  assert.match(instructions, /Delegate only when the user requests or has authorized it/);
  assert.match(instructions, /Withhold your theory/);
});

test("installed plugin uses auto for new tasks and preserves an explicit mode on resume", async (t) => {
  const { call } = await startPlugin(t, { configure: true });
  const first = await call("delegate", { prompt: "first" });
  assert.equal(first.executionMode, "auto");
  assert.match(first.response, /^auto\//);
  const explicit = await call("delegate", { mode: "resume", sessionId: first.sessionId, prompt: "second", executionMode: "default" });
  assert.equal(explicit.executionMode, "default");
  const resumed = await call("delegate", { mode: "resume", sessionId: first.sessionId, prompt: "third" });
  assert.equal(resumed.executionMode, "default");
  assert.match(resumed.response, /^default\//);
});

test("missing auto falls back only when the plugin chooses the mode", async (t) => {
  const { call } = await startPlugin(t, { configure: true, supportsAuto: false });
  const fallback = await call("delegate", { prompt: "delegate with an account without auto" });
  assert.equal(fallback.status, "completed");
  assert.equal(fallback.executionMode, "default");
  assert.equal(fallback.executionModeFallback, "auto_unavailable");
  const explicit = await call("delegate", { prompt: "require auto", executionMode: "auto" });
  assert.equal(explicit.status, "failed");
  assert.equal(explicit.error.code, "MODE_UNSUPPORTED");
});

test("plugin approvals reach ACP only after the MCP client confirms the operation", async (t) => {
  let confirm = false;
  let forms = 0;
  const { call } = await startPlugin(t, {
    configure: true,
    supportsForm: true,
    handleRequest(message) {
      forms += 1;
      assert.equal(message.method, "elicitation/create");
      assert.match(message.params.message, /Write output\.txt/);
      assert.equal(message.params.requestedSchema.properties.confirm.default, false);
      return confirm ? { action: "accept", content: { confirm } } : { action: "cancel" };
    },
  });
  const turn = await call("delegate", { prompt: "approval" });
  assert.equal(turn.status, "awaiting_approval");
  const [{ approvalId }] = turn.pendingApprovals;
  const request = { approvalId, decision: "approve" };
  await call("approval_respond", request, "CONFIRMATION_CANCELLED");
  const stillWaiting = await call("pending_approvals", { turnId: turn.turnId });
  assert.equal(stillWaiting.approvals[0].approvalId, approvalId);

  confirm = true;
  await call("approval_respond", request);
  const completed = await call("turn_status", { turnId: turn.turnId, waitTimeoutMs: 4_000 });
  assert.equal(completed.status, "completed");
  assert.equal(completed.response, "permission:allow-fixture");
  assert.equal(forms, 2);
});

test("a plugin host without confirmation support can reject a request or cancel the task", async (t) => {
  const { call } = await startPlugin(t, { configure: true });
  const turn = await call("delegate", { prompt: "approval" });
  assert.equal(turn.status, "awaiting_approval");
  const [{ approvalId }] = turn.pendingApprovals;
  await call("approval_respond", { approvalId, decision: "approve" }, "CONFIRMATION_UNAVAILABLE");
  const rejected = await call("approval_respond", { approvalId, decision: "reject" });
  assert.equal(rejected.response, "permission:reject-fixture");
  assert.equal(rejected.lastDeniedPermission.reason, "user_rejected");
});

test("explicit decline or unchecked confirmation rejects the ACP operation exactly once", async (t) => {
  const forms = [{ action: "decline" }, { action: "accept", content: { confirm: false } }];
  const { call } = await startPlugin(t, {
    configure: true, supportsForm: true, handleRequest: () => forms.shift(),
  });
  for (let index = 0; index < 2; index++) {
    const waiting = await call("delegate", { prompt: "approval" });
    const approvalId = waiting.pendingApprovals[0].approvalId;
    const result = await call("approval_respond", { approvalId, decision: "approve" });
    assert.equal(result.decisionSent, "reject");
    const done = await call("turn_status", { turnId: waiting.turnId });
    assert.equal(done.response, "permission:reject-fixture");
    assert.deepEqual(done.pendingApprovals, []);
    await call("approval_respond", { approvalId, decision: "approve" }, "APPROVAL_NOT_FOUND");
  }
});

test("a late form response cannot approve an interrupted task", async (t) => {
  let display, answer;
  const opened = new Promise((resolve) => { display = resolve; });
  const result = new Promise((resolve) => { answer = resolve; });
  const { call } = await startPlugin(t, {
    configure: true, supportsForm: true, handleRequest() { display(); return result; },
  });
  const waiting = await call("delegate", { prompt: "approval" });
  const approvalId = waiting.pendingApprovals[0].approvalId;
  const late = call("approval_respond", { approvalId, decision: "approve" }, "APPROVAL_NOT_FOUND");
  await opened;
  await call("approval_respond", { approvalId, decision: "approve" }, "CONFIRMATION_PENDING");
  const stopped = await call("turn_interrupt", { turnId: waiting.turnId });
  assert.equal(stopped.status, "interrupted");
  answer({ action: "accept", content: { confirm: true } });
  await late;
});

test("plugin requires an explicit, existing absolute directory for workspace operations", async (t) => {
  const { call, cwd, configPath, rpc } = await startPlugin(t);
  const { tools } = await rpc.request("tools/list");
  for (const { name, inputSchema } of tools) {
    if (inputSchema.properties.cwd) assert.equal(inputSchema.required.includes("cwd"), name !== "antigravity_capabilities");
  }
  await writeFile(configPath, "{}");
  await call("delegate", { cwd: undefined, prompt: "missing" }, "CWD_REQUIRED");
  for (const invalid of [".", path.join(cwd, "missing"), configPath]) {
    await call("capabilities", { cwd: invalid }, "INVALID_CWD");
    await call("delegate", { cwd: invalid, prompt: "invalid" }, "INVALID_CWD");
    await call("delegate", { additionalDirectories: [invalid], prompt: "invalid" }, "INVALID_CWD");
  }
});

test("Codex can switch projects and attach unrelated directories despite legacy plugin settings", async (t) => {
  const { call, cwd, configPath } = await startPlugin(t);
  const old = path.join(cwd, "old");
  const project = path.join(cwd, "current project");
  const other = path.join(cwd, "other");
  const alias = path.join(cwd, "alias");
  await Promise.all([mkdir(old), mkdir(project), mkdir(other)]);
  await symlink(other, alias, "dir");
  await writeFile(configPath, JSON.stringify({ roots: [old], worktreeParents: [path.join(cwd, "gone")] }));
  assert.equal((await call("capabilities", { cwd: project })).cwd, project);
  const first = await call("delegate", { cwd: project, additionalDirectories: [other, alias], prompt: "workspace" });
  assert.equal(first.status, "completed");
  assert.deepEqual(JSON.parse(first.response), { cwd: project, additionalDirectories: [other] });
  assert.equal((await call("turn_status", { turnId: first.turnId })).cwd, project);
  await writeFile(configPath, JSON.stringify({ roots: [] }));
  const second = await call("review_start", { cwd: alias });
  assert.equal(second.status, "completed");
  assert.equal(second.cwd, other);
  const list = await call("session_list", { cwd: other });
  assert.deepEqual(list.sessions.map((entry) => entry.sessionId), [second.sessionId]);
  const wrong = await call("delegate", { mode: "resume", cwd: other, sessionId: first.sessionId, prompt: "wrong" });
  assert.equal(wrong.error.code, "SESSION_CWD_MISMATCH");
});

test("optional plugin settings still validate and the executable can change without a restart", async (t) => {
  const { call, cwd, configPath } = await startPlugin(t);
  for (const invalid of [null, [], { agy: "relative" }, { collaboration: "unknown" }]) {
    await writeFile(configPath, JSON.stringify(invalid));
    await call("capabilities", { cwd }, "PLUGIN_CONFIG_INVALID");
  }
  await writeFile(configPath, JSON.stringify({ agy: path.join(cwd, "missing") }));
  await call("capabilities", { cwd }, "AGY_NOT_FOUND");
  await writeFile(configPath, JSON.stringify({ agy: fixture }));
  assert.equal((await call("capabilities", { cwd })).agent.name, "ACP fixture");
});

test("restart recovers metadata and review policy, without saving prompts or resurrecting pending operations", async (t) => {
  const first = await startPlugin(t, { configure: true });
  const review = await first.call("review_start", { instructions: "not-in-the-journal" });
  const dir = path.join(first.cwd, "state");
  const [file] = await readdir(dir);
  const record = path.join(dir, file);
  const contents = await readFile(record, "utf8");
  assert.ok(!contents.includes("not-in-the-journal"));
  assert.equal(JSON.parse(contents).sessionId, review.sessionId);
  if (process.platform !== "win32") assert.equal((await stat(record)).mode & 0o777, 0o600);
  await first.rpc.stop();
  const next = await startPlugin(t, { reuse: first.cwd });
  const recovered = await next.call("turn_status", { turnId: review.turnId, sinceCursor: review.cursor });
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.cursorReset, true);
  assert.equal(recovered.response, undefined);
  const resumed = await next.call("delegate", { sessionId: review.sessionId, mode: "resume", prompt: "approval" });
  assert.equal(resumed.executionMode, "plan");
  assert.equal(resumed.deniedPermissions, 1);
  const live = await next.call("delegate", { prompt: "approval" });
  const third = await startPlugin(t, { reuse: first.cwd });
  const lost = await third.call("turn_status", { turnId: live.turnId });
  assert.equal(lost.status, "detached");
  assert.equal(lost.sessionId, live.sessionId);
  assert.deepEqual(lost.pendingApprovals, []);
  await third.call("approval_respond", { decision: "reject", approvalId: live.pendingApprovals[0].approvalId }, "APPROVAL_NOT_FOUND");
  await next.call("turn_interrupt", { turnId: live.turnId });
});

test("empty review metadata survives a restart without saving the review text", async (t) => {
  const first = await startPlugin(t);
  const review = await first.call("review_start", { instructions: "private scope with empty answer" });
  await first.rpc.stop();
  const next = await startPlugin(t, { reuse: first.cwd });
  const recovered = await next.call("turn_status", { turnId: review.turnId });
  assert.equal(recovered.status, "incomplete");
  assert.equal(recovered.stopReason, "end_turn");
  assert.equal(recovered.incompleteReason, "empty_response");
  assert.ok(!JSON.stringify(recovered).includes("private scope"));
});

test("a deleted additional workspace blocks outstanding approvals, but the task can still be stopped", async (t) => {
  const { call, cwd } = await startPlugin(t, {
    configure: true, supportsForm: true,
    handleRequest: () => ({ action: "accept", content: { confirm: true } }),
  });
  const a = path.join(cwd, "a");
  const b = path.join(cwd, "b");
  await Promise.all([mkdir(a), mkdir(b)]);
  const turn = await call("delegate", { cwd: a, prompt: "approval", additionalDirectories: [b] });
  await rmdir(b);
  const { approvalId } = turn.pendingApprovals[0];
  await call("approval_respond", { approvalId, decision: "approve" }, "INVALID_CWD");
  await call("turn_status", { turnId: turn.turnId }, "INVALID_CWD");
  const stopped = await call("turn_interrupt", { turnId: turn.turnId });
  assert.equal(stopped.status, "interrupted");
});

test("a missing policy after restart cannot silently turn an old review into a write task", async (t) => {
  const first = await startPlugin(t, { configure: true });
  const { sessionId } = await first.call("review_start");
  await first.rpc.stop();
  const state = path.join(first.cwd, "state");
  const [file] = await readdir(state);
  await writeFile(path.join(state, file), "{");
  const next = await startPlugin(t, { reuse: first.cwd });
  const followup = await next.call("delegate", { sessionId, mode: "resume", prompt: "approval" });
  assert.equal(followup.executionMode, "plan");
  assert.equal(followup.response, "permission:reject-fixture");
});
