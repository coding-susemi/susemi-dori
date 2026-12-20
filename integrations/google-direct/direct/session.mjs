import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode } from './wire.mjs';

export function sessionUpdateToEvent(u) {
  if (!u || typeof u !== 'object') return null;
  if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text')
    return { type: 'text', text: u.content.text };
  if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.type === 'text')
    return { type: 'thought', text: u.content.text };
  return null;
}

const toolResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const agent = 'dori-host';

// Never add a host capability from a model-supplied name. The two discovery
// calls are local metadata only; glob is translated only when Senpi advertises
// it in the active eval tool. Actual execution still goes through Senpi.
export function catalog(tools) {
  const names = new Set(tools.map(t => t.name));
  const bridge = new Map();
  const add = (name,description,properties) => {
    if (!names.has(name)) bridge.set(name,{name,description,inputSchema:{type:'object',properties,additionalProperties:false}});
  };
  for (const name of ['__list_tools','list_tools']) add(name,'List current Dori MCP tool names and required arguments.',{});
  const evaluation = tools.find(t=>t.name==='eval');
  if (evaluation?.description?.match(/Eval-only tools[^\n]*\bglob\b/i) &&
      evaluation.inputSchema?.properties?.code && evaluation.inputSchema.properties.language) {
    add('glob','Find files via PiOMO eval tool.glob. Use a directory path, a glob pattern and an optional result limit.',
      {path:{type:'string'},pattern:{type:'string'},limit:{type:'integer',minimum:1,maximum:1000}});
  }
  const exposed = [...tools,...bridge.values()];
  const help = exposed.map(t=>`${t.name}(${(t.inputSchema?.required || []).join(',')})`).join(', ');
  return {
    exposed, help,
    resolve(name,args) {
      if (names.has(name)) return {name,arguments:args};
      if (!bridge.has(name)) return {error:`Unavailable tool. Available: ${help}`};
      if (name!=='glob') return {listing:help};
      if (!args || typeof args!=='object' || Array.isArray(args) ||
          Object.keys(args).some(k=>!['pattern','path','limit'].includes(k)) ||
          (args.path!==undefined && typeof args.path!=='string') ||
          (args.pattern!==undefined && (typeof args.pattern!=='string' || !args.pattern.trim())) ||
          (args.limit!==undefined && (!Number.isInteger(args.limit)||args.limit<1||args.limit>1000)))
        return {error:'glob requires string path/pattern and integer limit 1..1000'};
      const query = {pattern:args.pattern ?? '*',path:args.path,limit:args.limit ?? 100};
      return {name:'eval',arguments:{action:'run',language:'js',summary:'요청한 경로의 파일 목록을 확인합니다.',
        code:`print((await tool.glob(${JSON.stringify(query)})).text)`}};
    }
  };
}

// agy silently uses its native tools if the requested agent is missing.
// The same installation root must select both the profile and --gemini-dir.
export function agentHome(home) {
  const gemini = join(home, '.gemini');
  const file = join(gemini, 'config', 'agents', `${agent}.md`);
  const header = readFileSync(file, 'utf8').split(/^---\s*$/m)[1]?.split(/\r?\n/);
  for (const field of [`name: ${agent}`, 'mainAgent: true', 'tools: []', 'inheritCustomizations: false']) {
    if (!header?.includes(field)) throw Error(`Dori ACP: ${file} requires ${field}`);
  }
  return gemini;
}

