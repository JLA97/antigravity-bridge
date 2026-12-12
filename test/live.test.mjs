import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { startRpc } from "./rpc-client.mjs";

const launcher = fileURLToPath(new URL("../bridge.mjs", import.meta.url));
const codex = process.env.ANTIGRAVITY_BRIDGE_CODEX_BIN || "codex";

// Exercise the checkout's actual plugin and skill without granting the user's
// regular plugin access to temporary directories or changing their marketplace.
async function installLocalPlugin(t, cwd) {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = path.join(home, "marketplace");
  await mkdir(source);
  const configPath = path.join(home, "bridge-config.json");
  await writeFile(configPath, JSON.stringify({ roots: [cwd] }));
  for (const entry of ["plugin.json", ".agents/plugins", "package.json", "lib", "skills", "bridge.mjs"]) {
    await cp(path.join(path.dirname(launcher), entry), path.join(source, entry), { recursive: true });
  }
  const manifest = JSON.parse(await readFile(new URL("../mcp.json", import.meta.url)));
  manifest.mcpServers.antigravity_bridge.env = { ANTIGRAVITY_BRIDGE_CONFIG: configPath };
  await writeFile(path.join(source, "mcp.json"), JSON.stringify(manifest));
  const env = { ...process.env, CODEX_HOME: home };
  const pluginId = "antigravity-bridge@antigravity-bridge";
  execFileSync(codex, ["plugin", "marketplace", "add", source], { cwd, env });
  execFileSync(codex, ["plugin", "add", pluginId], { cwd, env });
  return { pluginId, env };
}

