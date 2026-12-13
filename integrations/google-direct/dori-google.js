import { isDoriLaunch, loadConfig, createTrace } from '../../../.dori/direct/config.mjs';
import { fileURLToPath } from 'node:url';

export default async function doriGoogle(pi) {
  const profile = process.env.DORI_GOOGLE_PROFILE || fileURLToPath(new URL('../../../',import.meta.url));
  const dori = isDoriLaunch(profile, process.argv);
  const config = loadConfig(profile, dori);
  const record = createTrace(config.stateDir);
  try {
    const {default: register} = await import('../../../.dori/direct/provider.js');
    await register(pi, config);
  } catch (error) {
    record('dori_load_error', {code:error.code});
    throw error;
  }
  if (dori) pi.on('session_start', (_event,ctx) => {
    const active = pi.getActiveTools().includes('dori_reply');
    record('discord_tool_state',{active});
    if (!active) ctx.ui.notify('도리 디스코드 답장 도구가 활성화되지 않았습니다.', 'error');
  });
}
