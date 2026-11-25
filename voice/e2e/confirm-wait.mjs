// Owner confirmation over the live gateway: the isolated confirmation-channel lookup and the
// messageCreate wait. Kept apart from the runtime wiring so one tiny unit owns the rule that only
// a non-mention owner reply created after the prompt can confirm.
import {
  channelMetadataOf,
  evaluateConfirmChannel,
  isEligibleConfirmation,
  judgeConfirmation,
} from './confirm-gate.mjs';
import { E2E_CODES, RoundtripError, messageOf } from './errors.mjs';
import { raceAbort } from './startup.mjs';

/** Resolves on the first eligible owner command; unknown chatter keeps waiting until the budget. */
export function waitForOwnerConfirmation({ client, confirmChannelId, ownerId, botId, promptAtMs, timeoutMs, signal, log }) {
  return new Promise((resolveReply, rejectReply) => {
    let settled = false;
    const finish = (error, reply) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) rejectReply(error);
      else resolveReply(reply);
    };
    const onMessage = (message) => {
      const eligible = isEligibleConfirmation({
        authorId: message.author?.id,
        isBot: Boolean(message.author?.bot),
        channelId: message.channelId,
        createdTimestamp: message.createdTimestamp,
      }, { ownerId, confirmChannelId, promptAtMs: promptAtMs() });
      if (!eligible) return;
      const mentions = [...(message.mentions?.users?.values() ?? [])];
      if (judgeConfirmation({ content: message.content, mentions }, botId).kind === 'unknown') {
        log.line(`confirm: ignored a non-command message id=${message.id}`);
        return;
      }
      finish(null, {
        id: message.id,
        content: message.content,
        channelId: message.channelId,
        createdTimestamp: message.createdTimestamp,
        mentions,
      });
    };
    const abortReason = () => (signal?.reason instanceof Error
      ? signal.reason
      : new RoundtripError(E2E_CODES.INTERRUPTED, 'owner confirmation aborted'));
    const onAbort = () => finish(abortReason());
    const cleanup = () => {
      clearTimeout(timer);
      client.off('messageCreate', onMessage);
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      finish(new RoundtripError(E2E_CODES.CONFIRM_TIMEOUT, `no owner confirmation within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) {
      finish(abortReason());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    client.on('messageCreate', onMessage);
  });
}

export async function openConfirmChannel({ session, options, signal }) {
  if (signal?.aborted) throw new RoundtripError(E2E_CODES.INTERRUPTED, 'confirm channel lookup aborted');
  let channel;
  try {
    channel = await raceAbort(session.client.channels.fetch(options.confirmChannelId), signal, 'confirm channel lookup aborted');
  } catch (error) {
    if (error instanceof RoundtripError) throw error;
    throw new RoundtripError(
      E2E_CODES.CONFIRM_CHANNEL_METADATA_UNAVAILABLE,
      `cannot fetch confirm channel ${options.confirmChannelId}: ${messageOf(error)}`,
    );
  }
  const metadata = channelMetadataOf(channel);
  const verdict = evaluateConfirmChannel(metadata);
  if (!verdict.isolated) {
    throw new RoundtripError(
      verdict.code,
      `confirm channel ${options.confirmChannelId} is not isolated (${verdict.reason})`,
      { detail: { metadata, verdict } },
    );
  }
  return { channel, metadata, verdict };
}