test("Codex app-server calls the bridge over MCP and Antigravity executes and resumes a task", {
  skip: process.env.ANTIGRAVITY_BRIDGE_LIVE !== "1" && "set ANTIGRAVITY_BRIDGE_LIVE=1 to use the signed-in local agent",
  timeout: 255_000,
}, async (t) => {
  const selected = process.env.ANTIGRAVITY_BRIDGE_LIVE_PLUGIN;
  const workspace = process.env.ANTIGRAVITY_BRIDGE_LIVE_WORKSPACE || os.tmpdir();
  const cwd = await realpath(await mkdtemp(path.join(workspace, "antigravity-bridge-live-")));
  const { pluginId, env } = selected === "local"
    ? await installLocalPlugin(t, cwd) : { pluginId: selected, env: process.env };
  let server = "antigravity_bridge_e2e";
  let liveForms = 0;
  let expectedApprovalFile = "result.txt";
  const config = `mcp_servers={${server}={command=${JSON.stringify(process.execPath)},args=${JSON.stringify([launcher, "serve", "--root", cwd])},tool_timeout_sec=45}}`;
  const options = pluginId
    ? ["-c", "mcp_servers={}", "-c", "plugins={" + JSON.stringify(pluginId) + "={enabled=true}}"]
    : ["-c", config, "-c", "plugins={}"];
  const host = startRpc(codex, [
    ...options, "app-server", "--stdio",
  ], {
    cwd, env,
    handleRequest(message) {
      assert.ok(pluginId);
      assert.equal(message.method, "mcpServer/elicitation/request");
      assert.ok(message.params.message.includes(expectedApprovalFile));
      assert.equal(message.params.requestedSchema.properties.confirm.default, false);
      liveForms += 1;
      return { action: "accept", content: { confirm: true } };
    },
  });
  t.after(async () => {
    await host.stop();
    await rm(cwd, { recursive: true, force: true });
  });
  await host.request("initialize", {
    clientInfo: { name: "antigravity_bridge_e2e", version: "0.1.0" },
    capabilities: { experimentalApi: true },
  });
  host.notify("initialized");
  const { thread } = await host.request("thread/start", {
    cwd, ephemeral: true,
    ...(pluginId ? { approvalPolicy: "on-request", approvalsReviewer: "user" } : { approvalPolicy: "never" }),
  });
  const discovery = await host.request("mcpServerStatus/list", { threadId: thread.id, ...(pluginId ? {} : { serverName: server }) });
  const registration = discovery.data?.find((entry) => entry.tools?.antigravity_delegate);
  assert.ok(registration, "Codex must discover the delegation tool");
  if (pluginId) server = registration.name;
  if (selected === "local") {
    const skills = await host.request("skills/list", { cwds: [cwd], forceReload: true });
    assert.ok(skills.data.flatMap((entry) => entry.skills).some((skill) =>
      skill.pluginId === pluginId && skill.enabled && skill.name.endsWith("antigravity-collab")));
  }

  async function call(tool, args) {
    const result = await host.request("mcpServer/tool/call", {
      threadId: thread.id, server, tool, arguments: args,
    });
    const value = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), false, JSON.stringify(value));
    return value;
  }

  let liveApprovals = 0;
  async function finish(turn, expectedFile = "result.txt") {
    expectedApprovalFile = expectedFile;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (turn.status === "awaiting_approval") {
        for (const approval of turn.pendingApprovals) {
          assert.equal(approval.sessionId, turn.sessionId);
          // This test explicitly approves the single prepared write in its disposable workspace.
          assert.equal(approval.toolCall.kind, "edit");
          const operation = JSON.stringify(approval.toolCall);
          const allowedPaths = [expectedFile, "./" + expectedFile, path.join(cwd, expectedFile)];
          assert.ok(allowedPaths.some((item) => operation.includes(JSON.stringify(item))), operation);
          for (const item of approval.toolCall.paths ?? []) assert.ok(allowedPaths.includes(item), operation);
          liveApprovals += 1;
          turn = await call("antigravity_approval_respond", { approvalId: approval.approvalId, decision: "approve", waitTimeoutMs: 1_000 });
        }
      } else if (turn.status === "running_in_background") {
        turn = await call("antigravity_turn_status", { turnId: turn.turnId, waitTimeoutMs: 5_000 });
      } else {
        assert.equal(turn.status, "completed", JSON.stringify(turn));
        return turn;
      }
    }
    await call("antigravity_turn_interrupt", { turnId: turn.turnId, waitTimeoutMs: 0 });
    assert.fail("Antigravity exceeded the live test deadline.");
  }

  const capabilities = await call("antigravity_capabilities", { cwd });
  assert.equal(capabilities.protocolVersion, 1);
  assert.equal(capabilities.session.resume, true);
  if (selected === "local") {
    const choices = await call("antigravity_session_options", { cwd });
    assert.ok(choices.model?.value);
    assert.ok(choices.executionMode.choices.some((entry) => entry.value === "plan"));
  }
  const value = "bridge-indigo-641";
  await writeFile(path.join(cwd, "input.txt"), value + "\n");
  const initial = await call("antigravity_delegate", {
    cwd,
    executionMode: "default",
    prompt: "Read input.txt with the built-in file tool. Use the built-in file tool to create result.txt containing the same exact value with a final newline. Use only those files and no shell commands or other agents. After writing the file, reply with that value.",
    waitTimeoutMs: 0,
  });
  assert.equal(initial.status, "running_in_background");
  const first = await finish(initial);
  assert.ok(first.sessionId);
  assert.equal(first.executionMode, "default");
  assert.match(first.response, /bridge-indigo-641/);
  assert.equal(await readFile(path.join(cwd, "result.txt"), "utf8"), value + "\n");

  const list = await call("antigravity_session_list", { cwd });
  assert.ok(list.sessions.some((entry) => entry.sessionId === first.sessionId));

  const history = await call("antigravity_session_read", { cwd, sessionId: first.sessionId });
  assert.equal(history.source, "replayed");
  assert.ok(history.messages.some((message) => message.role === "assistant" && message.text.includes(value)));

  const firstApprovals = liveApprovals;
  const second = await finish(await call("antigravity_delegate", {
    cwd, mode: "resume", sessionId: first.sessionId,
    prompt: pluginId
      ? "Use your previous reply to create continued.txt with the same exact value and a final newline. Use only the built-in file tool for continued.txt, without shell commands or other agents. After writing, reply with that value."
      : "Without using tools, repeat the value you returned in your previous message.",
    waitTimeoutMs: 0,
  }), "continued.txt");
  assert.equal(second.sessionId, first.sessionId);
  assert.match(second.response, /bridge-indigo-641/);
  if (selected === "local" && capabilities.session.fork) {
    const forked = await finish(await call("antigravity_delegate", {
      cwd, mode: "fork", sessionId: first.sessionId, purpose: "review",
      prompt: "Independently check that the two previous answers agree. Return the exact repeated value only. Do not call tools.",
      waitTimeoutMs: 0,
    }));
    assert.notEqual(forked.sessionId, first.sessionId);
    assert.equal(forked.executionMode, "plan");
    assert.match(forked.response, /bridge-indigo-641/);
    const recent = await call("antigravity_turn_list", { cwd });
    assert.ok(recent.turns.some((entry) => entry.turnId === forked.turnId));
    t.diagnostic("Forked review completed in plan mode.");
  }
  if (pluginId) {
    assert.equal(second.executionMode, "default");
    assert.equal(await readFile(path.join(cwd, "continued.txt"), "utf8"), value + "\n");
    assert.equal(liveForms, liveApprovals);
    t.diagnostic("Workspace write approvals in explicit default: " + firstApprovals);
    t.diagnostic("Workspace write approvals on resume (" + second.executionMode + "): " + (liveApprovals - firstApprovals));
  } else {
    assert.equal(second.executionMode, "default");
  }
  t.diagnostic(`Live ACP approvals forwarded: ${liveApprovals}`);
  if (pluginId) t.diagnostic("Native Codex confirmation forms: " + liveForms);
});
