// Run the real MCP policy with a fixed workspace and a synthetic ACP peer.
// No executable, workspace or credentials are selected from the user's settings.
import { fileURLToPath } from "node:url";
import { AntigravityBridge } from "../lib/bridge.mjs";
import { serveMcp } from "../lib/mcp.mjs";

const [cwd, stateDir, scenario] = process.argv.slice(2);
if (scenario === "slow review") process.env.BRIDGE_TEST_SLOW_REVIEW = "1";
if (scenario === "follow-up") process.env.BRIDGE_TEST_DESIGN_FOLLOWUP = "1";
serveMcp(new AntigravityBridge({
  roots: [cwd], stateDir, version: "test", collaboration: "suggest",
  binary: fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url)),
}));
