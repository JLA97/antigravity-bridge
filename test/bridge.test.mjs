import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readFrames } from "../lib/wire.mjs";
import { startRpc } from "./rpc-client.mjs";

const launcher = fileURLToPath(new URL("../bridge.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url));

async function withBridge(t) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-bridge-test-")));
  const cwd = path.join(temp, "allowed");
  const outside = path.join(temp, "outside");
  await Promise.all([mkdir(cwd), mkdir(outside)]);
  const server = startRpc(process.execPath, [launcher, "serve", "--root", cwd, "--agy", fixture], {
    env: { ...process.env, BRIDGE_TEST_FOREIGN: outside },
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
  assert.equal(names.length, 9);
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
  const partial = await call("delegate", { prompt: "incomplete" });
  assert.equal(partial.status, "incomplete");
  assert.equal(partial.stopReason, "max_tokens");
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
