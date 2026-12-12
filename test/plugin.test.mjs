import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { startRpc } from "./rpc-client.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url));

async function startPlugin(t, { configure, handleRequest, supportsForm = false, supportsAuto = true, reuse } = {}) {
  const cwd = reuse ?? await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-plugin-test-")));
  const configPath = path.join(cwd, "config.json");
  if (configure) await writeFile(configPath, JSON.stringify({ roots: [cwd], agy: fixture }));

  const manifest = JSON.parse(await readFile(path.join(root, "mcp.json")));
  const entry = manifest.mcpServers.antigravity_bridge;
  assert.equal(entry.type, "stdio");
  const expand = (value) => value.replaceAll("${PLUGIN_ROOT}", root);
  const rpc = startRpc(entry.command, entry.args.map(expand), {
    cwd: expand(entry.cwd),
    env: {
      ...process.env, ANTIGRAVITY_BRIDGE_CONFIG: configPath,
      BRIDGE_TEST_INITIAL_MODE: "default", BRIDGE_TEST_AUTO_SUPPORTED: supportsAuto ? "1" : "0",
    },
    handleRequest,
  });
  t.after(async () => {
    await rpc.stop();
    if (!reuse) await rm(cwd, { recursive: true, force: true });
  });
  await rpc.request("initialize", {
    protocolVersion: "2025-11-25", capabilities: supportsForm ? { elicitation: { form: {} } } : {},
    clientInfo: { name: "plugin test", version: "1" },
  });
  rpc.notify("notifications/initialized");

  return {
    cwd, configPath, rpc,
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

test("plugin packaging resolves the public marketplace and starts without workspace grants", async (t) => {
  const marketplace = JSON.parse(await readFile(path.join(root, ".agents/plugins/marketplace.json")));
  const [{ name, source }] = marketplace.plugins;
  const manifest = JSON.parse(await readFile(path.join(root, source.path, "plugin.json")));
  assert.equal(manifest.name, name);
  const { version } = JSON.parse(await readFile(path.join(root, "package.json")));
  assert.equal(manifest.version, version);
  assert.equal(manifest.extensions["com.openai"].requires_local_executor, true);
  const { call, cwd, configPath } = await startPlugin(t);
  const empty = await call("capabilities");
  assert.equal(empty.configured, false);
  assert.equal(empty.configPath, configPath);
  assert.deepEqual(empty.roots, []);
  await call("delegate", { prompt: "no granted workspace", cwd }, "ROOTS_NOT_CONFIGURED");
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

test("plugin requires an explicit cwd, reloads root changes and tolerates removed worktrees", async (t) => {
  const { call, cwd, configPath, rpc } = await startPlugin(t);
  const { tools } = await rpc.request("tools/list");
  assert.ok(tools.find((tool) => tool.name === "antigravity_delegate").inputSchema.required.includes("cwd"));
  const project = path.join(cwd, "project");
  const stale = path.join(cwd, "deleted");
  await mkdir(project);
  await writeFile(configPath, JSON.stringify({ roots: [stale, project], agy: fixture }));
  const checked = await call("capabilities", { cwd: project });
  assert.deepEqual(checked.roots, [project]);
  assert.deepEqual(checked.unavailableRoots, [stale]);
  await call("delegate", { cwd: undefined, prompt: "wrong" }, "CWD_REQUIRED");
  await call("delegate", { cwd, prompt: "wrong" }, "CWD_OUTSIDE_ROOTS");
  const task = await call("delegate", { cwd: project, prompt: "task" });
  assert.equal(task.cwd, project);
  await writeFile(configPath, JSON.stringify({ roots: [], agy: fixture }));
  await call("delegate", { cwd: project, prompt: "new" }, "ROOTS_NOT_CONFIGURED");
  await call("turn_status", { turnId: task.turnId }, "ROOTS_NOT_CONFIGURED");
});

test("worktree parents allow only registered checkouts of a trusted main repository", async (t) => {
  const { call, cwd, configPath } = await startPlugin(t);
  const main = path.join(cwd, "main");
  const parent = path.join(cwd, "checkouts");
  const linked = path.join(parent, "linked project");
  const other = path.join(parent, "unrelated");
  await mkdir(linked, { recursive: true });
  await mkdir(other);
  execFileSync("git", ["init", "--quiet", main]);
  // Model a Git registration without checking out this repository or touching the user's worktrees.
  const metadata = path.join(main, ".git", "worktrees", "test");
  await mkdir(metadata, { recursive: true });
  await writeFile(path.join(metadata, "HEAD"), "ref: refs/heads/feature\n");
  await writeFile(path.join(metadata, "commondir"), "../..\n");
  await writeFile(path.join(metadata, "gitdir"), path.join(linked, ".git") + "\n");
  for (const target of [linked, other]) await writeFile(path.join(target, ".git"), "gitdir: " + metadata + "\n");
  const config = { roots: [main], agy: fixture };
  await writeFile(configPath, JSON.stringify(config));
  await call("capabilities", { cwd: linked }, "CWD_OUTSIDE_ROOTS");
  await writeFile(configPath, JSON.stringify({ ...config, worktreeParents: [parent] }));
  assert.equal((await call("capabilities", { cwd: linked })).cwd, linked);
  await call("capabilities", { cwd: other }, "CWD_OUTSIDE_ROOTS");
  await writeFile(path.join(linked, ".git"), "gitdir: /some/unregistered/repository\n");
  await call("capabilities", { cwd: linked }, "CWD_OUTSIDE_ROOTS");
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

test("a removed additional workspace blocks outstanding approvals, but the task can still be stopped", async (t) => {
  const { call, cwd, configPath } = await startPlugin(t, {
    configure: true, supportsForm: true,
    handleRequest: () => ({ action: "accept", content: { confirm: true } }),
  });
  const a = path.join(cwd, "a");
  const b = path.join(cwd, "b");
  await Promise.all([mkdir(a), mkdir(b)]);
  const turn = await call("delegate", { cwd: a, prompt: "approval", additionalDirectories: [b] });
  await writeFile(configPath, JSON.stringify({ roots: [a], agy: fixture }));
  const { approvalId } = turn.pendingApprovals[0];
  await call("approval_respond", { approvalId, decision: "approve" }, "CWD_OUTSIDE_ROOTS");
  await call("turn_status", { turnId: turn.turnId }, "CWD_OUTSIDE_ROOTS");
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
