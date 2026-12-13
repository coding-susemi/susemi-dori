import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { noticePrefix } from './config.mjs';

// Persist only receiver-originated messages. A reconnect, model summary or
// quoted transcript must never re-open a past owner's request.
export class Inbox {
  #dir;
  #monitorDescription;
  #botName;
  #active = [];
  #seen = new Map();
  #steps = 0;
  #warnings = 0;
  constructor(dir, {monitorDescription, botName}) {
    this.#dir = dir;
    this.#monitorDescription = monitorDescription;
    this.#botName = botName;
  }
  get active() { return this.#active.length > 0; }
  get delivered() { return this.active && this.#active.every(r=>r.state === 'replied'); }
  get open() { return this.#active.filter(r=>r.state === 'received').map(r=>r.id); }
  #record(request, state, extra = {}) {
    appendFileSync(request.file, JSON.stringify({ time:Date.now(), state, ...extra }) + '\n',
      { flag:state === 'received' ? 'wx' : 'a', mode:0o600, flush:true });
    request.state = state;
  }
  *#parse(content) {
    if (typeof content !== 'string' ||
        !content.startsWith(noticePrefix(this.#monitorDescription))) return;
    for (const match of content.matchAll(/(?:^|\n|: )INBOUND_MSG m=(\d{17,20}) ch=(\d+) th=(none|\d+) [^\n]*\bn=(\d+)\r?\n([\s\S]*?)INBOUND_MSG_END \1\b/g)) {
      const [,id,channel,thread,total,body] = match;
      const lines = body.trimEnd().split(/\r?\n/);
      if (lines.length !== Number(total)) continue;
      const chunks = lines.map((line,i) => {
        const prefix = `INBOUND_MSG_TEXT ${id} ${i+1}/${total} `;
        if (!line.startsWith(prefix)) throw Error('Incomplete Discord record');
        return JSON.parse(line.slice(prefix.length));
      });
      yield {id,channel,thread,text:chunks.join('')};
    }
  }
  #accept(records) {
    const fresh = [];
    for (const data of records) {
      const request = {...data,file:join(this.#dir,`direct-request-${data.id}.jsonl`)};
      try { this.#record(request,'received',data); }
      catch (err) { if (err.code === 'EEXIST') continue; throw err; }
      this.#active.push(request);
      fresh.push(data);
    }
    return fresh;
  }
  receive(message) {
    if (message.role !== 'custom' || message.customType !== 'senpi-monitor:notification' ||
        !message.details?.monitors?.some(m=>m.description === this.#monitorDescription)) return [];
    return this.#accept(this.#parse(message.content));
  }
  async receiveConverted(content, owner, transport, signal) {
    // Senpi's provider can see a plain user block before the custom entry
    // is journaled. Text alone never authorizes a reply.
    for (const data of this.#parse(content)) {
      if (readFileSync(join(this.#dir,'inbound-lastid.txt'),'utf8').trim() !== data.id) continue;
      const target = data.thread === 'none' ? data.channel : data.thread;
      const {messages} = await transport(['message','list',target,'--limit','20'],signal);
      if (!owner || !messages.some(m=>m.id===data.id && m.channel_id===target &&
          m.author===owner && m.content===data.text)) throw Error('Discord source mismatch');
      return this.#accept([data]);
    }
    return [];
  }
  async reply(id, text, transport, signal) {
    const request = this.#active.find(r=>r.id === id);
    if (!request || request.state !== 'received') throw Error('No open Discord request for this id; do not resend.');
    if (typeof text !== 'string' || !text.trim() || text.length > 2000 ||
        /@(?:everyone|here)|<@|^\s*-/i.test(text)) throw Error('Invalid Discord reply');
    signal?.throwIfAborted();
    const target = request.thread === 'none' ? request.channel : request.thread;
    // Reserve synchronously before any IO, including the latest-message check.
    this.#record(request,'checking');
    try {
      const reaction = await transport(['reaction','add',target,id,'👀'],signal);
      if (!reaction.success || reaction.messageId !== id) throw Error('Discord reaction unconfirmed');
      const {messages} = await transport(['message','list',target,'--limit','20'],signal);
      const source = messages.find(m=>m.id === id && m.channel_id === target && m.content === request.text);
      if (!source) throw Error('Original message unavailable; check current conversation');
      if (messages.some(m=>BigInt(m.id)>BigInt(id) && m.author === source.author))
        throw Error('A newer owner message is present; check that message first');
      if (messages.some(m=>BigInt(m.id)>BigInt(id) && m.author === this.#botName))
        throw Error('Bot already responded; do not resend');
      signal?.throwIfAborted();
      this.#record(request,'sending');
      const reply = await transport(['message','send',request.channel,text,
        ...(request.thread === 'none' ? [] : ['--thread',request.thread])],signal);
      if (!/^\d{17,20}$/.test(reply.id) || BigInt(reply.id)<=BigInt(id) ||
          reply.channel_id!==target || reply.author!==this.#botName || reply.content!==text)
        throw Error('Discord receipt mismatch');
      this.#record(request,'replied',{reply:reply.id});
      return reply.id;
    } catch (error) {
      this.#record(request,request.state === 'sending' ? 'unconfirmed' : 'blocked');
      throw error;
    }
  }
  before(call) {
    if (!this.active) return;
    const args = {...call.arguments};
    delete args.summary;
    const key = JSON.stringify([call.name,Object.entries(args).sort(([a],[b])=>a.localeCompare(b))]);
    const count = (this.#seen.get(key) || 0) + 1;
    this.#seen.set(key,count);
    const lookup = call.name === 'read' || /message list|pane (list|read)|--help|readdir|readFile/.test(args.code || '');
    if (lookup) this.#steps++;
    if (/agent-discordbot[\s\S]*\bsend\b/.test(args.code || args.command || ''))
      return 'Use dori_reply only for an open owner request. Do not send through the shell.';
    if (count < 3 && (!lookup || this.#steps <= 24)) return;
    if (++this.#warnings > 2) throw Error('Dori 반복 조회 중지: 수신 요청을 미처리 상태로 저장했습니다.');
    return 'Repeated lookup stopped. Use existing results. Give the owner the verified blocker in Discord if authorized, or stop. Never repeat a previous send or launch.';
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
    for (const request of unresolved) this.#record(request,'pending',{reason, delivery:request.state});
    this.#active = [];
    this.#steps = this.#warnings = 0;
    this.#seen.clear();
    return unresolved.length;
  }
}
