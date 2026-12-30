import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BridgeError, readFrames } from "../lib/wire.mjs";
import { AntigravityBridge } from "../lib/bridge.mjs";
import { appendText, createLog } from "../lib/session-log.mjs";
import { QuotaCache, usageSnapshot } from "../lib/usage.mjs";
import { startRpc } from "./rpc-client.mjs";

const launcher = fileURLToPath(new URL("../bridge.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url));

async function withBridge(t, env = {}) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-bridge-test-")));
  const cwd = path.join(temp, "allowed");
  const outside = path.join(temp, "outside");
  await Promise.all([mkdir(cwd), mkdir(outside)]);
  const server = startRpc(process.execPath, [launcher, "serve", "--root", cwd, "--agy", fixture], {
    env: { ...process.env, BRIDGE_TEST_FOREIGN: outside, ...env },
  });
  t.after(async () => {
    await server.stop();
    await rm(temp, { recursive: true, force: true });
  });
  const init = await server.request("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
  });
  assert.equal(init.protocolVersion, "2025-11-25");
  const names = (await server.request("tools/list")).tools.map(({ name }) => name);
  async function call(name, args = {}, expectedError) {
    const result = await server.request("tools/call", { name: "antigravity_" + name, arguments: args }, 7_000);
    const value = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), Boolean(expectedError), JSON.stringify(value));
    if (expectedError) assert.equal(value.error.code, expectedError);
    return value;
  }
  return { cwd, outside, names, call };
}

test("stdio discovery, strict tool arguments, and scoped canonical workspaces", async (t) => {
  const { cwd, outside, names, call } = await withBridge(t);
  assert.ok(names.includes("antigravity_session_options"));
  assert.ok(names.includes("antigravity_usage"));
  assert.ok(names.includes("antigravity_turn_list"));
  await symlink(outside, path.join(cwd, "escape"), "dir");
  await call("delegate", { prompt: "task", cwd: path.join(cwd, "escape") }, "CWD_OUTSIDE_ROOTS");
  await call("delegate", { prompt: "task", additionalDirectories: [outside] }, "CWD_OUTSIDE_ROOTS");
  await call("delegate", { prompt: "task", mode: "resume" }, "INVALID_INPUT");
  await call("delegate", { prompt: "task", options: {} }, "INVALID_INPUT");
  const list = await call("session_list");
  assert.deepEqual(list.sessions, []);
  await call("session_read", { sessionId: "foreign" }, "SESSION_NOT_FOUND");
  const capabilities = await call("capabilities");
  assert.deepEqual(capabilities.roots, [cwd]);
  assert.equal(capabilities.session.close, true);
  assert.equal(capabilities.session.forkFromMessageId, true);
  assert.equal(capabilities.prompt.audio, true);
  assert.equal(capabilities.prompt.embeddedContext, true);
  assert.equal(capabilities.mcp.http, true);
  assert.equal(capabilities.turnUsage, true);
  assert.deepEqual((await call("session_options")).availableCommands, ["model", "usage"]);
});

test("account usage coalesces requests, caches successful quotas and supports explicit refresh", async (t) => {
  const { cwd, outside, call } = await withBridge(t);
  await call("usage", { cwd: outside }, "CWD_OUTSIDE_ROOTS");
  await call("usage", { refresh: "false" }, "INVALID_INPUT");
  const [a, b] = await Promise.all([call("usage"), call("usage")]);
  assert.equal(a.source, "account");
  assert.equal(a.quotaFetchedAt, b.quotaFetchedAt);
  assert.equal(a.quota[0].remainingRatio, 0.75);
  assert.equal(a.quota[0].resetAt, "2026-12-16T02:00:00Z");
  assert.equal(a.quota[1].remainingRatio, 0);
  assert.equal(a.quota[1].resetAt, null);
  assert.doesNotMatch(JSON.stringify(a), /private CLI/);
  assert.equal((await call("usage")).quotaCached, true);
  assert.equal((await call("usage", { refresh: true })).quotaCached, false);
  assert.equal(await readFile(path.join(cwd, ".quota-queries"), "utf8"), "qq");
  assert.deepEqual((await call("turn_list")).turns, []);
  const cli = spawnSync(process.execPath, [launcher, "call", "antigravity_usage", "--root", cwd, "--agy", fixture], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).quota, a.quota);
});

