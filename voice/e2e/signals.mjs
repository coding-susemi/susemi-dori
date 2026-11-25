// Signal teardown for the roundtrip CLI. The first SIGINT/SIGTERM aborts the pending runtime
// operation, awaits exactly one close, removes both listeners, and exits with the conventional
// code (130/143); later signals are ignored while that teardown runs.
import { codeOf, messageOf } from './errors.mjs';

export const SIGNAL_EXIT_CODES = Object.freeze({ SIGINT: 130, SIGTERM: 143 });

export function installSignalHandlers({ proc, log, onSignal, close, exit = (code) => proc.exit?.(code) }) {
  let handled = null;
  let exitCode = null;

  const remove = () => {
    proc.off('SIGINT', onSigint);
    proc.off('SIGTERM', onSigterm);
  };

  const handle = (signal) => {
    if (handled !== null) return handled;
    exitCode = SIGNAL_EXIT_CODES[signal];
    log.fail(`signal: ${signal}; closing runtime and exiting ${exitCode}`);
    try {
      onSignal?.(signal);
    } catch (error) { // no-excuse-ok: catch - a failed abort must still lead to close and exit.
      log.fail(`signal-abort: ${codeOf(error)} ${messageOf(error)}`);
    }
    handled = (async () => {
      try {
        await close();
      } catch (error) { // no-excuse-ok: catch - a failed close must not strand the process on a dead runtime.
        log.fail(`signal-close: ${codeOf(error)} ${messageOf(error)}`);
      } finally {
        remove();
      }
      exit(exitCode);
    })();
    return handled;
  };

  const onSigint = () => handle('SIGINT');
  const onSigterm = () => handle('SIGTERM');
  proc.on('SIGINT', onSigint);
  proc.on('SIGTERM', onSigterm);

  return {
    get exitCode() {
      return exitCode;
    },
    async dispose() {
      remove();
      if (handled !== null) await handled;
      return exitCode;
    },
  };
}
