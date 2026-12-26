import { BodyEndpointError } from "../body-endpoint/errors.mjs";

const WRITES = new Set(["prompt", "follow_up", "steer", "interrupt"]);
export const WRITE_OUTCOME_UNKNOWN = "WRITE_OUTCOME_UNKNOWN";

export class WriteOutcomeUnknown extends Error {
  code = WRITE_OUTCOME_UNKNOWN;

  constructor(cause, requestId) {
    super("Only the endpoint's read-only delivery records can confirm the write", { cause });
    this.requestId = requestId;
  }
}

export function singleSendClient(client, onUncertain) {
  const attempted = new Set();
  return {
    ...client,
    async request(type, fields = {}, options) {
      if (!WRITES.has(type)) return client.request(type, fields, options);
      const requestId = fields.clientMessageId ?? null;
      const key = requestId ?? `interrupt:${fields.turnId}`;
      if (attempted.has(key)) throw new WriteOutcomeUnknown(undefined, requestId);
      attempted.add(key);
      try {
        return await client.request(type, fields, options);
      } catch (error) {
        if (error instanceof BodyEndpointError && error.code !== "BODY_ENDPOINT_REFUSED") {
          const outcome = new WriteOutcomeUnknown(error, requestId);
          onUncertain(outcome);
          throw outcome;
        }
        throw error;
      }
    },
  };
}
