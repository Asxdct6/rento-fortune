import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { ClientIntent, PublicPlayer, PublicRoomState } from '@rento/shared';
import type { CompiledMap, CompiledTile } from '@rento/shared/map';
import type { BoardGeometry, CellRect } from '../lib/layout';
import { BRAND, INK, formatMoney, inkOn, tokenShapeOf } from '../lib/theme';
import { currentRent, districtColor, type ManagePerms } from '../lib/rules';
import { TYPE_STYLE, tileNameFontSize, tileSizes } from '../lib/tileStyle';
import type { GameEvents, StampTone } from '../hooks/useGameEvents';
import { PlayerToken, TileIcon, TokenGlyph } from './ui';
import { TileInspector } from './TileInspector';
import { hopStepMs } from '../lib/gameCues';


export const STAMP_BG: Record<StampTone, string> = {
  yellow: BRAND.yellow,
  pink: BRAND.pink,
  red: BRAND.red,
  lime: BRAND.lime,
  ink: INK,
  white: '#FFFFFF',
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** How long the pointer rests on a tile before its tokens step aside, so a sweep across the board leaves them be. */
const PEEK_DELAY_MS = 150;
/** How long a token that has just landed stays put before stepping aside for a peek. */
const LAND_SETTLE_MS = 500;
/** Token size while stepped aside, relative to its normal size. */
const PEEK_SCALE = 0.8;
/** Where tokens may step to, in order of preference when nothing else decides: up, down, left, right, then the diagonals. */
const PEEK_DIRS: [number, number][] = [
  [0, -1],
  [0, 1],
  [-1, 0],
  [1, 0],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

/** How the stage sits on the board. */
export type StageMode = 'wide' | 'tall' | 'split';
/** Which part of the stage one board area shows. */
export type StagePart = 'wide' | 'tall' | 'dice' | 'card';

interface StagePlan {
  mode: StageMode;
  slots: { rect: CellRect; part: StagePart }[];
}

interface BoardProps {
  state: PublicRoomState;
  map: CompiledMap;
  geometry: BoardGeometry;
  me: PublicPlayer | undefined;
  events: GameEvents;
  hoverOption: number | null;
  setHoverOption: (i: number | null) => void;
  onIntent: (intent: ClientIntent) => void;
  /** Called with how the stage sits on the board, or null when it has to go in the sidebar. */
  onStagePlacement: (mode: StageMode | null) => void;
  renderStage: (part: StagePart) => ReactNode;
  perms: ManagePerms;
  zoom: number;
}

export function Board({
  state,
  map,
  geometry,
  me,
  events,
  hoverOption,
  setHoverOption,
  onIntent,
  onStagePlacement,
  renderStage,
  perms,
  zoom,
}: BoardProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [vp, setVp] = useState({ w: 900, h: 700 });
  const [inspected, setInspected] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => setVp({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { cols, rows, minX, minY } = geometry;
  const FRAME = 14;
  const fitCell = Math.floor(Math.min((vp.w - FRAME * 2 - 40) / cols, (vp.h - FRAME * 2 - 40) / rows));
  const baseCell = clamp(fitCell, vp.w < 700 ? 30 : 40, 116);
  const cell = Math.round(baseCell * zoom);
  const W = cols * cell;
  const H = rows * cell;
  const sizes = tileSizes(cell);
  const g = sizes.gap;
  const card = cell - g * 2;

  const px = (t: CompiledTile) => ({ left: (t.at[0] - minX) * cell, top: (t.at[1] - minY) * cell });

  /* ---------------- Stage placement ---------------- */
  // The stage goes into the board's empty areas: whole in the biggest one when it fits,
  // otherwise dice + turn in the biggest and the event card in the second. Else the sidebar.
  const stagePlan: StagePlan | null = useMemo(() => {
    const rects = geometry.emptyRects;
    const size = (r: CellRect) => ({ w: r.w * baseCell - g * 4, h: r.h * baseCell - g * 4 });
    const r0 = rects[0];
    if (!r0) return null;
    const a = size(r0);
    if (a.w >= 560 && a.h >= 210) return { mode: 'wide', slots: [{ rect: r0, part: 'wide' }] };
    if (a.w >= 330 && a.h >= 420) return { mode: 'tall', slots: [{ rect: r0, part: 'tall' }] };
    const fits = (r: CellRect) => {
      const b = size(r);
      return b.w >= 250 && b.h >= 150;
    };
    const pair = rects.filter(fits).slice(0, 2);
    if (pair.length === 2) {
      return { mode: 'split', slots: [{ rect: pair[0], part: 'dice' }, { rect: pair[1], part: 'card' }] };
    }
    return null;
  }, [geometry.emptyRects, baseCell, g]);

  useEffect(() => onStagePlacement(stagePlan?.mode ?? null), [stagePlan, onStagePlacement]);

  /* ---------------- Token hop animation ---------------- */
  const [displayPos, setDisplayPos] = useState<Record<string, number>>({});
  const [hops, setHops] = useState<Record<string, number>>({});
  const lastSeqRef = useRef<number>(state.lastMove?.seq ?? 0);
  const animatingRef = useRef(false);
  // The token that is hopping, or has just landed. A peek leaves it in place (see the tokens below).
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    const move = state.lastMove;
    if (!move || move.seq === lastSeqRef.current) {
      if (animatingRef.current) return;
      setDisplayPos((prev) => {
        const next: Record<string, number> = { ...prev };
        let changed = false;
        for (const p of state.players) {
          if (next[p.id] !== p.position) {
            next[p.id] = p.position;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      return;
    }
    lastSeqRef.current = move.seq;
    const steps = move.steps;
    if (steps.length === 0) {
      setDisplayPos((prev) => ({ ...prev, [move.playerId]: move.to }));
      return;
    }
    animatingRef.current = true;
    setBusyId(move.playerId);
    let i = 0;
    let settle = 0;
    const stepMs = hopStepMs(steps.length);
    const timer = window.setInterval(() => {
      const target = steps[i];
      setDisplayPos((prev) => ({ ...prev, [move.playerId]: target }));
      setHops((prev) => ({ ...prev, [move.playerId]: (prev[move.playerId] ?? 0) + 1 }));
      i += 1;
      if (i >= steps.length) {
        window.clearInterval(timer);
        animatingRef.current = false;
        // Let the landing be seen before the token steps aside for a peek.
        settle = window.setTimeout(() => setBusyId(null), LAND_SETTLE_MS);
      }
    }, stepMs);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(settle);
      animatingRef.current = false;
      setBusyId(null);
    };
  }, [state.lastMove, state.players]);

  const current = state.players[state.currentPlayerIndex];
  const occupants = useMemo(() => {
    const byTile: Record<number, PublicPlayer[]> = {};
    for (const p of state.players) {
      if (p.bankrupt) continue;
      const pos = displayPos[p.id] ?? p.position;
      (byTile[pos] ??= []).push(p);
    }
    for (const list of Object.values(byTile)) {
      list.sort((a, b) => (a.id === current?.id ? 1 : 0) - (b.id === current?.id ? 1 : 0));
    }
    return byTile;
  }, [state.players, displayPos, current?.id]);

  /* ---------------- Peek: tokens step aside from the hovered tile ---------------- */
  // Only the hovered tile is stored. Where a token stands is worked out on every render
  // from the tile it is on now, so a token that leaves the tile simply stops stepping aside.
  const [peekTile, setPeekTile] = useState<number | null>(null);
  const peekTimer = useRef(0);
  const peekEnter = (idx: number) => {
    window.clearTimeout(peekTimer.current);
    peekTimer.current = window.setTimeout(() => setPeekTile(idx), PEEK_DELAY_MS);
  };
  const peekLeave = () => {
    window.clearTimeout(peekTimer.current);
    setPeekTile(null);
  };
  useEffect(() => () => window.clearTimeout(peekTimer.current), []);

  // Which way each tile's tokens step: onto an empty cell beside it if there is one, else onto
  // an empty cell at one of its corners, then onto a neighbouring tile, and off the board only
  // as a last resort; towards the middle on a tie.
  const peekDir = useMemo(() => {
    const tileCells = new Set(map.tiles.map((t) => `${t.at[0]},${t.at[1]}`));
    const midX = minX + (cols - 1) / 2;
    const midY = minY + (rows - 1) / 2;
    return map.tiles.map((t) => {
      const [x, y] = t.at;
      let best = PEEK_DIRS[0];
      let bestScore = -Infinity;
      for (const d of PEEK_DIRS) {
        const nx = x + d[0];
        const ny = y + d[1];
        const onBoard = nx >= minX && nx < minX + cols && ny >= minY && ny < minY + rows;
        const empty = onBoard && !tileCells.has(`${nx},${ny}`);
        const diagonal = d[0] !== 0 && d[1] !== 0;
        // A diagonal only ever leads into an empty cell: that is how a corner tile's tokens
        // get off the ring without covering the tiles beside it.
        if (diagonal && !empty) continue;
        const rank = empty ? (diagonal ? 2 : 3) : onBoard ? 1 : 0;
        const score = rank * 1000 + d[0] * (midX - x) + d[1] * (midY - y);
        if (score > bestScore) {
          best = d;
          bestScore = score;
        }
      }
      return best;
    });
  }, [map.tiles, minX, minY, cols, rows]);

  /* ---------------- Path choice ---------------- */
  const pending = state.phase === 'CHOOSING_PATH' ? state.pendingMove : null;
  const iChoose = Boolean(pending && me && current?.id === me.id);
  const optionByTile = useMemo(() => {
    const m = new Map<number, number>();
    pending?.options.forEach((o, i) => m.set(o.to, i));
    return m;
  }, [pending]);
  const previewSteps = useMemo(() => {
    const m = new Map<number, number>();
    if (!pending || hoverOption === null) return m;
    pending.options[hoverOption]?.path.forEach((idx, i) => m.set(idx, i + 1));
    return m;
  }, [pending, hoverOption]);

  const targetIdx = state.auction?.tileIndex ?? state.pendingTileIndex;
  const hereIdx = current && !current.bankrupt ? displayPos[current.id] ?? current.position : null;
  const diceTotal = state.lastDice ? state.lastDice[0] + state.lastDice[1] : 7;

  // Follow the moving token when the board is zoomed past the viewport.
  const followRef = useRef<HTMLDivElement | null>(null);
  const currentPos = current ? displayPos[current.id] ?? current.position : undefined;
  useEffect(() => {
    if (zoom > 1 && followRef.current) {
      followRef.current.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    }
  }, [currentPos, zoom]);

  const onTileClick = (idx: number) => {
    const opt = optionByTile.get(idx);
    if (iChoose && opt !== undefined) {
      onIntent({ type: 'CHOOSE_PATH', optionIndex: opt });
      setHoverOption(null);
      return;
    }
    setInspected(idx);
  };

  /* ---------------- Sizes ---------------- */
  const { nameFs, subFs, bandH, iconSize, road, arrow } = sizes;
  const tokenSize = clamp(Math.round(cell * 0.66), 28, 66);
  const houseBadge = clamp(Math.round(cell * 0.32), 16, 30);
  const ownerBarH = clamp(Math.round(cell * 0.27), 14, 26);
  const youFs = clamp(Math.round(cell * 0.19), 11, 15);

  return (
    <div className="relative h-full w-full">
      <div ref={viewportRef} className="h-full w-full overflow-auto">
        <div className="flex min-h-full min-w-full items-center justify-center p-5">
          <div
            className="dots-paper relative shrink-0 border-4 border-ink shadow-hard-xl"
            style={{ width: W + FRAME * 2, height: H + FRAME * 2, padding: FRAME }}
          >
            <div className="relative" style={{ width: W, height: H }}>
              {/* Seas and other named areas, under everything */}
              {map.areas.map((a) => {
                const [ax, ay, aw, ah] = a.rect;
                const w = aw * cell - g * 2;
                const h = ah * cell - g * 2;
                const fs = clamp(Math.round(Math.min(w / (a.name.length + 0.8), h / 2.6)), 12, 46);
                return (
                  <div
                    key={`area-${a.id}`}
                    aria-label={a.name}
                    className={`absolute grid place-items-center border-3 border-ink ${a.kind === 'land' ? 'land-dots' : 'sea-waves'}`}
                    style={{ left: (ax - minX) * cell + g, top: (ay - minY) * cell + g, width: w, height: h }}
                  >
                    <span
                      className="-rotate-3 whitespace-nowrap border-3 border-ink bg-white px-1.5 font-display leading-tight shadow-hard-xs"
                      style={{ fontSize: fs }}
                    >
                      {a.name}
                    </span>
                  </div>
                );
              })}

              {/* Roads */}
              {geometry.edges.map((e) => {
                const a = map.tiles[e.from];
                const b = map.tiles[e.to];
                if (!a || !b) return null;
                const pa = px(a);
                const pb = px(b);
                const horizontal = a.at[1] === b.at[1];
                const x1 = Math.min(pa.left, pb.left) + cell / 2;
                const y1 = Math.min(pa.top, pb.top) + cell / 2;
                const len = horizontal ? Math.abs(pa.left - pb.left) : Math.abs(pa.top - pb.top);
                if (len !== cell) return null;
                return (
                  <div
                    key={`r-${e.from}-${e.to}`}
                    className="absolute bg-ink"
                    style={
                      horizontal
                        ? { left: x1, top: y1 - road / 2, width: len, height: road }
                        : { left: x1 - road / 2, top: y1, width: road, height: len }
                    }
                  />
                );
              })}

              {/* Stage in the board's empty areas */}
              {stagePlan?.slots.map((slot) => (
                <div
                  key={slot.part}
                  className="dots-pink absolute overflow-visible border-3 border-ink"
                  style={{
                    left: slot.rect.x * cell + g * 2,
                    top: slot.rect.y * cell + g * 2,
                    width: slot.rect.w * cell - g * 4,
                    height: slot.rect.h * cell - g * 4,
                  }}
                >
                  {renderStage(slot.part)}
                </div>
              ))}

              {/* Tiles */}
              {map.tiles.map((t) => {
                const pos = px(t);
                const style = TYPE_STYLE[t.type];
                const own = state.properties[t.index];
                const owner = own ? state.players.find((p) => p.id === own.ownerId) : undefined;
                const band = t.type === 'property' ? districtColor(map, t) : null;
                const isTarget = targetIdx === t.index;
                const isHere = hereIdx === t.index;
                const optIdx = optionByTile.get(t.index);
                const step = previewSteps.get(t.index);
                const ownable = t.type === 'property' || t.type === 'transit' || t.type === 'utility';
                const compact = card < 52;
                let sub = '';
                if (ownable) {
                  if (own?.mortgaged) sub = compact ? '已押' : '已抵押';
                  else if (own) {
                    const rent = currentRent(state, map, t.index, diceTotal);
                    if (t.type === 'utility') sub = `${compact ? '×' : '租×'}${t.rent?.[0] ?? ''}`;
                    else if (rent) sub = compact ? formatMoney(rent) : `租${formatMoney(rent)}`;
                    else sub = formatMoney(t.price ?? 0);
                  } else sub = formatMoney(t.price ?? 0);
                } else if (t.type === 'tax') sub = `-${formatMoney(t.amount ?? 0)}`;
                else if (t.type === 'toll') sub = compact ? `-${formatMoney(t.fee ?? 0)}` : `过路${formatMoney(t.fee ?? 0)}`;
                else if (t.type === 'start') sub = `+${formatMoney(map.rules.passStartBonus)}`;

                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onTileClick(t.index)}
                    onMouseEnter={() => {
                      peekEnter(t.index);
                      if (optIdx !== undefined) setHoverOption(optIdx);
                    }}
                    onMouseLeave={() => {
                      peekLeave();
                      if (optIdx !== undefined) setHoverOption(null);
                    }}
                    aria-label={`${t.name}${sub ? ` ${sub}` : ''}${t.passToll ? ` 咽喉过路费${formatMoney(t.passToll)}` : ''}`}
                    className={`absolute flex flex-col overflow-hidden border-3 border-ink text-center ${
                      own?.mortgaged ? 'mortgaged-stripes' : ''
                    } ${optIdx !== undefined && iChoose ? 'cursor-pointer' : ''}`}
                    style={{
                      left: pos.left + g,
                      top: pos.top + g,
                      width: card,
                      height: card,
                      background: own?.mortgaged ? undefined : style.bg,
                      color: style.fg,
                      boxShadow: isHere
                        ? `0 0 0 4px ${current?.avatarColor ?? BRAND.yellow}, 0 0 0 7px ${INK}`
                        : isTarget
                        ? `inset 0 0 0 4px ${INK}, 0 0 0 3px ${BRAND.yellow}`
                        : undefined,
                      zIndex: isHere ? 4 : isTarget ? 3 : 1,
                    }}
                  >
                    {band && (
                      <div className="flex shrink-0 border-b-3 border-ink" style={{ height: bandH, background: band }}>
                        {/* Chokepoint: hazard stripes like a toll gate, because passing it costs money once owned. */}
                        {t.passToll ? <div className="hazard h-full border-r-3 border-ink" style={{ width: '38%' }} /> : null}
                      </div>
                    )}
                    {t.type === 'toll' && <div className="hazard shrink-0 border-b-3 border-ink" style={{ height: bandH }} />}
                    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-[2px] px-[2px]">
                      {!ownable || t.type !== 'property' ? (
                        t.type !== 'toll' && t.type !== 'property' && card >= 50 ? <TileIcon type={t.type} size={iconSize} tags={t.tags} /> : null
                      ) : null}
                      <span
                        className="line-clamp-2 font-black leading-[1.05]"
                        style={{ fontSize: tileNameFontSize(card, t.name, nameFs) }}
                      >
                        {t.name}
                      </span>
                      {sub && !owner && (
                        <span className="max-w-full truncate font-mono font-bold leading-none" style={{ fontSize: subFs }}>
                          {sub}
                        </span>
                      )}
                    </div>
                    {owner && (
                      <div
                        className="flex shrink-0 items-center justify-center gap-[3px] border-t-3 border-ink px-[2px] font-mono font-bold leading-none"
                        style={{ height: ownerBarH, background: owner.avatarColor, color: inkOn(owner.avatarColor), fontSize: subFs }}
                        title={`地主 ${owner.name}`}
                      >
                        {/* The owner's token shape, so ownership never depends on colour alone. */}
                        <TokenGlyph
                          color="#FFFFFF"
                          shape={tokenShapeOf(owner.avatarIcon)}
                          glyph=""
                          size={Math.max(10, Math.round(ownerBarH * 0.72))}
                          title={owner.name}
                        />
                        <span className="min-w-0 truncate">{sub}</span>
                      </div>
                    )}
                    {step !== undefined && (
                      <span className="pointer-events-none absolute inset-0 bg-brand-pink/45">
                        <span
                          className="absolute bottom-[2px] left-[2px] bg-ink px-[3px] font-mono font-bold leading-tight text-white"
                          style={{ fontSize: subFs }}
                        >
                          {step}
                        </span>
                      </span>
                    )}
                  </button>
                );
              })}

              {/* One-way arrows, above the tiles */}
              {geometry.edges
                .filter((e) => !e.twoWay)
                .map((e) => {
                  const a = map.tiles[e.from];
                  const b = map.tiles[e.to];
                  if (!a || !b) return null;
                  const dx = b.at[0] - a.at[0];
                  const dy = b.at[1] - a.at[1];
                  if (Math.abs(dx) + Math.abs(dy) !== 1) return null;
                  const pa = px(a);
                  const cx = pa.left + cell / 2 + (dx * cell) / 2;
                  const cy = pa.top + cell / 2 + (dy * cell) / 2;
                  const rot = dx === 1 ? 0 : dx === -1 ? 180 : dy === 1 ? 90 : -90;
                  return (
                    <svg
                      key={`a-${e.from}-${e.to}`}
                      aria-hidden="true"
                      className="pointer-events-none absolute"
                      width={arrow}
                      height={arrow}
                      viewBox="0 0 10 10"
                      style={{ left: cx - arrow / 2, top: cy - arrow / 2, transform: `rotate(${rot}deg)`, zIndex: 4 }}
                    >
                      <polygon points="1.5,1 9,5 1.5,9" fill={BRAND.yellow} stroke={INK} strokeWidth="1.6" strokeLinejoin="round" />
                    </svg>
                  );
                })}

              {/* Houses: one house-shaped badge per lot with the count; a red one for a hotel */}
              {Object.entries(state.properties).map(([idxStr, own]) => {
                if (!own || own.houses <= 0) return null;
                const t = map.tiles[Number(idxStr)];
                if (!t) return null;
                const pos = px(t);
                const hotel = own.houses >= 5;
                return (
                  <svg
                    key={`h-${t.index}`}
                    aria-label={hotel ? `${t.name} 酒店` : `${t.name} ${own.houses} 栋房子`}
                    className="pointer-events-none absolute overflow-visible"
                    width={houseBadge}
                    height={houseBadge}
                    viewBox="0 0 20 20"
                    style={{ left: pos.left + g + card - houseBadge * 0.72, top: pos.top + g - houseBadge * 0.34, zIndex: 5 }}
                  >
                    <polygon points="12,3 20.5,10 20.5,20.5 3.5,20.5 3.5,10" fill={INK} />
                    <polygon
                      points="10,1.5 18.5,8.5 18.5,18.5 1.5,18.5 1.5,8.5"
                      fill={hotel ? BRAND.red : '#FFFFFF'}
                      stroke={INK}
                      strokeWidth="2"
                      strokeLinejoin="round"
                    />
                    <text
                      x="10"
                      y="13.6"
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={hotel ? 9 : 11}
                      fontWeight={900}
                      fill={INK}
                      style={{ fontFamily: '"PingFang SC","Microsoft YaHei",system-ui,sans-serif' }}
                    >
                      {hotel ? '店' : own.houses}
                    </text>
                  </svg>
                );
              })}

              {/* Destination stickers */}
              {pending?.options.map((o, i) => {
                const t = map.tiles[o.to];
                if (!t) return null;
                const pos = px(t);
                const s = clamp(Math.round(cell * 0.46), 24, 40);
                const hovered = hoverOption === i;
                return (
                  <motion.button
                    key={`opt-${o.to}`}
                    type="button"
                    disabled={!iChoose}
                    initial={{ scale: 0, rotate: -30 }}
                    animate={{ scale: hovered ? 1.25 : 1, rotate: i % 2 ? 8 : -8 }}
                    transition={{ type: 'spring', stiffness: 420, damping: 18 }}
                    onClick={() => onTileClick(o.to)}
                    onMouseEnter={() => setHoverOption(i)}
                    onMouseLeave={() => setHoverOption(null)}
                    aria-label={`落点 ${i + 1}：${t.name}`}
                    className="absolute grid place-items-center border-3 border-ink font-latin leading-none shadow-hard-sm disabled:cursor-default"
                    style={{
                      left: pos.left + cell - s * 0.7,
                      top: pos.top - s * 0.25,
                      width: s,
                      height: s,
                      fontSize: s * 0.55,
                      background: hovered ? BRAND.pink : BRAND.yellow,
                      zIndex: 8,
                    }}
                  >
                    {i + 1}
                  </motion.button>
                );
              })}

              {/* Tokens */}
              {Object.entries(occupants).map(([idxStr, list]) => {
                const t = map.tiles[Number(idxStr)];
                if (!t) return null;
                const pos = px(t);
                const shown = list.slice(-3);
                const extra = list.length - shown.length;
                // Centred a little below the tile's middle so the district band stays visible.
                const stepX = tokenSize * 0.5;
                const groupW = tokenSize + (shown.length - 1) * stepX;
                const centreY = pos.top + g + card * 0.57;
                // Peeking: the tokens line up just outside the tile, side by side when they step up,
                // down or to a corner, one above another when they step left or right.
                const peeked = peekTile === t.index;
                const [dx, dy] = peekDir[t.index] ?? PEEK_DIRS[0];
                const peekSize = tokenSize * PEEK_SCALE;
                const peekStep = peekSize * 0.5;
                const peekLen = peekSize + (shown.length - 1) * peekStep;
                const peekOut = card / 2 + peekSize / 2 + 3;
                return shown.map((p, k) => {
                  const isCur = p.id === current?.id;
                  const isMe = p.id === me?.id;
                  const ts = isCur ? tokenSize : Math.round(tokenSize * 0.84);
                  // A moving token stays aside until its first hop, so it hops straight from there,
                  // and does not step aside on the tiles it passes or until its landing has been seen.
                  const inTransit = p.id === busyId && t.index !== state.lastMove?.from;
                  const aside = peeked && !inTransit;
                  let cx = pos.left + cell / 2 - groupW / 2 + k * stepX + tokenSize / 2;
                  let cy = centreY;
                  if (aside) {
                    const along = -peekLen / 2 + k * peekStep + peekSize / 2;
                    if (dy === 0) {
                      cx = pos.left + cell / 2 + dx * peekOut;
                      cy = pos.top + cell / 2 + along;
                    } else {
                      cx = pos.left + cell / 2 + dx * (card / 2 + peekLen / 2 + 3) + along;
                      cy = pos.top + cell / 2 + dy * peekOut;
                    }
                  }
                  // Stepped downwards, the 你 label goes under the token so it stays off the tile.
                  const labelBelow = aside && dy > 0;
                  return (
                    <motion.div
                      key={p.id}
                      ref={isCur ? followRef : undefined}
                      className="pointer-events-none absolute"
                      initial={false}
                      animate={{ left: cx - ts / 2, top: cy - ts / 2, scale: aside ? PEEK_SCALE : 1 }}
                      transition={{ type: 'spring', stiffness: 520, damping: 34, mass: 0.6 }}
                      style={{ zIndex: aside ? 8 : isCur || isMe ? 7 : 6 }}
                    >
                      <motion.div
                        key={hops[p.id] ?? 0}
                        initial={{ y: 0 }}
                        animate={{ y: [0, -ts * 0.45, 0] }}
                        transition={{ duration: 0.16, ease: 'easeOut' }}
                        className="relative"
                      >
                        <motion.div
                          animate={isCur ? { y: [0, -4, 0] } : { y: 0 }}
                          transition={isCur ? { duration: 1.1, repeat: Infinity, ease: 'easeInOut' } : { duration: 0.2 }}
                          className="relative"
                        >
                          {isMe && (
                            <span
                              className={`absolute left-1/2 flex -translate-x-1/2 items-center ${
                                labelBelow ? 'flex-col-reverse' : 'flex-col'
                              }`}
                              style={labelBelow ? { top: ts + 1 } : { bottom: ts + 1 }}
                            >
                              <span className="whitespace-nowrap bg-ink px-1.5 py-[2px] font-black leading-none text-brand-yellow" style={{ fontSize: youFs }}>
                                你
                              </span>
                              <svg width="8" height="4" viewBox="0 0 10 5" aria-hidden="true">
                                <polygon points={labelBelow ? '0,5 10,5 5,0' : '0,0 10,0 5,5'} fill={INK} />
                              </svg>
                            </span>
                          )}
                          <PlayerToken player={p} size={ts} />
                          {k === shown.length - 1 && extra > 0 && (
                            <span className="absolute -right-2 -top-1 bg-ink px-1 font-mono text-[10px] font-bold text-white">
                              +{extra}
                            </span>
                          )}
                        </motion.div>
                      </motion.div>
                    </motion.div>
                  );
                });
              })}

              {/* Tile stamps */}
              <AnimatePresence>
                {events.tileStamps.map((s) => {
                  const t = map.tiles[s.tileIndex];
                  if (!t) return null;
                  const pos = px(t);
                  return (
                    <motion.div
                      key={s.key}
                      className="pointer-events-none absolute grid place-items-center"
                      style={{ left: pos.left - cell * 0.25, top: pos.top + cell * 0.2, width: cell * 1.5, zIndex: 9 }}
                      initial={{ opacity: 0, scale: 2.4, rotate: -24 }}
                      animate={{ opacity: 1, scale: 1, rotate: -9 }}
                      exit={{ opacity: 0, scale: 0.8, y: -10 }}
                      transition={{ type: 'spring', stiffness: 500, damping: 22 }}
                    >
                      <span
                        className="whitespace-nowrap border-3 border-ink px-2 py-0.5 font-display leading-tight shadow-hard-sm"
                        style={{
                          background: STAMP_BG[s.tone],
                          color: s.tone === 'ink' ? BRAND.yellow : INK,
                          fontSize: clamp(Math.round(cell * 0.32), 16, 30),
                        }}
                      >
                        {s.text}
                      </span>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </div>
          </div>
        </div>
      </div>

      {/* Big stamp over the whole board */}
      <AnimatePresence>
        {events.big && (
          <motion.div
            key={events.big.key}
            className="pointer-events-none absolute inset-0 z-20 grid place-items-center"
            initial={{ opacity: 0, scale: 2.6, rotate: -18 }}
            animate={{ opacity: 1, scale: 1, rotate: -6 }}
            exit={{ opacity: 0, scale: 0.85 }}
            transition={{ type: 'spring', stiffness: 380, damping: 20 }}
          >
            <div className="relative grid place-items-center">
              {events.big.burst && (
                <div
                  aria-hidden="true"
                  className="absolute h-[260px] w-[260px] bg-brand-yellow"
                  style={{
                    clipPath:
                      'polygon(50% 0,61% 26%,90% 10%,76% 39%,100% 50%,76% 61%,90% 90%,61% 74%,50% 100%,39% 74%,10% 90%,24% 61%,0 50%,24% 39%,10% 10%,39% 26%)',
                  }}
                />
              )}
              <div
                className={`relative border-4 border-ink px-6 py-2 text-center shadow-hard-xl ${events.big.burst ? 'border-0 shadow-none' : ''}`}
                style={{
                  background: events.big.burst ? 'transparent' : STAMP_BG[events.big.tone],
                  color: events.big.tone === 'ink' ? BRAND.yellow : INK,
                }}
              >
                <div className="font-display text-[84px] leading-none">{events.big.text}</div>
                {events.big.sub && <div className="mt-1 text-xl font-black">{events.big.sub}</div>}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {inspected !== null && map.tiles[inspected] && (
        <TileInspector
          state={state}
          map={map}
          tile={map.tiles[inspected]}
          me={me}
          perms={perms}
          onIntent={onIntent}
          onClose={() => setInspected(null)}
        />
      )}
    </div>
  );
}
