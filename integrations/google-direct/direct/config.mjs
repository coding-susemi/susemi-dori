import { appendFileSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const runCli = promisify(execFile);
const briefPath = profile => join(profile, '.dori', 'boot-brief.md');
export const noticePrefix = description =>
  '<system-reminder>Monitor event(' + description + '): INBOUND_MSG m=';

export function isDoriLaunch(profile, argv) {
  if (!profile || !isAbsolute(profile)) return false;
  return argv.some(arg => {
    const path = /^Read (.+) and follow it exactly\.$/.exec(arg)?.[1];
    return path && isAbsolute(path) && !relative(briefPath(profile), path);
  });
}

export function loadConfig(profile, dori = true) {
  if (!profile || !isAbsolute(profile)) throw Error('DORI_GOOGLE_PROFILE must be an absolute path');
  profile = resolve(profile);
  const home = join(profile, '.dori');
  const input = JSON.parse(readFileSync(join(home, 'google-direct.json'), 'utf8'));
  function required(key) {
    const value = input?.[key];
    if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value))
      throw Error('Invalid Dori Google direct setting: ' + key);
    return value;
  }
  const base = { profile, stateDir:join(home, 'state'), agyBin:resolve(profile, required('agyBin')) };
  if (!dori) return base;
  const server = required('server');
  if (!/^\d{17,20}$/.test(server)) throw Error('Invalid Dori Google direct server ID');
  const homeChannel = input?.homeChannel;
  if (homeChannel !== undefined && (typeof homeChannel !== 'string' || !/^\d{17,20}$/.test(homeChannel)))
    throw Error('Invalid Dori Google direct homeChannel ID');
  return {
    ...base, bootBrief:briefPath(profile), discordCli:resolve(profile, required('discordCli')),
    server, ...(homeChannel ? {homeChannel} : {}), bot:required('bot'), botName:required('botName'),
    ownerName:required('ownerName'), monitorDescription:required('monitorDescription')
  };
}

export function createTrace(stateDir) {
  return (event, fields) => appendFileSync(join(stateDir, 'direct-events.jsonl'),
    JSON.stringify({time:new Date().toISOString(), host:process.pid, event, ...fields}) + '\n',
    { mode:0o600 });
}

export function createDiscordTransport({discordCli, server, bot}) {
  return async (args, signal) => {
    const {stdout} = await runCli(process.execPath, [discordCli,...args,'--server',server,'--bot',bot],
      {signal,windowsHide:true,timeout:20000});
    const result = JSON.parse(stdout);
    if (result.error) throw Error('Discord command failed; check the channel before retrying');
    return result;
  };
}
