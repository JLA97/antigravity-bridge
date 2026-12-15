import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { BridgeError, readFrames, writeFrame } from "./wire.mjs";

export function resolveAgy(explicit = process.env.ANTIGRAVITY_BIN) {
  const executable = process.platform === "win32" ? "agy.exe" : "agy";
  const search = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter);
  const candidates = explicit
    ? [explicit]
    : [...search.filter(path.isAbsolute).map((dir) => path.join(dir, executable)),
        path.join(os.homedir(), ".local", "bin", executable)];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next directory on PATH.
    }
  }
  throw new BridgeError(
    "AGY_NOT_FOUND",
    "Install Antigravity CLI or set ANTIGRAVITY_BIN to the absolute path of the agy executable.",
  );
}

function fromRpcError(method, error) {
  const message = typeof error?.message === "string" ? error.message.slice(0, 2_000) : "unknown error";
  if (method === "session/fork" && error?.code === -32602 && /fork point|messageId/i.test(message)) {
    return new BridgeError("INVALID_FORK_MESSAGE_ID", "Choose an assistant messageId from antigravity_session_read on the source session.");
  }
  if (/authentication required|not logged in|not logged into/i.test(message)) {
    return new BridgeError("AUTH_REQUIRED", "Sign in using the official agy CLI on this machine, then retry.");
  }
  if (/operation not permitted|permission denied/i.test(message)) {
    return new BridgeError("ACP_ACCESS_DENIED", `Antigravity could not access local state during ${method}. ${message}`);
  }
  if (error?.code === -32002) return new BridgeError("ACP_UNKNOWN_SESSION", message);
  return new BridgeError("ACP_RPC_ERROR", `${method}: ${message}`);
}

export class AcpClient extends EventEmitter {
  constructor({ binary, cwd, version }) {
    super();
    this.version = version;
    this.sequence = 0;
    this.pending = new Map();
    this.commands = new Map();
    this.closed = false;
    this.child = spawn(binary, ["acp", "--sandbox"], {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    this.child.on("error", (error) => this.close(new BridgeError("ACP_START_FAILED", error.message)));
    this.child.on("close", (code, signal) => {
      this.close(new BridgeError("ACP_DISCONNECTED", `Antigravity ACP exited (${signal ?? code}).`));
    });
    this.child.stdin.on("error", () => {
      this.close(new BridgeError("ACP_DISCONNECTED", "Antigravity ACP closed its input."));
    });
    const invalid = () => this.close(new BridgeError("ACP_PROTOCOL_ERROR", "Invalid JSON-RPC from Antigravity."));
    readFrames(this.child.stdout, (message) => this.receive(message), invalid, invalid);
  }

  async initialize() {
    const result = await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "antigravity-bridge", version: this.version },
      // The agent uses its own tools. It receives no filesystem or terminal RPCs from this client.
      clientCapabilities: {},
    });
    if (result?.protocolVersion !== 1) {
      throw new BridgeError("ACP_PROTOCOL_ERROR", "This bridge requires Antigravity ACP protocol version 1.");
    }
    this.info = result.agentInfo;
    this.capabilities = result.agentCapabilities ?? {};
    this.authMethods = result.authMethods ?? [];
  }

  get canForkFromMessage() {
    // Older servers can silently ignore the extension and fork the latest turn.
    const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(this.info?.version);
    if (!version || !this.capabilities.sessionCapabilities?.fork) return false;
    const [major, minor, patch] = version.slice(1).map(Number);
    return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 31)));
  }

  async availableCommands(sessionId) {
    if (!this.commands.has(sessionId) && !this.closed) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.off("disconnect", done);
          this.off("commands:" + sessionId, done);
          resolve();
        };
        const timer = setTimeout(done, 2_000);
        this.once("disconnect", done);
        this.once("commands:" + sessionId, done);
      });
    }
    if (this.closed) throw this.failure;
    return this.commands.get(sessionId) ?? null;
  }

  request(method, params, { timeoutMs = 15_000, signal } = {}) {
    if (this.closed) return Promise.reject(this.failure);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const abort = () => finish(reject, signal.reason);
      const timer = timeoutMs && setTimeout(() => {
        finish(reject, new BridgeError("ACP_TIMEOUT", `Antigravity timed out during ${method}.`));
      }, timeoutMs);
      const finish = (settle, value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.pending.delete(id);
        settle(value);
      };
      this.pending.set(id, {
        resolve: (value) => finish(resolve, value),
        reject: (error) => finish(reject, error),
        method,
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.send({ id, method, params });
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  receive(message) {
    if (this.closed || !message || typeof message !== "object") return;
    if (typeof message.method === "string") {
      // Notifications can arrive in the same frame batch as session/new, before
      // the bridge has registered the returned session ID.
      const { sessionId, update } = message.params ?? {};
      if (message.id === undefined && message.method === "session/update" &&
          typeof sessionId === "string" && update?.sessionUpdate === "available_commands_update" &&
          Array.isArray(update.availableCommands)) {
        const names = update.availableCommands.map((entry) => entry?.name)
          .filter((name) => typeof name === "string" && name.length > 0 && name.length <= 160);
        this.commands.set(sessionId, [...new Set(names)].sort());
        this.emit("commands:" + sessionId);
      }
      if (message.id !== undefined) this.emit("request", message);
      else this.emit("notification", message);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.error) pending.reject(fromRpcError(pending.method, message.error));
    else pending.resolve(message.result);
  }

  send(message) {
    if (this.closed) throw this.failure;
    writeFrame(this.child.stdin, message);
  }

  close(error = new BridgeError("ACP_DISCONNECTED", "The bridge closed its Antigravity connection.")) {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.child.stdin.end();
    if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill();
      const force = setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
      }, 2_000);
      force.unref();
      this.child.once("close", () => clearTimeout(force));
    }
    this.emit("disconnect");
  }
}
