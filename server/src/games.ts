/** Public same-host discovery. No credentials, private room codes or internal URLs. */
const titles = { rento: '地产大亨', holdem: '德州扑克', duel: '对角巷决斗' } as const;
export function gameDirectory(env: NodeJS.ProcessEnv, listenPort: number) {
  const enabled = (env.OPEN_GAMES ?? 'rento,holdem').split(',').map(s => s.trim()).filter(Boolean);
  const games = [...new Set(enabled)].map(id => {
    // Diagon Duel runs on the player's own machine: listing it only tells the desktop hall to show it.
    if (id === 'duel') return { id, name: titles[id] };
    if (id !== 'rento' && id !== 'holdem') throw new Error('Unsupported OPEN_GAMES entry: ' + id);
    const port = Number(id === 'rento' ? env.RENTO_PUBLIC_PORT ?? listenPort : env.HOLDEM_PUBLIC_PORT ?? 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid public port for ' + id);
    return { id, name: titles[id], port };
  });
  const ports = games.flatMap(g => 'port' in g ? [g.port] : []);
  if (new Set(ports).size !== ports.length) throw new Error('Game ports must be distinct');
  return { version: 1, games };
}
