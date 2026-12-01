import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { BridgeError } from "./wire.mjs";

export function directory(value) {
  if (!path.isAbsolute(value)) throw new BridgeError("INVALID_CWD", "Use an absolute directory path.");
  try {
    const resolved = realpathSync(value);
    if (statSync(resolved).isDirectory()) return resolved;
  } catch {
    // Report missing, inaccessible, and non-directory paths consistently.
  }
  throw new BridgeError("INVALID_CWD", `Directory does not exist or is not accessible: ${value}`);
}

export function workspaceWithin(roots, value = roots[0]) {
  const cwd = directory(value);
  if (roots.some((root) => {
    const relative = path.relative(root, cwd);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  })) return cwd;
  throw new BridgeError("CWD_OUTSIDE_ROOTS", "Choose a working directory inside a configured bridge root.");
}

export function sameDirectory(cwd, reported) {
  try {
    return directory(reported) === cwd;
  } catch {
    return false;
  }
}
