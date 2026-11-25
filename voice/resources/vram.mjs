// GPU VRAM measurement through nvidia-smi, with an injectable exec and a QA fault switch.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const NVIDIA_SMI_ARGS = [
  "--query-gpu=memory.used,memory.total,name",
  "--format=csv,noheader,nounits",
];
const QUERY_TIMEOUT_MS = 5_000;

export class GpuUnavailableError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "GpuUnavailableError";
    this.code = "GPU_UNAVAILABLE";
    this.notice = "GPU를 사용할 수 없습니다. nvidia-smi와 GPU 드라이버 상태를 확인해 주세요.";
  }
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

export function parseGpuVram(stdout) {
  const row = String(stdout)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!row) throw new GpuUnavailableError("nvidia-smi returned no GPU rows");
  const [usedText, totalText, ...nameParts] = row.split(",").map((part) => part.trim());
  const usedMb = Number(usedText);
  const totalMb = Number(totalText);
  const name = nameParts.join(", ");
  if (!Number.isFinite(usedMb) || usedMb < 0 || !Number.isFinite(totalMb) || totalMb <= 0 || name.length === 0) {
    throw new GpuUnavailableError(`nvidia-smi returned an unreadable row: ${row}`);
  }
  return { usedMb, totalMb, name };
}

export function parseGpuVramMb(stdout) {
  return parseGpuVram(stdout).usedMb;
}

export async function readGpuVram({ execFn = execFileAsync, env = process.env } = {}) {
  if (env.VOICE_GPU_UNAVAILABLE === "1") {
    throw new GpuUnavailableError("VOICE_GPU_UNAVAILABLE=1");
  }
  let stdout;
  try {
    ({ stdout } = await execFn("nvidia-smi", NVIDIA_SMI_ARGS, {
      timeout: QUERY_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }));
  } catch (error) {
    throw new GpuUnavailableError(`nvidia-smi 실행 실패: ${describe(error)}`, { cause: error });
  }
  return parseGpuVram(stdout);
}

export async function readGpuVramMb(options = {}) {
  return (await readGpuVram(options)).usedMb;
}