test("refresh starts a new quota query even if the previous account's request is still running", async (t) => {
  const { cwd } = await withBridge(t);
  const cache = new QuotaCache();
  t.after(() => cache.close());
  const first = cache.read(fixture, cwd);
  const refreshed = cache.read(fixture, cwd, true);
  const [, latest] = await Promise.all([first, refreshed]);
  assert.equal(await readFile(path.join(cwd, ".quota-queries"), "utf8"), "qq");
  assert.equal((await cache.read(fixture, cwd)).quota, latest.quota);
});

test("usage timeouts abort the worker without masking the failure or leaking the session lock", async (t) => {
  const bridge = new AntigravityBridge({ roots: [process.cwd()] });
  t.after(() => bridge.close());
  const methods = [];
  const client = {
    capabilities: { sessionCapabilities: { resume: {}, close: {} } },
    availableCommands: async () => ["usage"],
    async request(method) {
      methods.push(method);
      if (method === "session/resume") return {};
      if (method === "session/prompt") throw new BridgeError("ACP_TIMEOUT", "Prompt timed out");
      throw new BridgeError("ACP_RPC_ERROR", "Cannot close an active session");
    },
    close() { this.closed = true; },
  };
  bridge.connect = async () => client;
  bridge.remember("idle", bridge.roots[0]);
  await assert.rejects(bridge.usage({ sessionId: "idle" }), { code: "ACP_TIMEOUT" });
  assert.deepEqual(methods, ["session/resume", "session/prompt"]);
  assert.equal(client.closed, true);
  assert.equal(bridge.locks.size, 0);
  assert.equal(bridge.loadedSessions.size, 0);
});

test("idle /usage waits for a matching advertisement, isolates report chunks and leaves history intact", async (t) => {
  for (const kind of ["structured", "text"]) {
    const { call, cwd } = await withBridge(t, { BRIDGE_TEST_USAGE: kind });
    await call("usage", { sessionId: "foreign" }, "SESSION_NOT_FOUND");
    const { sessionId } = await call("delegate", { prompt: "one" });
    const before = await call("session_read", { sessionId });
    const usage = await call("usage", { sessionId });
    assert.equal(usage.source, "session");
    const used = kind === "text" ? 32 : 33;
    assert.equal(usage.contextSource, kind === "text" ? "report" : "usage_update");
    assert.deepEqual(usage.context, { used, size: 128, ratio: used / 128 });
    assert.equal(usage.sessionTokens, 12345);
    assert.equal(usage.quota.length, 2);
    assert.doesNotMatch(JSON.stringify(usage), /private quota/);
    assert.equal(await readFile(path.join(cwd, ".usage-queries"), "utf8"), "u");
    assert.deepEqual(await call("session_read", { sessionId }), before);
    assert.equal((await call("turn_list")).turns.length, 1);
  }
});

test("a changed report format or unsafe count leaves missing usage null, including when quota text contains numbers", () => {
  const empty = { context: null, contextSource: null, sessionTokens: null };
  assert.deepEqual(usageSnapshot(null, "### Quota\n- Total tokens: 1"), empty);
  assert.deepEqual(usageSnapshot(null, "### Session\n- Total tokens: 1.25M"), empty);
  assert.deepEqual(usageSnapshot(null, "### Session\n- Total tokens: 999999999999999999999"), empty);
  assert.equal(usageSnapshot(null, "### Session\r\n- Total tokens: 0\r\n").sessionTokens, 0);
});

test("live usage cannot steer a pending turn, resolve approvals or masquerade as cumulative tokens", async (t) => {
  const { call, cwd } = await withBridge(t);
  const waiting = await call("delegate", { prompt: "evidence" });
  assert.equal(waiting.tokenUsage.totalTokens, 20);
  const usage = await call("usage", { sessionId: waiting.sessionId });
  assert.equal(usage.source, "live");
  assert.equal(usage.turnId, waiting.turnId);
  assert.equal(usage.context.ratio, 0.25);
  assert.equal(usage.sessionTokens, null);
  assert.deepEqual((await call("pending_approvals")).approvals, waiting.pendingApprovals);
  const after = await call("turn_status", { turnId: waiting.turnId });
  assert.equal(after.cursor, waiting.cursor);
  await assert.rejects(readFile(path.join(cwd, ".usage-queries")), { code: "ENOENT" });
  await call("turn_interrupt", { turnId: waiting.turnId });
});

