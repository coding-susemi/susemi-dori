import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Persist only receiver-originated messages. A reconnect, model summary or
// quoted transcript must never re-open a past owner's request.
export class Inbox {
  #dir;
  #monitorDescription;
  #botName;
  #active = [];
  #deferred = [];
  // Converted text must never complete a trusted monitor record (or vice versa).
  #partial = { monitor: '', converted: '' };
  get awaitingConvertedEnd() { return Boolean(this.#partial.converted); }
  #seen = new Map();
  #lastKey;
  #streak = 0;
  #steps = 0;
  #limit;
  #sentReplyIds = new Set();
  #homeChannel;
  constructor(dir, {monitorDescription, botName, homeChannel} = {}) {
    this.#dir = dir;
    this.#monitorDescription = monitorDescription;
    this.#botName = botName;
    this.#homeChannel = homeChannel;
  }
  get active() { return this.#active.length > 0; }
  get delivered() { return this.active && this.#active.every(r=>r.state === 'replied'); }
  get open() { return this.#active.filter(r=>r.state === 'received').map(r=>r.id); }
  get allAcknowledged() {
    const open = this.#active.filter(r=>r.state === 'received');
    return open.length > 0 && open.every(r=>Boolean(r.ack));
  }
  get limit() { return this.#limit; }
  clearLimit() {
    this.#limit = undefined;
    this.#lastKey = undefined;
    this.#streak = 0;
  }
  get awaitingNewer() {
    const groups = this.groups;
    return groups.length > 0 && groups.every(ids => {
      const newest = this.#active.find(r => r.id === ids.at(-1));
      return newest?.newerAborted === true;
    });
  }
  get groups() {
    const groups = new Map();
    for (const request of this.#active) {
      if (request.state !== 'received') continue;
      const key = `${request.channel}/${request.thread}`;
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(request.id);
    }
    return [...groups.values()].map(ids=>ids.sort((a,b)=>BigInt(a)<BigInt(b)?-1:1));
  }
  #record(request, state, extra = {}) {
    appendFileSync(request.file, JSON.stringify({ time:Date.now(), state, ...extra }) + '\n',
      { flag:request.state === undefined ? 'wx' : 'a', mode:0o600, flush:true });
    request.state = state;
  }
  #sections(content) {
    if (typeof content !== 'string' || !content.startsWith('<system-reminder>')) return [];
    const marker = `Monitor event(${this.#monitorDescription}): `;
    if (!content.includes(marker)) return [];
    const out = [];
    const nextMonitor = /\nMonitor event\([^)]+\): /g;
    let idx = content.indexOf(marker);
    while (idx >= 0) {
      const bodyStart = idx + marker.length;
      nextMonitor.lastIndex = bodyStart;
      const nextHeader = nextMonitor.exec(content);
      const endTag = content.indexOf('</system-reminder>', bodyStart);
      let bodyEnd = content.length;
      if (nextHeader && nextHeader.index < bodyEnd) bodyEnd = nextHeader.index;
      if (endTag >= 0 && endTag < bodyEnd) bodyEnd = endTag;
      out.push(content.slice(bodyStart, bodyEnd));
      idx = content.indexOf(marker, bodyEnd);
    }
    return out;
  }
  #readSpool(id, channel, thread) {
    if (typeof id !== 'string' || !/^\d{17,20}$/.test(id)) return undefined;
    const file = join(this.#dir, 'inbound-spool', `${id}.json`);
    if (!existsSync(file)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      if (raw.id !== id || raw.channel !== channel || raw.thread !== thread) return undefined;
      if (typeof raw.text !== 'string') return undefined;
      return { id, channel, thread, text: raw.text };
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      return undefined;
    }
  }
  #parseInlineChunks(id, total, body) {
    if (total <= 0) return undefined;
    const trimmed = body.trimEnd();
    if (!trimmed) return undefined;
    const lines = trimmed.split(/\r?\n/);
    if (lines.length !== total) return undefined;
    const chunks = lines.map((line, i) => {
      const prefix = `INBOUND_MSG_TEXT ${id} ${i + 1}/${total} `;
      if (!line.startsWith(prefix)) throw Error('Incomplete Discord record');
      return JSON.parse(line.slice(prefix.length));
    });
    return chunks.join('');
  }
  #countLeadingChunks(id, total, body) {
    if (total <= 0 || !body) return 0;
    const lines = body.trimEnd().split(/\r?\n/);
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      const prefix = `INBOUND_MSG_TEXT ${id} ${i + 1}/${total} `;
      if (!lines[i].startsWith(prefix)) break;
      try {
        JSON.parse(lines[i].slice(prefix.length));
        count += 1;
      } catch (err) {
        if (!(err instanceof Error)) throw err;
        break;
      }
    }
    return count;
  }
  #recordDroppedFragment(fields) {
    try {
      appendFileSync(
        join(this.#dir, 'direct-events.jsonl'),
        JSON.stringify({ time: new Date().toISOString(), host: process.pid, event: 'discord_fragment_dropped', ...fields }) + '\n',
        { mode: 0o600, flush: true },
      );
    } catch (err) {
      if (!(err instanceof Error)) throw err;
    }
  }
  *#parse(content, source) {
    const sections = this.#sections(content);
    if (!sections.length) return;
    const headerPattern = /(?:^|\r?\n)(INBOUND_MSG m=(\d{17,20}) ch=(\d+) th=(none|\d+)([^\n]*))/g;
    for (const rawSection of sections) {
      const previous = this.#partial[source];
      this.#partial[source] = '';
      const section = previous ? `${previous}\n${rawSection}` : rawSection;
      const headers = [...section.matchAll(headerPattern)];
      if (!headers.length) continue;
      for (let idx = 0; idx < headers.length; idx++) {
        const header = headers[idx];
        const blockStart = header.index + header[0].length - header[1].length;
        const blockEnd = idx + 1 < headers.length ? headers[idx + 1].index : section.length;
        const block = section.slice(blockStart, blockEnd);
        const isLast = idx === headers.length - 1;
        const [, , id, channel, thread, attrs] = header;
        const totalMatch = /\bn=(\d+)\b/.exec(attrs);
        if (!totalMatch) continue;
        const total = Number(totalMatch[1]);
        const hasSpool = /\bsp=1\b/.test(attrs);
        const firstNewline = block.indexOf('\n');
        const headerEnd = firstNewline >= 0 ? firstNewline + 1 : block.length;
        const endMatch = new RegExp(`(?:^|\\r?\\n)INBOUND_MSG_END ${id}\\b`).exec(block);

        if (endMatch) {
          const body = endMatch.index > headerEnd ? block.slice(headerEnd, endMatch.index) : '';
          if (hasSpool) {
            const spooled = this.#readSpool(id, channel, thread);
            if (spooled) {
              yield spooled;
              continue;
            }
          }
          const inlineText = this.#parseInlineChunks(id, total, body);
          if (inlineText !== undefined) {
            yield { id, channel, thread, text: inlineText };
            continue;
          }
          const fallbackSpool = hasSpool ? undefined : this.#readSpool(id, channel, thread);
          if (fallbackSpool) {
            yield fallbackSpool;
            continue;
          }
          this.#recordDroppedFragment({
            source, id, channel, thread,
            expectedChunks: total,
            receivedChunks: this.#countLeadingChunks(id, total, body),
            reason: hasSpool ? 'spool_unavailable' : 'incomplete_chunks',
          });
          continue;
        }

