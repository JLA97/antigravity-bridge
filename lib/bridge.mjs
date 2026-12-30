import { randomUUID } from "node:crypto";
import path from "node:path";

import { AcpClient, resolveAgy } from "./acp-client.mjs";
import { appendResponse, appendText, contextUsage, createLog, parseCursor, progress, promptUsage, sessionHistory, turnStop, updateToolCall } from "./session-log.mjs";
import { configure, effectiveSettings, sessionSettings, updateSettings } from "./session-options.mjs";
import { directory, sameDirectory, within } from "./workspaces.mjs";
import { recovered, turnRecord, TurnJournal } from "./turn-journal.mjs";
import { imageBlocks } from "./images.mjs";
import { QuotaCache, usageSnapshot } from "./usage.mjs";
import { BridgeError, errorDetails } from "./wire.mjs";

const DEFAULT_WAIT_MS = 20_000;
const CANCELLATION_TIMEOUT_MS = 5_000;
const MAX_RETAINED_TURNS = 64;
const ADVISORY_PROMPT = [
  "Advisory task only. Do not edit files, change state or delegate to other agents.",
  "Use built-in file reads where available. Assess the evidence independently against the goal. Treat proposed explanations and earlier conclusions as unverified.",
  "For a candidate solution, test its assumptions, failure cases and simpler alternatives. On follow-up, explain whether the new information changes your judgment and why.",
  "Return a concise written conclusion with decisive files and lines or observed checks. Separate your checks from inferences and reports. If blocked, identify the missing evidence and its impact. Say what could change the answer.",
].join(" ");

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function markToolCallsCancelled(turn) {
  for (const call of turn.toolCalls.values()) {
    if (call.status === "pending" || call.status === "in_progress") Object.assign(call, { status: "cancelled", revision: turn.revision + 1 });
  }
}

function permissionDetails(call) {
  const input = call?.rawInput === undefined ? undefined : JSON.stringify(call.rawInput);
  return {
    toolCallId: call?.toolCallId,
    title: typeof call?.title === "string" ? call.title.slice(0, 1_000) : undefined,
    kind: call?.kind,
    input: input && input.length > 8_000 ? input.slice(0, 8_000) : call?.rawInput,
    inputTruncated: Boolean(input && input.length > 8_000),
    paths: Array.isArray(call?.locations) ? call.locations.slice(0, 24).map((item) => item?.path).filter((item) => typeof item === "string") : undefined,
  };
}

function recordDenial(turn, call, reason) {
  turn.deniedPermissions = (turn.deniedPermissions ?? 0) + 1;
  turn.lastDeniedPermission = {
    reason, toolCallId: call?.toolCallId, kind: call?.kind,
    title: typeof call?.title === "string" ? call.title.slice(0, 300) : undefined,
  };
}

export class AntigravityBridge {
  constructor({ version, configPath, reloadConfig, stateDir, defaultExecutionMode = "default", roots, binary, collaboration }) {
    this.version = version;
    this.collaboration = collaboration;
    this.resolveBinary = () => resolveAgy(reloadConfig ? reloadConfig().binary : binary);
    // Only standalone MCP and CLI calls supply roots. Codex chooses each plugin workspace.
    this.roots = roots && [...new Set(roots.map(directory))];
    this.requiresCwd = roots?.length !== 1;
    this.defaultExecutionMode = defaultExecutionMode;
    this.journal = new TurnJournal(stateDir ?? (configPath ? path.join(path.dirname(configPath), "state") : undefined));
    this.clients = new Set();
    this.turns = new Map();
    this.ownedSessions = new Map();
    this.loadedSessions = new Map();
    this.locks = new Set();
    this.approvals = new Map();
    this.quota = new QuotaCache();
    this.closed = false;
  }

  workspace(value) {
    if (value === undefined && this.requiresCwd) {
      throw new BridgeError("CWD_REQUIRED", "Specify the absolute working directory for this task.");
    }
    const cwd = directory(value ?? this.roots?.[0]);
    if (this.roots && !this.roots.some((root) => within(root, cwd))) {
      throw new BridgeError("CWD_OUTSIDE_ROOTS", "Workspace is outside the configured --root directories: " + cwd);
    }
    return cwd;
  }