export class Conversation {
  #seq = 0;
  #pending = new Map();
  #events = [];
  #calls = new Map();
  #sockets = new Set();
  #listed = new Set();
  #nonce = randomUUID();
  #pipe = `\\\\.\\pipe\\dori-${randomUUID()}`;
  #server;
  #noTools = false;
  #childClosed;
  #child;
  #waiting;
  #handoff = null;
  #timer;
  #closed;
  #active = false;
  #config;
  #profile;
  #agyBin;
  #now;
  #cascadeMinAgeMs;
  #expiredReason = null;
  constructor(tools, trace, {profile, agyBin, now = Date.now, cascadeMinAgeMs = 30000}) {
    this.#profile = profile;
    this.#agyBin = agyBin;
    this.#now = now;
    this.#cascadeMinAgeMs = cascadeMinAgeMs;
    this.updateTools(tools);
    this.trace = trace;
  }
  updateTools(tools) {
    this.catalog = catalog(tools);
  }
  get closed() {
    return Boolean(this.#closed);
  }
  get closeReason() {
    return this.#expiredReason ?? this.#closed?.message ?? null;
  }
  hasPendingCall(id) {
    return !this.#closed && this.#calls.has(id);
  }
  get pendingCallCount() {
    return this.#closed ? 0 : this.#calls.size;
  }
  get toolsReady() {
    return !this.#closed && [...this.#listed].some(socket=>socket.writable && !socket.destroyed);
  }
  async open(system, model = 'gemini-4-hydrogen', effort = 'high', {noTools = false} = {}) {
    const profile = this.#profile;
    const gemini = agentHome(profile);
    this.#noTools = noTools;
    if (!noTools) {
      this.#server = createServer(socket => this.#mcp(socket));
      this.#server.listen(this.#pipe);
      await once(this.#server, 'listening');
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(USERPROFILE|LOCALAPPDATA|APPDATA|HOMEDRIVE|HOMEPATH|PATH|PATHEXT|SystemRoot|TEMP|TMP|COMSPEC|USERNAME|ProgramFiles|ProgramData|WINDIR|OS|PROCESSOR_ARCHITECTURE|LANG)$/i.test(k)));
    env.HOME = env.USERPROFILE = profile;
    const child = this.#child = spawn(this.#agyBin,
      ['acp', '--agent', agent, '--gemini-dir', gemini],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.#childClosed = new Promise(resolve => {
      // On Windows the child emits close before libuv releases its process and
      // pipe handles. Cross a full close-callback phase before reporting disposal.
      child.once('close', () => setImmediate(() => setImmediate(resolve)));
    });
    child.once('error', err => this.close(err));
    child.stdin.on('error', err => this.close(err));
    child.once('exit', code => this.close(new Error(`agy stopped (${code})`)));
    createInterface({ input: child.stdout }).on('line', line => {
      try { this.#receive(JSON.parse(line)); } catch (err) { this.close(err); }
    });
    const init = await this.#rpc('initialize', { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'dori-senpi', version: '1.0.0' } });
    if (init.protocolVersion !== 1) throw Error('Unsupported ACP version');
    const session = await this.#rpc('session/new', {
      cwd: process.cwd(), mcpServers: noTools ? [] : [{ name: 'dori', command: process.execPath,
        args: [fileURLToPath(new URL('./mcp.mjs', import.meta.url))],
        env: [{ name: 'DORI_PIPE', value: this.#pipe }, { name: 'DORI_NONCE', value: this.#nonce }] }],
      _meta: { antigravity: { systemPrompt: { append: system } } }
    });
    this.id = session.sessionId;
    this.trace('agent', { agent, session:this.id });
    // agy can return a valid session even after its MCP preload timed out.
    // Do not submit any owner input until the authenticated tools/list exchange.
    if (!noTools && !this.toolsReady) {
      const error = new Error('Dori MCP: tool catalog not loaded before session start');
      error.code = 'DORI_MCP_NOT_READY';
      this.close(error);
      throw error;
    }
    this.#config = session.configOptions;
    await this.select(model, effort);
  }
  async select(model, effort) {
    if (this.#active || this.#closed) throw this.#closed || Error('Cannot change model during an ACP prompt');
    const selected = key => this.#config?.find(v => v.id === key);
    for (const [configId, value] of [['model', model], ['thought_level', effort]]) {
      const option = selected(configId);
      const values = option?.options?.flatMap(o => o.options || [o]).map(o => o.value) || [];
      if (!values.includes(value)) throw Error(`Unsupported ${configId}=${value} for ${model}: ${values.join(',')}`);
      if (option.currentValue !== value) {
        this.#config = (await this.#rpc('session/set_config_option', { sessionId: this.id, configId, value })).configOptions;
      }
    }
    const applied = {model:selected('model')?.currentValue, effort:selected('thought_level')?.currentValue};
    if (applied.model !== model || applied.effort !== effort)
      throw Error(`ACP selection mismatch: ${model}/${effort} vs ${applied.model}/${applied.effort}`);
    this.trace('ready', { ...applied, pid:this.#child.pid, session:this.id });
    return applied;
  }
  #rpc(method, params) {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = ++this.#seq;
    const deferred = Promise.withResolvers();
    this.#pending.set(id, deferred);
    this.#child.stdin.write(encode({ id, method, params }));
    if (method !== 'session/prompt') deferred.timer = setTimeout(() => this.close(Error(`${method} timeout`)), 30000);
    return deferred.promise;
  }
  #receive({ id, method, params, result, error }) {
    if (!method) {
      const request = this.#pending.get(id);
      if (!request) return;
      clearTimeout(request.timer);
      this.#pending.delete(id);
      if (error) request.reject(Error(`ACP ${error.code}: ${error.message?.slice(0,300)}`));
      else request.resolve(result);
      return;
    }
    if (id != null) {
      if (method !== 'session/request_permission') {
        this.#child.stdin.write(encode({ id, error: { code: -32601, message: 'Not supported' } }));
        return;
      }
      if (this.#handoff) {
        this.#child.stdin.write(encode({ id, result: { outcome: { outcome: 'cancelled' } } }));
        return;
      }
      // Only the Dori stdio bridge can receive permission to *request* a tool.
      // Senpi still decides whether to run it.
      const call = params.toolCall;
      const name = call?.name;
      const input = call?.rawInput ?? call?.args;
      const tool = name === 'call_mcp_tool' && input?.ServerName === 'dori'
        ? input.ToolName : name?.match(/^mcp_dori_(.+)$/)?.[1];
      const known = !this.#noTools && this.catalog.exposed.some(t => t.name === tool);
      const same = params.sessionId === this.id && this.#active;
      const stale = same ? this.#oldestPendingCall() : null;
      if (stale && (this.#now() - stale.startedAt) >= this.#cascadeMinAgeMs) {
        this.trace('permission', { name, tool, allowed: false, reason: 'stale_pending_call' });
        this.#child.stdin.write(encode({ id, result: { outcome: { outcome: 'cancelled' } } }));
        this.#expireCalls('ghost_permission_cascade', {
          id: stale.id,
          name: stale.name,
          requestId: stale.requestId,
          ghostTool: tool ?? name,
          elapsedMs: this.#now() - stale.startedAt,
        });
        return;
      }
      const option = same && known && params.options.find(o => o.kind === 'allow_once');
      const reason = !same ? 'inactive' : !known ? 'unavailable' : !option ? 'no-allow-once' : undefined;
      if (same && tool && !known) this.#unavailable = true;
      this.trace('permission', { name, tool, allowed: !!option, reason });
      this.#child.stdin.write(encode({ id, result: { outcome: option
        ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } }));
      return;
    }
    if (method !== 'session/update' || params.sessionId !== this.id) return;
    if (this.#handoff) return;
    const u = params.update;
    const chunk = sessionUpdateToEvent(u);
    if (chunk)
      this.#emit(chunk);
    else if (u.sessionUpdate === 'usage_update') {
      const usage = u._meta?.antigravity?.turnUsage ?? u.turnUsage ?? u.usage ?? null;
      this.#lastUsage = { usage, used: u.used, size: u.size };
      this.trace('usage', { session: this.id, used: u.used, size: u.size, ...(usage || {}) });
      const stale = this.#oldestPendingCall();
      if (stale && (this.#now() - stale.startedAt) >= this.#cascadeMinAgeMs) {
        this.#expireCalls('post_timeout_turn_cascade', {
          id: stale.id,
          name: stale.name,
          requestId: stale.requestId,
          elapsedMs: this.#now() - stale.startedAt,
        });
        return;
      }
      this.#emit({ type: 'usage', usage, used: u.used, size: u.size });
    }
  }
  #oldestPendingCall() {
    const first = this.#calls.entries().next();
    if (first.done) return null;
    const [id, entry] = first.value;
    return { id, ...entry };
  }
  #expireCalls(reason, details = {}) {
    if (this.#closed) return;
    this.#expiredReason = reason;
    this.trace('mcp_call_expired', { session: this.id, reason, ...details });
    this.close(Error(`MCP call expired (${reason})`));
  }
  #handleCancelled(socket, params) {
    const requestId = params?.requestId;
    if (requestId === undefined || requestId === null) return;
    if (this.#handoff && this.#handoff.requestId === requestId) return;
    for (const [callId, entry] of this.#calls) {
      if (entry.socket !== socket || entry.requestId !== requestId) continue;
      const cancelReason = typeof params?.reason === 'string' && params.reason.trim()
        ? params.reason.trim() : 'cancelled';
      this.#expireCalls(`mcp_cancelled:${cancelReason}`, {
        id: callId,
        name: entry.name,
        requestId,
        cancelReason,
        elapsedMs: this.#now() - entry.startedAt,
      });
      return;
    }
  }
  #mcp(socket) {
    let authenticated = false;
    this.#sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.#sockets.delete(socket);
      this.#listed.delete(socket);
      const lost = [...this.#calls.entries()].find(([, c]) => c.socket === socket);
      if (lost) {
        const [id, entry] = lost;
        this.#expireCalls('mcp_disconnected', {
          id,
          name: entry.name,
          requestId: entry.requestId,
          elapsedMs: this.#now() - entry.startedAt,
        });
      }
    });
    createInterface({ input: socket }).on('line', line => {
      if (!authenticated) {
        if (line !== this.#nonce) return socket.destroy();
        authenticated = true;
        return;
      }
      try {
        const { id, method, params } = JSON.parse(line);
        if (id == null) {
          if (method === 'notifications/cancelled') this.#handleCancelled(socket, params);
          return;
        }
        const reply = result => socket.write(encode({ id, result }));
        if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: 'dori', version: '1.0.0' } });
        if (method === 'ping') return reply({});
        if (method === 'tools/list') {
          reply({ tools: this.catalog.exposed });
          this.#listed.add(socket);
          this.trace('tools_ready', {count:this.catalog.exposed.length});
          return;
        }
        if (method !== 'tools/call') return socket.write(encode({ id, error: { code: -32601, message: 'Unknown method' } }));
        if (this.#handoff) return reply(toolResult('Turn cancelled for inline image delivery', true));
        if (!this.#active) return reply(toolResult('Unavailable', true));
        const stale = this.#oldestPendingCall();
        if (stale && (this.#now() - stale.startedAt) >= this.#cascadeMinAgeMs) {
          reply(toolResult('MCP session expired after prior tool timeout', true));
          this.#expireCalls('ghost_tool_cascade', {
            id: stale.id,
            name: stale.name,
            requestId: stale.requestId,
            ghostTool: params?.name,
            elapsedMs: this.#now() - stale.startedAt,
          });
          return;
        }
        const resolved = this.catalog.resolve(params.name, params.arguments ?? {});
        if (resolved.error) return reply(toolResult(resolved.error,true));
        if (resolved.listing) {
          this.trace('discovery',{name:params.name});
          return reply(toolResult(resolved.listing));
        }
        if (params.name!==resolved.name) this.trace('routed',{from:params.name,to:resolved.name});
        const call = { type: 'toolCall', id: `dori_${randomUUID()}`, ...resolved };
        this.#calls.set(call.id, {
          reply,
          socket,
          requestId: id,
          name: call.name,
          startedAt: this.#now(),
        });
        this.trace('tool', { name: call.name, id: call.id });
        this.#emit(call);
      } catch (err) { this.close(err); }
    });
  }
  #emit(event) {
    if (this.#waiting) {
      this.#waiting.resolve(event);
      this.#waiting = undefined;
    } else this.#events.push(event);
  }
  #unavailable = false;
  #lastUsage = null;
  prompt(prompt) {
    if (this.#active || this.#closed) throw this.#closed || Error('ACP request still active');
    if (!this.#noTools && !this.toolsReady) throw Error('Dori MCP: tool connection lost before prompt');
    this.#active = true;
    this.#unavailable = false;
    this.#lastUsage = null;
    this.trace('prompt', { session: this.id, tools:this.#noTools ? [] : this.catalog.exposed.map(t=>t.name) });
    const input = this.#noTools ? prompt : [...prompt,
      {type:'text',text:`<system-reminder>PiOMO tools on MCP server dori (required arguments): ${this.catalog.help}. Use only these exact names via call_mcp_tool. Do not guess tool names. For an unavailable operation, report the blocker using existing evidence.</system-reminder>`}];
    this.#rpc('session/prompt', { sessionId: this.id, prompt:input }).then(result => {
      this.#active = false;
      if (this.#handoff) {
        const handoff = this.#handoff;
        this.#handoff = null;
        clearTimeout(handoff.timer);
        this.#events.length = 0;
        if (this.#calls.size) {
          const err = Error('Unexpected pending MCP calls after continuation cancel');
          handoff.reject(err);
          this.close(err);
          return;
        }
        if (result.stopReason !== 'cancelled' && result.stopReason !== 'end_turn') {
          const err = Error(`ACP continuation cancel terminated: ${result.stopReason}`);
          handoff.reject(err);
          this.close(err);
          return;
        }
        handoff.resolve({ stopReason: result.stopReason });
        return;
      }
      if (this.#calls.size) {
        const pending = [...this.#calls.entries()].map(([id, c]) => ({
          id,
          name: c.name,
          elapsedMs: this.#now() - c.startedAt,
        }));
        this.#expireCalls(`acp_turn_ended:${result.stopReason}`, {
          stopReason: result.stopReason,
          pending,
        });
        return;
      }
      if (result.stopReason !== 'end_turn') return this.close(Error(`ACP terminated: ${result.stopReason}`));
      const usage = result.usage ?? this.#lastUsage?.usage ?? null;
      const used = this.#lastUsage?.used;
      this.trace('end', { session: this.id, ...(usage ? { usage } : {}) });
      this.#emit({ type: 'done', unavailable:this.#unavailable, usage, used });
    }, err => this.close(err));
  }
  respond(id, content, isError) {
    const call = this.#calls.get(id);
    if (!call) throw Error('No matching pending MCP tool. Not replaying it.');
    this.#calls.delete(id);
    this.trace('result', { id, isError });
    call.reply({ content, isError });
  }
  async cancelForContinuation(id, timeoutMs = 10000) {
    if (this.#closed) throw this.#closed;
    const call = this.#calls.get(id);
    if (!call) throw Error('No matching pending MCP tool. Not replaying it.');
    if (this.#calls.size !== 1) throw Error('Cannot cancel turn while other MCP tool calls are pending');
    if (!this.#active || this.#handoff) throw Error('ACP session not ready for continuation cancel');
    if (!this.#child?.stdin?.writable) throw Error('ACP stdin not writable');
    this.#calls.delete(id);
    const deferred = Promise.withResolvers();
    const handoff = {
      requestId: call.requestId,
      resolve: deferred.resolve,
      reject: deferred.reject,
      timer: null,
    };
    handoff.timer = setTimeout(() => {
      if (this.#handoff !== handoff) return;
      this.#handoff = null;
      const err = Error('ACP continuation cancel timeout');
      deferred.reject(err);
      this.close(err);
    }, timeoutMs);
    handoff.timer.unref?.();
    this.#handoff = handoff;
    this.trace('image_handoff_cancel', { session: this.id, id, name: call.name, requestId: call.requestId });
    this.#child.stdin.write(encode({ method: 'session/cancel', params: { sessionId: this.id } }));
    return deferred.promise;
  }
  async next() {
    if (this.#closed) throw this.#closed;
    if (this.#events.length) return this.#events.shift();
    if (this.#waiting) throw Error('ACP next() already awaiting');
    this.#waiting = Promise.withResolvers();
    return this.#waiting.promise;
  }
  close(err = Error('ACP session closed')) {
    if (this.#closed) return this.#childClosed;
    this.#closed = err;
    if (this.#handoff) {
      const handoff = this.#handoff;
      this.#handoff = null;
      clearTimeout(handoff.timer);
      handoff.reject(err);
    }
    this.#waiting?.reject(err);
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
      request.reject(err);
    }
    this.#pending.clear();
    this.#calls.clear();
    for (const s of this.#sockets) s.destroy();
    this.#server?.close();
    const child = this.#child;
    if (this.#noTools) {
      // No persistent session or MCP child to drain. Await stdio closure even on abort.
      if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
      return this.#childClosed;
    }
    if (!child || child.exitCode !== null) return this.#childClosed;
    if (this.#active && child.stdin.writable) child.stdin.write(encode({ method: 'session/cancel', params: { sessionId: this.id } }));
    child.stdin.end();
    this.#timer = setTimeout(() => child.kill(), 2500);
    this.#timer.unref();
    child.once('exit', () => clearTimeout(this.#timer));
    return this.#childClosed;
  }
}
