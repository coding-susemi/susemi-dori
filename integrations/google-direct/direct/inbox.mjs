import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Persist only receiver-originated messages. A reconnect, model summary or
// quoted transcript must never re-open a past owner's request.
export class Inbox {
  #dir;
  #monitorDescription;
  #botName;
  #active = [];
  #deferred = [];
  #partial = '';
  #seen = new Map();
  #lastKey;
  #streak = 0;
  #steps = 0;
  #limit;
  constructor(dir, {monitorDescription, botName}) {
    this.#dir = dir;
    this.#monitorDescription = monitorDescription;
    this.#botName = botName;
  }
  get active() { return this.#active.length > 0; }
  get delivered() { return this.active && this.#active.every(r=>r.state === 'replied'); }
  get open() { return this.#active.filter(r=>r.state === 'received').map(r=>r.id); }
  get limit() { return this.#limit; }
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
  *#parse(content, bufferPartial = false) {
    const sections = this.#sections(content);
    if (!sections.length) return;
    const recordPattern = /(?:^|\n)INBOUND_MSG m=(\d{17,20}) ch=(\d+) th=(none|\d+) [^\n]*\bn=(\d+)\r?\n([\s\S]*?)INBOUND_MSG_END \1\b/g;
    for (const rawSection of sections) {
      const section = bufferPartial && this.#partial ? `${this.#partial}\n${rawSection}` : rawSection;
      if (bufferPartial) this.#partial = '';
      let consumed = 0;
      for (const match of section.matchAll(recordPattern)) {
        const [,id,channel,thread,total,body] = match;
        const lines = body.trimEnd().split(/\r?\n/);
        if (lines.length !== Number(total)) continue;
        const chunks = lines.map((line,i) => {
          const prefix = `INBOUND_MSG_TEXT ${id} ${i+1}/${total} `;
          if (!line.startsWith(prefix)) throw Error('Incomplete Discord record');
          return JSON.parse(line.slice(prefix.length));
        });
        consumed = match.index + match[0].length;
        yield {id,channel,thread,text:chunks.join('')};
      }
      if (bufferPartial) {
        const tail = section.slice(consumed);
        const partialMatch = /(?:^|\n)(INBOUND_MSG m=\d{17,20}[\s\S]*)$/.exec(tail);
        if (partialMatch && partialMatch[1].length <= 65536) this.#partial = partialMatch[1];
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
    return this.#accept(this.#parse(content, true));
  }
  async receiveConverted(content, owner, transport, signal) {
    // Senpi's provider can see a plain user block before the custom entry
    // is journaled. Text alone never authorizes a reply.
    const records = [...this.#parse(content)];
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
  async reply(id, text, transport, signal, {also=[], phase='final'}={}) {
    const request = this.#active.find(r=>r.id === id);
    if (!request || request.state !== 'received') throw Error('No open Discord request for this id; do not resend.');
    const group=this.groups.find(ids=>ids.includes(id));
    if (id!==group.at(-1)) throw Error('Use the newest message ID for this conversation.');
    const batch=[...new Set([id,...also])].map(key=>{
      if (!group.includes(key)) throw Error('Cannot combine unrelated or closed requests.');
      return this.#active.find(r=>r.id===key);
    });
    if (phase!=='final' && phase!=='ack') throw Error('Invalid reply phase');
    if (phase==='ack' && (this.limit || batch.some(r=>r.ack))) throw Error('Acknowledgment not available');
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
          !batch.some(item=>item.ack===m.id)))
        throw Error('Bot already responded; do not resend');
      signal?.throwIfAborted();
      for (const item of batch) this.#record(item,'sending',{phase});
      const reply = await transport(['message','send',request.channel,text,
        ...(request.thread === 'none' ? [] : ['--thread',request.thread])],signal);
      if (!/^\d{17,20}$/.test(reply.id) || BigInt(reply.id)<=BigInt(id) ||
          reply.channel_id!==target || reply.author!==this.#botName || reply.content!==text)
        throw Error('Discord receipt mismatch');
      for (const item of batch) {
        if (phase==='ack') item.ack=reply.id;
        item.newerAborted = false;
        this.#record(item,phase==='ack'?'received':'replied',{phase,reply:reply.id});
      }
      return reply.id;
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
  before(call) {
    if (!this.active || call.name==='dori_reply') return;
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