        const body = firstNewline >= 0 ? block.slice(headerEnd) : '';
        if (hasSpool) {
          const spooled = this.#readSpool(id, channel, thread);
          if (spooled) {
            yield spooled;
            continue;
          }
        }
        if (isLast) {
          if (block.length <= 65536 && !/(?:^|\n)INBOUND_MSG_END /.test(block)) {
            this.#partial[source] = block;
          }
          continue;
        }
        const spooled = hasSpool ? undefined : this.#readSpool(id, channel, thread);
        if (spooled) {
          yield spooled;
          continue;
        }
        this.#recordDroppedFragment({
          source, id, channel, thread,
          expectedChunks: total,
          receivedChunks: this.#countLeadingChunks(id, total, body),
          reason: 'superseded_without_spool',
        });
      }
    }
  }
  #accept(records) {
    const fresh = [];
    for (const data of records) {
      const request = {...data,file:join(this.#dir,`direct-request-${data.id}.jsonl`)};
      try { this.#record(request,'received',data); }
      catch (err) { if (err.code === 'EEXIST') continue; throw err; }
      for (let i = this.#deferred.length - 1; i >= 0; i--) {
        const prev = this.#deferred[i];
        if (prev.channel === data.channel && prev.thread === data.thread && BigInt(prev.id) < BigInt(data.id)) {
          this.#deferred.splice(i, 1);
          prev.newerAborted = false;
          this.#record(prev, 'received', { resumedBy: data.id });
          this.#active.push(prev);
        }
      }
      this.#active.push(request);
      fresh.push(data);
    }
    return fresh;
  }
  receive(message) {
    if (message.role !== 'custom' || message.customType !== 'senpi-monitor:notification' ||
        !message.details?.monitors?.some(m=>m.description === this.#monitorDescription)) return [];
    const content = typeof message.details?.fullWakeText === 'string' &&
      typeof message.content === 'string' &&
      message.content.includes('[Shortened; full text in session message details.fullWakeText.]')
      ? `<system-reminder>${message.details.fullWakeText}</system-reminder>`
      : message.content;
    return this.#accept(this.#parse(content, 'monitor'));
  }
  async receiveConverted(content, owner, transport, signal) {
    // Senpi's provider can see a plain user block before the custom entry
    // is journaled. Text alone never authorizes a reply.
    const records = [...this.#parse(content, 'converted')];
    if (!records.length) return [];
    const cursor = readFileSync(join(this.#dir,'inbound-lastid.txt'),'utf8').trim();
    if (!records.some(data=>data.id===cursor)) return [];
    const checked = new Map();
    for (const data of records) {
      const target = data.thread === 'none' ? data.channel : data.thread;
      if (!checked.has(target)) checked.set(target,await transport(['message','list',target,'--limit','20'],signal));
      const {messages} = checked.get(target);
      if (!owner || !messages.some(m=>m.id===data.id && m.channel_id===target &&
          m.author===owner && m.content===data.text)) throw Error('Discord source mismatch');
    }
    return this.#accept(records);
  }
  async markRead(ids, transport, signal) {
    for (const id of ids) {
      const request=this.#active.find(r=>r.id===id);
      if (!request || request.reacted) continue;
      const target=request.thread==='none'?request.channel:request.thread;
      signal?.throwIfAborted();
      const result=await transport(['reaction','add',target,id,'👀'],signal);
      if (!result.success || result.messageId!==id) throw Error('Discord reaction unconfirmed');
      request.reacted=true;
    }
  }
  #recoverPending(id) {
    if (typeof id !== 'string' || !/^\d{17,20}$/.test(id)) return undefined;
    const existing = this.#active.find(r => r.id === id);
    if (existing) return existing;
    const file = join(this.#dir, `direct-request-${id}.jsonl`);
    if (!existsSync(file)) return undefined;
    let lines;
    try {
      lines = readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    } catch {
      return undefined;
    }
    if (!lines.length) return undefined;
    const first = lines[0];
    const last = lines[lines.length - 1];
    if (first?.state !== 'received' || first?.id !== id || typeof first?.channel !== 'string' ||
        typeof first?.thread !== 'string' || typeof first?.text !== 'string') return undefined;
    if (lines.some(l => l.state === 'replied' || l.state === 'sending' || l.state === 'unconfirmed')) return undefined;
    if (last?.state !== 'pending' || last?.delivery !== 'received') return undefined;
    const recovered = { ...first, file, state: 'pending' };
    this.#record(recovered, 'received', { recoveredFrom: 'pending' });
    this.#active.push(recovered);
    return recovered;
  }
  async reply(id, text, transport, signal, {also=[], phase='final', files=[]}={}) {
    const request = this.#active.find(r=>r.id === id) ?? this.#recoverPending(id);
    if (!request || request.state !== 'received') throw Error('No open Discord request for this id; do not resend.');
    for (const extraId of also) {
      if (!this.#active.some(r => r.id === extraId)) this.#recoverPending(extraId);
    }
    const group=this.groups.find(ids=>ids.includes(id));
    if (id!==group.at(-1)) throw Error('Use the newest message ID for this conversation.');
    const batch=[...new Set([id,...also])].map(key=>{
      if (!group.includes(key)) throw Error('Cannot combine unrelated or closed requests.');
      return this.#active.find(r=>r.id===key);
    });
    if (phase!=='final' && phase!=='ack') throw Error('Invalid reply phase');
    if (phase==='ack' && (this.limit || batch.some(r=>r.ack))) throw Error('Acknowledgment not available');
    const cleanFiles = files === undefined ? [] : files;
    if (!Array.isArray(cleanFiles)) throw Error('Invalid reply files');
    if (cleanFiles.length > 0) {
      if (phase !== 'final') throw Error('Files are only allowed on final reply');
      if (cleanFiles.length > 10) throw Error('Too many reply files');
      for (const filePath of cleanFiles) {
        if (typeof filePath !== 'string' || !filePath.trim() || /[\r\n\0]/.test(filePath) || !existsSync(filePath))
          throw Error(`Invalid or missing reply file: ${filePath}`);
      }
    }
    if (typeof text !== 'string' || !text.trim() || text.length > 2000 ||
        /@(?:everyone|here)|<@|^\s*-/i.test(text)) throw Error('Invalid Discord reply');
    signal?.throwIfAborted();
    const target = request.thread === 'none' ? request.channel : request.thread;
    // Reserve synchronously before any IO, including the latest-message check.
    for (const item of batch) this.#record(item,'checking',{phase});
    try {
      await this.markRead(batch.map(item=>item.id),transport,signal);
      const {messages} = await transport(['message','list',target,'--limit','20'],signal);
      const source = messages.find(m=>m.id === id && m.channel_id === target && m.content === request.text);
      if (!source) throw Error('Original message unavailable; check current conversation');
      if (!batch.every(item=>messages.some(m=>m.id===item.id && m.channel_id===target &&
          m.author===source.author && m.content===item.text))) throw Error('Combined message mismatch');
      if (messages.some(m=>BigInt(m.id)>BigInt(id) && m.author === source.author))
        throw Error('A newer owner message is present; check that message first');
      if (messages.some(m=>BigInt(m.id)>BigInt(id) && m.author === this.#botName &&
          !batch.some(item=>item.ack===m.id) && !this.#sentReplyIds.has(m.id)))
        throw Error('Bot already responded; do not resend');
      signal?.throwIfAborted();
      for (const item of batch) this.#record(item,'sending',{phase});
      let replyId;
      if (cleanFiles.length > 0) {
        const upload = await transport(['file','upload',request.channel,...cleanFiles,'--text',text,
          ...(request.thread === 'none' ? [] : ['--thread',request.thread])],signal);
        const msgId = upload?.message_id ?? upload?.id;
        if (upload?.success !== true || !/^\d{17,20}$/.test(msgId) || BigInt(msgId)<=BigInt(id) ||
            upload?.channel_id!==target)
          throw Error('Discord upload receipt mismatch');
        replyId = msgId;
      } else {
        const reply = await transport(['message','send',request.channel,text,
          ...(request.thread === 'none' ? [] : ['--thread',request.thread])],signal);
        if (!/^\d{17,20}$/.test(reply.id) || BigInt(reply.id)<=BigInt(id) ||
            reply.channel_id!==target || reply.author!==this.#botName || reply.content!==text)
          throw Error('Discord receipt mismatch');
        replyId = reply.id;
      }
      this.#sentReplyIds.add(replyId);
      for (const item of batch) {
        if (phase==='ack') item.ack=replyId;
        item.newerAborted = false;
        this.#record(item,phase==='ack'?'received':'replied',{phase,reply:replyId});
      }
      return replyId;
    } catch (error) {
      const newer = typeof error?.message === 'string' && error.message.includes('A newer owner message is present');
      for (const item of batch) {
        if (item.state==='sending')
          this.#record(item,'unconfirmed',{phase});
        else if (item.state==='checking') {
          if (newer) item.newerAborted = true;
          this.#record(item,'received',{phase,aborted:error?.message || 'checking failed'});
        }
      }
      throw error;
    }
  }
  async report(text, transport, signal, {channel = this.#homeChannel, files = []} = {}) {
    if (this.open.length > 0) throw Error('Open owner request exists; use dori_reply instead.');
    if (typeof channel !== 'string' || !/^\d{17,20}$/.test(channel))
      throw Error('Home Discord channel is not configured.');
    const cleanFiles = files === undefined ? [] : files;
    if (!Array.isArray(cleanFiles)) throw Error('Invalid report files');
    if (cleanFiles.length > 10) throw Error('Too many report files');
    for (const filePath of cleanFiles) {
      if (typeof filePath !== 'string' || !filePath.trim() || /[\r\n\0]/.test(filePath) || !existsSync(filePath))
        throw Error(`Invalid or missing report file: ${filePath}`);
    }
    if (typeof text !== 'string' || !text.trim() || text.length > 2000 ||
        /@(?:everyone|here)|<@|^\s*-/i.test(text)) throw Error('Invalid Discord report');
    signal?.throwIfAborted();
    let msgId;
    if (cleanFiles.length > 0) {
      const upload = await transport(['file','upload',channel,...cleanFiles,'--text',text],signal);
      const uploadedId = upload?.message_id ?? upload?.id;
      if (upload?.success !== true || !/^\d{17,20}$/.test(uploadedId) || upload?.channel_id !== channel)
        throw Error('Discord upload receipt mismatch');
      msgId = uploadedId;
    } else {
      const sent = await transport(['message','send',channel,text],signal);
      if (!/^\d{17,20}$/.test(sent?.id) || sent?.channel_id !== channel ||
          sent?.author !== this.#botName || sent?.content !== text)
        throw Error('Discord receipt mismatch');
      msgId = sent.id;
    }
    this.#sentReplyIds.add(msgId);
    return msgId;
  }
  before(call) {
    if (!this.active || call.name==='dori_reply' || call.name==='dori_report') return;
    const args = {...call.arguments};
    delete args.summary;
    const key = JSON.stringify([call.name,Object.entries(args).sort(([a],[b])=>a.localeCompare(b))]);
    this.#seen.set(key,(this.#seen.get(key) || 0) + 1);
    this.#streak = key === this.#lastKey ? this.#streak + 1 : 1;
    this.#lastKey = key;
    const code = args.code || '';
    if (/agent-discordbot[\s\S]*\bsend\b/.test(code || args.command || ''))
      return 'Use dori_reply only for an open owner request. Do not send through the shell.';
    if (this.#streak>=4)
      return 'Repeated identical tool call detected; vary arguments, inspect a different state, or proceed to the next action.';
  }
  finalInstruction() {
    return `Stop investigating. Do not repeat an action or claim work was launched without proof. ` +
      `Report verified results and remaining blockers in Korean using only dori_reply (phase final). ` +
      `Same-channel open groups, oldest to newest: ${JSON.stringify(this.groups)}. ` +
      `Use the last ID for id and put earlier IDs explicitly addressed by the answer in also. Never mix groups.`;
  }
  observe(call, result) {
    if (!this.active || !result) return;
    const commands = [call.arguments?.code,call.arguments?.command,
      ...(result.nestedCalls?.calls ?? []).map(c=>c.arguments?.command)].filter(s=>typeof s==='string');
    if (!commands.some(s=>/agent-discordbot(?:\.cmd)?["']?[\s"',]+message[\s"',]+send\b/.test(s))) return;
    let text = result.content.filter(b=>b.type==='text').map(b=>b.text).join('\n').trim();
    if (text.startsWith('"')) {
      try { text = JSON.parse(text); } catch { /* unparseable stdout is not a receipt */ }
    }
    for (const request of this.#active) {
      if (request.state === 'replied') continue;
      const receipt = !result.isError && String(text).split(/\r?\n/).some(line=>{
        if (!line.startsWith('{')) return false;
        let msg;
        try { msg = JSON.parse(line); } catch { return false; }
        if (msg.author !== this.#botName || !/^\d{17,20}$/.test(msg.id) ||
            BigInt(msg.id) <= BigInt(request.id) || !msg.content?.trim?.()) return false;
        const target = request.thread === 'none' ? msg.channel_id === request.channel && !msg.thread_id :
          msg.channel_id === request.thread || (msg.channel_id === request.channel && msg.thread_id === request.thread);
        if (target) this.#record(request,'replied',{reply:msg.id});
        return target;
      });
      if (!receipt) this.#record(request,'unconfirmed');
    }
  }
  settle(reason) {
    const kept = [];
    let failed = 0;
    for (const request of this.#active) {
      if (request.state === 'replied') continue;
      if (request.state === 'received' && request.ack) {
        kept.push(request);
        continue;
      }
      if (request.state === 'received' && request.newerAborted) {
        if (!this.#deferred.some(d => d.id === request.id)) this.#deferred.push(request);
        this.#record(request, 'pending', { reason: 'deferred for newer owner message', delivery: request.state });
        continue;
      }
      this.#record(request, 'pending', { reason, delivery: request.state });
      failed += 1;
    }
    this.#active = kept;
    this.#steps = 0;
    this.#lastKey = undefined;
    this.#streak = 0;
    this.#limit = undefined;
    this.#seen.clear();
    return failed;
  }
  finish(reason) {
    const unresolved = this.#active.filter(r=>r.state !== 'replied');
    for (const request of unresolved) {
      const defer = request.state === 'received' && request.newerAborted &&
        !this.#deferred.some(d => d.id === request.id);
      this.#record(request,'pending',{reason, delivery:request.state});
      if (defer) this.#deferred.push(request);
    }
    this.#active = [];
    this.#steps = 0;
    this.#lastKey = undefined;
    this.#streak = 0;
    this.#limit = undefined;
    this.#seen.clear();
    return unresolved.length;
  }
}
