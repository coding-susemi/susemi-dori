import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuntime } from '../direct/runtime.mjs';
import { agentHome } from '../direct/session.mjs';
import { createDiscordTransport, isDoriLaunch, loadConfig, noticePrefix } from '../direct/config.mjs';

const {Inbox} = await loadRuntime();
const fakeId = n => String(n).padStart(17, '0');
const channel=fakeId(201), thread=fakeId(202);
const description='Example Discord owner inbox';
const botName='Example reply bot';
const ownerName='Example owner';
const newInbox = dir => new Inbox(dir, {monitorDescription:description, botName});
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(),'dori-direct-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function event(id) {
  return {role:'custom',customType:'senpi-monitor:notification',details:{monitors:[{description}]},
    content:`<system-reminder>Monitor event(${description}): INBOUND_MSG m=${id} ch=${channel} th=${thread} rp=none f=0 cp=0 n=1\nINBOUND_MSG_TEXT ${id} 1/1 "확인"\nINBOUND_MSG_END ${id}</system-reminder>`};
}
for (const mode of ['success','unknown','newer','wrong-channel','already-replied']) {
  test('thread reply: ' + mode, async t => {
    const dir = scratch(t);
    const id = fakeId(1), next = fakeId(2);
    const inbox=newInbox(dir);
    assert.deepEqual(inbox.receive({...event(id),role:'user'}),[]);
    assert.equal(inbox.receive(event(id)).length,1);
    let sends=0;
    const transport=async args=>{
      if (args[0]==='reaction') {
        assert.equal(args[2],thread);
        return {success:true,messageId:id};
      }
      if (args[1]==='list') {
        assert.equal(args[2],thread);
        const messages=[{id,channel_id:thread,author:ownerName,content:'확인'}];
        if(mode==='newer'||mode==='already-replied') messages.unshift({id:next,author:mode==='newer'?ownerName:botName});
        return {messages};
      }
      assert.deepEqual(args,['message','send',channel,'확인했어요','--thread',thread]);
      sends++;
      if(mode==='unknown') throw Error('timeout');
      return {id:next,channel_id:mode==='wrong-channel'?channel:thread,author:botName,content:args[3]};
    };
    const attempts=await Promise.allSettled([1,2].map(()=>inbox.reply(id,'확인했어요',transport)));
    assert.equal(attempts.filter(x=>x.status==='fulfilled').length,mode==='success'?1:0);
    assert.equal(sends,['newer','already-replied'].includes(mode)?0:1);
    assert.equal(inbox.finish('test'),mode==='success'?0:1);
    assert.deepEqual(newInbox(dir).receive(event(id)),[]);
  });
}

test('converted monitor text needs the configured prefix, current cursor, and matching message', async t => {
  const dir = scratch(t), id = fakeId(3);
  const inbox = newInbox(dir), content = event(id).content;
  const cursor = join(dir,'inbound-lastid.txt');
  assert.equal(content.startsWith(noticePrefix(description)), true);
  assert.deepEqual(inbox.receive({...event(id),details:{monitors:[{description:'different watcher'}]}}),[]);
  const mustNotCall = () => assert.fail('must not consult transport');
  writeFileSync(cursor, fakeId(2));
  assert.deepEqual(await inbox.receiveConverted(content,ownerName,mustNotCall),[]);
  writeFileSync(cursor,id);
  const lookup = author => async args => {
    assert.deepEqual(args,['message','list',thread,'--limit','20']);
    return {messages:[{id,channel_id:thread,author,content:'확인'}]};
  };
  await assert.rejects(inbox.receiveConverted(content,ownerName,lookup('not owner')),/source mismatch/);
  assert.equal((await inbox.receiveConverted(content,ownerName,lookup(ownerName))).length,1);
  assert.equal(inbox.finish('test'),1);
  assert.deepEqual(newInbox(dir).receive(event(id)),[]);
});

test('converted END needs a matching owner even when a trusted wake carries the same END', async t => {
  const dir = scratch(t), id = fakeId(4);
  const inbox = newInbox(dir);
  const notice = event(id);
  const [body, end] = notice.content.split('\nINBOUND_MSG_END ');
  const tail = `<system-reminder>Monitor event(${description}): INBOUND_MSG_END ${end}`;
  writeFileSync(join(dir,'inbound-lastid.txt'), id);
  const wrongOwner = async () => ({messages:[{id,channel_id:thread,author:'other',content:'확인'}]});
  assert.deepEqual(await inbox.receiveConverted(`${body}</system-reminder>`, ownerName, wrongOwner), []);
  assert.deepEqual(inbox.receive({...notice,content:tail}), []);
  await assert.rejects(inbox.receiveConverted(tail,ownerName,wrongOwner), /source mismatch/);
  assert.deepEqual(inbox.open, []);
});

test('local config, Dori launch gate, and CLI argument boundaries', async t => {
  const profile = scratch(t), home = join(profile,'.dori');
  const boot = join(home,'boot-brief.md');
  assert.equal(isDoriLaunch(undefined,[`Read ${boot} and follow it exactly.`]),false);
  assert.equal(isDoriLaunch(profile,['normal owner prompt']),false);
  assert.equal(isDoriLaunch(profile,[`Read ${boot}.bak and follow it exactly.`]),false);
  assert.equal(isDoriLaunch(profile,[`Read ${boot.replaceAll('\\','/')} and follow it exactly.`]),true);
  mkdirSync(home);
  const file = join(home,'google-direct.json');
  const input = {agyBin:'bin/agy.exe',discordCli:'fixture.mjs',server:fakeId(301),bot:'example-bot',
    botName,ownerName,monitorDescription:description};
  writeFileSync(file,JSON.stringify({...input,server:'invalid'}));
  assert.throws(() => loadConfig(profile),/server ID/);
  assert.deepEqual(loadConfig(profile,false), {
    profile, stateDir:join(home,'state'), agyBin:join(profile,'bin','agy.exe')
  });
  writeFileSync(file,JSON.stringify(input));
  const config = loadConfig(profile);
  assert.equal(config.bootBrief,boot);
  assert.equal(config.agyBin,join(profile,'bin','agy.exe'));
  assert.equal(config.stateDir,join(home,'state'));
  writeFileSync(config.discordCli,'console.log(JSON.stringify(process.argv.slice(2)))');
  const transport = createDiscordTransport(config);
  const args = ['message','send',channel,'수신 확인 & test','--thread',thread];
  assert.deepEqual(await transport(args),[...args,'--server',input.server,'--bot',input.bot]);
});

test('the bare ACP agent profile is mandatory', t => {
  const profile = scratch(t), gemini = join(profile,'.gemini');
  const agents = join(gemini,'config','agents');
  assert.throws(() => agentHome(profile),{code:'ENOENT'});
  mkdirSync(agents,{recursive:true});
  const source = readFileSync(new URL('../dori-host.md', import.meta.url),'utf8');
  const file = join(agents,'dori-host.md');
  writeFileSync(file,source.replace('tools: []','tools: [bash]'));
  assert.throws(() => agentHome(profile),/requires tools/);
  writeFileSync(file,source);
  assert.equal(agentHome(profile),gemini);
});
