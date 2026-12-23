import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('settle preserves acknowledged requests and newer-aborted defers without error counts, and sentReplyIds avoids false Bot already responded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-settle-'));
  try {
    const inbox = new Inbox(dir, { monitorDescription: desc, botName });
    const id1 = '1582076437828079710';
    const id2 = '1582076437828079720';
    const ackId = '1582076530149032158';
    const fileMsgId = '1582076530149032999';
    const pngPath = join(dir, 'capture.png');
    writeFileSync(pngPath, 'fake-png');

    inbox.receive(inboundMessage(id1, 'test workers and dag'));
    const discordMessages = [
      { id: id1, channel_id: '1498069129964552404', author: 'owner', content: 'test workers and dag' },
    ];
    const transport = async (args) => {
      if (args[0] === 'reaction') return { success: true, messageId: args[3] };
      if (args[0] === 'message' && args[1] === 'list') return { messages: discordMessages };
      if (args[0] === 'message' && args[1] === 'send') {
        discordMessages.unshift({ id: ackId, channel_id: args[2], author: botName, content: args[3] });
        return { id: ackId, channel_id: args[2], author: botName, content: args[3] };
      }
      if (args[0] === 'file' && args[1] === 'upload') {
        assert.equal(args[2], '1498069129964552404');
        assert.equal(args[3], pngPath);
        discordMessages.unshift({ id: fileMsgId, channel_id: args[2], author: botName, content: args[5] });
        return { success: true, message_id: fileMsgId, channel_id: args[2], files: [{ filename: 'capture.png' }] };
      }
      throw Error(`unexpected transport: ${args.join(' ')}`);
    };

    await inbox.reply(id1, 'ack', transport, undefined, { phase: 'ack' });
    assert.equal(inbox.allAcknowledged, true);
    assert.equal(inbox.settle('settled without verified reply'), 0);
    assert.deepEqual(inbox.open, [id1]);

    const finalId = await inbox.reply(id1, 'done with capture', transport, undefined, {
      phase: 'final',
      files: [pngPath],
    });
    assert.equal(finalId, fileMsgId);
    assert.deepEqual(inbox.open, []);
    assert.equal(inbox.allAcknowledged, false);

    // An untracked external bot message after id2 still blocks, whereas fileMsgId tracked in sentReplyIds for an earlier request does not block id2.
    inbox.receive(inboundMessage(id2, 'next request'));
    discordMessages.unshift({ id: id2, channel_id: '1498069129964552404', author: 'owner', content: 'next request' });
    // Even if an earlier request's reply (fileMsgId) was after id2...
    const id3 = '1582076437828079715';
    inbox.receive(inboundMessage(id3, 'race request'));
    discordMessages.unshift({ id: id3, channel_id: '1498069129964552404', author: 'owner', content: 'race request' });
    await inbox.reply(id2, 'ok', transport, undefined, { also: [id3], phase: 'ack' });
    assert.equal(inbox.settle('done'), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report sends proactive updates to homeChannel when no owner request is open and registers receipt in sentReplyIds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-report-'));
  try {
    const homeChannel = '1498069129964552404';
    const inbox = new Inbox(dir, { monitorDescription: desc, botName, homeChannel });
    const discordMessages = [];
    const pngPath = join(dir, 'status.png');
    writeFileSync(pngPath, 'fake-png');
    let nextId = 1582400000000000000n;
    const transport = async (args) => {
      if (args[0] === 'reaction') return { success: true, messageId: args[3] };
      if (args[0] === 'message' && args[1] === 'list') return { messages: discordMessages };
      if (args[0] === 'message' && args[1] === 'send') {
        nextId += 1n;
        const msgId = String(nextId);
        discordMessages.unshift({ id: msgId, channel_id: args[2], author: botName, content: args[3] });
        return { id: msgId, channel_id: args[2], author: botName, content: args[3] };
      }
      if (args[0] === 'file' && args[1] === 'upload') {
        nextId += 1n;
        const msgId = String(nextId);
        discordMessages.unshift({ id: msgId, channel_id: args[2], author: botName, content: args[5] });
        return { success: true, message_id: msgId, channel_id: args[2], files: [{ filename: 'status.png' }] };
      }
      throw Error(`unexpected transport: ${args.join(' ')}`);
    };

    const reportId = await inbox.report('[22:08 KST] 약 15% 진행 중', transport);
    assert.equal(reportId, '1582400000000000001');

    const imgReportId = await inbox.report('스크린샷 포함 보고', transport, undefined, { files: [pngPath] });
    assert.equal(imgReportId, '1582400000000000002');

    // Open request blocks proactive report() and forces dori_reply(); prior report ID in sentReplyIds must not block reply().
    const reqId = '1582400000000000000';
    inbox.receive(inboundMessage(reqId, '확인해봐'));
    discordMessages.push({ id: reqId, channel_id: homeChannel, author: 'owner', content: '확인해봐' });
    await assert.rejects(() => inbox.report('overlap', transport), /Open owner request exists/);
    const replyId = await inbox.reply(reqId, '확인했습니다', transport, undefined, { phase: 'final' });
    assert.equal(replyId, '1582400000000000003');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report rejects invalid channel, disallowed mentions, and missing homeChannel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-report-err-'));
  try {
    const noHome = new Inbox(dir, { monitorDescription: desc, botName });
    const noop = async () => { throw Error('should not call transport'); };
    await assert.rejects(() => noHome.report('hi', noop), /Home Discord channel is not configured/);

    const withHome = new Inbox(dir, { monitorDescription: desc, botName, homeChannel: '1498069129964552404' });
    await assert.rejects(() => withHome.report('@everyone ping', noop), /Invalid Discord report/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildLongKoreanText(targetChars) {
  const header = '장문 테스트 "큰따옴표" \'작은따옴표\' 역슬래시 alpha\\beta\\gamma\n줄바꿈 포함 🚀✅🔥\n';
  const unit = '한글장문무손실검증테스트문장입니다.\n';
  const chars = Array.from(header);
  while (chars.length < targetChars) chars.push(...Array.from(unit));
  return chars.slice(0, targetChars).join('');
}

function writeSpoolFile(dir, record) {
  const spoolDir = join(dir, 'inbound-spool');
  mkdirSync(spoolDir, { recursive: true });
  writeFileSync(join(spoolDir, `${record.id}.json`), JSON.stringify(record), 'utf8');
}

function monitorNotice(body) {
  return {
    role: 'custom',
    customType: 'senpi-monitor:notification',
    details: { monitors: [{ description: desc }] },
    content: `<system-reminder>Monitor event(${desc}): ${body}</system-reminder>`,
  };
}

test('spool-backed long Korean messages (1400, 2000, 4000 chars) restore losslessly for sp=1 n=0 and truncated missing END', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-spool-long-'));
  try {
    const channel = '1000000000000000101';
    const thread = '1000000000000000202';
    const inbox = new Inbox(dir, { monitorDescription: desc, botName });

    const cases = [
      { id: '1585359433418936401', chars: 1400, withEnd: true, targetThread: 'none' },
      { id: '1585359433418936402', chars: 2000, withEnd: false, targetThread: thread },
      { id: '1585359433418936403', chars: 4000, withEnd: true, targetThread: 'none', converted: true },
    ];

    for (const c of cases) {
      const fullText = buildLongKoreanText(c.chars);
      assert.equal(Array.from(fullText).length, c.chars);
      writeSpoolFile(dir, {
        id: c.id,
        channel,
        thread: c.targetThread,
        reply_to: 'none',
        files: 0,
        text: fullText,
        catchup: false,
        emittedAt: Date.now(),
      });

      const wire = c.withEnd
        ? `INBOUND_MSG m=${c.id} ch=${channel} th=${c.targetThread} rp=none f=0 cp=0 sp=1 n=0\nINBOUND_MSG_END ${c.id}`
        : `INBOUND_MSG m=${c.id} ch=${channel} th=${c.targetThread} rp=none f=0 cp=0 sp=1 n=0`;

      let accepted;
      if (c.converted) {
        writeFileSync(join(dir, 'inbound-lastid.txt'), c.id);
        const target = c.targetThread === 'none' ? channel : c.targetThread;
        const transport = async () => ({
          messages: [{ id: c.id, channel_id: target, author: 'owner', content: fullText }],
        });
        accepted = await inbox.receiveConverted(monitorNotice(wire).content, 'owner', transport);
      } else {
        accepted = inbox.receive(monitorNotice(wire));
      }

      assert.equal(accepted.length, 1);
      assert.equal(accepted[0].id, c.id);
      assert.equal(accepted[0].channel, channel);
      assert.equal(accepted[0].thread, c.targetThread);
      assert.equal(accepted[0].text, fullText);

      const persisted = JSON.parse(readFileSync(join(dir, `direct-request-${c.id}.jsonl`), 'utf8').trim());
      assert.equal(persisted.text, fullText);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('03:12->03:13 regression: truncated long message buffered in partial recovers chronologically from spool on follow-up message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-0312-'));
  try {
    const channel = '1000000000000000105';
    const longText = buildLongKoreanText(1400);
    const shortText = '디코 안보나!';

    // Verify on both trusted monitor receive() and converted receiveConverted() paths.
    for (const mode of ['monitor', 'converted']) {
      const subDir = join(dir, mode);
      mkdirSync(subDir, { recursive: true });
      const inbox = new Inbox(subDir, { monitorDescription: desc, botName });
      const oldId = mode === 'monitor' ? '1585359433418936392' : '1585359433418936592';
      const newId = mode === 'monitor' ? '1585359660821647413' : '1585359660821647613';

      writeSpoolFile(subDir, {
        id: oldId,
        channel,
        thread: 'none',
        reply_to: 'none',
        files: 0,
        text: longText,
        catchup: false,
        emittedAt: Date.now(),
      });

      const truncatedLong =
        `INBOUND_MSG m=${oldId} ch=${channel} th=none rp=none f=0 cp=0 n=47\n` +
        `INBOUND_MSG_TEXT ${oldId} 1/47 ${JSON.stringify(longText.slice(0, 30))}\n` +
        `INBOUND_MSG_TEXT ${oldId} 2/47 ${JSON.stringify(longText.slice(30, 60))}`;
      const followUp =
        `INBOUND_MSG m=${newId} ch=${channel} th=none rp=none f=0 cp=0 n=1\n` +
        `INBOUND_MSG_TEXT ${newId} 1/1 ${JSON.stringify(shortText)}\n` +
        `INBOUND_MSG_END ${newId}`;

      if (mode === 'monitor') {
        assert.deepEqual(inbox.receive(monitorNotice(truncatedLong)), []);
        const recovered = inbox.receive(monitorNotice(followUp));
        assert.deepEqual(recovered.map((r) => r.id), [oldId, newId]);
        assert.equal(recovered[0].text, longText);
        assert.equal(recovered[1].text, shortText);
        assert.deepEqual(inbox.groups, [[oldId, newId]]);
      } else {
        writeFileSync(join(subDir, 'inbound-lastid.txt'), oldId);
        const transport = async () => ({
          messages: [
            { id: oldId, channel_id: channel, author: 'owner', content: longText },
            { id: newId, channel_id: channel, author: 'owner', content: shortText },
          ],
        });
        assert.deepEqual(await inbox.receiveConverted(monitorNotice(truncatedLong).content, 'owner', transport), []);
        assert.equal(inbox.awaitingConvertedEnd, true);

        writeFileSync(join(subDir, 'inbound-lastid.txt'), newId);
        const recovered = await inbox.receiveConverted(monitorNotice(followUp).content, 'owner', transport);
        assert.equal(inbox.awaitingConvertedEnd, false);
        assert.deepEqual(recovered.map((r) => r.id), [oldId, newId]);
        assert.equal(recovered[0].text, longText);
        assert.equal(recovered[1].text, shortText);
        assert.deepEqual(inbox.groups, [[oldId, newId]]);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unspooled superseded partial logs discord_fragment_dropped while delivering next message, and legacy split wakes still reassemble', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-legacy-drop-'));
  try {
    const channel = '1000000000000000108';
    const inbox = new Inbox(dir, { monitorDescription: desc, botName });
    const droppedId = '1585359433418936701';
    const nextId = '1585359433418936702';
    const splitId = '1585359433418936703';

    assert.deepEqual(
      inbox.receive(monitorNotice(
        `INBOUND_MSG m=${droppedId} ch=${channel} th=none n=5\n` +
        `INBOUND_MSG_TEXT ${droppedId} 1/5 "part1 "\n` +
        `INBOUND_MSG_TEXT ${droppedId} 2/5 "part2"`,
      )),
      [],
    );
    const nextAccepted = inbox.receive(monitorNotice(
      `INBOUND_MSG m=${nextId} ch=${channel} th=none n=1\n` +
      `INBOUND_MSG_TEXT ${nextId} 1/1 "후속 단문"\n` +
      `INBOUND_MSG_END ${nextId}`,
    ));
    assert.deepEqual(nextAccepted.map((r) => r.id), [nextId]);
    assert.equal(nextAccepted[0].text, '후속 단문');

    const events = readFileSync(join(dir, 'direct-events.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const dropEvent = events.find((e) => e.event === 'discord_fragment_dropped' && e.id === droppedId);
    assert.ok(dropEvent);
    assert.equal(dropEvent.reason, 'superseded_without_spool');
    assert.equal(dropEvent.expectedChunks, 5);
    assert.equal(dropEvent.receivedChunks, 2);

    // Legacy 2-wake split without spool still reassembles cleanly.
    assert.deepEqual(
      inbox.receive(monitorNotice(
        `INBOUND_MSG m=${splitId} ch=${channel} th=none n=2\n` +
        `INBOUND_MSG_TEXT ${splitId} 1/2 "legacy-first "`,
      )),
      [],
    );
    const splitAccepted = inbox.receive(monitorNotice(
      `INBOUND_MSG_TEXT ${splitId} 2/2 "legacy-second"\n` +
      `INBOUND_MSG_END ${splitId}`,
    ));
    assert.deepEqual(splitAccepted.map((r) => r.id), [splitId]);
    assert.equal(splitAccepted[0].text, 'legacy-first legacy-second');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spool validation rejects corrupt or mismatched payloads, falls back to inline chunks for short sp=1, and enforces converted owner check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dori-inbox-test-spool-sec-'));
  try {
    const channel = '1000000000000000109';
    const inbox = new Inbox(dir, { monitorDescription: desc, botName });
    const spoolDir = join(dir, 'inbound-spool');
    mkdirSync(spoolDir, { recursive: true });

    // 1. Corrupt JSON spool for sp=1 n=0 must be rejected.
    const badJsonId = '1585359433418936801';
    writeFileSync(join(spoolDir, `${badJsonId}.json`), '{broken-json', 'utf8');
    assert.deepEqual(
      inbox.receive(monitorNotice(`INBOUND_MSG m=${badJsonId} ch=${channel} th=none sp=1 n=0\nINBOUND_MSG_END ${badJsonId}`)),
      [],
    );

    // 2. Mismatched channel/thread/id or non-string text must be rejected.
    const badCases = [
      { id: '1585359433418936802', payload: { id: '1585359433418936802', channel: '9999999999999999999', thread: 'none', text: 'tampered' } },
      { id: '1585359433418936803', payload: { id: '1585359433418936803', channel, thread: '1000000000000000999', text: 'tampered' } },
      { id: '1585359433418936804', payload: { id: '1585359433418936899', channel, thread: 'none', text: 'tampered' } },
      { id: '1585359433418936805', payload: { id: '1585359433418936805', channel, thread: 'none', text: 12345 } },
    ];
    for (const bad of badCases) {
      writeFileSync(join(spoolDir, `${bad.id}.json`), JSON.stringify(bad.payload), 'utf8');
      assert.deepEqual(
        inbox.receive(monitorNotice(`INBOUND_MSG m=${bad.id} ch=${channel} th=none sp=1 n=0\nINBOUND_MSG_END ${bad.id}`)),
        [],
      );
    }

    // 3. Short message with sp=1 n=2 falls back cleanly to inline chunks when spool is missing.
    const shortId = '1585359433418936806';
    const shortRes = inbox.receive(monitorNotice(
      `INBOUND_MSG m=${shortId} ch=${channel} th=none sp=1 n=2\n` +
      `INBOUND_MSG_TEXT ${shortId} 1/2 "인라인 "\n` +
      `INBOUND_MSG_TEXT ${shortId} 2/2 "폴백"\n` +
      `INBOUND_MSG_END ${shortId}`,
    ));
    assert.deepEqual(shortRes.map((r) => r.id), [shortId]);
    assert.equal(shortRes[0].text, '인라인 폴백');

    // 4. Converted sp=1 record still enforces Discord owner verification.
    const spoofId = '1585359433418936807';
    writeSpoolFile(dir, { id: spoofId, channel, thread: 'none', text: 'spoofed text' });
    writeFileSync(join(dir, 'inbound-lastid.txt'), spoofId);
    const wrongOwner = async () => ({
      messages: [{ id: spoofId, channel_id: channel, author: 'intruder', content: 'spoofed text' }],
    });
    await assert.rejects(
      () => inbox.receiveConverted(
        monitorNotice(`INBOUND_MSG m=${spoofId} ch=${channel} th=none sp=1 n=0\nINBOUND_MSG_END ${spoofId}`).content,
        'owner',
        wrongOwner,
      ),
      /Discord source mismatch/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