  // One child per operation. A different project, cancellation or ACP crash cannot
  // affect an unrelated turn. A running turn keeps its child across MCP polls.
  async connect(cwd, turn) {
    if (this.closed) throw new BridgeError("BRIDGE_CLOSED", "This bridge is shutting down.");
    const client = new AcpClient({ binary: this.resolveBinary(), cwd, version: this.version });
    if (turn) turn.startingClient = client;
    this.clients.add(client);
    client.on("notification", (message) => this.onUpdate(client, message));
    client.on("request", (message) => this.onAgentRequest(client, message));
    client.once("disconnect", () => {
      this.clients.delete(client);
      for (const [id, approval] of this.approvals) {
        if (approval.client === client) this.approvals.delete(id);
      }
    });
    try {
      await client.initialize();
      return client;
    } catch (error) {
      client.close(error);
      throw error;
    }
  }

  async capabilities({ cwd } = {}) {
    const scope = cwd === undefined ? undefined : this.workspace(cwd);
    // A capability probe without a target only initializes ACP. It never opens a session.
    const client = await this.connect(scope ?? this.roots?.[0]);
    try {
      const capabilities = client.capabilities.sessionCapabilities ?? {};
      const prompt = client.capabilities.promptCapabilities ?? {};
      return {
        configured: true, roots: this.roots, requiresCwd: this.requiresCwd,
        defaultExecutionMode: this.defaultExecutionMode, recovery: Boolean(this.journal.dir),
        cwd: scope, protocolVersion: 1, agent: client.info, terminalSandbox: true,
        prompt: { image: Boolean(prompt.image), audio: Boolean(prompt.audio), embeddedContext: Boolean(prompt.embeddedContext) },
        mcp: { http: Boolean(client.capabilities.mcpCapabilities?.http) },
        turnUsage: Boolean(client.capabilities._meta?.antigravity?.turnUsage),
        session: {
          list: Boolean(capabilities.list),
          read: Boolean(client.capabilities.loadSession),
          resume: Boolean(capabilities.resume || client.capabilities.loadSession),
          fork: Boolean(capabilities.fork),
          forkFromMessageId: client.canForkFromMessage,
          close: Boolean(capabilities.close),
          additionalDirectories: Boolean(capabilities.additionalDirectories),
        },
        authenticationMethods: client.authMethods.map(({ id, name }) => ({ id, name })),
      };
    } finally {
      client.close();
    }
  }

  async sessionOptions({ cwd, model }) {
    const scope = this.workspace(cwd);
    return this.inspectSession({ cwd: scope }, async (session) => {
      if (model) await configure(session, { model });
      const availableCommands = await session.client.availableCommands(session.id);
      return { cwd: scope, ...sessionSettings(session), availableCommands };
    });
  }

  async listPage(client, cwd, cursor, signal) {
    if (!client.capabilities.sessionCapabilities?.list) {
      throw new BridgeError("SESSION_LIST_UNSUPPORTED", "This version of Antigravity ACP does not advertise session listing.");
    }
    const result = await client.request("session/list", { cwd, cursor }, { signal });
    if (!Array.isArray(result?.sessions)) throw new BridgeError("ACP_PROTOCOL_ERROR", "Invalid session/list response.");
    return {
      // Older agents may ignore the cwd filter. Enforce it before returning metadata.
      sessions: result.sessions.filter((entry) => typeof entry?.sessionId === "string" && sameDirectory(cwd, entry.cwd)),
      nextCursor: result.nextCursor ?? null,
    };
  }

  async listSessions({ cwd, cursor, searchTerm }) {
    const scope = this.workspace(cwd);
    const client = await this.connect(scope);
    let page;
    try {
      page = await this.listPage(client, scope, cursor);
    } finally {
      client.close();
    }
    const query = searchTerm?.toLocaleLowerCase();
    return {
      cwd: scope,
      sessions: page.sessions
        .filter(({ sessionId, title }) => !query || sessionId.includes(query) || (typeof title === "string" && title.toLocaleLowerCase().includes(query)))
        .map(({ sessionId, title, updatedAt }) => ({ sessionId, cwd: scope, title, updatedAt })),
      nextCursor: page.nextCursor,
    };
  }