test("command discovery stops when its ACP worker disconnects", async (t) => {
  const { call } = await withBridge(t, { BRIDGE_TEST_NO_USAGE: "disconnect" });
  await call("session_options", {}, "ACP_DISCONNECTED");
});

test("an unavailable /usage command never becomes a model prompt and releases its session lock", async (t) => {
  for (const value of ["unavailable", "missing"]) {
    const { cwd, call } = await withBridge(t, { BRIDGE_TEST_NO_USAGE: value });
    const { sessionId } = await call("delegate", { prompt: "task" });
    await call("usage", { sessionId }, "USAGE_UNAVAILABLE");
    await assert.rejects(readFile(path.join(cwd, ".usage-queries")), { code: "ENOENT" });
    assert.equal((await call("session_read", { sessionId })).messages.length, 2);
  }
});

test("unexpected tools, permission requests and cancelled usage probes fail without leaking state", async (t) => {
  for (const kind of ["tool", "permission", "cancel"]) {
    const { call } = await withBridge(t, { BRIDGE_TEST_USAGE: kind });
    const { sessionId } = await call("delegate", { prompt: "task" });
    await call("usage", { sessionId }, kind === "cancel" ? "USAGE_INCOMPLETE" : "USAGE_PROBE_BLOCKED");
    assert.deepEqual((await call("pending_approvals")).approvals, []);
    assert.equal((await call("session_read", { sessionId })).messages.length, 2);
  }
});

test("quota errors stay private, are retryable, and don't discard session usage", async (t) => {
  for (const failure of ["malformed", "exit"]) {
    const { cwd, call } = await withBridge(t, { BRIDGE_TEST_QUOTA_ERROR: failure });
    const error = await call("usage", {}, "QUOTA_UNAVAILABLE");
    assert.doesNotMatch(error.error.message, /private CLI/);
    const { sessionId } = await call("delegate", { prompt: "task" });
    const report = await call("usage", { sessionId });
    assert.equal(report.quota, null);
    assert.equal(report.quotaError.code, "QUOTA_UNAVAILABLE");
    assert.equal(report.sessionTokens, 12345);
    assert.equal(await readFile(path.join(cwd, ".quota-queries"), "utf8"), "qq");
  }
});

test("a turn runs in the background and a saved session can be reopened, read and resumed", async (t) => {
  const { call } = await withBridge(t);
  const started = await call("delegate", { prompt: "尝试委托", model: "known-model", waitTimeoutMs: 0 });
  assert.equal(started.status, "running_in_background");
  const first = await call("turn_status", { turnId: started.turnId, waitTimeoutMs: 4_000 });
  assert.equal(first.status, "completed");
  assert.equal(first.response, "default/known-model: 尝试委托");
  assert.equal(first.stopReason, "end_turn");
  const list = await call("session_list", { searchTerm: "BridGe" });
  assert.deepEqual(list.sessions.map(({ sessionId }) => sessionId), [first.sessionId]);
  const history = await call("session_read", { sessionId: first.sessionId, messageLimit: 1 });
  assert.equal(history.source, "replayed");
  assert.equal(history.truncated, true);
  assert.deepEqual(history.messages.map(({ role, text }) => [role, text]), [["assistant", first.response]]);
  const resumed = await call("delegate", { mode: "resume", sessionId: first.sessionId, prompt: "follow-up" });
  assert.equal(resumed.sessionId, first.sessionId);
  assert.equal(resumed.response, "default/known-model: follow-up");
});

test("permissions wait for an explicit one-time decision and a session cannot run two turns at once", async (t) => {
  const { call } = await withBridge(t);
  const waiting = await call("delegate", { prompt: "approval" });
  assert.equal(waiting.status, "awaiting_approval");
  const [approval] = waiting.pendingApprovals;
  assert.deepEqual(approval.options.map(({ kind }) => kind), ["allow_once", "reject_once"]);
  assert.equal(approval.toolCall.input.file, "output.txt");
  assert.equal((await call("pending_approvals", { turnId: waiting.turnId })).approvals[0].approvalId, approval.approvalId);
  await call("delegate", { mode: "resume", sessionId: waiting.sessionId, prompt: "double send" }, "SESSION_BUSY");
  const finished = await call("approval_respond", { approvalId: approval.approvalId, decision: "reject" });
  assert.equal(finished.response, "permission:reject-fixture");
  await call("approval_respond", { approvalId: approval.approvalId, decision: "approve" }, "APPROVAL_NOT_FOUND");
});

