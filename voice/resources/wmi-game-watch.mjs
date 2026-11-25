// Read-only Win32_Process watcher. It lists process names only; it never opens, signals, or stops a process.
import { spawn } from "node:child_process";
import { join } from "node:path";

export const DEFAULT_GAME_PROCESS_NAMES = ["crimsondesert.exe", "obs64.exe", "obs32.exe", "obs.exe"];
export const DEFAULT_POLL_INTERVAL_MS = 2_000;
const QUERY_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const POWERSHELL = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

export const WMI_QUERY_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false",
  "$names = @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { $_.Name })",
  "[Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{ names = $names }))",
].join("\n");

const ENCODED_QUERY = Buffer.from(WMI_QUERY_SCRIPT, "utf16le").toString("base64");

export class WmiQueryFailedError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "WmiQueryFailedError";
    this.code = "WMI_QUERY_FAILED";
    this.notice = "게임 프로세스 조회(WMI)에 실패했습니다. PowerShell과 WMI 서비스 상태를 확인해 주세요.";
  }
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeGameProcessNames(gameProcessNames) {
  if (!Array.isArray(gameProcessNames) || gameProcessNames.length === 0 ||
      !gameProcessNames.every((name) => typeof name === "string" && name.trim().length > 0)) {
    throw new TypeError("gameProcessNames must be a non-empty array of process names");
  }
  return gameProcessNames.map((name) => name.trim().toLowerCase());
}

export function parseProcessNames(stdout) {
  const text = typeof stdout === "string" ? stdout.trim() : "";
  if (!text) throw new WmiQueryFailedError("PowerShell returned no process names");
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new WmiQueryFailedError("PowerShell returned invalid JSON", { cause: error });
  }
  const raw = payload?.names;
  const names = Array.isArray(raw) ? raw : [raw];
  if (names.length === 0 || !names.every((name) => typeof name === "string" && name.length > 0)) {
    throw new WmiQueryFailedError("PowerShell returned invalid process names");
  }
  return names;
}

export function matchGameProcesses(processNames, gameProcessNames) {
  return matchProcessNames(processNames, new Set(normalizeGameProcessNames(gameProcessNames)));
}

function matchProcessNames(processNames, wanted) {
  const matched = [];
  for (const name of processNames) {
    const normalized = name.toLowerCase();
    if (wanted.has(normalized) && !matched.includes(normalized)) matched.push(normalized);
  }
  return { active: matched.length > 0, matched };
}

export function queryWin32ProcessNames({ signal, env = process.env, timeoutMs = QUERY_TIMEOUT_MS } = {}) {
  if (env.VOICE_WMI_FAULT === "1") {
    return Promise.reject(new WmiQueryFailedError("VOICE_WMI_FAULT=1"));
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(
        POWERSHELL,
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", ENCODED_QUERY],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, signal },
      );
    } catch (error) {
      reject(new WmiQueryFailedError(`PowerShell 실행 실패: ${describe(error)}`, { cause: error }));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill();
      finish(new WmiQueryFailedError(`Win32_Process query timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    }

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_BYTES) {
        child.kill();
        finish(new WmiQueryFailedError("Win32_Process output exceeded the 8MB limit"));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      const message = signal?.aborted ? "Win32_Process query aborted" : `PowerShell 실행 실패: ${describe(error)}`;
      finish(new WmiQueryFailedError(message, { cause: error }));
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        const detail = stderr.trim();
        finish(new WmiQueryFailedError(`PowerShell exited with code ${code}${detail ? `: ${detail}` : ""}`));
        return;
      }
      try {
        finish(null, parseProcessNames(stdout));
      } catch (error) {
        finish(error);
      }
    });
  });
}

export function createWmiGameWatch(options = {}) {
  const {
    gameProcessNames = DEFAULT_GAME_PROCESS_NAMES,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    query = queryWin32ProcessNames,
    onState = () => {},
    onError = () => {},
  } = options;
  const wanted = new Set(normalizeGameProcessNames(gameProcessNames));
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new TypeError("pollIntervalMs must be a positive integer");
  }
  if (typeof query !== "function" || typeof onState !== "function" || typeof onError !== "function") {
    throw new TypeError("query, onState, and onError must be functions");
  }

  let closed = false;
  let timer = null;
  let controller = null;
  let inFlight = null;
  let initialized = false;
  let healthy = true;
  let state = { ok: false, active: false, matched: [], checkedAt: null, error: null };

  function emit(callback, value) {
    try {
      callback(value);
    } catch (error) {
      // no-excuse-ok: catch - a consumer callback must not break the read-only watch loop.
      console.error("wmi-game-watch callback failed:", error);
    }
  }

  function apply(processNames) {
    if (!Array.isArray(processNames) || !processNames.every((name) => typeof name === "string")) {
      throw new WmiQueryFailedError("Win32_Process query returned invalid names");
    }
    const { active, matched } = matchProcessNames(processNames, wanted);
    const changed = !initialized || !healthy || active !== state.active ||
      matched.join("\u0000") !== state.matched.join("\u0000");
    initialized = true;
    healthy = true;
    state = { ok: true, active, matched, checkedAt: new Date().toISOString(), error: null };
    if (changed) emit(onState, state);
    return state;
  }

  function fail(error) {
    const typed = error instanceof WmiQueryFailedError
      ? error
      : new WmiQueryFailedError(describe(error), { cause: error });
    const wasHealthy = healthy;
    healthy = false;
    state = { ...state, ok: false, error: typed, checkedAt: new Date().toISOString() };
    if (wasHealthy) emit(onError, typed);
    return typed;
  }

  function ensureQuery() {
    if (inFlight) return inFlight;
    controller = new AbortController();
    const activeController = controller;
    inFlight = (async () => {
      try {
        return await query({ signal: activeController.signal });
      } finally {
        controller = null;
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function schedule() {
    if (closed) return;
    timer = setTimeout(() => {
      void runCycle();
    }, pollIntervalMs);
    timer.unref?.();
  }

  async function runCycle() {
    try {
      const names = await ensureQuery();
      if (!closed) apply(names);
    } catch (error) {
      if (!closed) fail(error);
    } finally {
      schedule();
    }
  }

  async function checkNow() {
    if (closed) throw new WmiQueryFailedError("WMI watcher is closed");
    try {
      const names = await ensureQuery();
      if (closed) throw new WmiQueryFailedError("WMI watcher is closed");
      return apply(names);
    } catch (error) {
      throw fail(error);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (controller) controller.abort();
    if (inFlight) await Promise.allSettled([inFlight]);
  }

  schedule();
  return {
    checkNow,
    close,
    getState: () => state,
  };
}
