#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { AntigravityBridge } from "./lib/bridge.mjs";
import { serveMcp } from "./lib/mcp.mjs";
import { readPluginConfig } from "./lib/plugin-config.mjs";
import { callTool, readOnlyToolNames } from "./lib/tools.mjs";
import { BridgeError, errorDetails } from "./lib/wire.mjs";

const { version } = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8"));
const HELP = `Examples
  antigravity-bridge serve --root /absolute/workspace
  antigravity-bridge doctor --root /absolute/workspace
  printf '{}\\n' | antigravity-bridge call antigravity_session_list --root /absolute/workspace --stdin

Commands
  serve                       Run the local stdio MCP server
  doctor                      Print protocol and agent capabilities as JSON
  call TOOL                   Run a one-shot capabilities, session list, or session read tool

Options
  --root ABSOLUTE_DIR         Allowed workspace root. Repeatable. Required for standalone serve
  --plugin                    Use Codex plugin settings and a per-request working directory (serve only)
  --agy ABSOLUTE_PATH         Official Antigravity executable. Defaults to ANTIGRAVITY_BIN or PATH
  --state-dir ABSOLUTE_DIR    Private directory for recoverable task metadata (serve only)
  --input JSON                Tool arguments for call (use --stdin to keep them out of shell history)
  --stdin                     Read tool arguments as JSON from stdin
  --help                      Show examples and options
  --version                   Print the bridge version

For interactive delegation, status polling, and permission decisions use MCP serve.
`;

let bridge;
try {
  const { values, positionals: [command, tool, ...extra] } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: "string", multiple: true },
      plugin: { type: "boolean" },
      agy: { type: "string" },
      "state-dir": { type: "string" },
      input: { type: "string" },
      stdin: { type: "boolean" },
      help: { type: "boolean" },
      version: { type: "boolean" },
    },
  });
  if (values.help || !command && !values.version) {
    process.stdout.write(HELP);
  } else if (values.version) {
    process.stdout.write(version + "\n");
  } else {
    if (extra.length || (command !== "call" && (tool || values.input !== undefined || values.stdin))) {
      throw new BridgeError("INVALID_INPUT", "Invalid arguments. Run with --help.");
    }
    if (values["state-dir"] && command !== "serve") throw new BridgeError("INVALID_INPUT", "--state-dir requires serve.");
    if (values.plugin && (command !== "serve" || values.root || values.agy || values["state-dir"])) {
      throw new BridgeError("INVALID_INPUT", "Use serve --plugin without --root, --agy or --state-dir.");
    }
    const config = values.plugin ? readPluginConfig() : {
      roots: values.root ?? (command === "serve" ? [] : [process.cwd()]),
      binary: values.agy,
      stateDir: values["state-dir"],
    };
    if (!values.plugin && !config.roots.length) {
      throw new BridgeError("INVALID_INPUT", "Configure at least one --root before starting the MCP server.");
    }
    bridge = new AntigravityBridge({
      ...config, version,
      reloadConfig: values.plugin ? readPluginConfig : undefined,
      defaultExecutionMode: values.plugin ? "auto" : "default",
    });
    if (command === "serve") {
      serveMcp(bridge, { confirmApprovals: values.plugin });
    } else if (command === "doctor") {
      process.stdout.write(JSON.stringify(await bridge.capabilities()) + "\n");
      bridge.close();
    } else if (command === "call") {
      if (!readOnlyToolNames.has(tool)) throw new BridgeError("INVALID_INPUT", "Use call with antigravity_capabilities, antigravity_session_list or antigravity_session_read.");
      if (values.input !== undefined && values.stdin) throw new BridgeError("INVALID_INPUT", "Choose one of --input and --stdin.");
      let args;
      try {
        args = JSON.parse(values.stdin ? readFileSync(0, "utf8") : values.input ?? "{}");
      } catch {
        throw new BridgeError("INVALID_INPUT", "Provide tool arguments as a JSON object.");
      }
      process.stdout.write(JSON.stringify(await callTool(bridge, tool, args)) + "\n");
      bridge.close();
    } else {
      throw new BridgeError("INVALID_INPUT", "Unknown command. Run with --help.");
    }
  }
} catch (error) {
  bridge?.close();
  const details = errorDetails(error);
  if (error?.code?.startsWith("ERR_PARSE_ARGS")) details.code = "INVALID_INPUT";
  process.stderr.write(JSON.stringify({ error: details }) + "\n");
  process.exitCode = ["INVALID_INPUT", "INVALID_CWD", "CWD_OUTSIDE_ROOTS"].includes(details.code) ? 2 : 1;
}
