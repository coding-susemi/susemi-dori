// Command-line form of the bridge: parse the flags, call the injected sender, print one JSON result.
// Kept separate from the orchestration so index.mjs stays under the size ceiling and CLI-only imports
// never load in the roundtrip path.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { BodyEndpointError } from "../src/adapters/body-endpoint/errors.mjs";

import { BridgeError } from "./errors.mjs";
import { readTranscriptFile } from "./transcript.mjs";

const USAGE = [
  "usage: node voice/bridge/index.mjs --body-session <id> [options]",
  "",
  "  --body-session <id>        PiOMO body session to prompt (required)",
  "  --agent-dir <dir>          agent dir holding rpc-host-daemon/ (default: PI_CODING_AGENT_DIR)",
  "  --text <text>              transcribed text to send",
  "  --transcript-json <path>   Todo 4 transcription JSON { text, segments?, elapsedMs? }",
  "  --out <path>               also write the result JSON to this file",
  "  --timeout-ms <n>           per-request and turn-completion deadline (default: 120000)",
  "  --help                     show this text",
].join("\n");

function parseArguments(argv) {
  const options = {
    bodySession: undefined,
    agentDir: undefined,
    text: undefined,
    transcriptJson: undefined,
    out: undefined,
    timeoutMs: undefined,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      index += 1;
      const next = argv[index];
      if (next === undefined) throw new BridgeError("BRIDGE_BAD_ARGUMENT", `${flag} needs a value`);
      return next;
    };
    switch (flag) {
      case "--body-session":
        options.bodySession = value();
        break;
      case "--agent-dir":
        options.agentDir = value();
        break;
      case "--text":
        options.text = value();
        break;
      case "--transcript-json":
        options.transcriptJson = value();
        break;
      case "--out":
        options.out = value();
        break;
      case "--timeout-ms":
        options.timeoutMs = Number(value());
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new BridgeError("BRIDGE_BAD_ARGUMENT", `unknown argument ${flag}`);
    }
  }
  if (options.help) return options;
  if (options.bodySession === undefined) throw new BridgeError("BRIDGE_BAD_ARGUMENT", "--body-session is required");
  if ((options.text === undefined) === (options.transcriptJson === undefined)) {
    throw new BridgeError("BRIDGE_BAD_ARGUMENT", "give exactly one of --text or --transcript-json");
  }
  return options;
}

function reportFailure(error, streams) {
  const known = error instanceof BridgeError || error instanceof BodyEndpointError;
  const payload = known
    ? { ok: false, name: error.name, code: error.code, message: error.message, detail: error.detail }
    : { ok: false, name: error instanceof Error ? error.name : "UnknownError", code: "BRIDGE_UNEXPECTED", message: String(error) };
  streams.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  if (!known && error instanceof Error) streams.stderr.write(`${error.stack ?? error.message}\n`);
  process.exitCode = 1;
  return 1;
}

/**
 * @param {readonly string[]} argv
 * @param {(options: Readonly<Record<string, unknown>>) => Promise<Readonly<Record<string, unknown>>>} send
 * @param {{ stdout: Pick<import("node:stream").Writable, "write">, stderr: Pick<import("node:stream").Writable, "write"> }} [streams]
 */
export async function main(argv, send, streams = { stdout: process.stdout, stderr: process.stderr }) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    return reportFailure(error, streams);
  }
  if (options.help) {
    streams.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const transcript = options.transcriptJson === undefined ? options.text : await readTranscriptFile(options.transcriptJson);
    const result = await send({
      transcript,
      bodySession: options.bodySession,
      ...(options.agentDir === undefined ? {} : { agentDir: options.agentDir }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    const payload = JSON.stringify(result, null, 2);
    if (options.out !== undefined) {
      await mkdir(dirname(resolve(options.out)), { recursive: true });
      await writeFile(options.out, `${payload}\n`);
    }
    streams.stdout.write(`${payload}\n`);
    return 0;
  } catch (error) {
    return reportFailure(error, streams);
  }
}
