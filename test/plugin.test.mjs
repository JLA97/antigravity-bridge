import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { startRpc } from "./rpc-client.mjs";
import { checkpoint } from "../lib/collaboration.mjs";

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

test("the entire MCP policy fits in 512 characters and keeps follow-through in both modes", async (t) => {
  for (const options of [{}, { configure: true }, { collaboration: "suggest" }, { collaboration: "on-request" }]) {
    const { instructions } = await startPlugin(t, options);
    assert.ok(instructions.length <= 512, instructions);
    assert.match(instructions, /antigravity-collab/);
    assert.match(instructions, /absolute cwd/);
    assert.match(instructions, /Never delegate back/);
    assert.match(instructions, /Long-poll antigravity_turn_status.*same turnId while running/);
    assert.match(instructions, /Pause for one-time user approvals/);
    assert.match(instructions, /Never cancel for delay alone/);
    assert.match(instructions, /Await and verify results before deciding or delivering. Report gaps/);
    if (options.collaboration === "on-request") {
      assert.doesNotMatch(instructions, /Seek design|ask once|stalled rounds/);
      assert.match(instructions, /Do not proactively offer/);
      assert.match(instructions, /Delegate only when the user requests or has authorized it/);
    } else {
      assert.match(instructions, /Skip routine/);
      assert.match(instructions, /before major decisions/);
      assert.match(instructions, /two stalled rounds/);
      assert.match(instructions, /one review of high-risk changes/);
      assert.match(instructions, /user consent to share.*ask once unless pending or declined/);
    }
  }
});

test("MCP tools distinguish polling, approval and cancellation", async (t) => {
  const { rpc } = await startPlugin(t);
  const { tools } = await rpc.request("tools/list");
  const tool = name => tools.find(item => item.name === "antigravity_" + name);
  const status = tool("turn_status");
  assert.match(tool("delegate").description, /withhold your theory/);
  assert.match(tool("review_start").description, /Combine related patches/);
  assert.match(tool("review_start").description, /Do not repeat the same review via delegate/);
  assert.match(status.description, /running_in_background.*same turnId/);
  assert.ok(status.description.includes("waitTimeoutMs=" + status.inputSchema.properties.waitTimeoutMs.maximum));
  assert.match(status.description, /awaiting_approval.*pause polling.*ask the user.*antigravity_approval_respond/);
  assert.match(tool("turn_interrupt").description, /Elapsed time, silence and passing local tests do not justify cancellation/);
});

