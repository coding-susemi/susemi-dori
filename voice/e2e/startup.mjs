// Runtime lifecycle for the roundtrip CLI. Signal handlers are installed before the factory, so
// a SIGINT/SIGTERM that lands while the Discord session or model stack is still being created
// closes the resources acquired so far in reverse order instead of leaking them. Teardown is
// idempotent, and the whole unit is testable with an injected process and a stub factory.
import { E2E_CODES, RoundtripError, codeOf, messageOf } from './errors.mjs';
import { installSignalHandlers } from './signals.mjs';

/** Reject with the signal's reason (or a typed INTERRUPTED) as soon as the signal fires. */
export function raceAbort(promise, signal, message) {
  if (signal === null || signal === undefined) return promise;
  // The losing fetch may settle after the abort won; keep it handled so it cannot leak.
  promise.catch(() => {});
  if (signal.aborted) return Promise.reject(abortingError(signal, message));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortingError(signal, message));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function abortingError(signal, message) {
  return signal.reason instanceof Error ? signal.reason : new RoundtripError(E2E_CODES.INTERRUPTED, message);
}

export async function runWithRuntime({ proc, log, createRuntime, runPipeline, exit }) {
  const startupAbort = new AbortController();
  const teardowns = [];
  let runtime = null;
  let result = null;
  let error = null;
  let signalExitCode = null;

  const closeAcquired = async () => {
    for (const teardown of teardowns.splice(0).reverse()) {
      try {
        await teardown();
      } catch (caught) { // no-excuse-ok: catch - every acquired resource gets its own close attempt.
        log.fail(`startup-close: ${codeOf(caught)} ${messageOf(caught)}`);
      }
    }
  };

  const signals = installSignalHandlers({
    proc,
    log,
    ...(exit === undefined ? {} : { exit }),
    onSignal: (signal) => {
      startupAbort.abort(signal);
      runtime?.abort?.(signal);
    },
    close: async () => {
      if (runtime !== null) await runtime.close();
      else await closeAcquired();
    },
  });

  try {
    runtime = await createRuntime({
      signal: startupAbort.signal,
      onAcquire: (teardown) => teardowns.push(teardown),
    });
    if (signals.exitCode === null) result = await runPipeline(runtime);
  } catch (caught) { // no-excuse-ok: catch - the creation failure is returned with its typed code.
    error = caught;
  } finally {
    signalExitCode = await signals.dispose();
    if (runtime !== null) {
      try {
        await runtime.close();
      } catch (caught) { // no-excuse-ok: catch - teardown must not replace the run outcome.
        log.fail(`close: ${codeOf(caught)} ${messageOf(caught)}`);
      }
    } else {
      await closeAcquired();
    }
  }
  return { runtime, result, error, signalExitCode };
}
