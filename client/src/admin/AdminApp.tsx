import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import type { AccountInfo, RoomListing } from '@rento/shared';
import { api } from '../lib/auth';
import { Btn, Modal } from '../components/ui';

type Tab = 'users' | 'rooms';

const STATUS_LABEL: Record<AccountInfo['status'], string> = { pending: '待审核', active: '正常', disabled: '已停用' };
const STATUS_TONE: Record<AccountInfo['status'], string> = { pending: 'bg-brand-yellow', active: 'bg-brand-lime', disabled: 'bg-[#DADADA]' };
const PHASE_LABEL: Record<RoomListing['phase'], string> = { WAITING: '等待中', PLAYING: '进行中', GAME_OVER: '已结束' };

function when(ts: number | null): string {
  if (!ts) return '从未';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function Th({ children, className = '' }: { children?: ReactNode; className?: string }) {
  return <th className={`border-b-3 border-ink px-3 py-2 text-left text-sm font-black ${className}`}>{children}</th>;
}

function Td({ children, className = '' }: { children?: ReactNode; className?: string }) {
  return <td className={`border-b-2 border-ink/20 px-3 py-2.5 align-middle ${className}`}>{children}</td>;
}

/** Admin page at /admin: approve sign-ups, manage accounts, close rooms. */
export default function AdminApp({ account, onLogout }: { account: AccountInfo; onLogout: () => void }) {
  const [tab, setTab] = useState<Tab>('users');
  const [users, setUsers] = useState<AccountInfo[]>([]);
  const [rooms, setRooms] = useState<RoomListing[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [resetFor, setResetFor] = useState<AccountInfo | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; body: string; run: () => Promise<void> } | null>(null);

  const load = useCallback(async () => {
    const [u, r] = await Promise.all([
      api<{ users: AccountInfo[] }>('/api/admin/users'),
      api<{ rooms: RoomListing[] }>('/api/admin/rooms'),
    ]);
    if (u.ok) setUsers(u.users);
    if (r.ok) setRooms(r.rooms);
    const failed = !u.ok ? u : !r.ok ? r : null;
    setError(failed ? failed.error : null);
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(t);
  }, [load]);

  const act = async (path: string, opts: { method?: string; body?: unknown }, done: string) => {
    const res = await api(path, opts);
    if (res.ok) {
      setNotice(done);
      setError(null);
    } else setError(res.error);
    await load();
  };

  if (account.role !== 'admin') {
    return (
      <div className="grid min-h-screen place-items-center p-6">
        <div className="flex max-w-md flex-col gap-4 border-4 border-ink bg-paper p-6 shadow-hard-xl">
          <h1 className="text-2xl font-black">只有管理员能进这里</h1>
          <a href="/" className="press self-start border-3 border-ink bg-white px-4 py-2 font-black shadow-hard-sm">
            回大厅
          </a>
        </div>
      </div>
    );
  }

  const pending = users.filter((u) => u.status === 'pending');
  const others = users.filter((u) => u.status !== 'pending');

  return (
    <div className="mx-auto flex min-h-screen max-w-[1240px] flex-col gap-6 px-6 py-6">
      <header className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <a href="/" className="press flex items-center gap-2 border-3 border-ink bg-white px-3 py-2 font-black shadow-hard-sm">
            <ArrowLeft className="h-5 w-5" strokeWidth={3} />
            回大厅
          </a>
          <h1 className="text-stroke -rotate-2 font-display text-[44px] leading-none text-brand-yellow" style={{ textShadow: '4px 4px 0 #111' }}>
            管理
          </h1>
        </div>
        <div className="flex items-center gap-3">
          <Btn size="sm" onClick={() => void load()} aria-label="刷新">
            <RefreshCw className="h-4 w-4" strokeWidth={3} />
            刷新
          </Btn>
          <span className="border-3 border-ink bg-white px-3 py-1.5 font-black">{account.displayName}</span>
          <Btn size="sm" tone="red" onClick={onLogout}>
            退出登录
          </Btn>
        </div>
      </header>

      {error && (
        <div role="alert" className="border-3 border-ink bg-brand-red px-4 py-2 font-black text-white">
          {error}
        </div>
      )}
      {notice && !error && <div className="border-3 border-ink bg-brand-lime px-4 py-2 font-black">{notice}</div>}

      <div className="flex border-3 border-ink bg-white self-start" role="tablist">
        {(
          [
            ['users', `账号 ${users.length}`],
            ['rooms', `房间 ${rooms.length}`],
          ] as const
        ).map(([t, label], i) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`px-5 py-2 font-black ${i > 0 ? 'border-l-3 border-ink' : ''} ${tab === t ? 'bg-ink text-brand-yellow' : 'hover:bg-paper'}`}
          >
            {label}
            {t === 'users' && pending.length > 0 && <span className="ml-2 bg-brand-red px-1.5 text-white">{pending.length} 待审</span>}
          </button>
        ))}
      </div>

      {tab === 'users' && (
        <>
          {pending.length > 0 && (
            <section className="border-4 border-ink bg-brand-yellow p-4 shadow-hard-lg">
              <h2 className="mb-3 text-xl font-black">等你审核（{pending.length}）</h2>
              <ul className="flex flex-col gap-2">
                {pending.map((u) => (
                  <li key={u.id} className="flex items-center gap-4 border-3 border-ink bg-white px-3 py-2">
                    <span className="text-lg font-black">{u.displayName}</span>
                    <span className="font-mono text-sm font-bold">@{u.username}</span>
                    <span className="text-sm font-bold text-ink/60">{when(u.createdAt)} 注册</span>
                    <span className="flex-1" />
                    <Btn size="sm" tone="yellow" onClick={() => void act(`/api/admin/users/${u.id}/status`, { body: { status: 'active' } }, `已通过 ${u.displayName}`)}>
                      通过
                    </Btn>
                    <Btn
                      size="sm"
                      tone="red"
                      onClick={() =>
                        setConfirm({
                          title: '拒绝注册',
                          body: `删掉 ${u.displayName}（@${u.username}）的注册申请？`,
                          run: () => act(`/api/admin/users/${u.id}`, { method: 'DELETE' }, `已拒绝 ${u.displayName}`),
                        })
                      }
                    >
                      拒绝
                    </Btn>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="border-4 border-ink bg-paper shadow-hard-xl">
            <table className="w-full border-collapse bg-white">
              <thead>
                <tr>
                  <Th>昵称</Th>
                  <Th>用户名</Th>
                  <Th>身份</Th>
                  <Th>状态</Th>
                  <Th>注册</Th>
                  <Th>上次登录</Th>
                  <Th className="text-right">操作</Th>
                </tr>
              </thead>
              <tbody>
                {others.map((u) => {
                  const self = u.id === account.id;
                  return (
                    <tr key={u.id}>
                      <Td className="font-black">
                        {u.displayName}
                        {self && <span className="ml-2 bg-ink px-1.5 text-xs text-brand-yellow">你</span>}
                      </Td>
                      <Td className="font-mono text-sm font-bold">@{u.username}</Td>
                      <Td className="font-bold">
                        {u.role === 'admin' ? '管理员' : '玩家'}
                        {u.role !== 'admin' && u.canTuneMaps && (
                          <span className="ml-1.5 whitespace-nowrap border-2 border-ink bg-brand-lime px-1 text-xs font-black">地图策划</span>
                        )}
                      </Td>
                      <Td>
                        <span className={`border-2 border-ink px-1.5 text-xs font-black ${STATUS_TONE[u.status]}`}>{STATUS_LABEL[u.status]}</span>
                      </Td>
                      <Td className="font-mono text-xs font-bold">{when(u.createdAt)}</Td>
                      <Td className="font-mono text-xs font-bold">{when(u.lastLoginAt)}</Td>
                      <Td>
                        {self ? (
                          <span className="block text-right text-sm font-bold text-ink/55">在账号菜单里改自己的密码</span>
                        ) : (
                          <div className="flex justify-end gap-1.5">
                            {u.status === 'active' ? (
                              <Btn size="sm" onClick={() => void act(`/api/admin/users/${u.id}/status`, { body: { status: 'disabled' } }, `已停用 ${u.displayName}`)}>
                                停用
                              </Btn>
                            ) : (
                              <Btn size="sm" tone="yellow" onClick={() => void act(`/api/admin/users/${u.id}/status`, { body: { status: 'active' } }, `已启用 ${u.displayName}`)}>
                                启用
                              </Btn>
                            )}
                            <Btn
                              size="sm"
                              onClick={() =>
                                void act(
                                  `/api/admin/users/${u.id}/role`,
                                  { body: { role: u.role === 'admin' ? 'user' : 'admin' } },
                                  u.role === 'admin' ? `${u.displayName} 不再是管理员` : `${u.displayName} 成了管理员`
                                )
                              }
                            >
                              {u.role === 'admin' ? '取消管理员' : '设为管理员'}
                            </Btn>
                            {u.role !== 'admin' && (
                              <Btn
                                size="sm"
                                title="地图策划：可以在地图编辑器里新建地图并保存到服务器，服务器上新建的地图随便改、随便删；内置地图只能改地价、租金、规则和卡牌金额"
                                onClick={() =>
                                  void act(
                                    `/api/admin/users/${u.id}/map-tuner`,
                                    { body: { allowed: !u.canTuneMaps } },
                                    u.canTuneMaps ? `收回了 ${u.displayName} 的地图策划权限` : `${u.displayName} 可以新建和修改地图了`
                                  )
                                }
                              >
                                {u.canTuneMaps ? '收回策划' : '授权策划'}
                              </Btn>
                            )}
                            <Btn size="sm" onClick={() => setResetFor(u)}>
                              重置密码
                            </Btn>
                            <Btn
                              size="sm"
                              tone="red"
                              onClick={() =>
                                setConfirm({
                                  title: '删除账号',
                                  body: `删除 ${u.displayName}（@${u.username}）？删了就找不回来了。`,
                                  run: () => act(`/api/admin/users/${u.id}`, { method: 'DELETE' }, `已删除 ${u.displayName}`),
                                })
                              }
                            >
                              删除
                            </Btn>
                          </div>
                        )}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        </>
      )}

      {tab === 'rooms' && (
        <section className="border-4 border-ink bg-paper shadow-hard-xl">
          {rooms.length === 0 ? (
            <div className="p-8 text-center text-lg font-black">现在没有房间</div>
          ) : (
            <table className="w-full border-collapse bg-white">
              <thead>
                <tr>
                  <Th>房间</Th>
                  <Th>房间码</Th>
                  <Th>房主</Th>
                  <Th>地图</Th>
                  <Th>人数</Th>
                  <Th>状态</Th>
                  <Th>可见</Th>
                  <Th className="text-right">操作</Th>
                </tr>
              </thead>
              <tbody>
                {rooms.map((r) => (
                  <tr key={r.roomCode}>
                    <Td className="font-black">{r.name}</Td>
                    <Td className="font-mono font-bold">{r.roomCode}</Td>
                    <Td className="font-bold">{r.hostName}</Td>
                    <Td className="font-bold">{r.mapName}</Td>
                    <Td className="font-mono text-sm font-bold">
                      {r.humans} 人 + {r.ai} 电脑
                    </Td>
                    <Td className="font-bold">
                      {PHASE_LABEL[r.phase]}
                      {r.phase === 'PLAYING' && ` 第 ${r.round} 回合`}
                    </Td>
                    <Td className="font-bold">{r.visibility === 'public' ? '公开' : '私密'}</Td>
                    <Td className="text-right">
                      <Btn
                        size="sm"
                        tone="red"
                        onClick={() =>
                          setConfirm({
                            title: '关闭房间',
                            body: `关闭「${r.name}」？房间里的人会被送回大厅。`,
                            run: () => act(`/api/admin/rooms/${r.roomCode}/close`, { method: 'POST' }, `已关闭 ${r.name}`),
                          })
                        }
                      >
                        关闭
                      </Btn>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {resetFor && (
        <ResetPasswordDialog
          user={resetFor}
          onClose={() => setResetFor(null)}
          onSubmit={async (password) => {
            await act(`/api/admin/users/${resetFor.id}/password`, { body: { password } }, `已重置 ${resetFor.displayName} 的密码，记得把新密码告诉对方`);
            setResetFor(null);
          }}
        />
      )}
      {confirm && (
        <Modal
          title={confirm.title}
          onClose={() => setConfirm(null)}
          width="max-w-md"
          footer={
            <>
              <Btn onClick={() => setConfirm(null)}>算了</Btn>
              <Btn
                tone="red"
                onClick={async () => {
                  const c = confirm;
                  setConfirm(null);
                  await c.run();
                }}
              >
                确定
              </Btn>
            </>
          }
        >
          <p className="text-lg font-black">{confirm.body}</p>
        </Modal>
      )}
    </div>
  );
}

function ResetPasswordDialog({ user, onClose, onSubmit }: { user: AccountInfo; onClose: () => void; onSubmit: (pw: string) => Promise<void> }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`重置 ${user.displayName} 的密码`} onClose={onClose} width="max-w-sm">
      <form
        className="flex flex-col gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          await onSubmit(pw);
          setBusy(false);
        }}
      >
        <input
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          placeholder="临时密码（至少 6 位）"
          className="border-3 border-ink bg-white px-3 py-2 font-mono text-base font-bold outline-none"
        />
        <p className="text-xs font-bold">对方在别处的登录会全部失效。登录后可以在账号菜单里自己改密码。</p>
        <Btn type="submit" tone="pink" disabled={busy || pw.length < 6}>
          重置
        </Btn>
      </form>
    </Modal>
  );
}