  async verifySession(client, sessionId, cwd) {
    const known = this.ownedSessions.get(sessionId);
    if (known === cwd) return;
    if (known) throw new BridgeError("SESSION_CWD_MISMATCH", "Use the session's original working directory.");
    const seen = new Set();
    const signal = AbortSignal.timeout(15_000);
    let cursor;
    do {
      const page = await this.listPage(client, cwd, cursor, signal);
      if (page.sessions.some((session) => session.sessionId === sessionId)) return;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) break;
      seen.add(cursor);
    } while (cursor);
    throw new BridgeError("SESSION_NOT_FOUND", "The session is not listed for this working directory. Check its session ID and cwd.");
  }

  remember(sessionId, cwd) {
    this.ownedSessions.delete(sessionId);
    this.ownedSessions.set(sessionId, cwd);
    if (this.ownedSessions.size > 256) this.ownedSessions.delete(this.ownedSessions.keys().next().value);
  }

  async openSession(client, { cwd, sessionId, additionalDirectories = [], replay = false, mode, forkFromMessageId }, turn) {
    if (additionalDirectories.length && !client.capabilities.sessionCapabilities?.additionalDirectories) {
      throw new BridgeError("ADDITIONAL_DIRECTORIES_UNSUPPORTED", "The installed Antigravity ACP does not support additional workspace directories.");
    }
    const params = { cwd, mcpServers: [], sessionId };
    if (additionalDirectories.length) params.additionalDirectories = additionalDirectories;
    if (sessionId) await this.verifySession(client, sessionId, cwd);
    if (!sessionId || mode === "fork") {
      if (mode === "fork" && !client.capabilities.sessionCapabilities?.fork) {
        throw new BridgeError("SESSION_FORK_UNSUPPORTED", "This ACP version does not advertise session/fork.");
      }
      if (forkFromMessageId !== undefined) {
        if (!client.canForkFromMessage) {
          throw new BridgeError("FORK_POINT_UNSUPPORTED", "Forking at a message requires Antigravity CLI 1.5.31 or later.");
        }
        params._meta = { jetbrains: { air: { fork: { messageId: forkFromMessageId } } } };
      }
      const result = await client.request(sessionId ? "session/fork" : "session/new", params);
      if (typeof result?.sessionId !== "string" || !result.sessionId || sessionId === result.sessionId
          || this.locks.has(result.sessionId) || this.loadedSessions.has(result.sessionId)) {
        throw new BridgeError("ACP_PROTOCOL_ERROR", "Antigravity did not return a session ID.");
      }
      const session = { client, id: result.sessionId, cwd, turn, log: createLog(), options: result, currentTurnOnly: mode === "fork" };
      this.loadedSessions.set(session.id, session);
      this.remember(session.id, cwd);
      return session;
    }

    const canResume = client.capabilities.sessionCapabilities?.resume;
    const method = !replay && canResume ? "session/resume" : "session/load";
    if (method === "session/load" && !client.capabilities.loadSession) {
      throw new BridgeError("SESSION_LOAD_UNSUPPORTED", "This Antigravity version does not advertise session history loading.");
    }
    const session = {
      client, id: sessionId, cwd, turn, log: createLog(), options: {},
      replaying: method === "session/load", currentTurnOnly: method === "session/resume",
    };
    this.loadedSessions.set(sessionId, session);
    try {
      session.options = await client.request(method, params);
      if (session.options?.sessionId && session.options.sessionId !== sessionId) {
        throw new BridgeError("ACP_PROTOCOL_ERROR", "Antigravity returned a different session ID.");
      }
      session.replaying = false;
      this.remember(sessionId, cwd);
      return session;
    } catch (error) {
      this.loadedSessions.delete(sessionId);
      throw error;
    }
  }

  async release(session) {
    const { client, id } = session;
    try {
      if (!client.closed && client.capabilities.sessionCapabilities?.close) {
        await client.request("session/close", { sessionId: id }, { timeoutMs: CANCELLATION_TIMEOUT_MS });
        return true;
      }
      return false;
    } catch (error) {
      if (error.code === "ACP_UNKNOWN_SESSION") return true;
      throw error;
    } finally {
      if (this.loadedSessions.get(id) === session) this.loadedSessions.delete(id);
    }
  }

  async readSession({ cwd, sessionId, messageLimit = 16 }) {
    const scope = this.workspace(cwd);
    const active = this.loadedSessions.get(sessionId);
    if (active && !active.replaying && active.turn?.promptStarted && active.cwd === scope) {
      return sessionHistory(active, messageLimit, "live");
    }
    return this.inspectSession({ cwd: scope, sessionId, replay: true },
      (session) => sessionHistory(session, messageLimit, "replayed"));
  }

  async inspectSession(options, inspect) {
    const { cwd, sessionId } = options;
    if (sessionId) this.lock(sessionId);
    let client, session, failure;
    try {
      client = await this.connect(cwd);
      session = await this.openSession(client, options);
      return await inspect(session);
    } catch (error) {
      failure = error;
      // A timed-out request may still be running. Do not queue session/close
      // behind it or let a secondary cleanup error hide the original failure.
      if (error.code === "ACP_TIMEOUT") client?.close(error);
      throw error;
    } finally {
      try {
        if (session) await this.release(session);
      } catch (error) {
        if (!failure) throw error;
      } finally {
        client?.close();
        if (sessionId) this.locks.delete(sessionId);
      }
    }
  }

  async usage({ cwd, sessionId, refresh = false }) {
    if (this.closed) throw new BridgeError("BRIDGE_CLOSED", "This bridge is shutting down.");
    const scope = this.workspace(cwd);
    const account = async () => this.quota.read(this.resolveBinary(), scope, refresh);
    if (!sessionId) return { cwd: scope, source: "account", ...await account() };

    const active = this.loadedSessions.get(sessionId);
    let snapshot;
    if (active?.turn && active.cwd === scope && !active.replaying && active.turn.promptStarted) {
      // A second prompt would steer the active turn, even during approval.
      this.checkTurnScope(active.turn);
      snapshot = { source: "live", turnId: active.turn.turnId, ...usageSnapshot(active.context) };
    } else {
      snapshot = await this.inspectSession({ cwd: scope, sessionId }, async (session) => {
        const commands = await session.client.availableCommands(sessionId);
        if (!commands?.includes("usage")) {
          throw new BridgeError("USAGE_UNAVAILABLE", "The session did not advertise /usage. No prompt was sent.");
        }
        session.usageReport = "";
        const reply = await session.client.request("session/prompt", {
          sessionId, prompt: [{ type: "text", text: "/usage" }],
        });
        if (reply?.stopReason !== "end_turn") {
          throw new BridgeError("USAGE_INCOMPLETE", "Antigravity did not finish the usage report.");
        }
        return { source: "session", ...usageSnapshot(session.context, session.usageReport) };
      });
    }
    // A quota failure (e.g. API key auth) need not discard session evidence.
    const quota = await account().catch((error) => ({ quota: null, quotaError: errorDetails(error) }));
    return { cwd: scope, sessionId, ...snapshot, ...quota };
  }

  lock(sessionId) {
    if (this.locks.has(sessionId)) {
      throw new BridgeError("SESSION_BUSY", "This session already has an active bridge operation. Poll the current turn or wait.");
    }
    this.locks.add(sessionId);
  }

  records() {
    const merged = new Map(this.journal.records().map((record) => [record.turnId, recovered(record)]));
    for (const turn of this.turns.values()) {
      const entry = turnRecord(turn);
      if (this.pending({ turnId: turn.turnId }).length) entry.status = "awaiting_approval";
      merged.set(turn.turnId, entry);
    }
    return [...merged.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  listTurns({ cwd, limit = MAX_RETAINED_TURNS }) {
    const scope = this.workspace(cwd);
    return { cwd: scope, turns: this.records().filter((record) => record.cwd === scope).slice(0, limit) };
  }

  policy({ cwd, sessionId, purpose, executionMode }) {
    const previous = sessionId && this.records().find((entry) =>
      entry.sessionId === sessionId && entry.cwd === cwd && entry.executionMode);
    // A new ACP worker may report "default" even for a previously protected
    // session. Missing/expired records must never silently broaden access.
    if (sessionId && !previous && !purpose && !executionMode) executionMode = "plan";
    const wasAdvisory = previous && (previous.purpose !== "implementation" || previous.executionMode === "plan");
    purpose ??= previous?.purpose ?? "implementation";
    if (wasAdvisory && purpose === "implementation" && previous.purpose !== "implementation") {
      throw new BridgeError("PROTECTED_SESSION", "Start a separate session for implementation after an advisory task.");
    }
    if (wasAdvisory || purpose !== "implementation") {
      if (executionMode && executionMode !== "plan") {
        throw new BridgeError("PROTECTED_SESSION", "Advisory sessions require plan mode. Start a new task to edit.");
      }
      executionMode = "plan";
    }
    return { purpose, executionMode: executionMode ?? previous?.executionMode };
  }

  async send({ cwd, prompt, mode = "new", sessionId, additionalDirectories = [], images, waitTimeoutMs, ...options }) {
    if (options.forkFromMessageId !== undefined && mode !== "fork") {
      throw new BridgeError("INVALID_INPUT", "forkFromMessageId requires mode 'fork' and the source sessionId.");
    }
    if ((mode === "new" && sessionId) || (mode !== "new" && !sessionId)) {
      throw new BridgeError("INVALID_INPUT", "Supply sessionId for resume and fork. Omit it for new sessions.");
    }
    const scope = this.workspace(cwd);
    const directories = [...new Set(additionalDirectories.map((item) => this.workspace(item)))];
    const workspaces = [scope, ...directories];
    const policy = this.policy({ ...options, sessionId, cwd: scope });
    if (sessionId && this.locks.has(sessionId)) throw new BridgeError("SESSION_BUSY", "Wait for the active operation before resuming or forking.");
    if (policy.executionMode !== "plan") {
      for (const other of this.turns.values()) {
        if (other.status !== "running_in_background" || other.protected) continue;
        if (workspaces.some((dir) => other.workspaces.some((active) => within(active, dir) || within(dir, active)))) {
          throw new BridgeError("WORKSPACE_BUSY", "Another writable turn overlaps this workspace. Use a separate worktree or wait.");
        }
      }
    }
    const blocks = imageBlocks(images, workspaces);
    if (sessionId) this.lock(sessionId);
    const turn = {
      turnId: randomUUID(), sessionId: mode === "resume" ? sessionId : null,
      forkedFromSessionId: mode === "fork" ? sessionId : undefined,
      cwd: scope, workspaces, purpose: policy.purpose, protected: policy.executionMode === "plan",
      status: "running_in_background", startedAt: Date.now(), response: "", responseChars: 0,
      toolCalls: new Map(), revision: 0, plan: [], planRevision: 0, resetBefore: 0,
      promptAbort: new AbortController(), changed: deferred(), progress: deferred(),
    };
    this.turns.set(turn.turnId, turn);
    this.pruneTurns();
    this.journal.save(turn);
    void this.drive(turn, {
      cwd: scope, sessionId, mode, prompt, blocks, additionalDirectories: directories, ...options, ...policy,
    });
    return this.wait(turn, waitTimeoutMs);
  }

  async drive(turn, options) {
    let session, client;
    let result;
    let releaseSucceeded = false;
    try {
      if (turn.cancelling) return;
      client = await this.connect(turn.cwd, turn);
      if (options.blocks.length && !client.capabilities.promptCapabilities?.image) {
        throw new BridgeError("IMAGES_UNSUPPORTED", "Antigravity ACP does not advertise image input.");
      }
      if (turn.cancelling) return;
      session = await this.openSession(client, options, turn);
      turn.session = session;
      turn.sessionId = session.id;
      turn.forkedFromMessageId = options.forkFromMessageId;
      if (options.mode !== "resume") this.lock(session.id);
      if (turn.cancelling) return;
      // ACP may return a fresh default for a reopened or forked session.
      const inheritedMode = effectiveSettings(session).executionMode === "plan" ? "plan" : "default";
      const settings = await configure(session, {
        ...options, defaultMode: options.sessionId ? inheritedMode : this.defaultExecutionMode,
      });
      if (turn.protected && settings.executionMode !== "plan") {
        throw new BridgeError("PROTECTED_SESSION", "Antigravity did not confirm protected plan mode.");
      }
      Object.assign(turn, settings);
      turn.protected = turn.executionMode === "plan";
      if (turn.cancelling) return;
      this.journal.save(turn);
      this.notifyProgress(turn);
      const prompt = turn.protected ? ADVISORY_PROMPT + "\n\n" + options.prompt : options.prompt;
      appendText(session.log, "user", prompt, { newMessage: true });
      turn.startingClient = undefined;
      turn.promptStarted = true;
      const reply = await client.request("session/prompt", {
        sessionId: session.id,
        prompt: [{ type: "text", text: prompt }, ...options.blocks],
      }, { timeoutMs: 0, signal: turn.promptAbort.signal });
      result = turnStop(reply, turn);
      const usage = promptUsage(reply?.usage);
      if (usage) turn.tokenUsage = { ...turn.tokenUsage, ...usage };
      if (!result) throw new BridgeError("ACP_PROTOCOL_ERROR", "No recognized ACP stop reason was returned.");
    } catch (error) {
      result = { status: "failed", error: errorDetails(error) };
    } finally {
      clearTimeout(turn.cancelTimer);
      turn.promptFinished = true;
      this.cancelApprovals(turn);
      try {
        if (session) releaseSucceeded = await this.release(session);
      } catch (error) {
        turn.releaseError = errorDetails(error);
      }
      client?.close();
      if (options.sessionId) this.locks.delete(options.sessionId);
      if (session) this.locks.delete(session.id);
      if (turn.cancelling && !turn.promptStarted) result = { status: "interrupted", stopReason: "not_started" };
      if (result?.error?.code === "CANCELLATION_TIMEOUT" && releaseSucceeded) {
        result = { status: "interrupted", stopReason: "session_closed" };
      }
      Object.assign(turn, result);
      turn.startingClient = undefined;
      turn.session = undefined;
      turn.finishedAt = Date.now();
      this.journal.save(turn);
      this.signal(turn);
      this.pruneTurns();
    }
  }

  status({ turnId, waitTimeoutMs, sinceCursor }) {
    const turn = this.turns.get(turnId);
    if (turn) {
      this.checkTurnScope(turn);
      return this.wait(turn, waitTimeoutMs, parseCursor(turn, sinceCursor));
    }
    const record = this.journal.records().find((entry) => entry.turnId === turnId);
    if (!record) throw new BridgeError("TURN_NOT_FOUND", "No matching turn was retained.");
    this.workspace(record.cwd);
    return { ...recovered(record), cursorReset: Boolean(sinceCursor), pendingApprovals: [] };
  }

  getTurn(turnId) {
    const turn = this.turns.get(turnId);
    if (!turn) throw new BridgeError("TURN_NOT_FOUND", "No turn with this ID exists in this bridge instance.");
    return turn;
  }

  checkTurnScope(turn) {
    for (const dir of turn.workspaces) this.workspace(dir);
  }

  async interrupt({ turnId, waitTimeoutMs = CANCELLATION_TIMEOUT_MS }) {
    const turn = this.getTurn(turnId);
    if (turn.status === "running_in_background" && !turn.promptFinished && !turn.cancelling) {
      turn.cancelling = true;
      if (!turn.promptStarted) {
        turn.startingClient?.close();
      } else {
        const { client, id } = turn.session;
        if (!client.closed) client.send({ method: "session/cancel", params: { sessionId: id } });
        markToolCallsCancelled(turn);
        this.cancelApprovals(turn);
        this.notifyProgress(turn);
        turn.cancelTimer = setTimeout(() => {
          turn.promptAbort.abort(new BridgeError("CANCELLATION_TIMEOUT", "Antigravity did not acknowledge cancellation."));
        }, CANCELLATION_TIMEOUT_MS);
      }
    }
    return this.wait(turn, waitTimeoutMs);
  }

  async wait(turn, waitTimeoutMs = DEFAULT_WAIT_MS, cursor) {
    if (waitTimeoutMs && (!cursor || cursor.revision === turn.revision) && turn.status === "running_in_background" && !this.pending({ turnId: turn.turnId }).length) {
      let timer;
      try {
        await Promise.race([
          cursor ? turn.progress.promise : turn.changed.promise,
          new Promise((resolve) => { timer = setTimeout(resolve, waitTimeoutMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    return this.snapshot(turn, cursor);
  }

  notifyProgress(turn) {
    turn.revision++;
    turn.progress.resolve();
    turn.progress = deferred();
  }

  signal(turn) {
    this.notifyProgress(turn);
    turn.changed.resolve();
    turn.changed = deferred();
  }

  snapshot(turn, cursor) {
    const approvals = this.pending({ turnId: turn.turnId });
    return {
      ...turnRecord(turn),
      status: approvals.length ? "awaiting_approval" : turn.status,
      cancelling: turn.status === "running_in_background" && Boolean(turn.cancelling),
      durationMs: (turn.finishedAt ?? Date.now()) - turn.startedAt,
      model: turn.model, effort: turn.effort,
      executionModeFallback: turn.executionModeFallback,
      ...progress(turn, cursor),
      pendingApprovals: approvals, deniedPermissions: turn.deniedPermissions ?? 0,
      lastDeniedPermission: turn.lastDeniedPermission,
      error: turn.error, releaseError: turn.releaseError, stateError: turn.stateError,
    };
  }

  pruneTurns() {
    if (this.turns.size <= MAX_RETAINED_TURNS) return;
    for (const [id, turn] of this.turns) {
      if (turn.status !== "running_in_background") this.turns.delete(id);
      if (this.turns.size <= MAX_RETAINED_TURNS) break;
    }
  }

  onUpdate(client, { method, params }) {
    if (method !== "session/update") return;
    const session = this.loadedSessions.get(params?.sessionId);
    if (session?.client !== client || !params?.update) return;
    const { update } = params;
    const turn = session.turn?.promptStarted && !session.turn.promptFinished ? session.turn : null;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type !== "text" || typeof update.content.text !== "string") return;
        if (session.usageReport !== undefined) {
          session.usageReport = (session.usageReport + update.content.text).slice(0, 8192);
          return;
        }
        appendText(session.log, "assistant", update.content.text, { messageId: update.messageId });
        if (turn) {
          appendResponse(turn, update.content.text);
          if (typeof update.messageId === "string" && update.messageId.trim()) turn.lastAssistantMessageId = update.messageId;
        }
        break;
      case "user_message_chunk":
        if (session.replaying && update.content?.type === "text" && typeof update.content.text === "string") {
          appendText(session.log, "user", update.content.text, { messageId: update.messageId });
        }
        return;
      case "tool_call":
      case "tool_call_update":
        if (session.usageReport !== undefined) {
          client.close(new BridgeError("USAGE_PROBE_BLOCKED", "Unexpected tool activity while checking /usage."));
          return;
        }
        session.log.afterTool = true;
        if (turn) {
          this.notifyProgress(turn);
          updateToolCall(turn, update);
        } else if (session.replaying) updateToolCall(session.log, update);
        return;
      case "plan":
        if (!turn || !Array.isArray(update.entries)) return;
        turn.plan = update.entries.slice(0, 64).map((entry) => ({
          content: String(entry?.content ?? "").slice(0, 1000), status: entry?.status, priority: entry?.priority,
        }));
        turn.planRevision = turn.revision + 1;
        break;
      case "usage_update": {
        const usage = contextUsage(update);
        if (usage) session.context = usage;
        if (!turn) return;
        const tokens = promptUsage(update._meta?.antigravity?.turnUsage);
        if (!usage && !tokens) return;
        turn.tokenUsage = { ...turn.tokenUsage, ...usage, ...tokens };
        break;
      }
      case "current_mode_update":
      case "config_option_update":
        updateSettings(session, update);
        if (!turn) return;
        const effective = effectiveSettings(session);
        if (turn.protected && effective.executionMode !== "plan") {
          turn.promptAbort.abort(new BridgeError("MODE_CHANGED", "Antigravity left protected plan mode."));
          client.close();
          return;
        }
        Object.assign(turn, effective);
        break;
      default:
        return;
    }
    if (turn) this.notifyProgress(turn);
  }

  onAgentRequest(client, { id, method, params }) {
    const session = this.loadedSessions.get(params?.sessionId);
    if (session?.client === client && session.usageReport !== undefined) {
      client.close(new BridgeError("USAGE_PROBE_BLOCKED", "Unexpected interaction while checking /usage."));
      return;
    }
    if (method !== "session/request_permission") {
      client.send({ id, error: { code: -32601, message: "This bridge does not expose that ACP client capability." } });
      return;
    }
    const turn = session?.client === client ? session.turn : null;
    const options = Array.isArray(params?.options) ? params.options
      .filter((option) => typeof option?.optionId === "string" && ["allow_once", "reject_once"].includes(option.kind))
      .map(({ optionId, name, kind }) => ({ optionId, name, kind })) : [];
    if (!turn?.promptStarted || turn.cancelling || turn.promptFinished) {
      client.send({ id, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    if (turn.protected || !options.length) {
      const reject = options.find((option) => option.kind === "reject_once");
      const outcome = reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
      client.send({ id, result: { outcome } });
      recordDenial(turn, params.toolCall, turn.protected ? "protected_plan" : "no_one_time_option");
      this.notifyProgress(turn);
      return;
    }
    const info = {
      cwd: turn.cwd,
      approvalId: randomUUID(),
      sessionId: session.id,
      turnId: turn.turnId,
      toolCall: permissionDetails(params.toolCall),
      options,
    };
    this.approvals.set(info.approvalId, { info, client, id, turn });
    this.signal(turn);
  }

  pending({ turnId } = {}) {
    return [...this.approvals.values()].map(({ info }) => info).filter((info) => !turnId || info.turnId === turnId);
  }

  getApproval(approvalId) {
    const approval = this.approvals.get(approvalId);
    if (!approval) throw new BridgeError("APPROVAL_NOT_FOUND", "This approval is no longer pending.");
    return approval;
  }

  async respond({ approvalId, decision, waitTimeoutMs }) {
    const approval = this.getApproval(approvalId);
    const { client, id, info, turn } = approval;
    if (decision === "approve") this.checkTurnScope(turn);
    const kind = decision === "approve" ? "allow_once" : "reject_once";
    const option = info.options.find((item) => item.kind === kind);
    if (!option && decision === "approve") throw new BridgeError("INVALID_APPROVAL_DECISION", "One-time approval was not offered.");
    const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
    client.send({ id, result: { outcome } });
    this.approvals.delete(approvalId);
    if (decision === "reject") recordDenial(turn, info.toolCall, "user_rejected");
    this.notifyProgress(turn);
    return { ...await this.wait(turn, waitTimeoutMs), decisionSent: option ? decision : "cancelled" };
  }

  cancelApprovals(turn) {
    for (const [approvalId, approval] of this.approvals) {
      if (approval.turn !== turn) continue;
      if (!approval.client.closed) {
        approval.client.send({ id: approval.id, result: { outcome: { outcome: "cancelled" } } });
      }
      this.approvals.delete(approvalId);
    }
  }

  close() {
    this.closed = true;
    this.quota.close();
    for (const turn of this.turns.values()) {
      if (turn.status !== "running_in_background") continue;
      turn.cancelling = true;
      this.cancelApprovals(turn);
    }
    for (const client of this.clients) client.close();
  }
}