test("bundled reminders cover short continuations and edits without replaying input or triggering delegation", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "bridge hook test "));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const config = path.join(temp, "config.json");
  const plugin = JSON.parse(await readFile(path.join(root, "plugin.json")));
  const manifest = JSON.parse(await readFile(path.join(root, plugin.extensions["com.openai"].hooks)));
  assert.deepEqual(Object.keys(manifest.hooks).sort(), ["PostToolUse", "UserPromptSubmit"]);
  const prompt = { hook_event_name: "UserPromptSubmit", prompt: "可以做 0.8.1", transcript_path: "private transcript" };
  const patch = { hook_event_name: "PostToolUse", tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: private.ts\n+secret\n*** End Patch" } };
  function invoke(event, raw) {
    const [group] = manifest.hooks[event.hook_event_name];
    if (event.tool_name) assert.match(event.tool_name, new RegExp(group.matcher));
    const [handler] = group.hooks;
    assert.equal(handler.type, "command");
    assert.equal(handler.command, 'node "${PLUGIN_ROOT}/hooks/check.mjs"');
    const result = spawnSync(process.execPath, [path.join(root, "hooks/check.mjs")], {
      cwd: temp, env: { ...process.env, ANTIGRAVITY_BRIDGE_CONFIG: config, ANTIGRAVITY_BIN: fixture },
      input: raw ?? JSON.stringify(event), encoding: "utf8", timeout: handler.timeout * 1000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    if (!result.stdout) return "";
    const output = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(output), ["hookSpecificOutput"]);
    assert.equal(output.hookSpecificOutput.hookEventName, event.hook_event_name);
    assert.doesNotMatch(result.stdout, /可以做|private|secret|permissionDecision|decision":/);
    return output.hookSpecificOutput.additionalContext;
  }
  const planning = invoke(prompt);
  assert.ok(planning.length <= 400);
  assert.match(planning, /short follow-ups/);
  assert.match(planning, /before the first edit/);
  assert.match(planning, /diagnosis after two stalled rounds/);
  assert.match(planning, /independent review/);
  assert.match(planning, /implementation consent alone/i);
  assert.match(planning, /Skip routine/);
  const delivery = invoke(patch);
  assert.match(delivery, /before delivery/i);
  assert.match(delivery, /even after design/);
  assert.doesNotMatch(delivery, /diagnosis/);
  const design = invoke({ hook_event_name: "PostToolUse", tool_name: "update_plan",
    tool_input: { plan: [{ status: "in_progress" }] } });
  assert.doesNotMatch(design, /review|diagnosis/);
  for (const reminder of [planning, design, delivery]) {
    assert.match(reminder, /antigravity-collab/);
    assert.match(reminder, /Skip duplicate requests/);
    assert.match(reminder, /Wait for results/);
    assert.match(reminder, /authorized/i);
    assert.match(reminder, /ask once/i);
    assert.match(reminder, /declined/i);
  }
  assert.ok(design.length <= 230 && delivery.length <= 230);
  assert.equal(invoke(prompt, "{"), "");
  await writeFile(config, '{"collaboration":"on-request"}');
  assert.equal(invoke(prompt), "");
  assert.equal(invoke(patch), "");
  await writeFile(config, "{");
  assert.equal(invoke(prompt), "");
  assert.deepEqual(await readdir(temp), ["config.json"]);
});

test("checkpoints distinguish plan phases, skip documentation patches and ignore unrelated events", () => {
  const after = (tool_name, tool_input) => checkpoint({ hook_event_name: "PostToolUse", tool_name, tool_input });
  const plan = (...statuses) => after("update_plan", { plan: statuses.map((status) => ({ status })) });
  assert.match(plan("in_progress", "pending").hookSpecificOutput.additionalContext, /design input/);
  assert.equal(plan("completed", "in_progress"), undefined);
  assert.match(plan("completed", "completed").hookSpecificOutput.additionalContext, /independent review/);
  assert.equal(plan(), undefined);
  assert.equal(plan("pending", "pending"), undefined);
  assert.equal(plan("unknown"), undefined);
  assert.equal(after("apply_patch", { command: "*** Update File: docs/a.md\n*** Add File: notes.txt" }), undefined);
  assert.ok(after("apply_patch", { command: "*** Update File: docs/a.md\n*** Move to: app.js" }));
  assert.equal(after("Bash", { command: "git status" }), undefined);
  assert.equal(checkpoint({ hook_event_name: "UserPromptSubmit", agent_id: "sub", prompt: "review" }), undefined);
  assert.equal(checkpoint({ hook_event_name: "Stop" }), undefined);
});

test("skip failed or test-only patches while retaining mixed edits and moves in either direction", () => {
  const patch = (command, tool_response) => checkpoint({
    hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { command }, tool_response,
  });
  const tests = "*** Add File: src/app.spec.ts\n*** Update File: test/plugin.test.mjs\n*** Delete File: docs/x.md";
  assert.equal(patch(tests), undefined);
  assert.equal(patch("*** Update File: src/app.ts", { success: false }), undefined);
  assert.ok(patch(tests + "\n*** Update File: src/app.ts"));
  assert.ok(patch("*** Update File: docs/x.txt\n*** Move to: src/app.js"));
  assert.ok(patch("*** Update File: src/app.js\n*** Move to: test/app.test.js"));
  assert.ok(patch("*** Update File: src/contest.js"));
  assert.ok(patch("*** Update File: src/app.test.js\n*** Update File: .github/workflows/test.yml"));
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

test("historical fork provenance survives restart without storing quota or session reports", async (t) => {
  const { call, cwd, rpc } = await startPlugin(t);
  await call("usage", {}, "CWD_REQUIRED");
  const first = await call("review_start");
  const branch = await call("delegate", {
    sessionId: first.sessionId, mode: "fork", forkFromMessageId: first.lastAssistantMessageId, prompt: "alternative",
  });
  const report = await call("usage", { cwd, sessionId: branch.sessionId });
  assert.equal(report.sessionTokens, 12345);
  await rpc.stop();
  const next = await startPlugin(t, { reuse: cwd });
  const recovered = await next.call("turn_status", { turnId: branch.turnId });
  assert.equal(recovered.forkedFromMessageId, first.lastAssistantMessageId);
  assert.equal(recovered.forkedFromSessionId, first.sessionId);
  assert.equal(recovered.executionMode, "plan");
  const state = path.join(cwd, "state");
  const files = await readdir(state);
  assert.equal(files.length, 2);
  const contents = await Promise.all(files.map((file) => readFile(path.join(state, file), "utf8")));
  assert.doesNotMatch(contents.join(""), /usage|quota|sessionTokens|alternative/i);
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
