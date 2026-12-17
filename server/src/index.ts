import { enabledGames } from './release.js';
import { checkDesktop,guardDesktop } from './clientPolicy.js';
import { islands } from './islandRooms.js';
import { worker, startFarm, transport } from './farm.js';
import { registerHall } from './hall.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { Server } from 'socket.io';
import type { ClientIntent, RoomSettingsPatch } from '@rento/shared';
import { MapRegistry, resolveMapsDir } from './maps.js';
import { RoomManager } from './roomManager.js';
import { AccountStore, resolveDataDir } from './accounts.js';
import { registerAuthRoutes, socketAuthMiddleware } from './authRoutes.js';
import { MapStore } from './mapStore.js';
import { registerMapRoutes } from './mapRoutes.js';
import { loadTls } from './tls.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '0.0.0.0';

function resolveClientDist(): string | null {
  const candidates = [
    path.resolve(__dirname, '../../../../client/dist'),
    path.resolve(__dirname, '../../../client/dist'),
    path.resolve(process.cwd(), 'client/dist'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return null;
}

async function bootstrap() {
  const mapsDir = resolveMapsDir();
  if (!mapsDir) throw new Error('maps/ directory with *.map.json not found (set MAPS_DIR)');
  const maps = MapRegistry.load(mapsDir);

  const dataDir = resolveDataDir();
  // Maps saved from the editor live in DATA_DIR/maps and replace the repo file of the same id.
  const mapStore = new MapStore(dataDir);
  mapStore.loadInto(maps);
  // In production nobody becomes admin just by registering first: the server is public, so a
  // stranger could beat you to it. Set RENTO_ADMIN_USERNAME / RENTO_ADMIN_PASSWORD instead.
  const firstUserBecomesAdmin = process.env.NODE_ENV !== 'production' || process.env.RENTO_FIRST_USER_ADMIN === '1';
  const accounts = new AccountStore(dataDir, Date.now, { firstUserBecomesAdmin });
  const adminUser = process.env.RENTO_ADMIN_USERNAME;
  const adminPassword = process.env.RENTO_ADMIN_PASSWORD;
  if (adminUser && adminPassword) {
    const res = accounts.ensureAdmin(adminUser, adminPassword);
    console.log(res.ok ? `[accounts] admin "${res.account.username}" is ready` : `[accounts] RENTO_ADMIN_USERNAME ignored: ${res.error}`);
  }
  console.log(
    `[accounts] ${accounts.count()} account(s) in ${dataDir}` +
      (accounts.count() === 0 && firstUserBecomesAdmin ? ' — the first account to register becomes an admin' : '')
  );
  if (!firstUserBecomesAdmin && !accounts.list().some((a) => a.role === 'admin' && a.status === 'active')) {
    console.warn('[accounts] no admin yet: set RENTO_ADMIN_USERNAME and RENTO_ADMIN_PASSWORD, or nobody can approve sign-ups');
  }

  // HTTPS on the same port when a certificate is installed (TLS_CERT_FILE / TLS_KEY_FILE),
  // plain HTTP otherwise. The cast keeps one FastifyInstance type for the routes below.
  const tls = loadTls();
  const fastify = (
    tls ? Fastify({ logger: false, https: { key: tls.key, cert: tls.cert } }) : Fastify({ logger: false })
  ) as unknown as FastifyInstance;

  const io = new Server(fastify.server, {
    cors: {
      origin: true,
      credentials: true,
    },
    transports: ['websocket', 'polling'],
    // Game state updates are a few KB of JSON; compressed they are a fraction of that.
    perMessageDeflate: { threshold: 1024 },
    // A heartbeat every 10 s finds a dead connection within 30 s (was 45 s), and a reply may
    // still take up to 20 s on a laggy line before the connection counts as lost.
    pingInterval: 10000,
    pingTimeout: 20000,
  });

  const link = transport();
  const roomManager = new RoomManager(worker ? link as unknown as Server : io, maps);

  // Every socket belongs to a logged-in account (handshake auth.token).
  fastify.addHook('onRequest',async (req,reply)=>{
    // The portal service also uses /me for admin verification without a desktop header.
    if(req.url.split('?')[0]==='/api/auth/me'&&!req.headers['x-gameclient-version'])return;
    if(!['/api/auth/login','/api/auth/register','/api/auth/me','/api/hall/ticket'].includes(req.url.split('?')[0]))return;
    const issue=checkDesktop(req.headers);
    if(issue)return reply.code(issue.code==='UPDATE_REQUIRED'?426:503).send(issue);
  });
  guardDesktop(io.of('/'),code=>roomManager.inProgress(code));
  io.use(socketAuthMiddleware(accounts));
  registerAuthRoutes(fastify, { store: accounts, rooms: roomManager, io });
  registerMapRoutes(fastify, { maps, store: mapStore, accounts, rooms: roomManager, io });

  registerHall(fastify, accounts, PORT);
  if (enabledGames(process.env,PORT).ids.includes('jelly')) {
    const count = islands(io, accounts);
    fastify.get('/api/jelly/health', async () => ({ok:true, rooms:count(), jelly:true}));
  }

  fastify.get('/healthz', async () => {
    const mem = process.memoryUsage();
    return {
      ok: true,
      rooms: roomManager.getRoomCount() + (stats().remoteRooms ?? 0), cluster: stats(),
      maps: maps.size,
      rssMB: Math.round(mem.rss / 1024 / 1024),
      heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
    };
  });

  const clientDist = resolveClientDist();
  if (clientDist) {
    await fastify.register(fastifyStatic, {
      root: clientDist,
      prefix: '/',
      index: ['index.html'],
      // Send the .br / .gz copies made at build time (client/scripts/postbuild.mjs).
      preCompressed: true,
      cacheControl: false,
      setHeaders: (res, filePath) => {
        // Build files have content hashes in their names and never change. The page itself must
        // always be fresh: it names the current build's files and where to load them from.
        const immutable = /[\\/]assets[\\/]/.test(filePath);
        res.setHeader('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
        if (/\.(js|css|svg|json|txt)(\.br|\.gz)?$/.test(filePath)) res.setHeader('Vary', 'Accept-Encoding');
      },
    });

    fastify.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/socket.io') || req.url.startsWith('/healthz') || req.url.startsWith('/api')) {
        reply.code(404).send({ error: 'Not found' });
        return;
      }
      reply.sendFile('index.html');
    });
  }

  const stats = startFarm('rento',io,dataDir,roomManager,(socket) => {
    socket.emit('maps:list', maps.summaries());
    socket.emit('rooms:list', roomManager.listRooms());
    const resumed = roomManager.resumeSeat(socket);
    if (resumed) socket.emit('room:resumed', resumed);
    socket.on('maps:list', (ack?: (res: unknown) => void) => {
      ack?.(maps.summaries());
    });
    // Round-trip probe for the latency shown in the game; answers with the server clock.
    socket.on('net:ping', (ack?: (serverTime: number) => void) => {
      if (typeof ack === 'function') ack(Date.now());
    });
    socket.on('rooms:list', (ack?: (res: unknown) => void) => {
      ack?.(roomManager.listRooms());
    });
    // Seats the account holds elsewhere (another tab or device, a dead line, or a room it left):
    // the lobby offers to go back, which takes the seat over.
    socket.on('seats:held', (ack?: (res: unknown) => void) => {
      ack?.(roomManager.heldSeats(socket));
    });

    socket.on(
      'room:create',
      (
        payload: {
          avatarColor?: string;
          avatarIcon?: string;
          settings?: RoomSettingsPatch;
          customMap?: unknown;
        },
        ack?: (res: unknown) => void
      ) => {
        if (!payload || typeof payload !== 'object') {
          ack?.({ ok: false, error: '参数错误' });
          return;
        }
        const res = roomManager.createRoom(socket, payload);
        ack?.(res);
      }
    );

    socket.on(
      'room:join',
      (
        payload: {
          roomCode: string;
          avatarColor?: string;
          avatarIcon?: string;
        },
        ack?: (res: unknown) => void
      ) => {
        if (!payload || typeof payload !== 'object') {
          ack?.({ ok: false, error: '参数错误' });
          return;
        }
        const res = roomManager.joinRoom(socket, payload);
        ack?.(res);
      }
    );

    socket.on(
      'room:reconnect',
      (
        payload: { roomCode: string; playerToken: string },
        ack?: (res: unknown) => void
      ) => {
        if (!payload || typeof payload !== 'object') {
          ack?.({ ok: false, error: '参数错误' });
          return;
        }
        const res = roomManager.reconnect(socket, payload);
        ack?.(res);
      }
    );

    socket.on('room:add_ai', (ack?: (res: unknown) => void) => {
      ack?.(roomManager.addAI(socket));
    });

    socket.on(
      'room:remove_player',
      (payload: { playerId: string }, ack?: (res: unknown) => void) => {
        ack?.(roomManager.removePlayer(socket, payload.playerId));
      }
    );

    socket.on(
      'room:update_settings',
      (payload: RoomSettingsPatch, ack?: (res: unknown) => void) => {
        ack?.(roomManager.updateSettings(socket, payload));
      }
    );

    socket.on('room:leave', () => {
      roomManager.leaveRoom(socket);
    });

    socket.on(
      'game:intent',
      (intent: ClientIntent, ack?: (res: unknown) => void) => {
        ack?.(roomManager.handleIntent(socket, intent));
      }
    );

    socket.on(
      'chat:send',
      (payload: { text: string }, ack?: (res: unknown) => void) => {
        ack?.(roomManager.sendChat(socket, payload.text));
      }
    );

    socket.on('disconnect', () => {
      roomManager.handleDisconnect(socket);
    });
  },link);
  if(worker) return;

  await fastify.listen({ port: PORT, host: HOST });
  console.log(
    `[Rento Fortune] Server listening on ${tls ? 'https' : 'http'}://${HOST}:${PORT} (static: ${clientDist ?? 'dev-mode'})` +
      (tls ? ` with certificate ${tls.certFile}` : '')
  );

  const shutdown = async () => {
    roomManager.destroy();
    io.close();
    await fastify.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
