import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const encode = frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n';
const toolResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const agent = 'dori-host';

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
  #nonce = randomUUID();
  #pipe = `\\\\.\\pipe\\dori-${randomUUID()}`;
  #server = createServer(socket => this.#mcp(socket));
  #child;
  #waiting;
  #timer;
  #closed;
  #active = false;
  #config;
  #profile;
  #agyBin;
  constructor(tools, trace, {profile, agyBin}) {
    this.#profile = profile;
    this.#agyBin = agyBin;
    this.tools = tools;
    this.trace = trace;
  }
  async open(system, model = 'gemini-4-hydrogen', effort = 'high') {
    const profile = this.#profile;
    const gemini = agentHome(profile);
    this.#server.listen(this.#pipe);
    await once(this.#server, 'listening');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(USERPROFILE|LOCALAPPDATA|APPDATA|HOMEDRIVE|HOMEPATH|PATH|PATHEXT|SystemRoot|TEMP|TMP|COMSPEC|USERNAME|ProgramFiles|ProgramData|WINDIR|OS|PROCESSOR_ARCHITECTURE|LANG)$/i.test(k)));
    env.HOME = env.USERPROFILE = profile;
    const child = this.#child = spawn(this.#agyBin,
      ['acp', '--agent', agent, '--gemini-dir', gemini],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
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
      cwd: process.cwd(), mcpServers: [{ name: 'dori', command: process.execPath,
        args: [fileURLToPath(new URL('./mcp.mjs', import.meta.url))],
        env: [{ name: 'DORI_PIPE', value: this.#pipe }, { name: 'DORI_NONCE', value: this.#nonce }] }],
      _meta: { antigravity: { systemPrompt: { append: system } } }
    });
    this.id = session.sessionId;
    this.trace('agent', { agent, session:this.id });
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
      // Only the Dori stdio bridge can receive permission to *request* a tool.
      // Senpi still decides whether to run it.
      const call = params.toolCall;
      const name = call?.name;
      const input = call?.rawInput ?? call?.args;
      const tool = name === 'call_mcp_tool' && input?.ServerName === 'dori'
        ? input.ToolName : name?.match(/^mcp_dori_(.+)$/)?.[1];
      const option = params.sessionId === this.id && this.#active && this.tools.some(t => t.name === tool)
        && params.options.find(o => o.kind === 'allow_once');
      this.trace('permission', { name, tool, allowed: !!option });
      this.#child.stdin.write(encode({ id, result: { outcome: option
        ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } }));
      return;
    }
    if (method !== 'session/update' || params.sessionId !== this.id) return;
    const u = params.update;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text')
      this.#emit({ type: 'text', text: u.content.text });
  }
  #mcp(socket) {
    let authenticated = false;
    this.#sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.#sockets.delete(socket);
      if ([...this.#calls.values()].some(c => c.socket === socket)) this.close(Error('MCP disconnected during tool execution'));
    });
    createInterface({ input: socket }).on('line', line => {
      if (!authenticated) {
        if (line !== this.#nonce) return socket.destroy();
        authenticated = true;
        return;
      }
      try {
        const { id, method, params } = JSON.parse(line);
        if (id == null) return;
        const reply = result => socket.write(encode({ id, result }));
        if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: 'dori', version: '1.0.0' } });
        if (method === 'ping') return reply({});
        if (method === 'tools/list') return reply({ tools: this.tools });
        if (method !== 'tools/call') return socket.write(encode({ id, error: { code: -32601, message: 'Unknown method' } }));
        if (!this.#active || !this.tools.some(t => t.name === params.name)) return reply(toolResult('Unavailable', true));
        const call = { type: 'toolCall', id: `dori_${randomUUID()}`, name: params.name, arguments: params.arguments ?? {} };
        this.#calls.set(call.id, { reply, socket });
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
  prompt(prompt) {
    if (this.#active || this.#closed) throw this.#closed || Error('ACP request still active');
    this.#active = true;
    this.trace('prompt', { session: this.id });
    this.#rpc('session/prompt', { sessionId: this.id, prompt }).then(result => {
      this.#active = false;
      if (this.#calls.size || result.stopReason !== 'end_turn') return this.close(Error(`ACP terminated: ${result.stopReason}`));
      this.trace('end', { session: this.id });
      this.#emit({ type: 'done' });
    }, err => this.close(err));
  }
  respond(id, content, isError) {
    const call = this.#calls.get(id);
    if (!call) throw Error('No matching pending MCP tool. Not replaying it.');
    this.#calls.delete(id);
    this.trace('result', { id, isError });
    call.reply({ content, isError });
  }
  async next() {
    if (this.#closed) throw this.#closed;
    if (this.#events.length) return this.#events.shift();
    this.#waiting = Promise.withResolvers();
    return this.#waiting.promise;
  }
  close(err = Error('ACP session closed')) {
    if (this.#closed) return;
    this.#closed = err;
    this.#waiting?.reject(err);
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
      request.reject(err);
    }
    this.#pending.clear();
    this.#calls.clear();
    for (const s of this.#sockets) s.destroy();
    this.#server.close();
    const child = this.#child;
    if (!child || child.exitCode !== null) return;
    if (this.#active && child.stdin.writable) child.stdin.write(encode({ method: 'session/cancel', params: { sessionId: this.id } }));
    child.stdin.end();
    this.#timer = setTimeout(() => child.kill(), 2500);
    this.#timer.unref();
    child.once('exit', () => clearTimeout(this.#timer));
  }
}