test("interrupt sends ACP cancellation and settles a pending permission", async (t) => {
  const { call } = await withBridge(t);
  const started = await call("delegate", { prompt: "cancel" });
  assert.equal(started.status, "awaiting_approval");
  const stopped = await call("turn_interrupt", { turnId: started.turnId, waitTimeoutMs: 4_000 });
  assert.equal(stopped.status, "interrupted");
  assert.equal(stopped.stopReason, "cancelled");
  assert.equal(stopped.toolCalls[0].status, "cancelled");
  assert.deepEqual(stopped.pendingApprovals, []);
  const resumed = await call("delegate", { prompt: "next", mode: "resume", sessionId: started.sessionId });
  assert.equal(resumed.status, "completed");
});

test("review uses plan mode and an incomplete ACP response is reported as incomplete", async (t) => {
  const { call } = await withBridge(t);
  await call("review_start", { targetType: "commit", ref: "--help" }, "INVALID_INPUT");
  const review = await call("review_start", { targetType: "baseBranch", ref: "main" });
  assert.match(review.response, /^plan\//);
  assert.match(review.response, /merge base with "main"/);
  assert.match(review.response, /independent/i);
  assert.match(review.response, /unverified/i);
  assert.match(review.response, /\n\nPerform a code review/);
  assert.match(review.response, /skip unrelated pre-existing debt/i);
  assert.match(review.response, /explicitly requested refactor or broader review scope/i);
  assert.doesNotMatch(review.response, /\\n\\n/);
  const refactorReview = await call("review_start", {
    targetType: "custom",
    instructions: "Explicit refactor audit of auth module",
  });
  assert.match(refactorReview.response, /Follow the requested review scope below\./);
  assert.match(refactorReview.response, /Explicit refactor audit of auth module/);
  const recheck = await call("delegate", {
    mode: "resume",
    sessionId: review.sessionId,
    prompt: "Recheck only this incremental fix delta for finding #1.",
  });
  assert.equal(recheck.status, "completed");
  assert.equal(recheck.executionMode, "plan");
  assert.equal(recheck.purpose, "review");
  assert.match(recheck.response, /Recheck only this incremental fix delta for finding #1\./);
  assert.doesNotMatch(recheck.response, /Perform a code review/);
  const partial = await call("delegate", { prompt: "incomplete" });
  assert.equal(partial.status, "incomplete");
  assert.equal(partial.stopReason, "max_tokens");
});

test("design advice preserves the question, then accepts a candidate on the same protected session", async (t) => {
  const { call } = await withBridge(t);
  const question = "How can a payment API handle retries without double charges?";
  const first = await call("delegate", { purpose: "design", prompt: question });
  const candidate = "Evaluate Bluebird, which merges all equal amounts within eight seconds.";
  const next = await call("delegate", { mode: "resume", sessionId: first.sessionId, prompt: candidate });
  assert.equal(next.sessionId, first.sessionId);
  for (const turn of [first, next]) {
    assert.equal(turn.purpose, "design");
    assert.equal(turn.executionMode, "plan");
    assert.equal(turn.status, "completed");
    assert.match(turn.response, /independent/i);
    assert.match(turn.response, /unverified/i);
    assert.match(turn.response, /what could change/i);
  }
  // The fixture echoes the actual ACP input, including the advisory instructions.
  assert.ok(first.response.endsWith(question));
  assert.doesNotMatch(first.response, /Bluebird/);
  assert.ok(next.response.endsWith(candidate));
  assert.ok(!next.response.includes(question));
  const task = await call("delegate", { purpose: "implementation", prompt: "ordinary task" });
  const history = await call("session_read", { sessionId: task.sessionId });
  assert.equal(history.messages[0].text, "ordinary task");
});

test("a plan turn with no answer stays incomplete even when ACP reports end_turn", async (t) => {
  const { call } = await withBridge(t, { BRIDGE_TEST_SILENT_DENIAL: "1" });
  const empty = await call("delegate", { purpose: "diagnosis", prompt: "approval" });
  assert.equal(empty.stopReason, "end_turn");
  assert.equal(empty.status, "incomplete");
  assert.equal(empty.incompleteReason, "empty_response");
  assert.equal(empty.deniedPermissions, 1);
  assert.deepEqual(empty.lastDeniedPermission, {
    reason: "protected_plan", toolCallId: "edit-1", kind: "edit", title: "Write output.txt",
  });
  assert.deepEqual(empty.pendingApprovals, []);
  const next = await call("delegate", { mode: "resume", sessionId: empty.sessionId, prompt: "follow up" });
  const history = await call("session_read", { sessionId: empty.sessionId });
  assert.deepEqual(history.messages.map(m => m.role), ["user", "user", "assistant"]);
  assert.equal(next.status, "completed");
  const last = await call("turn_status", { turnId: next.turnId, sinceCursor: next.cursor });
  assert.equal(last.response, "");
  assert.equal(last.hasResponseText, true);
  assert.equal(last.status, "completed");
  assert.equal(last.incompleteReason, undefined);
});

test("empty advisory responses include whitespace and exclude tool-only implementation turns", async (t) => {
  const { call } = await withBridge(t);
  const review = await call("review_start", { instructions: "blank answer" });
  assert.equal(review.incompleteReason, "empty_response");
  assert.equal(review.hasResponseText, false);
  const design = await call("delegate", { purpose: "design", prompt: "empty answer" });
  assert.equal(design.status, "incomplete");
  const implementation = await call("delegate", { prompt: "empty answer" });
  assert.equal(implementation.status, "completed");
  assert.equal(implementation.hasResponseText, false);
  const unsupported = await call("delegate", { prompt: "unsupported options" });
  assert.equal(unsupported.response, "permission:cancelled");
  assert.equal(unsupported.lastDeniedPermission.reason, "no_one_time_option");
  assert.deepEqual(unsupported.pendingApprovals, []);
  const protectedTurn = await call("delegate", { purpose: "design", prompt: "unsupported options" });
  assert.equal(protectedTurn.lastDeniedPermission.reason, "protected_plan");
});

test("live resume and fork distinguish the current turn from ACP replay", async (t) => {
  const { call } = await withBridge(t);
  const { sessionId } = await call("delegate", { prompt: "original" });
  for (const mode of ["resume", "fork"]) {
    const waiting = await call("delegate", { mode, sessionId, prompt: "approval" });
    const live = await call("session_read", { sessionId: waiting.sessionId });
    assert.equal(live.source, "live");
    assert.equal(live.historyScope, "current_turn");
    assert.equal(live.truncated, true);
    assert.equal(live.messages.length, 1);
    await call("turn_interrupt", { turnId: waiting.turnId });
    const replay = await call("session_read", { sessionId: waiting.sessionId });
    assert.equal(replay.historyScope, "session");
    assert.equal(replay.messages[0].text, "original");
    assert.equal(replay.truncated, false);
  }
});

test("resume via session/load includes prior tool evidence only in session history", async (t) => {
  const { call } = await withBridge(t, { BRIDGE_TEST_LEGACY: "1" });
  const first = await call("delegate", { prompt: "approval" });
  await call("approval_respond", { approvalId: first.pendingApprovals[0].approvalId, decision: "reject" });
  const active = await call("delegate", { mode: "resume", sessionId: first.sessionId, prompt: "approval" });
  const live = await call("session_read", { sessionId: first.sessionId });
  assert.equal(live.historyScope, "session");
  assert.equal(live.truncated, false);
  assert.deepEqual(live.toolCalls, [...first.toolCalls, ...active.toolCalls]);
  assert.equal(active.toolCalls.length, 1);
  await call("turn_interrupt", { turnId: active.turnId });
});

test("history groups ACP chunks by messageId and keeps assistant text together across tools", () => {
  const log = createLog();
  appendText(log, "user", "one");
  appendText(log, "user", " more");
  appendText(log, "assistant", "two", { messageId: "a" });
  appendText(log, "assistant", " chunks", { messageId: "a" });
  appendText(log, "assistant", "three", { messageId: "b" });
  assert.deepEqual(log.messages.map(m => m.text), ["one more", "two chunks", "three"]);
  for (let i = 0; i < 40; i++) {
    log.afterTool = true;
    appendText(log, "assistant", "x");
  }
  assert.equal(log.messages.at(-1).text, "x".repeat(40));
  assert.equal(log.truncated, false);
});

test("reviews pass additional directories through ACP with the usual workspace checks", async (t) => {
  const { call, cwd, outside } = await withBridge(t);
  const extra = path.join(cwd, "other");
  await mkdir(extra);
  const review = await call("review_start", { instructions: "workspace", additionalDirectories: [extra] });
  assert.equal(review.executionMode, "plan");
  assert.deepEqual(JSON.parse(review.response), { cwd, additionalDirectories: [extra] });
  await call("review_start", { additionalDirectories: [outside] }, "CWD_OUTSIDE_ROOTS");
  const legacy = await withBridge(t, { BRIDGE_TEST_LEGACY: "1" });
  const failed = await legacy.call("review_start", { additionalDirectories: [legacy.cwd] });
  assert.equal(failed.error.code, "ADDITIONAL_DIRECTORIES_UNSUPPORTED");
});

test("a disconnected ACP process fails its turn and reconnects for the next new turn", async (t) => {
  const { call } = await withBridge(t);
  const failed = await call("delegate", { prompt: "disconnect" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "ACP_DISCONNECTED");
  const fresh = await call("delegate", { prompt: "after reconnect" });
  assert.equal(fresh.status, "completed");
});

test("one-shot CLI returns JSON in a non-interactive pipeline", () => {
  const result = spawnSync(process.execPath, [launcher, "call", "antigravity_capabilities", "--agy", fixture, "--stdin"], {
    input: "{}\n", encoding: "utf8", timeout: 6_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).protocolVersion, 1);
  const rejected = spawnSync(process.execPath, [launcher, "serve"], { encoding: "utf8", timeout: 6_000 });
  assert.equal(rejected.status, 2);
  assert.equal(JSON.parse(rejected.stderr).error.code, "INVALID_INPUT");
  assert.equal(rejected.stdout, "");
});

test("JSON line framing preserves UTF-8 split across chunks", () => {
  const stream = new PassThrough();
  const received = [];
  readFrames(stream, (value) => received.push(value), assert.fail, assert.fail);
  const value = Buffer.from('{"text":"代理"}\n');
  stream.write(value.subarray(0, 10));
  stream.end(value.subarray(10));
  assert.deepEqual(received, [{ text: "代理" }]);
});

test("new model choices replace effort options, unsupported requests fail before the prompt", async (t) => {
  const { call } = await withBridge(t, { BRIDGE_TEST_CONFIG_MODE: "1" });
  const options = await call("session_options", { model: "known-model" });
  assert.equal(options.model.value, "known-model");
  assert.deepEqual(options.effort.choices, [{ value: "high" }]);
  assert.deepEqual((await call("turn_list")).turns, []);
  const task = { prompt: "one", model: "known-model", effort: "high" };
  const result = await call("delegate", task);
  assert.equal(result.status, "completed");
  assert.equal(result.executionMode, "default");
  assert.equal(result.model, task.model);
  assert.equal(result.effort, task.effort);
  assert.equal(result.tokenUsage, null);
  for (const settings of [{ model: "unknown" }, { effort: "low" }]) {
    const failed = await call("delegate", { ...task, ...settings });
    assert.equal(failed.error.code, "CONFIG_UNSUPPORTED");
    assert.equal(failed.response, "");
  }
});

test("historical forks include the selected reply, exclude later turns and keep the source protected", async (t) => {
  const { call } = await withBridge(t);
  const first = await call("review_start");
  const { sessionId } = first;
  const later = await call("delegate", { mode: "resume", sessionId, prompt: "later turn" });
  const original = await call("session_read", { sessionId });
  const forkFromMessageId = original.messages[1].messageId;
  assert.ok(forkFromMessageId);
  assert.equal(first.lastAssistantMessageId, forkFromMessageId);
  assert.notEqual(later.lastAssistantMessageId, forkFromMessageId);
  const args = { prompt: "branch", forkFromMessageId };
  await call("delegate", args, "INVALID_INPUT");
  await call("delegate", { ...args, sessionId, mode: "resume" }, "INVALID_INPUT");
  const fork = { ...args, sessionId, mode: "fork" };
  await call("delegate", { ...fork, executionMode: "auto" }, "PROTECTED_SESSION");
  const failed = await call("delegate", { ...fork, forkFromMessageId: "wrong" });
  assert.equal(failed.error.code, "INVALID_FORK_MESSAGE_ID");
  assert.equal(failed.sessionId, null);
  const child = await call("delegate", fork);
  assert.equal(child.forkedFromMessageId, forkFromMessageId);
  assert.equal(child.forkedFromSessionId, sessionId);
  assert.equal(child.executionMode, "plan");
  const branch = await call("session_read", { sessionId: child.sessionId });
  assert.equal(branch.messages.length, 4);
  assert.deepEqual(branch.messages.slice(0, 2), original.messages.slice(0, 2));
  assert.ok(branch.messages[2].text.endsWith("branch"));
  assert.deepEqual(await call("session_read", { sessionId }), original);
});

test("a server that could silently ignore a fork point cannot branch at the wrong turn", async (t) => {
  const { call } = await withBridge(t, { BRIDGE_TEST_VERSION: "1.5.25" });
  assert.equal((await call("capabilities")).session.forkFromMessageId, false);
  const first = await call("delegate", { prompt: "source" });
  const result = await call("delegate", {
    prompt: "branch", sessionId: first.sessionId, mode: "fork", forkFromMessageId: first.lastAssistantMessageId,
  });
  assert.equal(result.error.code, "FORK_POINT_UNSUPPORTED");
  assert.equal((await call("session_list")).sessions.length, 1);
});

test("fork inherits context, but later messages stay separate and advisory restrictions follow both branches", async (t) => {
  const { call } = await withBridge(t);
  const first = await call("review_start");
  const child = await call("delegate", { prompt: "independent branch", mode: "fork", sessionId: first.sessionId });
  assert.equal(child.status, "completed");
  assert.notEqual(child.sessionId, first.sessionId);
  assert.equal(child.forkedFromSessionId, first.sessionId);
  assert.equal(child.executionMode, "plan");
  assert.equal(child.purpose, "review");
  const original = await call("session_read", { sessionId: first.sessionId });
  const branch = await call("session_read", { sessionId: child.sessionId });
  assert.deepEqual(branch.messages.slice(0, 2), original.messages);
  assert.equal(branch.messages.length, 4);
  for (const sessionId of [first.sessionId, child.sessionId]) {
    const followup = { sessionId, mode: "resume", prompt: "approval" };
    await call("delegate", { ...followup, executionMode: "auto" }, "PROTECTED_SESSION");
    await call("delegate", { ...followup, purpose: "implementation" }, "PROTECTED_SESSION");
    const done = await call("delegate", followup);
    assert.equal(done.executionMode, "plan");
    assert.equal(done.deniedPermissions, 1);
    assert.equal(done.response, "permission:reject-fixture");
  }
});

test("ACP image content is scoped to the current turn and bounded by type, count and total size", async (t) => {
  const { call, cwd, outside } = await withBridge(t);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const image = path.join(cwd, "pixel.png");
  await writeFile(image, png);
  const task = { prompt: "picture", images: [image] };
  const result = await call("delegate", task);
  assert.equal(result.response, "image/image/png/" + png.toString("base64").length);
  await call("delegate", { ...task, images: Array(5).fill(image) }, "INVALID_INPUT");
  const external = path.join(outside, "escape.png");
  await writeFile(external, png);
  const link = path.join(cwd, "link.png");
  await symlink(external, link);
  await call("delegate", { ...task, images: [link] }, "IMAGE_OUTSIDE_WORKSPACE");
  await writeFile(image, "plain text");
  await call("delegate", task, "INVALID_IMAGE");
  await writeFile(image, Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]));
  await call("delegate", task, "IMAGE_TOO_LARGE");
});

test("legacy agents reject fork and images without silently downgrading", async (t) => {
  const { call, cwd } = await withBridge(t, { BRIDGE_TEST_LEGACY: "1" });
  const capabilities = await call("capabilities");
  assert.equal(capabilities.session.fork, false);
  assert.equal(capabilities.prompt.image, false);
  const original = await call("delegate", { prompt: "one" });
  const fork = await call("delegate", { prompt: "two", sessionId: original.sessionId, mode: "fork" });
  assert.equal(fork.error.code, "SESSION_FORK_UNSUPPORTED");
  const image = path.join(cwd, "a.png");
  await writeFile(image, Buffer.from("89504e470d0a1a0a", "hex"));
  const failed = await call("delegate", { prompt: "picture", images: [image] });
  assert.equal(failed.error.code, "IMAGES_UNSUPPORTED");
  assert.equal(failed.sessionId, null);
});

test("cursor polling returns only new evidence, always includes approvals and keeps the final verdict", async (t) => {
  const { call } = await withBridge(t);
  const waiting = await call("delegate", { prompt: "evidence" });
  assert.equal(waiting.status, "awaiting_approval");
  assert.equal(waiting.commands[0].command, "npm test");
  assert.equal(waiting.commands[0].exitCode, 0);
  assert.equal(waiting.fileChanges[0].diffPreview[0].after, "b");
  assert.equal(waiting.tokenUsage.contextUsageRatio, 0.25);
  assert.equal(waiting.plan[0].content, "Test");
  const args = { turnId: waiting.turnId, sinceCursor: waiting.cursor };
  const poll = await call("turn_status", args);
  assert.equal(poll.response, "");
  assert.equal(poll.incremental, true);
  assert.equal(poll.plan, undefined);
  assert.deepEqual(poll.commands, []);
  assert.deepEqual(poll.toolCalls, []);
  const [{ approvalId }] = poll.pendingApprovals;
  await call("approval_respond", { approvalId, decision: "reject" });
  const done = await call("turn_status", args);
  assert.equal(done.status, "completed");
  assert.equal(done.response, "permission:reject-fixture");
  assert.equal(done.tokenUsage.totalTokens, 35);
  assert.equal(done.tokenUsage.used, 50);
  assert.deepEqual(done.pendingApprovals, []);
  assert.equal((await call("turn_status", { turnId: waiting.turnId })).response, waiting.response + done.response);

  const long = await call("delegate", { prompt: "long", waitTimeoutMs: 0 });
  const { turnId } = long;
  await call("turn_status", { turnId });
  const truncated = await call("turn_status", { turnId, sinceCursor: long.cursor });
  assert.equal(truncated.cursorReset, true);
  assert.equal(truncated.incremental, false);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.response.length, 48000);
  assert.match(truncated.response, /verdict$/);
  await call("turn_status", { ...args, turnId }, "INVALID_CURSOR");
});

