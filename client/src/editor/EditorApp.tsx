import { useCallback, useDeferredValue, useEffect, useMemo, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Bot,
  Copy,
  Download,
  Eraser,
  FilePlus2,
  FileUp,
  LogOut,
  MousePointer2,
  Paintbrush,
  Play,
  Plus,
  Redo2,
  Server,
  Spline,
  Undo2,
} from 'lucide-react';
import { MAP_TILE_TYPES, validateMap, type MapDef, type MapIssue, type MapTileType } from '@rento/shared/map';
import { TILE_TYPE_LABELS, TYPE_STYLE } from '../lib/tileStyle';
import { saveTestMap } from '../lib/testMap';
import { Btn, TileIcon } from '../components/ui';
import { EditorCanvas, type CanvasActions, type Selection, type Tool } from './EditorCanvas';
import { deriveView, issueRouteIndex, issueSeverityByTile, issueTileIndex } from './derive';
import { Toggle } from './fields';
import { ImportModal, TemplateModal } from './modals';
import { ServerModal, loadBinding, saveBinding, type ServerBinding } from './ServerModal';
import { api } from '../lib/auth';
import type { AccountInfo } from '@rento/shared';
import {
  SINGLETON_TYPES,
  addDistrict,
  addTileAt,
  commitRoad,
  cutEdge,
  deleteTiles,
  moveTile,
  ringTemplate,
  setTileType,
  type Cell,
} from './model';
import { buildAiPrompt } from './aiPrompt';
import { loadDraft, useMapHistory } from './useMapHistory';
import { TilePanel } from './panels/TilePanel';
import { DistrictPanel } from './panels/DistrictPanel';
import { RoutePanel } from './panels/RoutePanel';
import { AreaPanel } from './panels/AreaPanel';
import { RulesPanel } from './panels/RulesPanel';
import { CardsPanel } from './panels/CardsPanel';
import { JsonPanel } from './panels/JsonPanel';
import { IssuesPanel } from './panels/IssuesPanel';
import { SimPanel, type SimResult } from './panels/SimPanel';
import { districtTint } from '../lib/theme';

type Tab = 'tile' | 'district' | 'route' | 'area' | 'rules' | 'cards' | 'json' | 'issues' | 'sim';

const TABS: { id: Tab; label: string }[] = [
  { id: 'tile', label: '格子' },
  { id: 'district', label: '街区' },
  { id: 'route', label: '路线' },
  { id: 'area', label: '海域' },
  { id: 'rules', label: '规则' },
  { id: 'cards', label: '卡牌' },
  { id: 'json', label: 'JSON' },
  { id: 'issues', label: '检查' },
  { id: 'sim', label: '模拟' },
];

const TOOLS: { id: Tool; label: string; key: string; icon: typeof MousePointer2; help: string }[] = [
  { id: 'select', label: '选择', key: 'V', icon: MousePointer2, help: '点格子编辑；拖到空格子上移动它；点路面选中整条路线。' },
  { id: 'road', label: '画路', key: 'R', icon: Spline, help: '按住拖过格子画一条路线，松手生效。拖回起点连成环；拖回上一格可以撤一步；经过已有格子会接上，形成岔路。' },
  { id: 'brush', label: '刷子', key: 'B', icon: Paintbrush, help: '点或拖过格子，把它们改成下面选中的类型；点空格子放一个新格子。' },
  { id: 'erase', label: '橡皮', key: 'E', icon: Eraser, help: '点或拖过格子删掉它们（路线会在那里断开）；点路面剪断那一段。' },
];

