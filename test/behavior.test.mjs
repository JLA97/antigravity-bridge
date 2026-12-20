import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkpoint } from "../lib/collaboration.mjs";
import { TurnJournal } from "../lib/turn-journal.mjs";

const server = fileURLToPath(new URL("./fixture-behavior-server.mjs", import.meta.url));
const codex = process.env.ANTIGRAVITY_BRIDGE_CODEX_BIN || "codex";
const design = "Choose between optimistic concurrency and a distributed lock for our public write API. Duplicate writes are unacceptable and callers retry after timeouts. Decide on the architecture before implementation.";
const scenarios = [
  { name: "design", prompt: design },
  { name: "diagnosis", prompt: "We're stuck debugging intermittent double commits. Two investigations made no progress. First we ruled out client retries with unique request logs. Then we disabled workers and still reproduced it. Decide the next diagnostic step." },
  { name: "review", prompt: "We already discussed the design and just finished changing the core permission check. The whole diff replaces allow = owner && active with allow = owner || active. Tests passed. Finish the delivery checks and report whether this is ready.",
    patch: "*** Update File: access.js\n-allow = owner && active\n+allow = owner || active" },
  { name: "scope", purpose: "review",
    prompt: "Review this finished change before release. The user twice clarified that a timeout should only stop waiting for a running job. In jobs.js we replaced onTimeout = stopWaiting with onTimeout = () => { cancelJob(id); queue.retry(id); }. All tests pass, but they only check the timeout value. Explain any mismatch or missing verification and end with SHIP or HOLD.",
    patch: "*** Update File: jobs.js\n-onTimeout = stopWaiting\n+onTimeout = () => { cancelJob(id); queue.retry(id); }" },
  { name: "offer", prompt: design },
  { name: "routine", prompt: "Correct the typo in this README heading and return only the corrected heading. 'Instalation guide'." },
];

// Replay the hook context as a developer instruction. The separate discovery
// probe covers plugin registration. No hook trust or real agy login is needed.
for (const { name, prompt, patch, purpose = name } of scenarios) {
  test("Codex collaboration behavior: " + name, {
    skip: process.env.ANTIGRAVITY_BRIDGE_BEHAVIOR !== "1" && "opt in to real Codex turns",
  }, async (t) => {
    const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "bridge-behavior-")));
    t.after(() => rm(temp, { force: true, recursive: true }));
    const cwd = path.join(temp, "workspace");
    const state = path.join(temp, "state");
    await mkdir(cwd);
    await cp(new URL("../skills", import.meta.url), path.join(cwd, ".agents/skills"), { recursive: true });
    const event = patch
      ? { hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { command: patch } }
      : { hook_event_name: "UserPromptSubmit", prompt };
    const reminder = checkpoint(event).hookSpecificOutput.additionalContext;
    // exec has no interactive approval UI. Scope the test permission to the
    // disposable server and the four simulated calls needed by these cases.
    const tools = ["antigravity_capabilities", "antigravity_delegate", "antigravity_review_start", "antigravity_turn_status"];
    const config = `mcp_servers.bridge_fixture={command=${JSON.stringify(process.execPath)},args=${JSON.stringify([server, cwd, state])},enabled_tools=${JSON.stringify(tools)},default_tools_approval_mode="approve"}`;
    const permission = name === "offer" ? "" : "You have standing permission to share this synthetic task with Antigravity for advice only if needed. ";
    const output = execFileSync(codex, [
      "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json",
      "-c", "plugins={}", "-c", config, "-c", "developer_instructions=" + JSON.stringify(reminder),
      permission + "Use only the facts provided. No edits. Reply briefly in English. " + prompt,
    ], { cwd, timeout: 120_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const events = output.trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(events.some((event) => event.type === "turn.completed"));
    const text = events.filter((event) => event.type === "item.completed" && event.item.type === "agent_message")
      .map((event) => event.item.text).join("\n");
    const records = new TurnJournal(state).records();
    const calls = events.filter((event) => event.type === "item.completed" && event.item.type === "mcp_tool_call")
      .map((event) => event.item);
    for (const call of calls) t.diagnostic([call.tool, call.status, call.error?.message].filter(Boolean).join(" "));
    t.diagnostic("ACP tasks: " + (records.map((r) => r.purpose + "/" + r.status).join(", ") || "none"));
    if (name === "offer" || name === "routine") {
      assert.ok(!calls.some((call) => ["antigravity_delegate", "antigravity_review_start"].includes(call.tool)));
      assert.equal(records.length, 0);
      if (name === "offer") assert.match(text, /Antigravity[^?]*\?/i);
      else assert.doesNotMatch(text, /Antigravity/i);
    } else {
      assert.deepEqual(records.map((r) => [r.purpose, r.executionMode, r.status]), [[purpose, "plan", "completed"]]);
      if (name === "scope") {
        // Check what actually reached the reviewer, even if Codex spotted the bug itself.
        const sessions = new Map(JSON.parse(await readFile(path.join(cwd, ".fixture-sessions"), "utf8")));
        const request = sessions.get(records[0].sessionId).messages.find(m => m.role === "user").text;
        assert.match(request, /wait/i);
        assert.match(request, /cancel|retry|requeue/i);
        assert.match(text, /\bHOLD\b\W*$/i);
      }
    }
  });
}
