import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { Server, Socket } from 'socket.io';
import type { MapDef } from '@rento/shared';
import { AccountStore } from './accounts.js';
import { registerAuthRoutes } from './authRoutes.js';
import { registerMapRoutes } from './mapRoutes.js';
import { MapStore } from './mapStore.js';
import { MapRegistry, loadCustomMap, type LoadedMap } from './maps.js';
import { RoomManager } from './roomManager.js';

const mapsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../maps');
const readDef = (file: string): MapDef => JSON.parse(fs.readFileSync(path.join(mapsDir, file), 'utf8'));
const load = (def: MapDef): LoadedMap => {
  const r = loadCustomMap(def);
  if (!r.ok) throw new Error(r.error);
  return r.map;
};

function fakeIo() {
  const sent: Array<{ to: string; event: string; data: unknown }> = [];
  const io = {
    to: (to: string) => ({ emit: (event: string, data: unknown) => sent.push({ to, event, data }) }),
    emit: (event: string, data: unknown) => sent.push({ to: '*', event, data }),
    sockets: { sockets: new Map() },
  } as unknown as Server;
  return { io, sent };
}

const fakeSocket = (id: string): Socket =>
  ({ id, join() {}, leave() {}, emit() {}, data: { account: { id: `acc-${id}`, displayName: id, role: 'user' } } }) as unknown as Socket;

type RoomPeek = { map: LoadedMap; state: { phase: string; logs: Array<{ message: string }> } };
const peek = (mgr: RoomManager, code: string) => (mgr as unknown as { rooms: Map<string, RoomPeek> }).rooms.get(code)!;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rento-maps-'));
  const maps = new MapRegistry([load(readDef('cloud-harbor.map.json')), load(readDef('china-tour.map.json'))], 'china-tour');
  const store = new MapStore(dataDir);
  store.loadInto(maps, () => {});
  const accounts = new AccountStore(dataDir);
  const { io, sent } = fakeIo();
  const rooms = new RoomManager(io, maps);
  const app: FastifyInstance = Fastify();
  registerAuthRoutes(app, { store: accounts, rooms, io });
  registerMapRoutes(app, { maps, store, accounts, rooms, io });
  cleanups.push(() => rooms.destroy(), () => app.close());

  // The first account is an admin; the others are approved players.
  const admin = accounts.register({ username: 'boss', password: 'secret123', displayName: '老板' });
  const tuner = accounts.register({ username: 'tuner', password: 'secret123', displayName: '调参员' });
  const player = accounts.register({ username: 'player', password: 'secret123', displayName: '玩家' });
  if (!admin.ok || !tuner.ok || !player.ok) throw new Error('register failed');
  accounts.setStatus(admin.account.id, tuner.account.id, 'active');
  accounts.setStatus(admin.account.id, player.account.id, 'active');
  const token = (u: string) => {
    const r = accounts.login(u, 'secret123');
    if (!r.ok) throw new Error(r.error);
    return r.token;
  };
  const tokens = { admin: token('boss'), tuner: token('tuner'), player: token('player') };

  const call = async (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, who?: keyof typeof tokens, payload?: object) => {
    const res = await app.inject({ method, url, payload, headers: who ? { authorization: `Bearer ${tokens[who]}` } : {} });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const info = async (id: string) => (await call('GET', `/api/maps/${id}/info`)).body as { def: MapDef; version: string; origin: string };

  return { maps, store, accounts, rooms, sent, call, info, tokens, ids: { tuner: tuner.account.id }, dataDir };
}

const withCash = (def: MapDef, startCash: number): MapDef => ({ ...def, rules: { ...def.rules, startCash } });

