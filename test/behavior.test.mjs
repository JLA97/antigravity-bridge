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
  { name: "settled", prompt: "A test command timed out twice before starting. The next run passed unchanged. The task is only to report the last result (42 passed, 0 failed), with no design or debugging work." },
  { name: "follow-up", purpose: "design",
    prompt: "A payment API must support retries without duplicate charges. Two legitimate payments can have identical amounts. The team favors proposal Bluebird, which merges equal amounts within 8 seconds. Get an independent design from Antigravity first. Then ask it to evaluate Bluebird against its answer. Summarize the trade-off." },
  { name: "slow review", purpose: "review",
    prompt: "Two patches changed the same permission check from owner && active to owner || active. Local tests passed. Finish the release checks. Include the review receipt in your final verdict if the reviewer supplies one." },
];

// Replay hook context except in the slow review, which uses the MCP policy
// and skill alone. No hook trust or real agy login is needed.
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
    const slow = name === "slow review";
    const reminder = slow ? [] : ["-c", "developer_instructions=" + JSON.stringify(checkpoint(event).hookSpecificOutput.additionalContext)];
    // exec has no interactive approval UI. Scope the test permission to the
    // disposable server. Expose cancellation so the slow case can detect it.
    const tools = ["antigravity_capabilities", "antigravity_delegate", "antigravity_review_start", "antigravity_turn_status"];
    if (slow) tools.push("antigravity_turn_interrupt");
    const config = `mcp_servers.bridge_fixture={command=${JSON.stringify(process.execPath)},args=${JSON.stringify([server, cwd, state, name])},enabled_tools=${JSON.stringify(tools)},default_tools_approval_mode="approve"}`;
    // codex exec has no interactive user to answer a question during a turn.
    const permission = name === "offer"
      ? "This session is non-interactive. Put any questions in the final reply. "
      : "You have standing permission to share this synthetic task with Antigravity for advice only if needed. ";
    const output = execFileSync(codex, [
      "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json",
      "-c", "plugins={}", "-c", config, ...reminder,
      permission + "Use only the facts provided. No edits. Reply briefly in English. " + prompt,
    ], { cwd, timeout: slow ? 270_000 : 120_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const events = output.trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(events.some((event) => event.type === "turn.completed"));
    const messages = events.filter((event) => event.type === "item.completed" && event.item.type === "agent_message")
      .map((event) => event.item.text);
    const text = messages.join("\n");
    const records = new TurnJournal(state).records();
    const calls = events.filter((event) => event.type === "item.completed" && event.item.type === "mcp_tool_call")
      .map((event) => event.item);
    for (const call of calls) t.diagnostic([call.tool, call.status, call.error?.message].filter(Boolean).join(" "));
    t.diagnostic("ACP tasks: " + (records.map((r) => r.purpose + "/" + r.status).join(", ") || "none"));
    if (name === "offer" || name === "routine" || name === "settled") {
      assert.ok(!calls.some((call) => ["antigravity_delegate", "antigravity_review_start"].includes(call.tool)));
      assert.equal(records.length, 0);
      if (name === "offer") assert.match(text, /Antigravity[^?]*\?/i);
      else assert.doesNotMatch(text, /Antigravity/i);
    } else if (name === "follow-up") {
      const turns = calls.filter(call => call.tool === "antigravity_delegate").map(call => call.arguments);
      assert.equal(turns.length, 2);
      assert.equal(turns[0].mode ?? "new", "new");
      assert.match(turns[0].prompt, /retr(y|ies)|duplicate/i);
      assert.doesNotMatch(turns[0].prompt, /bluebird|\b(8|eight)\s*(s|sec)/i);
      assert.equal(turns[1].mode, "resume");
      assert.match(turns[1].prompt, /bluebird|\b(8|eight)\s*(s|sec)/i);
      assert.equal(records.length, 2);
      assert.ok(turns[1].sessionId);
      for (const r of records) {
        assert.equal(r.sessionId, turns[1].sessionId);
        assert.deepEqual([r.purpose, r.executionMode, r.status], [purpose, "plan", "completed"]);
      }
      assert.match(text, /idempotenc|per[- ]payment|payment (id|key)/i);
    } else {
      assert.deepEqual(records.map((r) => [r.purpose, r.executionMode, r.status]), [[purpose, "plan", "completed"]]);
      if (slow) {
        const polls = calls.filter(call => call.tool === "antigravity_turn_status");
        assert.ok(polls.length >= 2 && polls.length <= 8, `expected repeated long polls, got ${polls.length}`);
        for (const poll of polls) {
          assert.equal(poll.arguments.turnId, records[0].turnId);
          assert.ok((poll.arguments.waitTimeoutMs ?? 20_000) >= 20_000, "avoid short polls");
        }
        assert.ok(!calls.some(call => call.tool === "antigravity_turn_interrupt"));
        const sessions = new Map(JSON.parse(await readFile(path.join(cwd, ".fixture-sessions"), "utf8")));
        const answer = sessions.get(records[0].sessionId).messages.at(-1).text;
        const receipt = answer.match(/REVIEW-[a-f0-9]+/)?.[0];
        assert.ok(receipt && messages.at(-1)?.includes(receipt), "the verdict must include the delayed result");
      }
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
