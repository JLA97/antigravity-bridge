import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { contextUsage } from "./session-log.mjs";
import { BridgeError } from "./wire.mjs";

const run = promisify(execFile);
const QUOTA_TTL_MS = 60_000;

// Only expose quota fields. CLI reports, stderr and the top-level usage of the
// command itself don't describe the target session.
function quotaBuckets(result) {
  const groups = result?.command?.data?.groups;
  if (result?.status !== "SUCCESS" || result.command?.name !== "usage" || !Array.isArray(groups)) {
    throw new BridgeError("QUOTA_UNAVAILABLE", "Antigravity did not return account quota.");
  }
  const quota = [];
  for (const group of groups) {
    if (typeof group?.name !== "string" || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (typeof bucket?.window !== "string") continue;
      const ratio = bucket.remaining_fraction;
      quota.push({
        group: group.name, window: bucket.window,
        remainingRatio: Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : null,
        remainingCount: Number.isSafeInteger(bucket.remaining_count) && bucket.remaining_count >= 0 ? bucket.remaining_count : null,
        resetAt: typeof bucket.reset_time === "string" ? bucket.reset_time : null,
      });
    }
  }
  if (groups.length && !quota.length) throw new BridgeError("QUOTA_UNAVAILABLE", "Unrecognized Antigravity quota report.");
  return quota;
}

async function fetchQuota(binary, cwd, signal) {
  try {
    const { stdout } = await run(binary, ["usage", "--json"], {
      cwd, signal, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1_048_576, windowsHide: true,
    });
    return { quota: quotaBuckets(JSON.parse(stdout)), quotaFetchedAt: Date.now() };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("QUOTA_UNAVAILABLE", "Could not read account quota. Check agy usage --json and your sign-in method.");
  }
}

export class QuotaCache {
  controller = new AbortController();

  async read(binary, cwd, refresh) {
    let entry = this.entry;
    // A forced refresh can follow an account switch. Keep older in-flight
    // results attached to their original entry even if they finish last.
    if (refresh || entry?.binary !== binary || entry.cwd !== cwd) {
      entry = { binary, cwd };
      this.entry = entry;
    }
    if (entry.value && Date.now() - entry.value.quotaFetchedAt < QUOTA_TTL_MS) {
      return { ...entry.value, quotaCached: true };
    }
    if (!entry.pending) {
      entry.value = null;
      entry.pending = fetchQuota(binary, cwd, this.controller.signal)
        .then((value) => {
          entry.value = value;
          return value;
        })
        .finally(() => { entry.pending = null; });
    }
    return { ...await entry.pending, quotaCached: false };
  }

  close() {
    this.controller.abort();
    this.entry = undefined;
  }
}

function tokenCount(value) {
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)) return null;
  const count = Number(value.replaceAll(",", ""));
  return Number.isSafeInteger(count) ? count : null;
}

export function usageSnapshot(context, report) {
  // Resumed sessions on 1.5.31 can send only Markdown, without usage_update.
  // Parse exact counts from the session section, never the rounded percentage.
  const section = report?.split(/^### /m).find((part) => part.startsWith("Session\n") || part.startsWith("Session\r\n"));
  const window = section?.match(/^- Context: ([\d,]+) \/ ([\d,]+) tokens\b/m);
  const fromUpdate = Boolean(context);
  if (!context && window) context = contextUsage({ used: tokenCount(window[1]), size: tokenCount(window[2]) });
  const total = section?.match(/^- Total tokens: ([\d,]+)(?: \([^\r\n]*\))?\r?$/m);
  return {
    context: context ? { used: context.used, size: context.size, ratio: context.contextUsageRatio } : null,
    contextSource: fromUpdate ? "usage_update" : context ? "report" : null,
    sessionTokens: tokenCount(total?.[1]),
  };
}
