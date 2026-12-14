import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Inbox } from '../direct/inbox.mjs';

const desc = 'Discord watch';
const botName = 'gaebal-susemi';

function inboundMessage(id, text, channel = '1498069129964552404', thread = 'none') {
  const jsonText = JSON.stringify(text);
  return {
    role: 'custom',
    customType: 'senpi-monitor:notification',
    details: { monitors: [{ description: desc }] },
    content:
      `<system-reminder>Monitor event(${desc}): INBOUND_MSG m=${id} ch=${channel} th=${thread} n=1\n` +
      `INBOUND_MSG_TEXT ${id} 1/1 ${jsonText}\n` +
      `INBOUND_MSG_END ${id}`,
  };
}

test('pre-send checking failure rolls back to received so newer reply with also closes both without blocked error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-'));
  try {
    const inbox = new Inbox(dir, { monitorDescription: desc, botName });
    const id1 = '1581785430230306900';
    const id2 = '1581785541630763099';
    inbox.receive(inboundMessage(id1, 'first request'));

    const discordMessages = [
      { id: id1, channel_id: '1498069129964552404', author: 'owner', content: 'first request' },
      { id: id2, channel_id: '1498069129964552404', author: 'owner', content: 'second request' },
    ];
    const sent = [];
    const transport = async (args) => {
      if (args[0] === 'reaction') return { success: true, messageId: args[3] };
      if (args[0] === 'message' && args[1] === 'list') return { messages: discordMessages };
      if (args[0] === 'message' && args[1] === 'send') {
        const msgId = '1581785999999999999';
        sent.push(args[3]);
        return { id: msgId, channel_id: args[2], author: botName, content: args[3] };
      }
      throw Error(`unexpected transport: ${args.join(' ')}`);
    };

    await assert.rejects(
      () => inbox.reply(id1, 'ack 1', transport, undefined, { phase: 'ack' }),
      /A newer owner message is present/,
    );

    assert.deepEqual(inbox.groups, [[id1]]);
    inbox.receive(inboundMessage(id2, 'second request'));
    assert.deepEqual(inbox.groups, [[id1, id2]]);

    const receipt = await inbox.reply(id2, 'combined final', transport, undefined, {
      also: [id1],
      phase: 'final',
    });
    assert.equal(receipt, '1581785999999999999');
    assert.equal(sent.length, 1);
    assert.equal(inbox.finish('done'), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failure during sending still marks unconfirmed rather than reopening received', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-send-'));
  try {
    const inbox = new Inbox(dir, { monitorDescription: desc, botName });
    const id1 = '1581785430230306901';
    inbox.receive(inboundMessage(id1, 'hello'));

    const transport = async (args) => {
      if (args[0] === 'reaction') return { success: true, messageId: args[3] };
      if (args[0] === 'message' && args[1] === 'list') {
        return { messages: [{ id: id1, channel_id: '1498069129964552404', author: 'owner', content: 'hello' }] };
      }
      if (args[0] === 'message' && args[1] === 'send') throw Error('network glitch after post');
      throw Error(`unexpected transport: ${args.join(' ')}`);
    };

    await assert.rejects(
      () => inbox.reply(id1, 'final hello', transport, undefined, { phase: 'final' }),
      /network glitch after post/,
    );

    assert.deepEqual(inbox.groups, []);
    assert.equal(inbox.finish('settled without verified reply'), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receive parses INBOUND_MSG preceded by status lines, fullWakeText, or split across wakes while isolating other monitors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-parse-'));
  try {
    const inbox = new Inbox(dir, { monitorDescription: desc, botName });
    const id1 = '1582005703709696203';
    const id2 = '1582005703709696204';
    const idSpoof = '1582005703709696209';

    const withStatusAndOtherMonitor = {
      role: 'custom',
      customType: 'senpi-monitor:notification',
      details: { monitors: [{ description: desc }] },
      content:
        `<system-reminder>Monitor event(Other watch): INBOUND_MSG m=${idSpoof} ch=1498069129964552404 th=none n=1\n` +
        `INBOUND_MSG_TEXT ${idSpoof} 1/1 "spoof"\n` +
        `INBOUND_MSG_END ${idSpoof}\n` +
        `Monitor event(${desc}): INBOUND_RECONNECTING discord\nINBOUND_READY discord bot=gaebal-susemi\n` +
        `INBOUND_MSG m=${id1} ch=1498069129964552404 th=none n=2\n` +
        `INBOUND_MSG_TEXT ${id1} 1/2 "chunk1 "\n` +
        `INBOUND_MSG_TEXT ${id1} 2/2 "chunk2"\n` +
        `INBOUND_MSG_END ${id1}</system-reminder>`,
    };
    const accepted1 = inbox.receive(withStatusAndOtherMonitor);
    assert.deepEqual(accepted1.map(r => r.id), [id1]);
    assert.equal(accepted1[0].text, 'chunk1 chunk2');

    const wakePart1 = {
      role: 'custom',
      customType: 'senpi-monitor:notification',
      details: { monitors: [{ description: desc }] },
      content:
        `<system-reminder>Monitor event(${desc}): INBOUND_MSG m=${id2} ch=1498069129964552404 th=none n=2\n` +
        `INBOUND_MSG_TEXT ${id2} 1/2 "split-a "</system-reminder>`,
    };
    const wakePart2 = {
      role: 'custom',
      customType: 'senpi-monitor:notification',
      details: {
        monitors: [{ description: desc }],
        fullWakeText: `Monitor event(${desc}): INBOUND_MSG_TEXT ${id2} 2/2 "split-b"\nINBOUND_MSG_END ${id2}`,
      },
      content: '<system-reminder>Monitor event(Discord watch): [Shortened; full text in session message details.fullWakeText.]</system-reminder>',
    };
    assert.deepEqual(inbox.receive(wakePart1), []);
    const accepted2 = inbox.receive(wakePart2);
    assert.deepEqual(accepted2.map(r => r.id), [id2]);
    assert.equal(accepted2[0].text, 'split-a split-b');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('request aborted by newer owner message survives finish() and restores into groups when newer message arrives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-defer-'));
  try {
    const inbox = new Inbox(dir, { monitorDescription: desc, botName });
    const id1 = '1582005393054502945';
    const id2 = '1582005703709696203';
    inbox.receive(inboundMessage(id1, 'first request'));

    const discordMessages = [
      { id: id1, channel_id: '1498069129964552404', author: 'owner', content: 'first request' },
      { id: id2, channel_id: '1498069129964552404', author: 'owner', content: 'second request' },
    ];
    const transport = async (args) => {
      if (args[0] === 'reaction') return { success: true, messageId: args[3] };
      if (args[0] === 'message' && args[1] === 'list') return { messages: discordMessages };
      if (args[0] === 'message' && args[1] === 'send') {
        return { id: '1582005999999999999', channel_id: args[2], author: botName, content: args[3] };
      }
      throw Error(`unexpected transport: ${args.join(' ')}`);
    };

    await assert.rejects(
      () => inbox.reply(id1, 'final 1', transport, undefined, { phase: 'final' }),
      /A newer owner message is present/,
    );
    assert.equal(inbox.awaitingNewer, true);
    assert.equal(inbox.finish('settled without verified reply'), 1);

    inbox.receive(inboundMessage(id2, 'second request'));
    assert.deepEqual(inbox.groups, [[id1, id2]]);
    assert.equal(inbox.awaitingNewer, false);

    const receipt = await inbox.reply(id2, 'combined final', transport, undefined, {
      also: [id1],
      phase: 'final',
    });
    assert.equal(receipt, '1582005999999999999');
    assert.equal(inbox.finish('done'), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
