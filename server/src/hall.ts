import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AccountStore } from './accounts.js';
import { bearer } from './authRoutes.js';
import { gameDirectory } from './games.js';

export function registerHall(app: FastifyInstance, accounts: AccountStore, port: number) {
  const key = process.env.HALL_SSO_KEY ?? '';
  const enabled = /^[a-f0-9]{64}$/i.test(key);
  let directory;
  try {
    directory = gameDirectory(process.env,port);
  } catch (error) {
    console.warn('Game directory disabled:', (error as Error).message);
  }
  const catalog = directory;
  app.get('/api/games', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!catalog) return reply.code(503).send({error:'游戏目录配置无效'});
    return {...catalog, hallLogin: enabled};
  });
  app.post('/api/hall/ticket', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = accounts.authenticate(bearer(req));
    if (!user) return reply.code(401).send({error:'请重新登录大厅'});
    if (!enabled || !catalog?.games.some(g => g.id === 'holdem'))
      return reply.code(503).send({error:'德扑大厅登录未开放'});
    const body = Buffer.from(JSON.stringify({
      aud:'holdem', sub:user.id, name:user.displayName, exp:Date.now()+30000, nonce:randomUUID()
    })).toString('base64url');
    const mac = createHmac('sha256', Buffer.from(key,'hex')).update(body).digest('base64url');
    return {ticket:body+'.'+mac};
  });
}
