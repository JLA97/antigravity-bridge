export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function errorDetails(error) {
  return {
    code: error instanceof BridgeError ? error.code : "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
  };
}

const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export function writeFrame(stream, message) {
  stream.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

// Split on newline bytes before decoding so split UTF-8 characters survive.
export function readFrames(stream, onMessage, onInvalid, onTooLarge) {
  let fragments = [];
  let bytes = 0;
  let stopped = false;
  stream.on("data", (chunk) => {
    if (stopped) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      bytes += end - start;
      if (bytes > MAX_FRAME_BYTES) {
        stopped = true;
        onTooLarge();
        return;
      }
      fragments.push(chunk.subarray(start, end));
      if (newline === -1) return;
      const line = Buffer.concat(fragments, bytes).toString("utf8").trim();
      fragments = [];
      bytes = 0;
      start = newline + 1;
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        onInvalid();
        continue;
      }
      onMessage(message);
    }
  });
}
