import { checkpoint } from "../lib/collaboration.mjs";
import { readPluginConfig } from "../lib/plugin-config.mjs";

// Never echo the payload, open the transcript, or call the agent from a hook.
async function check() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) return;
    chunks.push(chunk);
  }
  if (readPluginConfig().collaboration !== "suggest") return;
  return checkpoint(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

try {
  const output = await check();
  if (output) process.stdout.write(JSON.stringify(output) + "\n");
} catch {
  // An unavailable configuration or malformed event must never interrupt work.
}
