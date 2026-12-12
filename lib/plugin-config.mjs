import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { BridgeError } from "./wire.mjs";

const DEFAULT_COLLABORATION = "suggest";

export function readPluginConfig() {
  const configPath = process.env.ANTIGRAVITY_BRIDGE_CONFIG
    || path.join(os.homedir(), ".config", "antigravity-bridge", "config.json");
  let raw;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { configPath, collaboration: DEFAULT_COLLABORATION };
    throw new BridgeError("PLUGIN_CONFIG_UNREADABLE", "Cannot read Antigravity Bridge settings at " + configPath + ".");
  }

  let settings;
  try {
    settings = JSON.parse(raw);
  } catch {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Use a JSON object in " + configPath + ".");
  }

  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Use a JSON object in " + configPath + ".");
  }
  if (settings.agy !== undefined && (typeof settings.agy !== "string" || !path.isAbsolute(settings.agy))) {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Set agy to the absolute Antigravity executable path in " + configPath + ".");
  }
  const { collaboration = DEFAULT_COLLABORATION } = settings;
  if (!["on-request", "suggest"].includes(collaboration)) {
    throw new BridgeError("PLUGIN_CONFIG_INVALID", "Set collaboration to on-request or suggest.");
  }
  return { configPath, binary: settings.agy, collaboration };
}
