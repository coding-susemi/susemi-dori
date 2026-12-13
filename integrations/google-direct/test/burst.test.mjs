import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Inbox } from '../direct/inbox.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dori-burst-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const description='Test Discord', botName='test-bot';
  const inbox=new Inbox(dir,{monitorDescription:description,botName});
  const ids=[1,2,3].map(n=>String(n).padStart(18,'1'));
  const messages=ids.map((id,i)=>({id,author:'owner',content:`request ${i}`,channel_id:'321'}));
  const records=messages.map(m=>`INBOUND_MSG m=${m.id} ch=321 th=none rp=none f=0 cp=0 n=1\nINBOUND_MSG_TEXT ${m.id} 1/1 ${JSON.stringify(m.content)}\nINBOUND_MSG_END ${m.id}`);
  const content=`<system-reminder>Monitor event(${description}): ${records.join('\n')}</system-reminder>`;
  writeFileSync(join(dir,'inbound-lastid.txt'),ids[2]);
  const reactions=[],sent=[];
  const transport=async ([group,cmd,target,text])=>{
    assert.equal(target,'321');
    if(group==='reaction') {
      reactions.push(text);
      return {success:true,messageId:text};
    }
    if(cmd==='list') return {messages};
    assert.equal(cmd,'send');
    const msg={id:String(BigInt(ids[2])+BigInt(sent.length+1)),channel_id:target,author:botName,content:text};
    messages.push(msg);
    sent.push(msg);
    return msg;
  };
  const history=id=>readFileSync(join(dir,`direct-request-${id}.jsonl`),'utf8').trim().split('\n').map(JSON.parse);
  return {inbox,ids,messages,content,transport,reactions,sent,history};
}

test('a burst can be acknowledged and answered after 30+ lookups without tool lock or duplicate sends',async t=>{
  const {inbox,ids,content,transport,reactions,sent,history}=fixture(t);
  const items=await inbox.receiveConverted(content,'owner',transport);
  assert.deepEqual(items.map(r=>r.id),ids);
  await inbox.markRead(ids,transport);
  assert.deepEqual(reactions,ids);
  const also=ids.slice(0,2);
  await inbox.reply(ids[2],'Received',transport,undefined,{also,phase:'ack'});
  assert.equal(inbox.delivered,false);
  assert.equal(inbox.open.length,3);
  await assert.rejects(inbox.reply(ids[2],'Again',transport,undefined,{also,phase:'ack'}));
  for(let i=0;i<30;i++){
    assert.equal(inbox.before({name:'read',arguments:{path:`doc${i}`}}),undefined);
  }
  assert.equal(inbox.limit,undefined);
  assert.equal(inbox.before({name:'dori_reply',arguments:{}}),undefined);
  await inbox.reply(ids[2],'Done after investigation',transport,undefined,{also});
  assert.equal(inbox.delivered,true);
  assert.equal(inbox.finish('settled'),0);
  assert.deepEqual(reactions,ids);
  assert.equal(sent.length,2);
  for(const id of ids) assert.equal(history(id).at(-1).reply,sent[1].id);
  assert.equal(inbox.limit,undefined);
});

test('only messages explicitly included in the reply share the receipt',async t=>{
  const {inbox,ids,content,transport,history}=fixture(t);
  await inbox.receiveConverted(content,'owner',transport);
  await assert.rejects(inbox.reply(ids[0],'stale',transport));
  await assert.rejects(inbox.reply(ids[2],'mixed',transport,undefined,{also:['other']}));
  await inbox.reply(ids[2],'Answer',transport,undefined,{also:[ids[1]]});
  assert.equal(inbox.finish('settled'),1);
  assert.equal(history(ids[0]).at(-1).state,'pending');
  assert.equal(history(ids[1]).at(-1).state,'replied');
});

test('an unverified record cannot ride along with the latest valid message',async t=>{
  const {inbox,content,transport,messages}=fixture(t);
  messages[0].author='other';
  await assert.rejects(inbox.receiveConverted(content,'owner',transport),/source mismatch/);
  assert.equal(inbox.active,false);
});

test('repeated identical calls warn without locking other actions, and varying arguments recover',async t=>{
  const {inbox,content,transport}=fixture(t);
  await inbox.receiveConverted(content,'owner',transport);
  const call={name:'read',arguments:{path:'same'}};
  for(let i=0;i<3;i++) assert.equal(inbox.before(call),undefined);
  for(let i=0;i<3;i++) assert.match(inbox.before(call),/Repeated identical tool call detected/);
  assert.equal(inbox.limit,undefined);
  assert.equal(inbox.before({name:'eval',arguments:{code:'other'}}),undefined);
  assert.equal(inbox.before(call),undefined);
  assert.equal(inbox.finish('settled'),3);
});
