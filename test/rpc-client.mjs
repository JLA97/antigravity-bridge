import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

export function startRpc(command, args, { handleRequest, ...options } = {}) {
  const child = spawn(command, args, {
    ...options, stdio: ["pipe", "pipe", "ignore"],
  });
  const pending = new Map();
  let sequence = 0;
  let failure;
  child.stdin.on("error", fail);
  child.on("error", fail);
  child.on("exit", (code, signal) => fail(new Error(`RPC process exited (${signal ?? code})`)));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method) {
      if (message.id !== undefined && handleRequest) {
        Promise.resolve().then(() => handleRequest(message)).then(
          (result) => send({ id: message.id, result }),
          (error) => { send({ id: message.id, error: { code: -32603, message: error.message } }); fail(error); },
        );
      }
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    if (message.error) request.finish(request.reject, new Error(message.error.message));
    else request.finish(request.resolve, message.result);
  });

  function fail(error) {
    failure = error;
    for (const request of pending.values()) request.finish(request.reject, error);
  }
  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  return {
    request(method, params, timeoutMs = 45_000) {
      if (failure) return Promise.reject(failure);
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(reject, new Error(`RPC timed out during ${method}`)), timeoutMs);
        function finish(settle, value) {
          clearTimeout(timer);
          pending.delete(id);
          settle(value);
        }
        pending.set(id, { resolve, reject, finish });
        send({ id, method, params });
      });
    },
    notify(method, params) {
      send({ method, params });
    },
    async stop() {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
