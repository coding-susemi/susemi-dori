// Structured ops records and failure notices shared by the GPU resource guard.
import { GpuUnavailableError } from "./vram.mjs";
import { WmiQueryFailedError } from "./wmi-game-watch.mjs";

const WMI_FAILURE_NOTICE = "게임 프로세스 조회(WMI)에 실패했습니다. PowerShell과 WMI 서비스 상태를 확인해 주세요.";

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

export function failureRecord(error) {
  if (error instanceof GpuUnavailableError || error instanceof WmiQueryFailedError) {
    return { code: error.code, notice: error.notice, message: error.message };
  }
  return { code: "GPU_GUARD_FAILED", notice: "GPU 자원 보호 중 알 수 없는 오류가 발생했습니다.", message: describe(error) };
}

export function wmiFailureRecord(error) {
  if (error instanceof WmiQueryFailedError) return failureRecord(error);
  return { code: "WMI_QUERY_FAILED", notice: WMI_FAILURE_NOTICE, message: describe(error) };
}

export function formatOpsRecord({ event, ...fields }) {
  return `${event} ${JSON.stringify(fields)}`;
}

export function createOpsEmitter(opsLog) {
  if (opsLog === undefined || opsLog === null) return () => {};
  if (typeof opsLog !== "function" && typeof opsLog.line !== "function") {
    throw new TypeError("opsLog must be a function or an object with line()");
  }
  return (event, fields = {}) => {
    const record = { at: new Date().toISOString(), event, ...fields };
    try {
      if (typeof opsLog === "function") opsLog(record);
      else opsLog.line(formatOpsRecord(record));
    } catch (error) {
      // no-excuse-ok: catch - a logging sink must never break GPU resource safety.
      console.error("gpu-guard opsLog failed:", error);
    }
  };
}
