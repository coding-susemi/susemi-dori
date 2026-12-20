import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import { SettingsManager } from '@code-yeongyu/senpi';
import { buildDynamicSystemPrompt, resolvePresetName } from '@code-yeongyu/senpi/prompt-presets';
import { readFileSync } from 'node:fs';
import { createDiscordTransport, createTrace } from './config.mjs';
import { Type } from 'typebox';
import { geminiPreset, loadRuntime } from './runtime.mjs';
import { buildRecoveryPrompt } from './recovery.mjs';
import {
  buildDeferredImagePlaceholder,
  buildInlineImagePrompt,
  decodedBase64Bytes,
  extractToolImages,
  formatSkippedImages,
} from './vision.mjs';
import { parts } from './wire.mjs';

const provider = 'dori-google';

function googlePrompt(event, ctx) {
  const {systemPrompt, systemPromptOptions:options} = event;
  const model = ctx.model;
  const preset = geminiPreset(model, options);
  if (!preset || resolvePresetName({providerID:provider, modelID:model.id, name:model.name})) return;
  const settings = SettingsManager.create(ctx.cwd, ctx.agentDir, {projectTrusted:ctx.isProjectTrusted()});
  const choice = settings.getProjectSettings().promptPreset ?? settings.getGlobalSettings().promptPreset;
  if (choice && choice !== 'auto') return;

  // Render just Senpi's workstation block. Keep prior hooks, project context and user appends intact.
  const workstation = workstationDialect => buildDynamicSystemPrompt({
    selectedTools:options.selectedTools, toolSnippets:{}, promptGuidelines:[], contextFiles:[], skills:[],
    corePrompt:() => '', workstationDialect
  });
  const grounded = systemPrompt.replace(workstation('default'), () => workstation(preset.workstationDialect));
  return {systemPrompt:`${grounded}\n\n${preset.core}\n${preset.tuning}`};
}

function schema(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(schema);
  const copy = Object.fromEntries(Object.entries(value).map(([k,v]) => [k, schema(v)]));
  if (copy.type === 'array' && !copy.items) copy.items = {};
  return copy;
}

// Parse catalog tools surfaced by Senpi's own tool_search results so deferred
// MCP/extension tools can be permitted and activated on their first call.
export function toolSearchCatalogTools(messages) {
  const discovered = new Map();
  for (const message of messages ?? []) {
    if (message?.role !== 'toolResult' || message.toolName !== 'tool_search' || message.isError === true) continue;
    const allowed = Array.isArray(message.details?.matched)
      ? new Set(message.details.matched.filter(name => typeof name === 'string' && name))
      : null;
    const text = Array.isArray(message.content)
      ? message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
      : '';
    const catalogSection = text.split(/\r?\n(?:Eval-only tools matching|The query also names a tool)/)[0] ?? '';
    const lines = catalogSection.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const match = /^- ([A-Za-z0-9_.:-]+) - (.*)$/.exec(lines[i]);
      if (!match) continue;
      const [, name, description] = match;
      if (allowed && !allowed.has(name)) continue;
      let inputSchema = { type: 'object', properties: {} };
      const paramMatch = /^\s+parameters:\s*(\{.*\})\s*$/.exec(lines[i + 1] ?? '');
      if (paramMatch) {
        try {
          const json = JSON.parse(paramMatch[1]);
          if (json && typeof json === 'object' && !Array.isArray(json)) inputSchema = schema(json);
        } catch {}
      }
      discovered.set(name, { name, description, inputSchema });
    }
    if (allowed) {
      for (const name of allowed) {
        if (!discovered.has(name)) {
          discovered.set(name, { name, description: '', inputSchema: { type: 'object', properties: {} } });
        }
      }
    }
  }
  return [...discovered.values()];
}

