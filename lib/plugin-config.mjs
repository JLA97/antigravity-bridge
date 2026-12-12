import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { BridgeError } from "./wire.mjs";

export function readPluginConfig() {
  const configPath = process.env.ANTIGRAVITY_BRIDGE_CONFIG
    || path.join(os.homedir(), ".config", "antigravity-bridge", "config.json");
  let raw;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { configPath, roots: [] };
    throw new BridgeError("PLUGIN_CONFIG_UNREADABLE", "Cannot read Antigravity Bridge settings at " + configPath + ".");
  }

  let settings;
  try {
    settings = JSON.parse(raw);
  } catch {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Use a JSON object in " + configPath + ".");
  }

  if (!Array.isArray(settings?.roots) || settings.roots.some((root) => typeof root !== "string" || !path.isAbsolute(root))) {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Set roots to an array of absolute project directories in " + configPath + ".");
  }
  if (settings.agy !== undefined && (typeof settings.agy !== "string" || !path.isAbsolute(settings.agy))) {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Set agy to the absolute Antigravity executable path in " + configPath + ".");
  }
  const { worktreeParents = [], collaboration = "on-request" } = settings;
  if (!Array.isArray(worktreeParents) || worktreeParents.some((dir) => typeof dir !== "string" || !path.isAbsolute(dir))) {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Set worktreeParents to absolute parent directories in " + configPath + ".");
  }
  if (!["on-request", "suggest"].includes(collaboration)) {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Set collaboration to on-request or suggest.");
  }
  return { configPath, roots: settings.roots, binary: settings.agy, worktreeParents, collaboration };
}
