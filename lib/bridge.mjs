import { randomUUID } from "node:crypto";

import { AcpClient, resolveAgy } from "./acp-client.mjs";
import { appendResponse, appendText, createLog, turnStop, updateToolCall } from "./session-log.mjs";
import { directory, sameDirectory, workspaceWithin } from "./workspaces.mjs";
import { BridgeError, errorDetails } from "./wire.mjs";

const DEFAULT_WAIT_MS = 20_000;
const CANCELLATION_TIMEOUT_MS = 5_000;
const MAX_RETAINED_TURNS = 64;

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function markToolCallsCancelled(turn) {
  for (const call of turn.toolCalls.values()) {
    if (call.status === "pending" || call.status === "in_progress") call.status = "cancelled";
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

export class AntigravityBridge {
  constructor({ roots, version, binary, configPath, defaultExecutionMode = "default" }) {
    this.roots = [...new Set(roots.map(directory))];
    this.version = version;
    this.binary = binary;
    this.configPath = configPath;
    this.defaultExecutionMode = defaultExecutionMode;
    this.turns = new Map();
    this.ownedSessions = new Map();
    this.loadedSessions = new Map();
    this.locks = new Set();
    this.approvals = new Map();
    this.closed = false;
  }

  workspace(value) {
    if (!this.roots.length) {
      throw new BridgeError("ROOTS_NOT_CONFIGURED", "Set roots in " + this.configPath + " to authorized workspace directories, then restart Codex.");
    }
    return workspaceWithin(this.roots, value);
  }

  async connect() {
    this.workspace();
    if (this.closed) throw new BridgeError("BRIDGE_CLOSED", "This bridge is shutting down.");
    if (this.connecting) return this.connecting;
    if (this.client && !this.client.closed) return this.client;
    const client = new AcpClient({
      binary: resolveAgy(this.binary),
      cwd: this.roots[0],
      version: this.version,
    });
    this.client = client;
    client.on("notification", (message) => this.onUpdate(client, message));
    client.on("request", (message) => this.onAgentRequest(client, message));
    client.once("disconnect", () => {
      for (const [id, session] of this.loadedSessions) {
        if (session.client === client) this.loadedSessions.delete(id);
      }
      for (const [id, approval] of this.approvals) {
        if (approval.client === client) this.approvals.delete(id);
      }
    });
    this.connecting = client.initialize().then(() => client).catch((error) => {
      client.close(error);
      throw error;
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async capabilities() {
    if (!this.roots.length) {
      return {
        configured: false,
        defaultExecutionMode: this.defaultExecutionMode,
        roots: [],
        configPath: this.configPath,
        setup: "Set roots to an array of absolute workspace directories, then restart Codex.",
      };
    }
    const client = await this.connect();
    const capabilities = client.capabilities.sessionCapabilities ?? {};
    return {
      configured: true,
      defaultExecutionMode: this.defaultExecutionMode,
      protocolVersion: 1,
      agent: client.info,
      roots: this.roots,
      terminalSandbox: true,
      session: {
        list: Boolean(capabilities.list),
        read: Boolean(client.capabilities.loadSession),
        resume: Boolean(capabilities.resume || client.capabilities.loadSession),
        close: Boolean(capabilities.close),
        additionalDirectories: Boolean(capabilities.additionalDirectories),
      },
      authenticationMethods: client.authMethods.map(({ id, name }) => ({ id, name })),
    };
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
    const client = await this.connect();
    const page = await this.listPage(client, scope, cursor);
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

  async openSession(client, { cwd, sessionId, additionalDirectories = [], replay = false }, turn) {
    if (additionalDirectories.length && !client.capabilities.sessionCapabilities?.additionalDirectories) {
      throw new BridgeError("ADDITIONAL_DIRECTORIES_UNSUPPORTED", "The installed Antigravity ACP does not support additional workspace directories.");
    }
    const params = { cwd, mcpServers: [], sessionId };
    if (additionalDirectories.length) params.additionalDirectories = additionalDirectories;
    if (!sessionId) {
      const result = await client.request("session/new", params);
      if (typeof result?.sessionId !== "string" || !result.sessionId) {
        throw new BridgeError("ACP_PROTOCOL_ERROR", "Antigravity did not return a session ID.");
      }
      const session = { client, id: result.sessionId, cwd, turn, log: createLog(), options: result };
      this.loadedSessions.set(session.id, session);
      this.remember(session.id, cwd);
      return session;
    }

    await this.verifySession(client, sessionId, cwd);
    const canResume = client.capabilities.sessionCapabilities?.resume;
    const method = !replay && canResume ? "session/resume" : "session/load";
    if (method === "session/load" && !client.capabilities.loadSession) {
      throw new BridgeError("SESSION_LOAD_UNSUPPORTED", "This Antigravity version does not advertise session history loading.");
    }
    const session = { client, id: sessionId, cwd, turn, log: createLog(), options: {}, replaying: method === "session/load" };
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
      return this.history(active, messageLimit, "live");
    }
    this.lock(sessionId);
    let session;
    try {
      session = await this.openSession(await this.connect(), { cwd: scope, sessionId, replay: true });
      return this.history(session, messageLimit, "replayed");
    } finally {
      try {
        if (session) await this.release(session);
      } finally {
        this.locks.delete(sessionId);
      }
    }
  }

  history(session, messageLimit, source) {
    return {
      sessionId: session.id,
      cwd: session.cwd,
      source,
      messages: session.log.messages.slice(-messageLimit),
      truncated: session.log.truncated || session.log.messages.length > messageLimit,
    };
  }

  lock(sessionId) {
    if (this.locks.has(sessionId)) {
      throw new BridgeError("SESSION_BUSY", "This session already has an active bridge operation. Poll the current turn or wait.");
    }
    this.locks.add(sessionId);
  }

  async configure(session, { executionMode, model, effort }) {
    const { client, id, options } = session;
    const modes = options?.modes;
    const supportsMode = (modeId) => modes?.currentModeId === modeId
      || modes?.availableModes?.some((mode) => mode.id === modeId);
    const fallback = executionMode === undefined && this.defaultExecutionMode === "auto" && !supportsMode("auto");
    const modeId = executionMode ?? (fallback ? "default" : this.defaultExecutionMode);
    if (!supportsMode(modeId)) {
      throw new BridgeError("MODE_UNSUPPORTED", `The agent did not offer execution mode '${modeId}'.`);
    }
    if (modes.currentModeId !== modeId) await client.request("session/set_mode", { sessionId: id, modeId });
    for (const [category, value] of [["model", model], ["thought_level", effort]]) {
      if (value === undefined) continue;
      const option = options?.configOptions?.find((candidate) => candidate.category === category);
      if (!option) throw new BridgeError("CONFIG_UNSUPPORTED", `The agent did not offer the '${category}' session option.`);
      if (option.currentValue !== value) {
        await client.request("session/set_config_option", { sessionId: id, configId: option.id, value });
      }
    }
    return { executionMode: modeId, executionModeFallback: fallback ? "auto_unavailable" : undefined };
  }

  async send({ cwd, prompt, mode = "new", sessionId, additionalDirectories = [], waitTimeoutMs, ...options }) {
    if ((mode === "resume") !== Boolean(sessionId)) {
      throw new BridgeError("INVALID_INPUT", "Supply sessionId exactly when mode is 'resume'.");
    }
    const scope = this.workspace(cwd);
    const directories = [...new Set(additionalDirectories.map((item) => this.workspace(item)))];
    if (sessionId) this.lock(sessionId);
    const turn = {
      turnId: randomUUID(),
      sessionId: sessionId ?? null,
      cwd: scope,
      status: "running_in_background",
      response: "",
      toolCalls: new Map(),
      promptAbort: new AbortController(),
      changed: deferred(),
    };
    this.turns.set(turn.turnId, turn);
    this.pruneTurns();
    void this.drive(turn, { cwd: scope, sessionId, prompt, additionalDirectories: directories, ...options });
    return this.wait(turn, waitTimeoutMs);
  }

  async drive(turn, options) {
    let session;
    let result;
    let releaseSucceeded = false;
    try {
      if (turn.cancelling) return;
      const client = await this.connect();
      if (turn.cancelling) return;
      session = await this.openSession(client, options, turn);
      turn.session = session;
      turn.sessionId = session.id;
      if (!options.sessionId) this.lock(session.id);
      if (turn.cancelling) return;
      Object.assign(turn, await this.configure(session, options));
      if (turn.cancelling) return;
      appendText(session.log, "user", options.prompt, true);
      turn.promptStarted = true;
      result = turnStop(await client.request("session/prompt", {
        sessionId: session.id,
        prompt: [{ type: "text", text: options.prompt }],
      }, { timeoutMs: 0, signal: turn.promptAbort.signal }));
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
      if (turn.sessionId) this.locks.delete(turn.sessionId);
      if (turn.cancelling && !turn.promptStarted) result = { status: "interrupted", stopReason: "not_started" };
      if (result?.error?.code === "CANCELLATION_TIMEOUT" && releaseSucceeded) {
        result = { status: "interrupted", stopReason: "session_closed" };
      }
      Object.assign(turn, result);
      turn.session = undefined;
      this.signal(turn);
      this.pruneTurns();
    }
  }

  getTurn(turnId) {
    const turn = this.turns.get(turnId);
    if (!turn) throw new BridgeError("TURN_NOT_FOUND", "No turn with this ID exists in this bridge instance.");
    return turn;
  }

  async interrupt({ turnId, waitTimeoutMs = CANCELLATION_TIMEOUT_MS }) {
    const turn = this.getTurn(turnId);
    if (turn.status === "running_in_background" && !turn.promptFinished && !turn.cancelling) {
      turn.cancelling = true;
      if (turn.promptStarted) {
        const { client, id } = turn.session;
        if (!client.closed) client.send({ method: "session/cancel", params: { sessionId: id } });
        markToolCallsCancelled(turn);
        this.cancelApprovals(turn);
        turn.cancelTimer = setTimeout(() => {
          turn.promptAbort.abort(new BridgeError("CANCELLATION_TIMEOUT", "Antigravity did not acknowledge cancellation."));
        }, CANCELLATION_TIMEOUT_MS);
      }
    }
    return this.wait(turn, waitTimeoutMs);
  }

  async wait(turn, waitTimeoutMs = DEFAULT_WAIT_MS) {
    if (waitTimeoutMs && turn.status === "running_in_background" && !this.pending({ turnId: turn.turnId }).length) {
      let timer;
      try {
        await Promise.race([
          turn.changed.promise,
          new Promise((resolve) => { timer = setTimeout(resolve, waitTimeoutMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    return this.snapshot(turn);
  }

  signal(turn) {
    turn.changed.resolve();
    turn.changed = deferred();
  }

  snapshot(turn) {
    const approvals = this.pending({ turnId: turn.turnId });
    return {
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      cwd: turn.cwd,
      status: approvals.length ? "awaiting_approval" : turn.status,
      cancelling: turn.status === "running_in_background" && Boolean(turn.cancelling),
      stopReason: turn.stopReason,
      executionMode: turn.executionMode,
      executionModeFallback: turn.executionModeFallback,
      response: turn.response,
      toolCalls: [...turn.toolCalls.values()],
      pendingApprovals: approvals,
      truncated: Boolean(turn.truncated),
      error: turn.error,
      releaseError: turn.releaseError,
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
    const turn = session.turn;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type !== "text" || typeof update.content.text !== "string") return;
        appendText(session.log, "assistant", update.content.text);
        if (turn?.promptStarted) appendResponse(turn, update.content.text);
        break;
      case "user_message_chunk":
        if (session.replaying && update.content?.type === "text" && typeof update.content.text === "string") {
          appendText(session.log, "user", update.content.text);
        }
        break;
      case "tool_call":
      case "tool_call_update":
        if (turn?.promptStarted) updateToolCall(turn, update);
        break;
    }
  }

  onAgentRequest(client, { id, method, params }) {
    if (method !== "session/request_permission") {
      client.send({ id, error: { code: -32601, message: "This bridge does not expose that ACP client capability." } });
      return;
    }
    const session = this.loadedSessions.get(params?.sessionId);
    const turn = session?.client === client ? session.turn : null;
    const options = Array.isArray(params?.options) ? params.options
      .filter((option) => typeof option?.optionId === "string" && ["allow_once", "reject_once"].includes(option.kind))
      .map(({ optionId, name, kind }) => ({ optionId, name, kind })) : [];
    if (!turn?.promptStarted || turn.cancelling || turn.promptFinished || !options.length) {
      client.send({ id, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    const info = {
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
    const kind = decision === "approve" ? "allow_once" : "reject_once";
    const option = info.options.find((item) => item.kind === kind);
    if (!option) throw new BridgeError("INVALID_APPROVAL_DECISION", "Antigravity did not offer that one-time decision. Interrupt the turn to cancel.");
    client.send({ id, result: { outcome: { outcome: "selected", optionId: option.optionId } } });
    this.approvals.delete(approvalId);
    return this.wait(turn, waitTimeoutMs);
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
    for (const turn of this.turns.values()) {
      if (turn.status !== "running_in_background") continue;
      turn.cancelling = true;
      this.cancelApprovals(turn);
    }
    this.client?.close();
  }
}