test("separate workers survive peer disconnect, overlapping writes and busy forks are rejected", async (t) => {
  const { call, cwd } = await withBridge(t);
  const a = path.join(cwd, "a");
  const b = path.join(cwd, "b");
  await Promise.all([mkdir(a), mkdir(b)]);
  const waiting = await call("delegate", { cwd: a, prompt: "approval" });
  await call("delegate", { cwd: a, prompt: "new", mode: "fork", sessionId: waiting.sessionId }, "SESSION_BUSY");
  await call("delegate", { cwd, prompt: "new" }, "WORKSPACE_BUSY");
  await call("delegate", { cwd: b, additionalDirectories: [a], prompt: "new" }, "WORKSPACE_BUSY");
  const peer = await call("delegate", { cwd: b, prompt: "disconnect" });
  assert.equal(peer.error.code, "ACP_DISCONNECTED");
  const list = await call("turn_list", { cwd: a });
  assert.equal(list.turns.length, 1);
  assert.equal(list.turns[0].status, "awaiting_approval");
  const stopped = await call("turn_interrupt", { turnId: waiting.turnId });
  assert.equal(stopped.status, "interrupted");
  const wrong = await call("delegate", { cwd: b, mode: "resume", sessionId: waiting.sessionId, prompt: "test" });
  assert.equal(wrong.error.code, "SESSION_CWD_MISMATCH");
});

test("interrupt while session/new is stalled closes its own worker immediately", async (t) => {
  const { call } = await withBridge(t, { BRIDGE_TEST_STALL_OPEN: "1" });
  const task = await call("delegate", { prompt: "never sent", waitTimeoutMs: 150 });
  assert.equal(task.status, "running_in_background");
  const stopped = await call("turn_interrupt", { turnId: task.turnId, waitTimeoutMs: 1500 });
  assert.equal(stopped.status, "interrupted");
  assert.equal(stopped.stopReason, "not_started");
  assert.equal(stopped.sessionId, null);
});

test("a protected turn fails closed if the runtime reports a switch out of plan", async (t) => {
  const { call } = await withBridge(t, { BRIDGE_TEST_CONFIG_MODE: "1" });
  const result = await call("delegate", { purpose: "diagnosis", prompt: "unexpected mode change" });
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "MODE_CHANGED");
  await call("delegate", { mode: "resume", sessionId: result.sessionId, prompt: "edit", executionMode: "auto" }, "PROTECTED_SESSION");
});