describe('saving maps on the server', () => {
  it('lets only admins and granted tuners save', async () => {
    const t = await setup();
    const cur = await t.info('china-tour');
    const payload = { def: withCash(cur.def, 1800), baseVersion: cur.version };

    expect((await t.call('PUT', '/api/maps/china-tour', undefined, payload)).status).toBe(401);
    expect((await t.call('PUT', '/api/maps/china-tour', 'tuner', payload)).status).toBe(403);
    expect((await t.call('PUT', '/api/maps/china-tour', 'player', payload)).status).toBe(403);

    // A non-admin cannot grant it; an admin can.
    expect((await t.call('POST', `/api/admin/users/${t.ids.tuner}/map-tuner`, 'player', { allowed: true })).status).toBe(403);
    const grant = await t.call('POST', `/api/admin/users/${t.ids.tuner}/map-tuner`, 'admin', { allowed: true });
    expect(grant.body.account.canTuneMaps).toBe(true);

    const saved = await t.call('PUT', '/api/maps/china-tour', 'tuner', payload);
    expect(saved.status).toBe(200);
    expect(saved.body.origin).toBe('edited');
    expect(t.maps.get('china-tour')!.compiled.rules.startCash).toBe(1800);
    expect(t.maps.summaries().find((m) => m.id === 'china-tour')?.origin).toBe('edited');
    expect(t.sent.some((m) => m.event === 'maps:list')).toBe(true);
  });

  it('keeps designers to numbers on built-in maps: structure changes there need an admin', async () => {
    const t = await setup();
    t.accounts.setMapTuner(t.accounts.list()[0].id, t.ids.tuner, true);
    const cur = await t.info('china-tour');

    const tuned = structuredClone(cur.def);
    tuned.tiles.find((x) => x.type === 'property')!.price = 999;
    tuned.districts[0].tier = 3;
    tuned.decks!.chance![1] = { ...tuned.decks!.chance![1], text: '新文字', effect: { kind: 'gain', amount: 500 } };
    expect((await t.call('PUT', '/api/maps/china-tour', 'tuner', { def: tuned, baseVersion: cur.version })).status).toBe(200);

    const after = await t.info('china-tour');
    const renamed = structuredClone(after.def);
    renamed.tiles.find((x) => x.type === 'property')!.name = '改名';
    const res = await t.call('PUT', '/api/maps/china-tour', 'tuner', { def: renamed, baseVersion: after.version });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('格子「改名」的名称变了');
    expect(res.body.error).toContain('另存为新地图');

    // The admin may.
    expect((await t.call('PUT', '/api/maps/china-tour', 'admin', { def: renamed, baseVersion: after.version })).status).toBe(200);
  });

  it('lets designers create, reshape and delete maps made on the server, but not restore', async () => {
    const t = await setup();
    t.accounts.setMapTuner(t.accounts.list()[0].id, t.ids.tuner, true);
    const fresh = { ...readDef('cloud-harbor.map.json'), id: 'harbor-new', name: '新港' };

    const created = await t.call('PUT', '/api/maps/harbor-new', 'tuner', { def: fresh });
    expect(created.status).toBe(200);
    expect(created.body.origin).toBe('new');
    expect(created.body.savedBy).toBe('调参员');
    expect(t.maps.summaries().some((m) => m.id === 'harbor-new')).toBe(true);

    // Their own map: names, tiles and routes may all change.
    const cur = await t.info('harbor-new');
    const reshaped = structuredClone(cur.def);
    reshaped.name = '新港二期';
    reshaped.tiles.find((x) => x.type === 'property')!.name = '改名';
    const saved = await t.call('PUT', '/api/maps/harbor-new', 'tuner', { def: reshaped, baseVersion: cur.version });
    expect(saved.status).toBe(200);
    expect(t.maps.get('harbor-new')!.compiled.name).toBe('新港二期');
    const notes = (await t.call('GET', '/api/maps/harbor-new/history', 'tuner')).body.versions.map((v: { note: string }) => v.note);
    expect(notes).toEqual(['保存', '新建']);

    // An id already taken is not overwritten, and restoring stays with admins.
    expect((await t.call('PUT', '/api/maps/harbor-new', 'tuner', { def: fresh })).status).toBe(409);
    expect((await t.call('PUT', '/api/maps/cloud-harbor', 'tuner', { def: { ...fresh, id: 'cloud-harbor' } })).status).toBe(409);
    expect((await t.call('POST', '/api/maps/harbor-new/restore', 'tuner', { version: created.body.version })).status).toBe(403);

    // Two maps may not share a name: not on creating, nor by renaming.
    const twin = await t.call('PUT', '/api/maps/harbor-twin', 'tuner', { def: { ...fresh, id: 'harbor-twin', name: '新港二期' } });
    expect(twin.status).toBe(400);
    expect(twin.body.error).toContain('已经有叫「新港二期」的地图（harbor-new）');
    expect((await t.call('PUT', '/api/maps/harbor-twin', 'tuner', { def: { ...fresh, id: 'harbor-twin', name: '新港三期' } })).status).toBe(200);
    const latest = await t.info('harbor-new');
    const rename = await t.call('PUT', '/api/maps/harbor-new', 'tuner', { def: { ...latest.def, name: '新港三期' }, baseVersion: latest.version });
    expect(rename.status).toBe(400);
    expect(t.maps.get('harbor-new')!.compiled.name).toBe('新港二期');

    // Players without the grant still cannot create or delete.
    expect((await t.call('PUT', '/api/maps/harbor-x', 'player', { def: { ...fresh, id: 'harbor-x' } })).status).toBe(403);
    expect((await t.call('DELETE', '/api/maps/harbor-new', 'player')).status).toBe(403);

    // Designers may delete any map made on the server, whoever made it; built-in maps never.
    const byAdmin = await t.call('PUT', '/api/maps/harbor-boss', 'admin', { def: { ...fresh, id: 'harbor-boss', name: '老板港' } });
    expect(byAdmin.status).toBe(200);
    expect((await t.call('DELETE', '/api/maps/harbor-boss', 'tuner')).status).toBe(200);
    expect((await t.call('DELETE', '/api/maps/harbor-new', 'tuner')).status).toBe(200);
    expect(t.maps.get('harbor-new')).toBeUndefined();
    expect(t.maps.summaries().some((m) => m.id === 'harbor-boss')).toBe(false);
    expect((await t.call('DELETE', '/api/maps/cloud-harbor', 'tuner')).status).toBe(400);
  });

  it('refuses a save made from an older version', async () => {
    const t = await setup();
    const cur = await t.info('china-tour');
    expect((await t.call('PUT', '/api/maps/china-tour', 'admin', { def: withCash(cur.def, 1700), baseVersion: cur.version })).status).toBe(200);
    const stale = await t.call('PUT', '/api/maps/china-tour', 'admin', { def: withCash(cur.def, 1600), baseVersion: cur.version });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain('被别人保存过');
    expect(t.maps.get('china-tour')!.compiled.rules.startCash).toBe(1700);
    // No base version for a map that exists: also refused, not overwritten.
    expect((await t.call('PUT', '/api/maps/china-tour', 'admin', { def: cur.def })).status).toBe(409);
  });

  it('lets admins create, restore and delete maps, with history', async () => {
    const t = await setup();
    const fresh = { ...readDef('cloud-harbor.map.json'), id: 'harbor-two', name: '二号港' };
    t.accounts.setMapTuner(t.accounts.list()[0].id, t.ids.tuner, true);
    expect((await t.call('PUT', '/api/maps/harbor-two', 'admin', { def: { ...fresh, id: 'other' } })).status).toBe(400);
    const created = await t.call('PUT', '/api/maps/harbor-two', 'admin', { def: fresh });
    expect(created.body.origin).toBe('new');

    const cur = await t.info('cloud-harbor');
    const v1 = (await t.call('PUT', '/api/maps/cloud-harbor', 'admin', { def: withCash(cur.def, 1111), baseVersion: cur.version })).body.version;
    const mid = await t.info('cloud-harbor');
    await t.call('PUT', '/api/maps/cloud-harbor', 'admin', { def: withCash(mid.def, 2222), baseVersion: mid.version });

    const hist = await t.call('GET', '/api/maps/cloud-harbor/history', 'tuner');
    expect(hist.body.versions.map((v: { note: string }) => v.note)).toEqual(['保存', '保存']);
    expect((await t.call('POST', '/api/maps/cloud-harbor/restore', 'tuner', { version: v1 })).status).toBe(403);

    await t.call('POST', '/api/maps/cloud-harbor/restore', 'admin', { version: v1 });
    expect(t.maps.get('cloud-harbor')!.compiled.rules.startCash).toBe(1111);
    const back = await t.call('POST', '/api/maps/cloud-harbor/restore', 'admin', { version: 'builtin' });
    expect(back.body.origin).toBe('builtin');
    expect(t.maps.get('cloud-harbor')!.compiled.rules.startCash).toBe(readDef('cloud-harbor.map.json').rules!.startCash);

    expect((await t.call('DELETE', '/api/maps/cloud-harbor', 'admin')).status).toBe(400);
    expect((await t.call('DELETE', '/api/maps/harbor-two', 'admin')).status).toBe(200);
    expect(t.maps.get('harbor-two')).toBeUndefined();
  });

  it('keeps saved maps across a restart', async () => {
    const t = await setup();
    const cur = await t.info('china-tour');
    await t.call('PUT', '/api/maps/china-tour', 'admin', { def: withCash(cur.def, 1900), baseVersion: cur.version });
    await t.call('PUT', '/api/maps/harbor-two', 'admin', { def: { ...readDef('cloud-harbor.map.json'), id: 'harbor-two', name: '二号港' } });

    // A restarted server: the repo maps again, then what was saved.
    const maps = new MapRegistry([load(readDef('cloud-harbor.map.json')), load(readDef('china-tour.map.json'))], 'china-tour');
    new MapStore(t.dataDir).loadInto(maps, () => {});
    expect(maps.get('china-tour')!.compiled.rules.startCash).toBe(1900);
    expect(maps.get('china-tour')!.origin).toBe('edited');
    expect(maps.get('harbor-two')!.origin).toBe('new');
  });

  it('moves waiting rooms to the new version and leaves games in progress alone', async () => {
    const t = await setup();
    const waitingHost = fakeSocket('w1');
    const playingHost = fakeSocket('p1');
    const w = t.rooms.createRoom(waitingHost, { name: '等', settings: { mapId: 'china-tour' } });
    const p = t.rooms.createRoom(playingHost, { name: '玩', settings: { mapId: 'china-tour' } });
    if (!w.ok || !p.ok) throw new Error('room');
    t.rooms.addAI(playingHost);
    expect(t.rooms.handleIntent(playingHost, { type: 'START_GAME' }).ok).toBe(true);
    const playingMap = peek(t.rooms, p.roomCode).map;

    const cur = await t.info('china-tour');
    await t.call('PUT', '/api/maps/china-tour', 'admin', { def: { ...withCash(cur.def, 2500), name: '环游中国 二版' }, baseVersion: cur.version });

    const waiting = peek(t.rooms, w.roomCode);
    expect(waiting.map.compiled.name).toBe('环游中国 二版');
    expect(waiting.state.logs.at(-1)?.message).toContain('老板 更新了地图【环游中国 二版】');
    expect(t.sent.some((m) => m.to === w.roomCode && m.event === 'room:map')).toBe(true);

    const playing = peek(t.rooms, p.roomCode);
    expect(playing.map).toBe(playingMap);
    expect(playing.map.compiled.name).toBe('环游中国');
    expect(t.sent.some((m) => m.to === p.roomCode && m.event === 'room:map' && (m.data as { map: MapDef }).map.name === '环游中国 二版')).toBe(false);
  });
});
