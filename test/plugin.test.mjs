import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { startRpc } from "./rpc-client.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url));

async function startPlugin(t, { configure, handleRequest, supportsForm = false, supportsAuto = true } = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-plugin-test-")));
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
    await rm(cwd, { recursive: true, force: true });
  });
  await rpc.request("initialize", {
    protocolVersion: "2025-11-25", capabilities: supportsForm ? { elicitation: { form: {} } } : {},
    clientInfo: { name: "plugin test", version: "1" },
  });
  rpc.notify("notifications/initialized");

  return {
    cwd, configPath,
    async call(tool, args = {}, error) {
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
  assert.deepEqual(await call("capabilities"), {
    configured: false, defaultExecutionMode: "auto", roots: [], configPath,
    setup: "Set roots to an array of absolute workspace directories, then restart Codex.",
  });
  await call("delegate", { prompt: "no granted workspace", cwd }, "ROOTS_NOT_CONFIGURED");
});

test("installed plugin uses auto for new and resumed turns and honors explicit modes", async (t) => {
  const { call } = await startPlugin(t, { configure: true });
  const first = await call("delegate", { prompt: "first" });
  assert.equal(first.executionMode, "auto");
  assert.match(first.response, /^auto\//);
  const explicit = await call("delegate", { mode: "resume", sessionId: first.sessionId, prompt: "second", executionMode: "default" });
  assert.equal(explicit.executionMode, "default");
  const resumed = await call("delegate", { mode: "resume", sessionId: first.sessionId, prompt: "third" });
  assert.equal(resumed.executionMode, "auto");
  assert.match(resumed.response, /^auto\//);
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
      return { action: "accept", content: { confirm } };
    },
  });
  const turn = await call("delegate", { prompt: "approval" });
  assert.equal(turn.status, "awaiting_approval");
  const [{ approvalId }] = turn.pendingApprovals;
  const request = { approvalId, decision: "approve" };
  await call("approval_respond", request, "CONFIRMATION_DECLINED");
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