// A new ACP session has no history. Keep the visible snapshot as data, never
// replay tool calls or use an embedded system message as the side instructions.
function peerInput(messages) {
  const history = messages.slice(0, -1).flatMap(message => {
    if (!['user','assistant','toolResult'].includes(message.role)) return [];
    const blocks = parts(message);
    return blocks.length ? [{type:'text', text:`${message.role}:\n`}, ...blocks] : [];
  });
  const question = messages.at(-1);
  if (question?.role !== 'user') throw Error('Missing peer question');
  return [...history, ...parts(question)];
}

export function mapAcpUsage(raw, used) {
  const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0) ? v : 0;
  const usedNum = num(used);
  if (!raw || typeof raw !== 'object') {
    if (!usedNum) return null;
    return {
      input: usedNum, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: usedNum,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
  }
  const rawInput = num(raw.inputTokens ?? raw.input);
  const output = num(raw.outputTokens ?? raw.output);
  const cacheRead = num(raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cacheRead);
  const cacheWrite = num(raw.cachedWriteTokens ?? raw.cacheWriteTokens ?? raw.cacheWrite);
  const hasReasoning = raw.thoughtTokens !== undefined || raw.reasoning !== undefined;
  const reasoning = num(raw.thoughtTokens ?? raw.reasoning);
  const explicitTotal = num(raw.totalTokens ?? used);
  const cached = cacheRead + cacheWrite;
  let input = rawInput;
  if (cached > 0 && rawInput >= cached && (!explicitTotal || rawInput + output + cached > explicitTotal)) {
    input = Math.max(0, rawInput - cached);
  }
  const totalTokens = explicitTotal || (input + output + cacheRead + cacheWrite);
  const mapped = {
    input, output, cacheRead, cacheWrite, totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  if (hasReasoning) mapped.reasoning = reasoning;
  if (usedNum > 0 && totalTokens !== usedNum) {
    mapped.contextUsage = { input: usedNum, output: 0 };
  }
  return mapped;
}

export default async function register(pi, config, {transport=createDiscordTransport(config), runtime} = {}) {
  const { profile, agyBin, bootBrief, stateDir, monitorDescription, ownerName, botName, homeChannel } = config;
  const trace = createTrace(stateDir);
  const monitorHeader = bootBrief && `<system-reminder>Monitor event(${monitorDescription}): `;
  const { Conversation, revision, Inbox, inboxRevision } = runtime ?? await loadRuntime();
  const createSlot = (isMain = false) => ({
    isMain,
    session: undefined,
    sessionModel: undefined,
    awaiting: undefined,
    pendingImages: [],
    idle: undefined,
    recovering: false,
    busy: false,
    queue: Promise.resolve(),
  });
  const main = createSlot(true);
  const slots = new Set([main]);
  const pendingToolCalls = new Map();
  pi.on('before_agent_start', googlePrompt, {previewSafe:true});
  const inbox = new Inbox(stateDir, {monitorDescription, botName, homeChannel});
  const arrivals = [];
  if (bootBrief) pi.registerTool({
    name:'dori_reply', label:'Dori Discord reply',
    description:'Reply in Discord. Use newest id, plus earlier IDs in also only if addressed together. phase ack is one short receipt before long work; final is the result or blocker. Optional files array attaches images/files on final reply.',
    parameters:Type.Object({id:Type.String(),text:Type.String({minLength:1,maxLength:2000}),
      also:Type.Optional(Type.Array(Type.String())),phase:Type.Optional(Type.String()),
      files:Type.Optional(Type.Array(Type.String()))}),
    async execute(_callId, {id,text,also=[],phase='final',files=[]}, signal) {
      const receipt = await inbox.reply(id,text,transport,signal,{also,phase,files});
      trace('discord_receipt',{verified:true,phase,count:new Set([id,...also]).size,files:files.length});
      const status = phase==='ack' ? 'Acknowledged only. Continue the work and report the result.' : 'Final response delivered. Do not resend.';
      return {content:[{type:'text',text:`Discord delivery confirmed: ${receipt}. ${status}`}],details:{receipt,phase}};
    }
  });
  if (bootBrief && homeChannel) pi.registerTool({
    name:'dori_report', label:'Dori Discord proactive report',
    description:'Send a proactive periodic (30m timer) or lane completion/blocker report to the configured Discord home channel when no open owner request is pending.',
    parameters:Type.Object({text:Type.String({minLength:1,maxLength:2000}),
      files:Type.Optional(Type.Array(Type.String()))}),
    async execute(_callId, {text,files=[]}, signal) {
      const receipt = await inbox.report(text,transport,signal,{files});
      trace('discord_report',{verified:true,channel:homeChannel,files:files.length});
      return {content:[{type:'text',text:`Discord report delivered: ${receipt}.`}],details:{receipt,channel:homeChannel}};
    }
  });
  trace('provider_loaded', {revision,inboxRevision,replyTool:!!bootBrief,reportTool:Boolean(bootBrief && homeChannel)});
  if (bootBrief) pi.on('context', (event, ctx) => {
    if (event.source === 'projection' || !ctx.model?.provider) return;
    const current = event.messages.slice(event.messages.findLastIndex(m=>m.role==='assistant')+1);
    // The host owns the verified inbox. Only the Google stream consumes ACP arrivals.
    for (const message of current) {
      const accepted = inbox.receive(message);
      if (ctx.model.provider === provider) arrivals.push(...accepted);
    }
  });
  const disposeSlot = (slot) => {
    clearTimeout(slot.idle);
    slot.idle = undefined;
    if (slot.awaiting) {
      pendingToolCalls.delete(slot.awaiting.id);
      slot.awaiting = undefined;
    }
    slot.pendingImages.length = 0;
    const closed = slot.session?.close();
    slot.session = slot.sessionModel = undefined;
    slot.recovering = false;
    if (!slot.isMain) slots.delete(slot);
    return closed;
  };
  let compacting = false;
  pi.on('session_before_compact', () => { compacting = true; });
  pi.on('session_compact', () => { compacting = false; });
  pi.on('session_compact_failed', () => { compacting = false; });
  pi.on('session_shutdown', () => {
    compacting = false;
    for (const slot of [...slots]) disposeSlot(slot);
    pendingToolCalls.clear();
    inbox.finish('shutdown');
  });
  pi.on('agent_settled', (_,ctx) => {
    if (main.awaiting) disposeSlot(main);
    arrivals.length = 0;
    if (compacting) return;
    const count = inbox.settle(inbox.limit || 'settled without verified reply');
    if (count) ctx.ui.notify(`도리 답장 미확인 ${count}건: 요청을 보존했습니다.`, 'error');
  });
  function streamSimple(model, context, options = {}) {
    const stream = createAssistantMessageEventStream();
    const id = model.id;
    const effort = options.reasoning ?? model.defaultThinkingLevel;
    const output = {
      role:'assistant', provider, model:id, api:model.api, timestamp:Date.now(),
      content:[], stopReason:'pending',
      usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}
    };
    const messages = context.messages;
    const isPeerSide = options.toolChoice === 'none' ||
      (typeof options.sessionId === 'string' && options.sessionId.includes(':peer:'));
    const resumedCall = !isPeerSide && messages.findLast(m => m.role === 'toolResult' && pendingToolCalls.has(m.toolCallId));
    let slot;
    if (resumedCall) {
      slot = pendingToolCalls.get(resumedCall.toolCallId);
      pendingToolCalls.delete(resumedCall.toolCallId);
    } else if (!isPeerSide && !main.busy && !main.awaiting) {
      slot = main;
    } else {
      slot = createSlot(false);
      slots.add(slot);
    }
    const prevTurn = slot.queue;
    slot.busy = true;
    clearTimeout(slot.idle);
    slot.idle = undefined;
    const abort = () => slot.session?.close(Error('Dori ACP cancelled'));
    async function run() {
      await prevTurn;
      const isMain = slot.isMain;
      stream.push({type:'start', partial:output});
      options.signal?.throwIfAborted();
      options.signal?.addEventListener('abort', abort, {once:true});
      const activeTools = isPeerSide ? [] : getCurrentTools(messages).map(t => ({
        name:t.name, description:t.description, inputSchema:schema(t.parameters)
      }));
      const activeNames = new Set(activeTools.map(t => t.name));
      const tools = isPeerSide ? [] : [
        ...activeTools,
        ...toolSearchCatalogTools(messages).filter(t => !activeNames.has(t.name))
      ];
      const replies = () => tools.filter(t=>t.name==='dori_reply' && inbox.open.length);
      const inputs = isPeerSide ? peerInput(messages) : messages.slice(messages.findLastIndex(m=>m.role==='assistant') + 1)
        .filter(m=>m.role==='user').flatMap(parts);
      const notices = isMain && monitorHeader ? inputs.filter(b=>b.text?.startsWith('<system-reminder>') && b.text.includes(monitorHeader) && /INBOUND_MSG(?: m=|_TEXT |_END )/.test(b.text)) : [];
      if (isMain && !arrivals.length && notices.length)
        arrivals.push(...await inbox.receiveConverted(notices.map(n=>n.text).join('\n'),ownerName,transport,options.signal));
      const received = isMain ? arrivals.splice(0) : [];
      if (received.length) {
        slot.recovering = false;
        inbox.clearLimit();
        trace('discord_received',{count:received.length,replyTool:tools.some(t=>t.name==='dori_reply')});
        await inbox.markRead(received.map(r=>r.id),transport,options.signal);
      }
      const owner = received.length ? [{ type:'text', text:
        'Current Discord owner requests (JSON): ' + JSON.stringify(received) +
        '\nUse the dori MCP tool dori_reply with id (string) and text (Korean) for the authorized response. ' +
        `Read reaction already handled. Open IDs grouped by destination, oldest first: ${JSON.stringify(inbox.groups)}. ` +
        'Use newest id per group; include earlier IDs in also when the response addresses them. ' +
        'For long work or delegation, first send one short acknowledgment with phase ack, then continue. ' +
        'Use phase final for the result or precise blocker; a simple ping needs only final. ' +
        'Do not use bash or agent-discordbot, query the CLI, or search for setup instructions. ' +
        'If delegation was requested, verify actual launch and goal, not help output.' }] : [];
      const openSession = async (sessionTools) => {
        const boot = isMain && bootBrief ? readFileSync(bootBrief, 'utf8') : '';
        const system = (!isPeerSide && getCurrentSystemPrompt(messages)) ||
          (typeof context.systemPrompt === 'string' ? context.systemPrompt : '');
        const instructions = isMain ? (bootBrief ? `${system}\n${boot}\n` +
          `PiOMO root: ${profile}/.omo. The agent directory is ${profile}/.omo/agent. ` +
          'Use the dori MCP tools. Discord replies use dori_reply; periodic (30m) and completion reports without an open request use dori_report instead of CLI instructions above. ' +
          'There is no direct bash tool. Only act on the current request. Never restart watchers on reconnect. ' +
          'Do not execute the boot instructions during normal requests. Work through the host tool results.'
          : `${system}\nUse only the host tools provided by the dori MCP server.`) : system;
        for (let attempt = 0; ; attempt++) {
          options.signal?.throwIfAborted();
          if (!slot.isMain) slots.add(slot);
          slot.session = new Conversation(sessionTools, trace, { profile, agyBin });
          try {
            await slot.session.open(instructions, id, effort, { noTools: isPeerSide });
            slot.sessionModel = id;
            break;
          } catch (error) {
            if (isPeerSide || attempt || error.code !== 'DORI_MCP_NOT_READY') throw error;
            trace('preload_failed', { promptSent: false });
            disposeSlot(slot);
          }
        }
      };
      if (slot.awaiting) {
        const awaiting = slot.awaiting;
        const result = messages.findLast(m => m.role === 'toolResult' && m.toolCallId === awaiting.id);
        if (!result) throw Error('Missing Senpi result; ACP cancelled without replay.');
        if (isMain) inbox.observe(awaiting, result);
        const sessionTools = isMain && (slot.recovering || inbox.limit) ? replies() : tools;
        const extracted = extractToolImages(result);
        const sessionLost = !slot.session ||
          slot.session.closed === true ||
          (typeof slot.session.hasPendingCall === 'function' && !slot.session.hasPendingCall(awaiting.id));
        if (!sessionLost) {
          slot.session.updateTools(sessionTools);
          const hasQueuedImages = slot.pendingImages.length > 0;
          const needsInlineHandoff = (extracted.inlineImages.length > 0 || hasQueuedImages) &&
            typeof slot.session.cancelForContinuation === 'function';
          const remainingCalls = typeof slot.session.pendingCallCount === 'number'
            ? slot.session.pendingCallCount : 1;

          if (!needsInlineHandoff) {
            const returned = extracted.skippedImages.length > 0 && extracted.inlineImages.length === 0
              ? [...extracted.textBlocks, { type: 'text', text: formatSkippedImages(extracted.skippedImages) }]
              : parts(result);
            returned.push(...owner);
            slot.session.respond(awaiting.id, returned, result.isError === true);
            slot.awaiting = undefined;
          } else if (remainingCalls > 1) {
            if (extracted.inlineImages.length > 0 || extracted.skippedImages.length > 0) {
              slot.pendingImages.push({
                awaiting,
                textBlocks: extracted.textBlocks,
                inlineImages: extracted.inlineImages,
                skippedImages: extracted.skippedImages,
                isError: result.isError === true,
                deferred: true,
              });
            }
            const placeholder = extracted.inlineImages.length > 0
              ? buildDeferredImagePlaceholder(awaiting, extracted.textBlocks, extracted.inlineImages, extracted.skippedImages)
              : extracted.skippedImages.length > 0
                ? [...extracted.textBlocks, { type: 'text', text: formatSkippedImages(extracted.skippedImages) }]
                : parts(result);
            placeholder.push(...owner);
            slot.session.respond(awaiting.id, placeholder, result.isError === true);
            slot.awaiting = undefined;
          } else {
            const entries = [
              ...slot.pendingImages.splice(0),
              {
                awaiting,
                textBlocks: extracted.textBlocks,
                inlineImages: extracted.inlineImages,
                skippedImages: extracted.skippedImages,
                isError: result.isError === true,
                deferred: false,
              },
            ];
            const { promptParts, deliveredCount, deliveredBytes, skippedCount } = buildInlineImagePrompt({
              entries,
              owner,
              openGroups: isMain && inbox.open.length ? inbox.groups : [],
            });
            try {
              await slot.session.cancelForContinuation(awaiting.id);
              slot.awaiting = undefined;
              slot.session.prompt(promptParts);
              trace('image_inline_delivered', {
                isMain,
                session: slot.session.id,
                tool: awaiting.name,
                id: awaiting.id,
                count: deliveredCount,
                bytes: deliveredBytes,
                skipped: skippedCount,
                batchTools: entries.length,
                mechanism: 'acp_cancel_prompt_inline',
              });
            } catch (handoffErr) {
              options.signal?.throwIfAborted();
              const previousSession = slot.session?.id;
              const wasRecovering = slot.recovering;
              disposeSlot(slot);
              await openSession(sessionTools);
              slot.recovering = wasRecovering;
              trace('long_tool_session_recovered', {
                isMain,
                previousSession,
                session: slot.session.id,
                tool: awaiting.name,
                id: awaiting.id,
                isError: result.isError === true,
                reason: `image_handoff_fallback:${handoffErr?.message || 'failed'}`,
                recoveredFreshSession: true,
                ownerMessages: received.length,
              });
              const continuation = buildRecoveryPrompt({
                messages,
                awaiting,
                result,
                extraImageEntries: entries.filter(e => e.deferred),
                owner,
                openGroups: isMain && inbox.open.length ? inbox.groups : [],
                monitorHeader: monitorHeader || '',
              });
              slot.session.prompt(continuation);
              const recoveredImages = continuation.filter(b => b.type === 'image');
              if (recoveredImages.length > 0) {
                trace('image_inline_delivered', {
                  isMain,
                  session: slot.session.id,
                  tool: awaiting.name,
                  id: awaiting.id,
                  count: recoveredImages.length,
                  bytes: recoveredImages.reduce((sum, b) => sum + Math.max(0, decodedBase64Bytes(b.data)), 0),
                  skipped: skippedCount,
                  batchTools: entries.length,
                  mechanism: 'recovery_prompt_inline',
                });
              }
            }
          }
        } else {
          const previousSession = slot.session?.id;
          const reason = slot.session?.closeReason ||
            (slot.session?.closed ? 'acp_session_closed' : 'missing_pending_mcp_call');
          const wasRecovering = slot.recovering;
          const deferredEntries = slot.pendingImages.splice(0);
          disposeSlot(slot);
          await openSession(sessionTools);
          slot.recovering = wasRecovering;
          trace('long_tool_session_recovered', {
            isMain,
            previousSession,
            session: slot.session.id,
            tool: awaiting.name,
            id: awaiting.id,
            isError: result.isError === true,
            reason,
            recoveredFreshSession: true,
            ownerMessages: received.length,
          });
          const continuation = buildRecoveryPrompt({
            messages,
            awaiting,
            result,
            extraImageEntries: deferredEntries,
            owner,
            openGroups: isMain && inbox.open.length ? inbox.groups : [],
            monitorHeader: monitorHeader || '',
          });
          slot.session.prompt(continuation);
          const recoveredImages = continuation.filter(b => b.type === 'image');
          if (recoveredImages.length > 0) {
            trace('image_inline_delivered', {
              isMain,
              session: slot.session.id,
              tool: awaiting.name,
              id: awaiting.id,
              count: recoveredImages.length,
              bytes: recoveredImages.reduce((sum, b) => sum + Math.max(0, decodedBase64Bytes(b.data)), 0),
              skipped: extracted.skippedImages.length,
              batchTools: deferredEntries.length + 1,
              mechanism: 'recovery_prompt_inline',
            });
          }
        }
      } else {
        slot.recovering = false;
        slot.pendingImages.length = 0;
        const fresh = isMain ? inputs.filter(b=> !notices.includes(b)) : inputs;
        if (notices.length && !owner.length && !fresh.length && inbox.awaitingConvertedEnd) {
          trace('discord_fragment_buffered', {count:notices.length});
          output.stopReason = 'stop';
          stream.push({type:'done', reason:'stop', message:output});
          return;
        }
        if (isMain && notices.length && !owner.length && !fresh.length) throw Error('No fresh verified Discord message; not replaying.');
        fresh.push(...owner);
        if (!fresh.length) throw Error('Missing current user input; refusing to replay older messages.');
        // ACP accepts the system prompt only at session/new, not when selecting a model.
        if (slot.session && (!slot.session.toolsReady || slot.sessionModel !== id)) disposeSlot(slot);
        if (!slot.session) {
          await openSession(tools);
        } else {
          slot.session.updateTools(tools);
          await slot.session.select(id, effort);
        }
        if (isMain && bootBrief && !owner.length && fresh.some(b=>b.text?.includes('INBOUND_RECONNECTING') || b.text?.includes('INBOUND_READY')) &&
            !fresh.some(b=>b.text?.includes('INBOUND_MSG m='))) {
          fresh.push({type:'text',text:'Discord connection status only. No owner task. Do not call tools or restart anything.'});
        }
        slot.session.prompt(fresh);
      }
      let text = '';
      let textIndex = -1;
      let textEnded = false;
      let thinking = '';
      let thinkingIndex = -1;
      let thinkingEnded = false;
      function endThinking() {
        if (thinkingIndex >= 0 && !thinkingEnded) {
          thinkingEnded = true;
          stream.push({type:'thinking_end',contentIndex:thinkingIndex,content:thinking,partial:output});
        }
      }
      function endText() {
        if (textIndex >= 0 && !textEnded) {
          textEnded = true;
          stream.push({type:'text_end',contentIndex:textIndex,content:text,partial:output});
        }
      }
      function appendThinking(delta) {
        if (!delta) return;
        if (thinkingIndex < 0) {
          thinkingIndex = output.content.length;
          thinkingEnded = false;
          output.content.push({type:'thinking',thinking:''});
          stream.push({type:'thinking_start',contentIndex:thinkingIndex,partial:output});
        }
        output.content[thinkingIndex].thinking = thinking += delta;
        stream.push({type:'thinking_delta',contentIndex:thinkingIndex,delta,partial:output});
      }
      function append(delta) {
          if (!delta) return;
          endThinking();
          if (textIndex < 0) {
            textIndex = output.content.length;
            textEnded = false;
            output.content.push({type:'text',text:''});
            stream.push({type:'text_start',contentIndex:textIndex,partial:output});
          }
          output.content[textIndex].text = text += delta;
          stream.push({type:'text_delta',contentIndex:textIndex,delta,partial:output});
      }
      for (;;) {
        const ev = await slot.session.next();
        if (ev.type === 'thought') {
          appendThinking(ev.text);
          continue;
        }
        if (ev.type === 'text') {
          append(ev.text);
          continue;
        }
        if (ev.type === 'usage') {
          const mapped = mapAcpUsage(ev.usage, ev.used);
          if (mapped) output.usage = mapped;
          continue;
        }
        if (ev.type === 'toolCall') {
          if (!tools.some(t => t.name === ev.name)) throw Error('Tool no longer available');
          if (isMain) {
            const previousLimit = inbox.limit;
            const warning = inbox.before(ev);
            if (warning) {
              if (inbox.limit && !previousLimit) {
                trace('reply_only',{reason:inbox.limit,count:inbox.open.length});
                slot.session.updateTools(replies());
              }
              slot.session.respond(ev.id,[{type:'text',text:warning}],true);
              continue;
            }
          }
          endThinking();
          endText();
          const contentIndex = output.content.length;
          slot.awaiting = ev;
          pendingToolCalls.set(ev.id, slot);
          output.content.push({...ev,arguments:{}});
          stream.push({type:'toolcall_start',contentIndex,partial:output});
          output.content[contentIndex] = ev;
          stream.push({type:'toolcall_delta',contentIndex,delta:JSON.stringify(ev.arguments),partial:output});
          stream.push({type:'toolcall_end',contentIndex,toolCall:ev,partial:output});
          output.stopReason = 'toolUse';
        } else {
          const mapped = ev.usage
            ? mapAcpUsage(ev.usage, ev.used)
            : (!output.usage.totalTokens ? mapAcpUsage(null, ev.used) : null);
          if (mapped) output.usage = mapped;
          // end_turn after an unknown tool is not a broken connection. Ask
          // for the result once on that same conversation, with no execution
          // tools. Never resubmit a previous prompt or an uncertain send.
          const needsReply = isMain && inbox.open.length && replies().length &&
            !inbox.awaitingNewer && !inbox.allAcknowledged;
          if (isPeerSide && !text.trim()) throw Error('Empty ACP peer reply');
          if (!slot.recovering && (needsReply || (!text.trim() && ev.unavailable && (!isMain || !inbox.active)))) {
            options.signal?.throwIfAborted();
            endThinking();
            endText();
            text = ''; textIndex = -1; textEnded = false;
            thinking = ''; thinkingIndex = -1; thinkingEnded = false;
            slot.recovering = true;
            slot.session.updateTools(isMain ? replies() : []);
            trace('finish_request',{session:slot.session.id,replyOnly:!!needsReply,reason:isMain ? inbox.limit : undefined});
            slot.session.prompt([{type:'text',text:
              needsReply ? inbox.finalInstruction() :
              'An unavailable tool was not executed. Do not repeat actions. Give the result or blocker in plain text. No tools.'}]);
            continue;
          }
          if (isMain && inbox.limit && inbox.open.length)
            append('\n조회는 종료했습니다. 디스코드 답장 미확인 요청은 미처리로 보존합니다.');
          if (!text.trim()) {
            trace('no_answer',{session:slot.session?.id,unavailable:ev.unavailable,recovering:slot.recovering,delivered:isMain && inbox.delivered});
            if (isMain && inbox.delivered) append('디스코드 답장 발송을 확인했습니다.');
            else {
              append(slot.recovering || ev.unavailable ? '요청한 도구를 사용할 수 없어 작업을 마치지 못했습니다.' :
                '모델이 답변을 반환하지 않아 작업을 마치지 못했습니다.');
              if (isMain && inbox.active) append(' 디스코드 발송은 확인되지 않았습니다.');
            }
          }
          endThinking();
          endText();
          output.stopReason = 'stop';
          if (isMain) {
            slot.idle = setTimeout(() => disposeSlot(slot), 30 * 60 * 1000);
            slot.idle.unref();
          } else if (!isPeerSide) {
            disposeSlot(slot);
          }
        }
        slot.busy = false;
        if (!isPeerSide) stream.push({type:'done',reason:output.stopReason,message:output});
        break;
      }
    }
    const turn = run().catch(err => {
      trace('provider_error', { isMain: slot.isMain, session: slot.session?.id, aborted: Boolean(options.signal?.aborted), error: err?.message });
      if (!isPeerSide) disposeSlot(slot);
      output.stopReason = options.signal?.aborted ? 'aborted' : 'error';
      output.errorMessage = err.message;
      if (!isPeerSide) stream.push({type:'error',reason:output.stopReason,error:output});
    }).finally(async () => {
      slot.busy = false;
      options.signal?.removeEventListener('abort',abort);
      if (isPeerSide) {
        await disposeSlot(slot);
        trace('peer_disposed', {slots:slots.size});
        stream.push(output.stopReason === 'stop'
          ? {type:'done',reason:'stop',message:output}
          : {type:'error',reason:output.stopReason,error:output});
      }
      stream.end();
    });
    slot.queue = turn.catch(() => {});
    return stream;
  }
  pi.registerProvider(provider, {
    baseUrl:'acp://local/dori', apiKey:'local-cli', api:'dori-agy', streamSimple,
    models:[
      { id:'gemini-4-hydrogen', name:'Hydrogen (Google direct)' },
      { id:'gemini-4-neon', name:'Neon (Google direct)' },
      { id:'gemini-helium', name:'Helium (Google direct)' }
    ].map(({id, name}) => ({
      id, name, reasoning:true,input:['text','image'],
      contextWindow:1048576,maxTokens:65536,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
      defaultThinkingLevel:'high',
      thinkingLevelMap:{off:null,minimal:null,low:'low',medium:'medium',high:'high',xhigh:'xhigh',max:null}
    })).concat([{
      id:'claude-opus-5-5', name:'Claude Opus 5.5 (Google direct)',reasoning:true,input:['text','image'],
      contextWindow:200000,maxTokens:8192,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
      defaultThinkingLevel:'low',
      thinkingLevelMap:{off:null,minimal:null,low:'low',medium:'medium',high:'high',xhigh:null,max:null}
    }])
  });
}
