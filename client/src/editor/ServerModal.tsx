import { useCallback, useEffect, useState } from 'react';
import { mapAccessOf, type AccountInfo, type MapOrigin, type MapSummary, type MapVersionInfo } from '@rento/shared';
import { MAP_ID_PATTERN, structuralChange, type MapDef } from '@rento/shared/map';
import { Btn, Modal } from '../components/ui';
import { api } from '../lib/auth';
import { coerceForEditor } from './model';

/** Which server map (and which version of it) the editor's draft was opened from. */
export interface ServerBinding {
  id: string;
  version: string;
}

const BINDING_KEY = 'rento_editor_server_v1';

export function loadBinding(): ServerBinding | null {
  try {
    const raw = JSON.parse(localStorage.getItem(BINDING_KEY) ?? 'null') as ServerBinding | null;
    return raw && typeof raw.id === 'string' && typeof raw.version === 'string' ? raw : null;
  } catch {
    return null;
  }
}

export function saveBinding(b: ServerBinding | null): void {
  try {
    if (b) localStorage.setItem(BINDING_KEY, JSON.stringify(b));
    else localStorage.removeItem(BINDING_KEY);
  } catch {
    /* private mode: the binding just does not survive a reload */
  }
}

interface MapInfo {
  def: MapDef;
  version: string;
  origin: MapOrigin;
  savedAt: number | null;
  savedBy: string | null;
}

const ORIGIN_LABEL: Record<MapOrigin, string> = { builtin: '内置', edited: '已调整', new: '服务器新建' };

