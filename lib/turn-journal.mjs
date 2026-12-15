import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { BridgeError } from "./wire.mjs";

const FILE_PATTERN = /^turn-([0-9a-f-]{36})\.json$/;
const RETAIN = 128;

export function turnRecord(turn) {
  const { turnId, sessionId, forkedFromSessionId, forkedFromMessageId, cwd, purpose, executionMode, status, stopReason, incompleteReason, startedAt, finishedAt } = turn;
  return { turnId, sessionId, forkedFromSessionId, forkedFromMessageId, cwd, purpose, executionMode, status, stopReason, incompleteReason, startedAt, finishedAt };
}

export function recovered(record) {
  // A persisted request can never reattach to a different stdio connection.
  const detached = record.status === "running_in_background";
  return {
    ...record, recovered: true,
    status: detached ? "detached" : record.status,
    ...(detached ? { lastKnownStatus: record.status } : {}),
  };
}

export class TurnJournal {
  constructor(dir) {
    if (dir !== undefined && !path.isAbsolute(dir)) throw new BridgeError("INVALID_INPUT", "Use an absolute state directory.");
    this.dir = dir;
  }

  checkDir() {
    const stat = lstatSync(this.dir);
    if (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      throw new Error("Expected a private state directory.");
    }
  }

  records() {
    if (!this.dir || !existsSync(this.dir)) return [];
    try {
      this.checkDir();
      const records = [];
      for (const file of readdirSync(this.dir)) {
        const match = FILE_PATTERN.exec(file);
        if (!match) continue;
        const location = path.join(this.dir, file);
        try {
          const stat = lstatSync(location);
          if (!stat.isFile() || stat.size > 32_768) continue;
          const data = JSON.parse(readFileSync(location, "utf8"));
          if (data?.turnId === match[1] && typeof data.cwd === "string" && Number.isFinite(data.startedAt)) {
            records.push(turnRecord(data));
          }
        } catch {
          // An individual expired or corrupt record must not hide other tasks.
        }
      }
      return records.sort((a, b) => b.startedAt - a.startedAt);
    } catch {
      throw new BridgeError("STATE_UNAVAILABLE", "Cannot read private bridge state. Check directory permissions (0700).");
    }
  }

  save(turn) {
    if (!this.dir) return;
    const target = path.join(this.dir, "turn-" + turn.turnId + ".json");
    const temp = target + "." + randomUUID() + ".tmp";
    try {
      mkdirSync(this.dir, { mode: 0o700, recursive: true });
      this.checkDir();
      writeFileSync(temp, JSON.stringify(turnRecord(turn)), { flag: "wx", mode: 0o600 });
      renameSync(temp, target);
      if (turn.finishedAt) {
        for (const old of this.records().slice(RETAIN)) {
          unlinkSync(path.join(this.dir, "turn-" + old.turnId + ".json"));
        }
      }
    } catch {
      try { unlinkSync(temp); } catch { /* Not created or already renamed. */ }
      turn.stateError = { code: "STATE_UNAVAILABLE", message: "Could not save or prune private task metadata. Check state directory permissions (0700)." };
    }
  }
}
