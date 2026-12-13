import assert from 'node:assert/strict';
import {test} from 'node:test';
import {catalog} from '../direct/session.mjs';

const evaluation = {
  name:'eval', description:'Eval-only tools (absent from your direct tool list, reachable only here): grep, glob, bash',
  inputSchema:{properties:{code:{},language:{}}}
};
test('directory-only glob becomes one Senpi glob, with arguments as data',async()=>{
  const {resolve}=catalog([evaluation]);
  const path='C:\\example\\extensions");throw Error("not data';
  const call=resolve('glob',{path});
  assert.equal(call.name,'eval');
  assert.equal(call.arguments.language,'js');
  const inputs=[],output=[];
  const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor;
  await new AsyncFunction('tool','print',call.arguments.code)(
    {glob:async args=>{inputs.push(args);return {text:'one match'};}},s=>output.push(s));
  assert.deepEqual(inputs,[{pattern:'*',path,limit:100}]);
  assert.deepEqual(output,['one match']);
  assert.ok(resolve('glob',{path,command:'extra'}).error);
  assert.ok(resolve('glob',{limit:-1}).error);
});
test('discovery returns only names active in this session; no implicit shell access',()=>{
  const {resolve}=catalog([{name:'read',inputSchema:{required:['path']}}]);
  const listing=resolve('__list_tools',{}).listing;
  assert.match(listing,/read\(path\)/);
  assert.doesNotMatch(listing,/glob|eval|bash|dori_reply/);
  assert.equal(resolve('list_tools',{}).listing,listing);
  assert.ok(resolve('glob',{}).error);
  assert.ok(resolve('bash',{}).error);
  assert.ok(catalog([{...evaluation,description:'No hidden tools'}]).resolve('glob',{}).error);
});
test('host tools always take precedence over bridge metadata and routing',()=>{
  const args={pattern:'**/*.js'};
  const {resolve}=catalog([evaluation,{name:'glob'},{name:'__list_tools'}]);
  assert.deepEqual(resolve('glob',args),{name:'glob',arguments:args});
  assert.deepEqual(resolve('__list_tools',{}),{name:'__list_tools',arguments:{}});
});
