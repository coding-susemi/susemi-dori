// TTS engine selection and the owner-confirmed default.
//
// Priority: an explicitly passed engine (`--tts-engine` / `options.engine`) > the
// VOICE_TTS_ENGINE environment variable > voice/models/tts-default-engine.json (the
// owner-confirmed default, host-local and gitignored) > the unconfirmed cosyvoice3/F1
// placeholder. Only an explicit request outranks the environment; an absent option is
// never treated as "cosyvoice3".
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TtsError } from "./reference.mjs";

export const TTS_ENGINES = Object.freeze(["cosyvoice3", "supertonic3", "fish", "xtts"]);
export const TTS_VOICE_STYLES = Object.freeze(["F1", "F2", "F3", "F4", "F5"]);
export const DEFAULT_TTS_ENGINE = "cosyvoice3";
export const DEFAULT_TTS_VOICE_STYLE = "F1";
export const TTS_ENGINE_ENV = "VOICE_TTS_ENGINE";
export const TTS_DEFAULT_ENGINE_FILE = "tts-default-engine.json";
const METADATA_KEYS = Object.freeze(["confirmedByOwnerAt", "ownerChoiceRef", "comparedAt"]);

/** Only Supertonic 3 is CPU-only; every other engine holds the GPU while it runs. */
export function engineUsesGpu(engine) {
  return engine !== "supertonic3";
}

export function ttsDefaultEnginePath(voiceDir) {
  return resolve(voiceDir, "models", TTS_DEFAULT_ENGINE_FILE);
}

export function assertTtsEngine(value, source = "--tts-engine") {
  if (typeof value !== "string" || !TTS_ENGINES.includes(value)) {
    throw new TtsError("INVALID_ARGUMENT",
      `INVALID_ENGINE: ${source}=${String(value)} (allowed: ${TTS_ENGINES.join("|")})`);
  }
  return value;
}

export function assertTtsVoiceStyle(value, source = "--tts-voice-style") {
  if (typeof value !== "string" || !TTS_VOICE_STYLES.includes(value)) {
    throw new TtsError("INVALID_ARGUMENT",
      `INVALID_VOICE_STYLE: ${source}=${String(value)} (allowed: ${TTS_VOICE_STYLES.join("|")})`);
  }
  return value;
}

/** Read the owner-confirmed default; a broken file is a misconfiguration, not a silent fallback. */
function readDefaultConfig(path) {
  if (!existsSync(path)) return null;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new TtsError("INVALID_ARGUMENT",
      `DEFAULT_ENGINE_CONFIG_UNREADABLE: ${path} (${error.code ?? error.message})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new TtsError("INVALID_ARGUMENT",
      `DEFAULT_ENGINE_CONFIG_INVALID: ${path} (${error.message})`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TtsError("INVALID_ARGUMENT", `DEFAULT_ENGINE_CONFIG_INVALID: ${path} is not an object`);
  }
  return parsed;
}

/**
 * Resolve the engine and (for Supertonic 3) the voice style the client will use.
 * Metadata the owner gate writes (confirmedByOwnerAt, ownerChoiceRef, comparedAt) is
 * carried through untouched; it never influences priority.
 */
export function resolveTtsConfig({
  voiceDir,
  engine = null,
  voiceStyle = null,
  env = process.env,
  configPath = null,
} = {}) {
  if (typeof voiceDir !== "string" || voiceDir === "") {
    throw new TypeError("A TTS voice dir is required");
  }
  const path = configPath ?? ttsDefaultEnginePath(voiceDir);
  const explicitEngine = engine === null || engine === undefined || engine === ""
    ? null
    : assertTtsEngine(engine);
  const explicitStyle = voiceStyle === null || voiceStyle === undefined || voiceStyle === ""
    ? null
    : assertTtsVoiceStyle(voiceStyle);

  let selected = explicitEngine;
  let source = "explicit";
  if (selected === null) {
    const fromEnv = typeof env?.[TTS_ENGINE_ENV] === "string" ? env[TTS_ENGINE_ENV].trim() : "";
    if (fromEnv !== "") {
      selected = assertTtsEngine(fromEnv, TTS_ENGINE_ENV);
      source = "env";
    }
  }

  // Read the confirmed default only when it can decide something: the engine itself, or the
  // Supertonic 3 style the request did not pin. An explicit request never trips on a stale file.
  const needsConfig = selected === null || (selected === "supertonic3" && explicitStyle === null);
  const saved = needsConfig ? readDefaultConfig(path) : null;
  if (selected === null) {
    if (saved !== null) {
      selected = assertTtsEngine(saved.engine, path);
      source = "default-config";
    } else {
      selected = DEFAULT_TTS_ENGINE;
      source = "unconfirmed-default";
    }
  }

  let style = explicitStyle;
  if (style === null && saved !== null && saved.engine === selected) {
    const savedStyle = saved.voiceStyle;
    style = savedStyle === null || savedStyle === undefined
      ? DEFAULT_TTS_VOICE_STYLE
      : assertTtsVoiceStyle(savedStyle, path);
  }
  if (style === null) style = DEFAULT_TTS_VOICE_STYLE;

  const config = {
    engine: selected,
    usesGpu: engineUsesGpu(selected),
    // Only Supertonic 3 consumes this, but the resolved config always carries a valid preset
    // so owner-confirmed metadata and roundtrip logs never report a missing style.
    voiceStyle: style,
    source,
    isDefaultConfirmed: saved !== null,
    configPath: path,
  };
  if (saved !== null) {
    for (const key of METADATA_KEYS) {
      if (saved[key] !== undefined) config[key] = saved[key];
    }
  }
  return config;
}