export default function EditorApp() {
  const firstVisit = useMemo(() => loadDraft() === null, []);
  const { def, apply, undo, redo, canUndo, canRedo } = useMapHistory(() => loadDraft() ?? ringTemplate(9, 7));

  const [tool, setTool] = useState<Tool>('select');
  const [brushType, setBrushType] = useState<MapTileType>('property');
  const [brushDistrictRaw, setBrushDistrict] = useState<string | undefined>(undefined);
  const [twoWay, setTwoWay] = useState(false);
  const [selectionRaw, setSelection] = useState<Selection>(null);
  const [tab, setTab] = useState<Tab>('tile');
  const [highlightRoute, setHighlightRoute] = useState<string | null>(null);
  const [selectedArea, setSelectedArea] = useState<string | null>(null);
  const [modal, setModal] = useState<'template' | 'import' | 'server' | null>(firstVisit ? 'template' : null);
  // The server map this draft was opened from, and who is logged in (for saving back).
  const [binding, setBindingRaw] = useState<ServerBinding | null>(() => loadBinding());
  const setBinding = useCallback((b: ServerBinding | null) => {
    setBindingRaw(b);
    saveBinding(b);
  }, []);
  const [account, setAccount] = useState<AccountInfo | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void api<{ account: AccountInfo }>('/api/auth/me').then((res) => alive && setAccount(res.ok ? res.account : null));
    return () => {
      alive = false;
    };
  }, []);
  const [fitKey, setFitKey] = useState(0);
  const [focus, setFocus] = useState<{ tileId: string; n: number } | null>(null);
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);
  const [sim, setSim] = useState<SimResult | null>(null);
  const [heatOn, setHeatOn] = useState(false);

  const say = useCallback((text: string) => setToast({ text, n: Date.now() }), []);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    document.title = `地图编辑器 · ${def.name || '未命名'}`;
  }, [def.name]);

  /* ---------------- Derived ---------------- */
  const derived = useMemo(() => deriveView(def), [def]);
  const deferredDef = useDeferredValue(def);
  const validation = useMemo(() => validateMap(deferredDef), [deferredDef]);
  const issueByTile = useMemo(() => issueSeverityByTile(validation.issues), [validation.issues]);
  const errorCount = validation.errorCount;

  const brushDistrict =
    brushDistrictRaw && def.districts.some((d) => d.id === brushDistrictRaw) ? brushDistrictRaw : def.districts[0]?.id;
  const selection: Selection =
    selectionRaw?.kind === 'tile' && !def.tiles.some((t) => t.id === selectionRaw.id)
      ? null
      : selectionRaw?.kind === 'route' && !def.routes.some((r) => r.id === selectionRaw.id)
      ? null
      : selectionRaw;
  const selectedTile = selection?.kind === 'tile' ? def.tiles.find((t) => t.id === selection.id) : undefined;

  /* ---------------- Actions ---------------- */
  const select = useCallback((sel: Selection) => {
    setSelection(sel);
    if (sel?.kind === 'tile') setTab('tile');
    if (sel?.kind === 'route') setTab('route');
  }, []);

  /** District for new property tiles, creating the first one when the map has none. */
  const withDistrict = (base: MapDef): { def: MapDef; district: string | undefined } => {
    if (brushType !== 'property' || brushDistrict) return { def: base, district: brushDistrict };
    const r = addDistrict(base);
    setBrushDistrict(r.id);
    return { def: r.def, district: r.id };
  };

  const singletonTaken = (type: MapTileType, exceptId?: string) =>
    SINGLETON_TYPES.includes(type) && def.tiles.some((t) => t.type === type && t.id !== exceptId);

  const actions: CanvasActions = {
    select,
    commitRoad: (cells: Cell[], loop: boolean) => {
      const base = withDistrict(def);
      const r = commitRoad(base.def, cells, { type: brushType, district: base.district, twoWay, loop });
      apply(() => r.def);
      if (r.routeId) setSelection({ kind: 'route', id: r.routeId });
    },
    moveTile: (id, to) => apply((d) => moveTile(d, id, to)),
    paint: ({ tileId, cell }, group) => {
      if (singletonTaken(brushType, tileId)) {
        say(`地图只能有一个${TILE_TYPE_LABELS[brushType]}，先把原来那个改成别的类型`);
        return;
      }
      const base = withDistrict(def);
      if (tileId) apply(() => setTileType(base.def, [tileId], brushType, base.district), group);
      else {
        const r = addTileAt(base.def, brushType, cell, base.district);
        apply(() => r.def, group);
        setSelection({ kind: 'tile', id: r.id });
      }
    },
    erase: (tileId, group) => apply((d) => deleteTiles(d, [tileId]), group),
    cutEdge: (a, b) => apply((d) => cutEdge(d, a, b)),
  };

  const deleteSelection = () => {
    if (selection?.kind === 'tile') apply((d) => deleteTiles(d, [selection.id]));
    else if (selection?.kind === 'route') apply((d) => ({ ...d, routes: d.routes.filter((r) => r.id !== selection.id) }));
    setSelection(null);
  };

  const loadMap = (next: MapDef, note: string) => {
    apply(() => next);
    setSelection(null);
    setSim(null);
    setHeatOn(false);
    setModal(null);
    setFitKey((k) => k + 1);
    say(note);
  };

  const pickIssue = (i: MapIssue) => {
    const tileId = i.tileIds?.[0] ?? (() => {
      const k = issueTileIndex(i.path);
      return k !== null ? def.tiles[k]?.id : undefined;
    })();
    if (tileId && def.tiles.some((t) => t.id === tileId)) {
      select({ kind: 'tile', id: tileId });
      setFocus({ tileId, n: Date.now() });
      return;
    }
    const ri = issueRouteIndex(i.path);
    if (ri !== null && def.routes[ri]) {
      select({ kind: 'route', id: def.routes[ri].id });
      return;
    }
    if (i.path.startsWith('districts')) setTab('district');
    else if (i.path.startsWith('areas')) setTab('area');
    else if (i.path.startsWith('decks')) setTab('cards');
    else if (i.path.startsWith('rules') || ['id', 'name', 'description'].includes(i.path)) setTab('rules');
    else setTab('json');
  };

  const copy = async (text: string, note: string) => {
    try {
      await navigator.clipboard.writeText(text);
      say(note);
    } catch {
      say('浏览器不让写剪贴板，请改用「下载」');
    }
  };

  const download = () => {
    const blob = new Blob([`${JSON.stringify(def, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${def.id || 'map'}.map.json`;
    a.click();
    URL.revokeObjectURL(url);
    say(`已下载 ${a.download}，放进 maps/ 文件夹重启服务器就能在大厅选到`);
  };

  const testPlay = () => {
    if (errorCount > 0) return;
    saveTestMap(def);
    window.location.href = '/';
  };

  /* ---------------- Keyboard ---------------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        if (typing) return;
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        if (typing) return;
        e.preventDefault();
        redo();
        return;
      }
      if (typing || mod || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'v') setTool('select');
      else if (k === 'r') setTool('road');
      else if (k === 'b') setTool('brush');
      else if (k === 'e') setTool('erase');
      else if (k === 'escape') setSelection(null);
      else if (k === 'delete' || k === 'backspace') {
        e.preventDefault();
        deleteSelection();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const heat = heatOn && sim ? sim.summary.landings : null;
  const toolInfo = TOOLS.find((t) => t.id === tool)!;

  return (
    <div className="flex h-screen min-w-[1180px] flex-col overflow-hidden">
      {/* Header */}
      <header className="flex shrink-0 items-center gap-3 px-5 pb-2 pt-3">
        <a
          href="/"
          className="text-stroke -rotate-2 whitespace-nowrap font-display text-[34px] leading-none text-brand-yellow"
          style={{ textShadow: '3px 3px 0 #111' }}
          title="回大厅"
        >
          地图编辑器
        </a>
        <span className="min-w-0 max-w-[220px] truncate bg-ink px-2.5 py-1.5 text-sm font-black text-white">{def.name || '未命名'}</span>
        <button
          type="button"
          onClick={() => setTab('issues')}
          className={`press whitespace-nowrap border-3 border-ink px-2.5 py-1 text-sm font-black shadow-hard-xs ${
            errorCount > 0 ? 'bg-brand-red' : 'bg-brand-lime'
          }`}
        >
          {errorCount > 0 ? `${errorCount} 个错误` : '没有错误'}
          {validation.warningCount > 0 ? ` · ${validation.warningCount} 个提醒` : ''}
        </button>

        <div className="ml-auto flex items-center gap-2 whitespace-nowrap">
          <IconBtn label="撤销 (⌘Z)" disabled={!canUndo} onClick={undo}>
            <Undo2 className="h-5 w-5" strokeWidth={2.8} />
          </IconBtn>
          <IconBtn label="重做 (⇧⌘Z)" disabled={!canRedo} onClick={redo}>
            <Redo2 className="h-5 w-5" strokeWidth={2.8} />
          </IconBtn>
          <span className="w-2" />
          <Btn
            size="sm"
            title="打开服务器上的地图；管理员和获得「地图策划」授权的人可以新建地图、把改动保存回服务器"
            onClick={() => setModal('server')}
            className={binding?.id === def.id ? 'bg-brand-lime' : ''}
          >
            <Server className="h-4 w-4" strokeWidth={2.6} />
            服务器
          </Btn>
          <Btn size="sm" onClick={() => setModal('template')}>
            <FilePlus2 className="h-4 w-4" strokeWidth={2.6} />
            新建
          </Btn>
          <Btn size="sm" onClick={() => setModal('import')}>
            <FileUp className="h-4 w-4" strokeWidth={2.6} />
            导入
          </Btn>
          <Btn size="sm" onClick={download}>
            <Download className="h-4 w-4" strokeWidth={2.6} />
            下载
          </Btn>
          <Btn size="sm" onClick={() => void copy(`${JSON.stringify(def, null, 2)}\n`, '地图 JSON 已复制')}>
            <Copy className="h-4 w-4" strokeWidth={2.6} />
            复制 JSON
          </Btn>
          <Btn
            size="sm"
            title="复制一段提示词，粘给任意聊天 AI，让它按你的要求改图，再把它的回复导入"
            onClick={() => void copy(buildAiPrompt(def, validation.issues), '提示词已复制：粘给 AI，在【我的要求】处写你想要的改动，再把回复粘回「导入」')}
          >
            <Bot className="h-4 w-4" strokeWidth={2.6} />
            AI 提示
          </Btn>
          <span className="w-2" />
          <Btn
            tone="pink"
            disabled={errorCount > 0}
            onClick={testPlay}
            title={errorCount > 0 ? '先把错误修好' : '带着这张图去大厅开房，自动加 3 个电脑'}
            className="-rotate-1"
          >
            <Play className="h-4 w-4" strokeWidth={3} />
            试玩
          </Btn>
          <a href="/" aria-label="回大厅" title="回大厅" className="press grid h-11 w-11 place-items-center border-3 border-ink bg-brand-red shadow-hard-sm">
            <LogOut className="h-5 w-5" strokeWidth={2.8} />
          </a>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 gap-4 px-4 pb-4">
        {/* Tools */}
        <aside className="thin-scrollbar flex w-[188px] shrink-0 flex-col gap-3 overflow-y-auto border-3 border-ink bg-paper p-2.5 shadow-hard-md">
          <div className="grid grid-cols-2 gap-1.5">
            {TOOLS.map(({ id, label, key, icon: Icon }) => (
              <button
                key={id}
                type="button"
                aria-pressed={tool === id}
                onClick={() => setTool(id)}
                title={`${label}（${key}）`}
                className={`flex flex-col items-center gap-0.5 border-3 border-ink py-1.5 ${tool === id ? 'bg-ink text-brand-yellow' : 'bg-white'}`}
              >
                <Icon className="h-5 w-5" strokeWidth={2.6} />
                <span className="text-xs font-black">
                  {label} <span className="font-mono text-[10px] opacity-70">{key}</span>
                </span>
              </button>
            ))}
          </div>
          <p className="text-[11px] font-bold leading-snug">{toolInfo.help}</p>
          {tool === 'road' && (
            <Toggle on={twoWay} onChange={setTwoWay}>
              新路线双向
            </Toggle>
          )}

          <div className="flex flex-col gap-1">
            <span className="text-xs font-black">{tool === 'road' ? '新格子的类型' : '刷子类型'}</span>
            <div className="grid grid-cols-1 gap-1">
              {MAP_TILE_TYPES.map((t) => {
                const s = TYPE_STYLE[t];
                const on = brushType === t;
                return (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={on}
                    onClick={() => {
                      setBrushType(t);
                      if (tool === 'select' || tool === 'erase') setTool('brush');
                    }}
                    className={`flex items-center gap-2 border-2 border-ink px-1.5 py-1 text-left text-xs font-black ${on ? 'bg-ink text-brand-yellow' : 'bg-white'}`}
                  >
                    <span className="grid h-5 w-5 shrink-0 place-items-center border-2 border-ink" style={{ background: s.bg, color: s.fg }}>
                      <TileIcon type={t} size={12} />
                    </span>
                    {TILE_TYPE_LABELS[t]}
                  </button>
                );
              })}
            </div>
          </div>

          {brushType === 'property' && (
            <div className="flex flex-col gap-1">
              <span className="flex items-center justify-between text-xs font-black">
                地产属于
                <button
                  type="button"
                  aria-label="新街区"
                  title="新街区"
                  onClick={() => {
                    const r = addDistrict(def);
                    apply(() => r.def);
                    setBrushDistrict(r.id);
                  }}
                  className="grid h-5 w-5 place-items-center border-2 border-ink bg-white"
                >
                  <Plus className="h-3 w-3" strokeWidth={3.5} />
                </button>
              </span>
              {def.districts.length === 0 && <span className="text-[11px] font-bold">还没有街区，画第一块地时会自动建一个。</span>}
              {def.districts.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setBrushDistrict(d.id)}
                  className={`flex items-center gap-1.5 border-2 border-ink px-1.5 py-0.5 text-left text-xs font-black ${
                    brushDistrict === d.id ? 'bg-ink text-brand-yellow' : 'bg-white'
                  }`}
                >
                  <span className="h-3.5 w-3.5 shrink-0 border-2 border-ink" style={{ background: districtTint(d.color) }} />
                  <span className="truncate">{d.name}</span>
                  <span className="ml-auto font-mono text-[10px]">{d.tier}档</span>
                </button>
              ))}
            </div>
          )}
        </aside>

        {/* Canvas */}
        <main className="relative min-w-0 flex-1">
          <EditorCanvas
            def={def}
            derived={derived}
            issueByTile={issueByTile}
            tool={tool}
            brushType={brushType}
            selection={selection}
            highlightRouteId={highlightRoute}
            selectedAreaId={tab === 'area' ? selectedArea : null}
            heat={heat}
            fitKey={fitKey}
            focus={focus}
            actions={actions}
          />
          {heat && (
            <div className="pointer-events-none absolute right-3 top-3 bg-ink px-2 py-1 text-xs font-black text-brand-yellow">
              落点热度：每局平均停留次数
            </div>
          )}
        </main>

        {/* Panels */}
        <aside className="flex w-[392px] shrink-0 flex-col border-3 border-ink bg-paper shadow-hard-md">
          <nav className="grid shrink-0 grid-cols-9 border-b-3 border-ink bg-white" role="tablist">
            {TABS.map((t, i) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`relative py-2 text-[13px] font-black ${i > 0 ? 'border-l-2 border-ink' : ''} ${
                  tab === t.id ? 'bg-ink text-brand-yellow' : 'hover:bg-paper'
                }`}
              >
                {t.label}
                {t.id === 'issues' && errorCount > 0 && (
                  <span className="absolute -right-0.5 -top-0.5 min-w-[16px] bg-brand-red px-0.5 font-mono text-[10px] leading-4 text-ink">
                    {errorCount}
                  </span>
                )}
              </button>
            ))}
          </nav>
          <div className={`thin-scrollbar min-h-0 flex-1 p-3.5 ${tab === 'json' ? 'flex flex-col' : 'overflow-y-auto'}`}>
            {tab === 'tile' && (
              <TilePanel
                def={def}
                derived={derived}
                tile={selectedTile}
                apply={apply}
                onSelect={select}
                onDelete={(id) => {
                  apply((d) => deleteTiles(d, [id]));
                  setSelection(null);
                }}
                brushDistrict={brushDistrict}
              />
            )}
            {tab === 'district' && (
              <DistrictPanel
                def={def}
                apply={apply}
                brushDistrict={brushDistrict}
                setBrushDistrict={setBrushDistrict}
                rentByDistrict={sim?.summary.districtRent ?? null}
              />
            )}
            {tab === 'route' && (
              <RoutePanel def={def} apply={apply} selection={selection} onSelect={select} setHighlight={setHighlightRoute} />
            )}
            {tab === 'area' && <AreaPanel def={def} apply={apply} selected={selectedArea} onSelect={setSelectedArea} />}
            {tab === 'rules' && <RulesPanel def={def} apply={apply} />}
            {tab === 'cards' && <CardsPanel def={def} apply={apply} />}
            {tab === 'json' && <JsonPanel def={def} apply={apply} issues={validation.issues} />}
            {tab === 'issues' && <IssuesPanel issues={validation.issues} onPick={pickIssue} />}
            {tab === 'sim' && (
              <SimPanel def={def} errorCount={errorCount} result={sim} setResult={setSim} heatOn={heatOn} setHeatOn={setHeatOn} />
            )}
          </div>
        </aside>
      </div>

      {modal === 'template' && <TemplateModal onClose={() => setModal(null)} onPick={(m) => loadMap(m, `已换成「${m.name}」，可以撤销`)} />}
      {modal === 'import' && <ImportModal onClose={() => setModal(null)} onImport={(m) => loadMap(m, `已导入「${m.name}」`)} />}
      {modal === 'server' && (
        <ServerModal
          def={def}
          errorCount={errorCount}
          account={account}
          binding={binding}
          onClose={() => setModal(null)}
          onOpen={(m, b, name) => {
            loadMap(m, `已打开服务器上的「${name}」，改完点「服务器」保存`);
            setBinding(b);
          }}
          onSaved={(b, saved, note) => {
            if (saved.id !== def.id) apply(() => saved);
            setBinding(b);
            say(note);
          }}
        />
      )}

      <div className="pointer-events-none fixed inset-x-0 bottom-6 z-[70] flex justify-center">
        <AnimatePresence>
          {toast && (
            <motion.div
              key={toast.n}
              role="status"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              className="max-w-[640px] border-3 border-ink bg-brand-yellow px-4 py-2 text-sm font-black shadow-hard-md"
            >
              {toast.text}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

function IconBtn({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="press grid h-10 w-10 place-items-center border-3 border-ink bg-white shadow-hard-xs disabled:text-ink/30 disabled:shadow-none"
    >
      {children}
    </button>
  );
}
