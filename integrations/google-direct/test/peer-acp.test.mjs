import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Conversation } from '../direct/session.mjs';

// Run `node acp ...` with a tiny wire peer in place of the paid CLI.
function acp() {
  const reply = frame => console.log(JSON.stringify(frame));
  const sessionId = 'peer';
  const option = (id, currentValue) => ({id, currentValue, options:[{value:currentValue}]});
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {method, id, params} = JSON.parse(line);
    if (method === 'initialize') return reply({id, result:{protocolVersion:1}});
    if (method === 'session/new') {
      if (JSON.stringify(params.mcpServers) !== '[]') return reply({id,error:{message:'unexpected MCP'}});
      return reply({id, result:{sessionId, configOptions:[
        option('model','gemini-4-hydrogen'), option('thought_level','low'),
      ]}});
    }
    if (method === 'session/prompt') {
      reply({method:'session/update', params:{sessionId, update:{
        sessionUpdate:'agent_message_chunk',content:{type:'text', text:JSON.stringify(params.prompt)},
      }}});
      reply({id,result:{stopReason:'end_turn'}});
    }
  });
}

test('noTools sends empty mcpServers, no guide and reaps the ACP child before close resolves', async t => {
  const cwd = process.cwd();
  const profile = mkdtempSync(join(tmpdir(), 'peer-acp-'));
  const agents = join(profile,'.gemini','config','agents');
  mkdirSync(agents, {recursive:true});
  writeFileSync(join(agents,'dori-host.md'), readFileSync(new URL('../dori-host.md', import.meta.url)));
  writeFileSync(join(profile,'acp'), `(${acp.toString()})();`);
  let pid;
  const session = new Conversation([], (event, fields) => {
    if (event === 'ready') pid = fields.pid;
  }, {profile, agyBin:process.execPath});
  t.after(async () => {
    process.chdir(cwd);
    await session.close();
    rmSync(profile,{recursive:true,force:true});
  });
  process.chdir(profile);
  const resources = () => process.getActiveResourcesInfo()
    .filter(name => /Timeout|Pipe|TCP|UDP|Process|Socket/i.test(name)).sort();
  const baseline = resources();
  await session.open('system','gemini-4-hydrogen','low',{noTools:true});
  assert.equal(session.toolsReady, false);
  const input = [{type:'text',text:'question'}];
  session.prompt(input);
  assert.deepEqual(await session.next(), {type:'text',text:JSON.stringify(input)});
  assert.equal((await session.next()).type, 'done');
  await session.close();
  assert.deepEqual(resources(), baseline);
  assert.throws(()=>process.kill(pid,0), {code:'ESRCH'});
});
