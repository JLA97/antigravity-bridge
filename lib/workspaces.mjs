import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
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

export function resolveDirectories(values, unavailable) {
  const resolved = new Set();
  for (const value of values) {
    try {
      resolved.add(directory(value));
    } catch (error) {
      if (!unavailable) throw error;
      unavailable.push(value);
    }
  }
  return [...resolved];
}

// Trust the explicitly granted main repository's registration, never a candidate's .git file.
function registeredWorktree(root, cwd, parents) {
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const list = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain", "-z"], {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"], env,
    });
    const [main, ...trees] = list.split("\0\0").map((record) => record.split("\0"));
    if (!sameDirectory(root, main[0].slice("worktree ".length))) return false;
    return trees.some(([entry, ...flags]) => {
      const tree = entry.slice("worktree ".length);
      if (!path.isAbsolute(tree) || !within(tree, cwd) || !parents.some((parent) => within(parent, tree))
          || flags.some((flag) => flag.startsWith("prunable"))) return false;
      // An old registration can outlive a deleted checkout. Verify both sides
      // before granting access to any directory that reuses the same path.
      const marker = path.join(tree, ".git");
      if (directory(tree) !== tree || !lstatSync(marker).isFile()) return false;
      const pointer = readFileSync(marker, "utf8").trimEnd();
      if (!pointer.startsWith("gitdir: ")) return false;
      const admin = directory(path.resolve(tree, pointer.slice("gitdir: ".length)));
      if (path.dirname(admin) !== directory(path.join(root, ".git", "worktrees"))) return false;
      const back = readFileSync(path.join(admin, "gitdir"), "utf8").trimEnd();
      return path.resolve(admin, back) === marker;
    });
  } catch {
    return false;
  }
}

export function workspaceWithin(roots, value, worktreeParents = []) {
  const cwd = directory(value);
  if (roots.some((root) => within(root, cwd))) return cwd;
  if (worktreeParents.some((parent) => within(parent, cwd))
      && roots.some((root) => registeredWorktree(root, cwd, worktreeParents))) return cwd;
  throw new BridgeError("CWD_OUTSIDE_ROOTS", "Workspace is outside the authorized roots and registered worktrees: " + cwd);
}

export function sameDirectory(cwd, reported) {
  try {
    return directory(reported) === cwd;
  } catch {
    return false;
  }
}
