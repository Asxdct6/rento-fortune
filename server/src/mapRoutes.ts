/**
 * Server maps over HTTP (/api/maps/*): anyone may read them; admins may save, create, restore
 * and delete; map designers may create, change and delete any map made on the server, but only
 * change the numbers of built-in maps.
 *
 * A save names the version it was made from (baseVersion); if someone saved in between, it is
 * refused with 409 so nobody overwrites another person's work unawares. Every save reaches the
 * rooms still waiting on that map; games in progress keep the version they started with.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Server } from 'socket.io';
import { mapAccessOf, structuralChange, type AccountInfo, type MapAccess } from '@rento/shared';
import type { AccountStore } from './accounts.js';
import { bearer, body } from './authRoutes.js';
import { loadCustomMap, type LoadedMap, type MapRegistry } from './maps.js';
import type { MapStore } from './mapStore.js';
import type { RoomManager } from './roomManager.js';

export function registerMapRoutes(
  fastify: FastifyInstance,
  deps: { maps: MapRegistry; store: MapStore; accounts: AccountStore; rooms: RoomManager; io: Server }
): void {
  const { maps, store, accounts, rooms, io } = deps;

  const fail = (reply: FastifyReply, status: number, error: string, extra: object = {}) => {
    reply.code(status);
    return { ok: false, error, ...extra };
  };

  /** The caller's account and what it may do with maps, or a 401/403 reply. */
  const requireAccess = (req: FastifyRequest, reply: FastifyReply, need: 'full' | 'tune'): { account: AccountInfo; access: MapAccess } | null => {
    const account = accounts.authenticate(bearer(req));
    if (!account) {
      reply.code(401).send({ ok: false, error: '请先登录' });
      return null;
    }
    const access = mapAccessOf(account);
    if (!access || (need === 'full' && access !== 'full')) {
      reply.code(403).send({
        ok: false,
        error: need === 'full' ? '只有管理员可以这样做' : '你没有保存地图的权限，请管理员授权「地图策划」',
      });
      return null;
    }
    return { account, access };
  };

  /** After any change: waiting rooms switch, and every lobby gets the new list. */
  const announce = (id: string, who: string, what: string) => {
    rooms.refreshMap(id, ({ mapName, gone }) =>
      gone ? `${who} 删除了这张地图，房间换成了【${mapName}】` : `${who} ${what}地图【${mapName}】，房间已换成新版本`
    );
    io.emit('maps:list', maps.summaries());
  };

  const info = (m: LoadedMap) => ({
    def: m.def,
    version: m.version,
    origin: m.origin,
    savedAt: m.savedAt ?? null,
    savedBy: m.savedBy ?? null,
  });

  fastify.get('/api/maps', async () => maps.summaries());

  fastify.get<{ Params: { id: string } }>('/api/maps/:id', async (req, reply) => {
    const m = maps.get(req.params.id);
    if (!m) return fail(reply, 404, '地图不存在');
    return m.def;
  });

  /** The map with its version, for the editor to save against. */
  fastify.get<{ Params: { id: string } }>('/api/maps/:id/info', async (req, reply) => {
    const m = maps.get(req.params.id);
    if (!m) return fail(reply, 404, '地图不存在');
    return { ok: true, ...info(m) };
  });

  fastify.put<{ Params: { id: string } }>('/api/maps/:id', async (req, reply) => {
    const who = requireAccess(req, reply, 'tune');
    if (!who) return reply;
    const b = body(req);
    const id = req.params.id;
    const loaded = loadCustomMap(b.def);
    if (!loaded.ok) return fail(reply, 400, loaded.error);
    const next = loaded.map;
    if (next.compiled.id !== id) return fail(reply, 400, `地图 id 是 "${next.compiled.id}"，和要保存的 "${id}" 不一致`);

    const current = maps.get(id);
    // Built-in maps keep their shape unless an admin changes it; maps made on the server are the designers' own.
    const numbersOnly = Boolean(current && who.access !== 'full' && maps.builtin(id));
    if (current) {
      if (b.baseVersion !== current.version) {
        return fail(
          reply,
          409,
          b.baseVersion ? '这张地图在你打开之后被别人保存过了' : `服务器上已经有 id 为 "${id}" 的地图「${current.compiled.name}」`,
          { version: current.version, savedBy: current.savedBy ?? null, savedAt: current.savedAt ?? null }
        );
      }
      if (numbersOnly) {
        const change = structuralChange(current.def, next.def);
        if (change) {
          return fail(reply, 403, `内置地图你只能改数值（地价、租金、规则、卡牌金额），这次改动里${change}变了；要改结构，可以另存为新地图`);
        }
      }
      if (next.version === current.version) return { ok: true, ...info(current), unchanged: true };
    }

    // The lobby lists maps by name, so two maps may not share one.
    const name = next.compiled.name.trim();
    const clash = maps.summaries().find((m) => m.id !== id && m.name.trim() === name);
    if (clash) return fail(reply, 400, `服务器上已经有叫「${name}」的地图（${clash.id}），换个名字再保存`);

    const note = !current ? '新建' : numbersOnly ? '调整数值' : '保存';
    const saved = store.save(next, who.account.displayName, note, maps);
    announce(id, who.account.displayName, current ? '更新了' : '新建了');
    return { ok: true, ...info(saved) };
  });

  fastify.get<{ Params: { id: string } }>('/api/maps/:id/history', async (req, reply) => {
    if (!requireAccess(req, reply, 'tune')) return reply;
    if (!maps.get(req.params.id) && store.history(req.params.id).length === 0) return fail(reply, 404, '地图不存在');
    return { ok: true, versions: store.history(req.params.id), builtin: Boolean(maps.builtin(req.params.id)) };
  });

  /** Admins: bring back an earlier saved version ({ version }) or the repo's original ({ version: 'builtin' }). */
  fastify.post<{ Params: { id: string } }>('/api/maps/:id/restore', async (req, reply) => {
    const who = requireAccess(req, reply, 'full');
    if (!who) return reply;
    const id = req.params.id;
    const version = body(req).version;
    if (version === 'builtin') {
      if (!maps.builtin(id)) return fail(reply, 404, '这张地图没有内置原版');
      const current = maps.get(id);
      if (current?.origin === 'builtin') return { ok: true, ...info(current), unchanged: true };
      const restored = store.remove(id, who.account.displayName, '恢复内置原版', maps)!;
      announce(id, who.account.displayName, '恢复了原版');
      return { ok: true, ...info(restored) };
    }
    if (typeof version !== 'string') return fail(reply, 400, '要写明恢复哪个版本');
    const def = store.historyEntry(id, version);
    if (!def) return fail(reply, 404, '找不到这个版本');
    const loaded = loadCustomMap(def);
    if (!loaded.ok) return fail(reply, 400, `这个版本已经不能用了：${loaded.error}`);
    if (maps.get(id)?.version === loaded.map.version) return { ok: true, ...info(maps.get(id)!), unchanged: true };
    const saved = store.save(loaded.map, who.account.displayName, '恢复历史版本', maps);
    announce(id, who.account.displayName, '恢复了历史版本的');
    return { ok: true, ...info(saved) };
  });

  /** Admins and map designers: delete a map made on the server (built-in maps can only be restored, not deleted). */
  fastify.delete<{ Params: { id: string } }>('/api/maps/:id', async (req, reply) => {
    const who = requireAccess(req, reply, 'tune');
    if (!who) return reply;
    const id = req.params.id;
    const current = maps.get(id);
    if (!current) return fail(reply, 404, '地图不存在');
    if (maps.builtin(id)) return fail(reply, 400, '内置地图不能删除，只能恢复原版');
    if (id === maps.defaultId) return fail(reply, 400, '默认地图不能删除');
    store.remove(id, who.account.displayName, '删除', maps);
    announce(id, who.account.displayName, '删除了');
    return { ok: true };
  });
}
