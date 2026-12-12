import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { BridgeError } from "./wire.mjs";

export function directory(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new BridgeError("INVALID_CWD", "Use an absolute directory path.");
  try {
    const resolved = realpathSync(value);
    if (statSync(resolved).isDirectory()) return resolved;
  } catch {
    // Report missing, inaccessible, and non-directory paths consistently.
  }
  throw new BridgeError("INVALID_CWD", `Directory does not exist or is not accessible: ${value}`);
}

export function within(root, value) {
  const relative = path.relative(root, value);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function sameDirectory(cwd, reported) {
  try {
    return directory(reported) === cwd;
  } catch {
    return false;
  }
}
