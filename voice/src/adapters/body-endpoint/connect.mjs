// Connects to a terminal control endpoint through the installed SDK's own connect function (EV E30):
// the pipe-name derivation and the secret handshake stay in the SDK and are not reimplemented here.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { BodyEndpointError } from "./errors.mjs";

export const DEFAULT_SDK_ROOT = join(homedir(), ".bun", "install", "global", "node_modules", "@code-yeongyu", "senpi");

const BUNDLE_EXPORT_RE = /\bexport\s*\{[^}]*\bconnectRpcClientSocket\b[^}]*\}/;
const resolvedCache = new Map();

/** @param {Readonly<Record<string, string | undefined>>} env */
export function resolveSdkRoot(env) {
  const configured = env.SENPI_SDK_ROOT;
  return configured === undefined || configured === "" ? DEFAULT_SDK_ROOT : configured;
}

async function findBundledSocketChunkUrl(sdkRoot) {
  const chunksDir = join(sdkRoot, "dist/bundle/chunks");
  const entries = (await readdir(chunksDir)).filter((name) => /^chunk-[A-Za-z0-9_-]+\.js$/.test(name)).sort();
  for (const name of entries) {
    const fullPath = join(chunksDir, name);
    const source = await readFile(fullPath, "utf8");
    if (BUNDLE_EXPORT_RE.test(source)) return pathToFileURL(fullPath).href;
  }
  return null;
}

async function loadConnectRpcClientSocket(sdkRoot) {
  const cached = resolvedCache.get(sdkRoot);
  if (cached) return cached;
  const legacyUrl = pathToFileURL(join(sdkRoot, "dist/modes/rpc/rpc-client-socket.js")).href;
  try {
    const mod = await import(legacyUrl);
    if (typeof mod.connectRpcClientSocket === "function") {
      const resolved = { moduleUrl: legacyUrl, connectRpcClientSocket: mod.connectRpcClientSocket };
      resolvedCache.set(sdkRoot, resolved);
      return resolved;
    }
  } catch (legacyError) {
    if (legacyError?.code !== "ERR_MODULE_NOT_FOUND") throw legacyError;
    const chunkUrl = await findBundledSocketChunkUrl(sdkRoot).catch(() => null);
    if (!chunkUrl) throw legacyError;
    const mod = await import(chunkUrl);
    if (typeof mod.connectRpcClientSocket !== "function") throw legacyError;
    const resolved = { moduleUrl: chunkUrl, connectRpcClientSocket: mod.connectRpcClientSocket };
    resolvedCache.set(sdkRoot, resolved);
    return resolved;
  }
  throw new Error(`connectRpcClientSocket not exported by ${legacyUrl}`);
}

/**
 * @param {string} socketPath logical endpoint path from the registry (not the derived pipe name)
 * @param {Readonly<Record<string, string | undefined>>} [env]
 * @returns {Promise<import("node:net").Socket>}
 */
export async function connectEndpoint(socketPath, env = process.env) {
  const sdkRoot = resolveSdkRoot(env);
  let moduleUrl = pathToFileURL(join(sdkRoot, "dist/modes/rpc/rpc-client-socket.js")).href;
  try {
    const loaded = await loadConnectRpcClientSocket(sdkRoot);
    moduleUrl = loaded.moduleUrl;
    return await loaded.connectRpcClientSocket(socketPath, {});
  } catch (cause) {
    throw new BodyEndpointError("BODY_ENDPOINT_CONNECT", `could not connect to ${socketPath}`, {
      cause,
      detail: { socketPath, moduleUrl, reason: cause instanceof Error ? cause.message : String(cause) },
    });
  }
}
