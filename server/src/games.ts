import { enabledGames } from './release.js';
/** Public same-host discovery. No credentials, private room codes or internal URLs. */
const titles = { duel: '对角巷决斗', jelly: '果冻跳跳岛', rento: '地产大亨', holdem: '德州扑克' } as const;
export function gameDirectory(env: NodeJS.ProcessEnv, listenPort: number) {
  const {version:serverVersion,ids:enabled}=enabledGames(env,listenPort);
  const games = [...new Set(enabled)].map(id => {
    if (id === 'duel') return { id, name: titles[id] };
    if (id !== 'rento' && id !== 'holdem' && id !== 'jelly') throw new Error('Unsupported OPEN_GAMES entry: ' + id);
    const port = Number(id !== 'holdem' ? env.RENTO_PUBLIC_PORT ?? listenPort : env.HOLDEM_PUBLIC_PORT ?? 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid public port for ' + id);
    return { id, name: titles[id], port };
  });
  if (games.some(g=>g.id==='holdem' && games.some(h=>h.id!=='holdem' && h.port===g.port))) throw new Error('Game ports must be distinct');
  return { version: 1, serverVersion, games };
}
