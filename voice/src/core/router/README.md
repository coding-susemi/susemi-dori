# Offline turn router contract

`VoiceRouter` coordinates a bound `VoiceCore`, the normal/control ports from
`bodyChannels(bodyAdapter)` in `src/adapters/body/channels.mjs`, the local `tts.synthesize/cancel` port and the
`player.write/stop` port. Importing these modules opens no connection.

The host supplies canonical finalized/partial transcript events to `turn(event,
authenticated)` and verified streaming backend events to `receiveBody`. The
authenticated arguments are transport metadata, never fields parsed from a
transcript, model output or CLI JSON. Consent and membership stay with the
Discord/game host adapters. The core is the sole state machine.

`turn` admits work immediately and schedules submission without awaiting a job.
`drainWork` waits only for the current data exchange, not for job completion.
`query(requestId)` explicitly reconciles receipts on the serialized data lane.
Status questions read known structured state without waiting for that lane.
Partial corrections never occupy the work queue; the finalized replacement
enters once. A correction after finalization is new work and cannot silently
rewrite an already accepted request.

`bargeIn(authenticated)` fences playback, stops the player and drops queued
speech. It does not signal the backend. `cancel({targetRequestId, controlId},
authenticated)` requires explicit owner text control and uses the separate
control port, even while the data exchange is pending. The existing body wire
calls its target `requestId`; the channel binding performs that exact mapping.
UNKNOWN retains custody, and the receiver alone commits a terminal.

Speech is a closed set of social responses or receipt-derived status templates.
Only explicit nonempty `speakableText` progress/final receipts are eligible for
automatic speech. The mandatory synchronous `secretCheck(text)` must return
exactly `true`, and candidates must fit the 240-code-point limit and their
original audience/transport/body binding. The check runs before synthesis, and
generations/consent are checked again before every PCM write. Private safe
result text goes only to the supplied owner-only `privateText` sink, including
when audience confirmation is missing. Arbitrary receipt/model prose is never
spoken as a work-status claim. Result details remain in private text.

The trusted host registers consequential actions with
`registerAction(targetRequestId, {actionId, kind, description})`. The
`owner-text-control` channel can approve only that exact immutable action.
`takeApproval` returns its one-use, body-generation-bound record. Speech,
transcripts and playback have no approval route. These records do not execute
tools or expand the body's permissions.

The existing bridge permits diagnostic nonces only. `bodyChannels` checks this
contract before queue admission; unsupported text produces an explicit private
refusal, so it cannot obstruct supported queued work. This is not a live
general-purpose body bridge.

The CLI controller accepts `turn`, `status`, `query`, `barge-in`, `cancel` and
`approve`; identity always arrives separately from its embedding host.
An actual JSONL demonstration is available with:

```sh
node voice/src/cli/main.mjs --offline --evidence <directory>
```

That command explicitly uses the in-process fixture and synthetic playback.
It does not discover credentials, contact the body, run model workers, or join
Discord. The host-facing controller is reusable without that fixture.