function when(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Open maps from the server and save the draft back. Admins may save anything; map designers may
 * create, change and delete any map made on the server, but only change the numbers of built-in
 * maps. Saving reaches rooms that have not started; games in progress keep the version they
 * started with.
 */
export function ServerModal({
  def,
  errorCount,
  account,
  binding,
  onClose,
  onOpen,
  onSaved,
}: {
  def: MapDef;
  errorCount: number;
  /** undefined while loading, null when not logged in. */
  account: AccountInfo | null | undefined;
  binding: ServerBinding | null;
  onClose: () => void;
  onOpen: (def: MapDef, binding: ServerBinding, name: string) => void;
  onSaved: (binding: ServerBinding, def: MapDef, note: string) => void;
}) {
  const access = mapAccessOf(account);
  const [maps, setMaps] = useState<MapSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [historyFor, setHistoryFor] = useState<{ id: string; versions: MapVersionInfo[]; builtin: boolean } | null>(null);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');

  // /api/maps answers with a bare array, so plain fetch rather than api().
  const refresh = useCallback(async () => {
    try {
      const r = await fetch('/api/maps');
      setMaps(r.ok ? ((await r.json()) as MapSummary[]) : []);
    } catch {
      setError('连不上服务器');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const onServer = maps?.find((m) => m.id === def.id);
  const bound = binding?.id === def.id ? binding : null;
  /** Another server map that already has this name (the lobby lists maps by name). */
  const nameClash = (name: string, id: string) => maps?.find((m) => m.id !== id && m.name.trim() === name.trim());
  const draftClash = nameClash(def.name, def.id);
  const asName = newName.trim();
  const asNameClash = asName ? nameClash(asName, newId) : undefined;
  const asIdTaken = Boolean(newId && maps?.some((m) => m.id === newId));
  useEffect(() => {
    if (!newId && maps) {
      let candidate = def.id;
      for (let n = 2; maps.some((m) => m.id === candidate); n++) candidate = `${def.id}-${n}`;
      setNewId(candidate);
    }
  }, [maps, def.id, newId]);

  const fetchInfo = async (id: string): Promise<MapInfo | null> => {
    const res = await api<MapInfo>(`/api/maps/${encodeURIComponent(id)}/info`, { token: null });
    if (!res.ok) {
      setError(res.error);
      return null;
    }
    return res;
  };

  const open = async (id: string) => {
    setBusy(true);
    setError(null);
    setConflict(null);
    const info = await fetchInfo(id);
    setBusy(false);
    if (info) onOpen(coerceForEditor(info.def), { id, version: info.version }, info.def.name);
  };

  /** Saves the draft under `id`: its own id, or for "save as" a new id and a new name. */
  const save = async (id: string, name?: string) => {
    setError(null);
    setConflict(null);
    if (!MAP_ID_PATTERN.test(id)) {
      setError('地图 id 只能用小写字母、数字和连字符');
      return;
    }
    const target: MapDef = name ? { ...def, id, name } : { ...def, id };
    const baseVersion = binding?.id === id ? binding.version : undefined;
    const existing = maps?.find((m) => m.id === id);
    setBusy(true);
    try {
      if (access === 'tune' && existing && (existing.origin ?? 'builtin') !== 'new') {
        // A built-in map: designers may change its numbers only. Check before sending, to say
        // exactly what is not allowed. The server checks again.
        const cur = await fetchInfo(id);
        if (!cur) return;
        if (cur.version !== baseVersion) {
          setConflict('服务器上的这张地图在你打开之后被保存过了。');
          return;
        }
        const change = structuralChange(cur.def, target);
        if (change) {
          setError(`内置地图只能改数值（地价、租金、规则、卡牌金额），这次改动里${change}变了。要改结构，可以在下面另存为新地图。`);
          return;
        }
      }
      const res = await api<MapInfo & { unchanged?: boolean }>(`/api/maps/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: { def: target, baseVersion },
      });
      if (!res.ok) {
        if (res.status === 409) setConflict(`${res.error}。`);
        else setError(res.error);
        return;
      }
      onSaved(
        { id, version: res.version },
        target,
        res.unchanged ? '和服务器上的一样，不用保存' : `已保存到服务器：等待中的房间会换成新版本，正在进行的对局不受影响`
      );
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const showHistory = async (id: string) => {
    if (historyFor?.id === id) {
      setHistoryFor(null);
      return;
    }
    const res = await api<{ versions: MapVersionInfo[]; builtin: boolean }>(`/api/maps/${encodeURIComponent(id)}/history`);
    if (res.ok) setHistoryFor({ id, versions: res.versions, builtin: res.builtin });
    else setError(res.error);
  };

  const serverCall = async (path: string, opts: { method?: string; body?: unknown }, done: string) => {
    setBusy(true);
    setError(null);
    const res = await api(path, opts);
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setHistoryFor(null);
    await refresh();
    setError(null);
    setConflict(done);
  };

  return (
    <Modal title="服务器上的地图" kicker="打开、保存、恢复" onClose={onClose} width="max-w-3xl">
      <div className="flex flex-col gap-4">
        {/* Who am I */}
        <div className="border-3 border-ink bg-white px-3 py-2 text-sm font-bold">
          {account === undefined ? (
            '正在确认登录状态'
          ) : account === null ? (
            <>
              没有登录：可以打开服务器上的地图，但只有管理员和获得「地图策划」授权的人能保存。{' '}
              <a href="/" className="underline">
                去登录
              </a>
            </>
          ) : access === 'full' ? (
            <>
              <b>{account.displayName}</b> · 管理员：可以保存任何改动、新建地图、恢复历史版本。
            </>
          ) : access === 'tune' ? (
            <>
              <b>{account.displayName}</b> · 地图策划：可以新建地图，服务器上新建的地图随便改、随便删；内置地图只能改地价、租金、规则和卡牌金额，想改结构就另存为新地图。
            </>
          ) : (
            <>
              <b>{account.displayName}</b> · 普通玩家：可以打开，不能保存。需要管理员授权「地图策划」。
            </>
          )}
        </div>

        {error && <div role="alert" className="border-3 border-ink bg-brand-red px-3 py-2 text-sm font-black">{error}</div>}
        {conflict && (
          <div role="status" className="flex items-center gap-3 border-3 border-ink bg-brand-yellow px-3 py-2 text-sm font-black">
            <span className="flex-1">{conflict}</span>
            {maps?.some((m) => m.id === def.id) && (
              <Btn size="sm" disabled={busy} onClick={() => void open(def.id)}>
                打开最新版本
              </Btn>
            )}
          </div>
        )}

        {/* The draft */}
        {access && (
          <section className="flex flex-col gap-2 border-3 border-ink bg-white p-3">
            <div className="text-sm font-black">当前草稿「{def.name || '未命名'}」 · id {def.id}</div>
            <p className="text-xs font-bold">
              {bound
                ? `从服务器打开的版本 ${bound.version}。保存后等待中的房间立即换成新版本；正在进行的对局继续用开局时的版本。`
                : onServer
                ? `服务器上已有 id 为 ${def.id} 的「${onServer.name}」，但草稿不是从它打开的：要改它，先在下面「打开」。`
                : '服务器上还没有这张地图：保存就是新建。'}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Btn
                tone="yellow"
                size="sm"
                disabled={busy || errorCount > 0 || (!bound && Boolean(onServer)) || Boolean(draftClash)}
                title={errorCount > 0 ? '先把错误修好' : undefined}
                onClick={() => void save(def.id)}
              >
                {bound ? '保存到服务器' : '在服务器上新建'}
              </Btn>
              {draftClash && (
                <span className="text-xs font-black text-brand-red">
                  「{draftClash.name}」（{draftClash.id}）已经用了这个名字：先在「规则」里改名，或在下面另存为新名字
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t-2 border-ink/15 pt-2">
              <span className="text-xs font-black">另存为新地图，名字</span>
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                maxLength={16}
                placeholder={`和「${def.name || '未命名'}」不同`}
                className="w-44 border-3 border-ink bg-paper px-2 py-1 text-sm font-bold"
                aria-label="新地图名字"
              />
              <span className="text-xs font-black">id</span>
              <input
                value={newId}
                onChange={(e) => setNewId(e.target.value.trim())}
                className="w-40 border-3 border-ink bg-paper px-2 py-1 font-mono text-sm font-bold"
                aria-label="新地图 id"
              />
              <Btn
                size="sm"
                disabled={busy || errorCount > 0 || !asName || Boolean(asNameClash) || !newId || asIdTaken}
                title={!asName ? '先给新地图起个名字' : undefined}
                onClick={() => void save(newId, asName)}
              >
                另存为
              </Btn>
              {(asNameClash || asIdTaken) && (
                <span className="text-xs font-black text-brand-red">
                  {asNameClash ? `「${asNameClash.name}」（${asNameClash.id}）已经用了这个名字` : '这个 id 已被占用'}
                </span>
              )}
            </div>
            {errorCount > 0 && <div className="text-xs font-black text-brand-red">地图还有 {errorCount} 个错误，修好才能保存。</div>}
          </section>
        )}

        {/* Server maps */}
        <section className="flex flex-col gap-2">
          <div className="text-sm font-black">服务器上的地图</div>
          {!maps && <div className="text-sm font-bold">加载中</div>}
          {maps?.map((m) => {
            const origin = m.origin ?? 'builtin';
            const open_ = historyFor?.id === m.id;
            return (
              <div key={m.id} className={`flex flex-col gap-2 border-3 border-ink p-2.5 ${binding?.id === m.id ? 'bg-paper shadow-hard-sm' : 'bg-white'}`}>
                <div className="flex items-center gap-2">
                  <span className="font-black">{m.name}</span>
                  <span className="font-mono text-[11px] font-bold">{m.id}</span>
                  <span className={`border-2 border-ink px-1 text-[11px] font-black ${origin === 'builtin' ? 'bg-white' : 'bg-brand-lime'}`}>
                    {ORIGIN_LABEL[origin]}
                  </span>
                  {binding?.id === m.id && <span className="bg-ink px-1 text-[11px] font-black text-brand-yellow">正在编辑</span>}
                  <span className="ml-auto flex gap-1.5">
                    <Btn size="sm" disabled={busy} onClick={() => void open(m.id)}>
                      打开
                    </Btn>
                    {access && (
                      <Btn size="sm" disabled={busy} onClick={() => void showHistory(m.id)}>
                        {open_ ? '收起历史' : '历史'}
                      </Btn>
                    )}
                    {access === 'full' && origin === 'edited' && (
                      <Btn
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          void serverCall(`/api/maps/${m.id}/restore`, { body: { version: 'builtin' } }, `「${m.name}」已恢复为内置原版`)
                        }
                      >
                        恢复原版
                      </Btn>
                    )}
                    {access && origin === 'new' && (
                      <Btn
                        size="sm"
                        tone="red"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(`从服务器删除「${m.name}」？等待中的房间会换回默认地图。`)) {
                            void serverCall(`/api/maps/${m.id}`, { method: 'DELETE' }, `已删除「${m.name}」`);
                          }
                        }}
                      >
                        删除
                      </Btn>
                    )}
                  </span>
                </div>
                {open_ && (
                  <ul className="flex flex-col gap-1 border-t-2 border-ink/20 pt-2">
                    {historyFor.versions.length === 0 && <li className="text-xs font-bold">还没有保存过，一直是{historyFor.builtin ? '内置原版' : '最初的版本'}。</li>}
                    {historyFor.versions.map((v, i) => (
                      <li key={`${v.savedAt}-${v.version}`} className="flex items-center gap-2 text-xs font-bold">
                        <span className="font-mono">{when(v.savedAt)}</span>
                        <span>{v.savedBy}</span>
                        <span className="border-2 border-ink px-1">{v.note}</span>
                        <span className="font-mono text-ink/60">{v.version}</span>
                        {i === 0 && <span className="bg-ink px-1 text-brand-yellow">最新</span>}
                        {access === 'full' && i > 0 && (
                          <Btn
                            size="sm"
                            className="ml-auto"
                            disabled={busy}
                            onClick={() =>
                              void serverCall(`/api/maps/${m.id}/restore`, { body: { version: v.version } }, `「${m.name}」已恢复到 ${when(v.savedAt)} 的版本`)
                            }
                          >
                            恢复这个版本
                          </Btn>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </section>
      </div>
    </Modal>
  );
}
