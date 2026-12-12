import { BridgeError } from "./wire.mjs";

function option(session, category) {
  const entry = session.options.configOptions?.find((candidate) => candidate.category === category);
  if (entry) {
    const choices = (entry.options ?? []).flatMap((item) => item.options ?? [item]);
    return {
      id: entry.id, value: entry.currentValue,
      choices: choices.map(({ value, name }) => ({ value, name })),
    };
  }
  if (category === "mode" && session.options.modes) {
    const modes = session.options.modes;
    return {
      value: modes.currentModeId,
      choices: (modes.availableModes ?? []).map(({ id, name }) => ({ value: id, name })),
    };
  }
}

export function sessionSettings(session) {
  return {
    model: option(session, "model") ?? null,
    effort: option(session, "thought_level") ?? null,
    executionMode: option(session, "mode") ?? null,
  };
}

export function effectiveSettings(session) {
  const settings = sessionSettings(session);
  return {
    model: settings.model?.value ?? null,
    effort: settings.effort?.value ?? null,
    executionMode: settings.executionMode?.value ?? null,
  };
}

function offered(setting, value) {
  return setting?.value === value || setting?.choices.some((entry) => entry.value === value);
}

async function select(session, category, value) {
  if (value === undefined) return;
  const setting = option(session, category);
  if (!setting || !offered(setting, value)) {
    throw new BridgeError(category === "mode" ? "MODE_UNSUPPORTED" : "CONFIG_UNSUPPORTED",
      "Antigravity did not offer " + category + " '" + value + "'. Check antigravity_session_options.");
  }
  if (setting.value === value) return;
  const { client, id, options } = session;
  if (category === "mode" && !setting.id) {
    await client.request("session/set_mode", { sessionId: id, modeId: value });
    options.modes.currentModeId = value;
  } else {
    const result = await client.request("session/set_config_option", {
      sessionId: id, configId: setting.id, value,
    });
    // Model changes can replace the entire set of available thought levels.
    if (Array.isArray(result?.configOptions)) options.configOptions = result.configOptions;
  }
  if (option(session, category)?.value !== value) {
    throw new BridgeError("CONFIG_NOT_APPLIED", "Antigravity did not confirm the selected " + category + ".");
  }
}

export async function configure(session, { model, effort, executionMode, defaultMode }) {
  await select(session, "model", model);
  await select(session, "thought_level", effort);
  const fallback = executionMode === undefined && defaultMode === "auto" && !offered(option(session, "mode"), "auto");
  const mode = executionMode ?? (fallback ? "default" : defaultMode);
  await select(session, "mode", mode);
  const applied = effectiveSettings(session);
  if ((model && model !== applied.model) || (effort && effort !== applied.effort)) {
    throw new BridgeError("CONFIG_NOT_APPLIED", "The agent changed the requested model or effort.");
  }
  return { ...applied, executionModeFallback: fallback ? "auto_unavailable" : undefined };
}

export function updateSettings(session, update) {
  if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
    session.options.configOptions = update.configOptions;
  } else if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
    if (session.options.modes) session.options.modes.currentModeId = update.currentModeId;
    const mode = session.options.configOptions?.find((item) => item.category === "mode");
    if (mode) mode.currentValue = update.currentModeId;
  }
}
