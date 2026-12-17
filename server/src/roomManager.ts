import crypto from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import {
  PLAYER_COLORS,
  TOKEN_SHAPES,
  applyIntent,
  chooseAIIntent,
  createInitialRoomState,
  createPlayer,
  mergeHouseRules,
  refreshTurnTimer,
  sanitizeRoomState,
  switchRoomMap,
} from '@rento/shared';
import type {
  ChatMessage,
  ClientIntent,
  Player,
  HeldSeat,
  RoomListing,
  RoomSettingsPatch,
  RoomState,
} from '@rento/shared';
import { loadCustomMap } from './maps.js';
import type { LoadedMap, MapRegistry } from './maps.js';
import type { SocketAccount } from './authRoutes.js';

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** Waiting or finished rooms with no activity at all for this long are closed. */
const IDLE_TTL_MS = 30 * 60 * 1000;
/** Waiting or finished rooms with no connected human for this long are closed. */
const NO_HUMAN_TTL_MS = 5 * 60 * 1000;
/** A game closes after this many consecutive rounds in which no human did anything. */
export const IDLE_ROUND_LIMIT = 10;
const IDLE_ROUND_WARNING = 8;
const SWEEP_INTERVAL_MS = 30_000;
const ROOM_LIST_THROTTLE_MS = 1000;
const ROOM_NAME_MAX = 20;
const MAX_PLAYERS = 6;
/** Highest allowed round limit; 0 means no limit. */
const MAX_TURN_LIMIT = 200;

interface ManagedRoom {
  state: RoomState;
  map: LoadedMap;
  /** A map the host sent when creating the room (editor test play); only this room can use it. */
  customMap?: LoadedMap;
  chats: ChatMessage[];
  /** playerId -> active socketId */
  sockets: Map<string, string>;
  /** playerId -> account id: a seat belongs to an account, which can take it back from any device. */
  accounts: Map<string, string>;
  /** Human seats whose player pressed "leave" during a game; when every human seat has, the room closes. */
  leftHumans: Set<string>;
  /** Consecutive finished rounds with no human intent or chat. */
  idleRounds: number;
  humanActedThisRound: boolean;
  lastRound: number;
  /** When the room last had no connected human (waiting / finished rooms). */
  noHumanSince?: number;
  turnTimer?: NodeJS.Timeout;
  moveTimer?: NodeJS.Timeout;
  aiTimer?: NodeJS.Timeout;
  auctionTimer?: NodeJS.Timeout;
}

function clampTurnLimit(value: number): number {
  return Math.min(MAX_TURN_LIMIT, Math.max(0, Math.round(value)));
}

const MAX_GOAL_NET_WORTH = 1_000_000;

/** 0 turns the goal off; a positive goal must sit above the starting cash or turn one would win. */
function clampGoal(value: number, startingCash: number): number {
  const v = Math.min(MAX_GOAL_NET_WORTH, Math.max(0, Math.round(value)));
  return v === 0 ? 0 : Math.max(v, startingCash + 1);
}

function cleanRoomName(raw: unknown): string {
  return Array.from(String(raw ?? '').trim()).slice(0, ROOM_NAME_MAX).join('');
}

function genToken(): string {
  return crypto.randomBytes(16).toString('hex');
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function accountOf(socket: Socket): SocketAccount | null {
  const account = (socket.data as { account?: SocketAccount } | undefined)?.account;
  return account && typeof account.id === 'string' ? account : null;
}

export class RoomManager {
  remotePlaying = (_code:string) => false;
  inProgress(code:string){
    const phase=this.rooms.get(code)?.state.phase;
    return phase ? phase!=='WAITING'&&phase!=='GAME_OVER' : this.remotePlaying(code);
  }

  private rooms = new Map<string, ManagedRoom>();
  private socketIndex = new Map<string, { roomCode: string; playerId: string }>();
  private gcInterval: NodeJS.Timeout;
  private roomListTimer?: NodeJS.Timeout;
  private roomListSentAt = 0;

  constructor(
    private io: Server,
    private maps: MapRegistry
  ) {
    this.gcInterval = setInterval(() => this.sweepIdleRooms(), SWEEP_INTERVAL_MS);
  }

  destroy(): void {
    clearInterval(this.gcInterval);
    if (this.roomListTimer) clearTimeout(this.roomListTimer);
    for (const room of this.rooms.values()) {
      this.clearRoomTimers(room);
    }
    this.rooms.clear();
    this.socketIndex.clear();
  }

  getRoomCount(): number {
    return this.rooms.size;
  }

  // Live sockets and timers are process-local. Rebuild the board from its exact saved definition.
  shard = '';
  reserved = new Set<string>();
  remoteRows: () => RoomListing[] = () => [];

  checkpoint() {
    return [...this.rooms.values()].map(room => ({
      code: room.state.roomCode, state: room.state, board: room.map.def,
      custom: !!room.customMap, chats: room.chats, accounts: [...room.accounts],
      left: [...room.leftHumans], idleRounds: room.idleRounds,
      humanActedThisRound: room.humanActedThisRound, lastRound: room.lastRound,
      noHumanSince: room.noHumanSince
    }));
  }

  recover(rows: ReturnType<RoomManager['checkpoint']>) {
    for (const row of rows) {
      if (this.rooms.has(row.code)) throw Error('Duplicate room');
      const board = loadCustomMap(row.board);
      if (!board.ok || row.code !== row.state.roomCode) throw Error('Invalid saved board');
      for (const player of row.state.players) if (!player.isAI) player.connected = false;
      const room: ManagedRoom = {
        ...row, map: board.map, customMap: row.custom ? board.map : undefined,
        accounts: new Map(row.accounts), sockets: new Map(), leftHumans: new Set(row.left),
        noHumanSince: row.noHumanSince ?? Date.now()
      };
      this.rooms.set(row.code, room);
      this.scheduleRoomProgression(room);
    }
  }

  private generateRoomCode(): string {
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = this.shard;
      for (let i = code.length; i < 5; i++) {
        code += ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code) && !this.reserved.has(code)) return code;
    }
    throw Error('Room code space exhausted');
  }

  private clearRoomTimers(room: ManagedRoom): void {
    if (room.turnTimer) clearTimeout(room.turnTimer);
    if (room.moveTimer) clearTimeout(room.moveTimer);
    if (room.aiTimer) clearTimeout(room.aiTimer);
    if (room.auctionTimer) clearTimeout(room.auctionTimer);
    room.turnTimer = undefined;
    room.moveTimer = undefined;
    room.aiTimer = undefined;
    room.auctionTimer = undefined;
  }

  private hasConnectedHuman(room: ManagedRoom): boolean {
    return room.state.players.some((p) => !p.isAI && room.sockets.has(p.id));
  }

  /**
   * Waiting and finished rooms close after 5 minutes without a connected human or 30 minutes
   * without activity. Games close through the idle-round rule (see trackRounds), with the same
   * 30-minute backstop when nobody is connected.
   */
  sweepIdleRooms(now = Date.now()): void {
    for (const [code, room] of [...this.rooms.entries()]) {
      const connected = this.hasConnectedHuman(room);
      if (connected) room.noHumanSince = undefined;
      else room.noHumanSince ??= now;
      const idleFor = now - room.state.lastActivityAt;
      const inGame = room.state.phase !== 'WAITING' && room.state.phase !== 'GAME_OVER';
      if (!inGame && room.noHumanSince !== undefined && now - room.noHumanSince >= NO_HUMAN_TTL_MS) {
        this.closeRoom(code, '房间里 5 分钟没有真人玩家，已关闭');
      } else if (!inGame && idleFor > IDLE_TTL_MS) {
        this.closeRoom(code, '房间 30 分钟没有动静，已关闭');
      } else if (inGame && !connected && idleFor > IDLE_TTL_MS) {
        this.closeRoom(code, '真人玩家都离开了，房间已关闭');
      }
    }
  }

  /**
   * Removes a room: every human still in it gets `room:closed` with the reason and is sent back
   * to the lobby. Returns false when the room does not exist.
   */
  closeRoom(code: string, reason: string): boolean {
    const room = this.rooms.get(code);
    if (!room) return false;
    this.clearRoomTimers(room);
    for (const sid of room.sockets.values()) {
      this.socketIndex.delete(sid);
      this.io.to(sid).emit('room:closed', { reason });
      this.io.sockets.sockets.get(sid)?.leave(code);
    }
    room.sockets.clear();
    this.rooms.delete(code);
    this.scheduleRoomList();
    return true;
  }

  /** Lobby rows: public rooms for everyone, all rooms for admins. Waiting rooms first, newest first. */
  listRooms(opts: { includePrivate?: boolean } = {}): RoomListing[] {
    const rows: RoomListing[] = [...this.remoteRows()];
    for (const room of this.rooms.values()) {
      const s = room.state;
      const visibility = s.settings.visibility ?? 'public';
      if (visibility === 'private' && !opts.includePrivate) continue;
      const host = s.players.find((p) => p.isHost) ?? s.players.find((p) => !p.isAI);
      rows.push({
        roomCode: s.roomCode,
        name: s.settings.roomName || `${host?.name ?? '无名'} 的房间`,
        hostName: host?.name ?? '',
        mapName: room.map.compiled.name,
        humans: s.players.filter((p) => !p.isAI).length,
        ai: s.players.filter((p) => p.isAI).length,
        maxPlayers: MAX_PLAYERS,
        phase: s.phase === 'WAITING' ? 'WAITING' : s.phase === 'GAME_OVER' ? 'GAME_OVER' : 'PLAYING',
        round: s.round,
        visibility,
        createdAt: s.createdAt,
      });
    }
    const order = { WAITING: 0, PLAYING: 1, GAME_OVER: 2 } as const;
    return rows.sort((a, b) => order[a.phase] - order[b.phase] || b.createdAt - a.createdAt);
  }

  /** Pushes the public room list to every socket, at most about once a second. */
  private scheduleRoomList(): void {
    if (this.roomListTimer) return;
    const wait = Math.max(0, this.roomListSentAt + ROOM_LIST_THROTTLE_MS - Date.now());
    this.roomListTimer = setTimeout(() => {
      this.roomListTimer = undefined;
      this.roomListSentAt = Date.now();
      this.io.emit('rooms:list', this.listRooms());
    }, wait);
  }

  private broadcastState(room: ManagedRoom): void {
    for (const [playerId, socketId] of room.sockets.entries()) {
      this.io.to(socketId).emit('room:state', sanitizeRoomState(room.state, playerId));
    }
    this.scheduleRoomList();
  }

  /** Marks that a human did something this round (an intent or a chat line). */
  private markHumanActivity(room: ManagedRoom): void {
    room.humanActedThisRound = true;
    room.idleRounds = 0;
    room.state.lastActivityAt = Date.now();
  }

  /**
   * Called after every state change in a game: counts finished rounds without human activity,
   * warns at 8 and closes the room at 10. Returns true when the room was closed.
   */
  private trackRounds(room: ManagedRoom): boolean {
    const round = room.state.round;
    if (round < room.lastRound || room.state.phase === 'WAITING') {
      room.lastRound = round;
      room.idleRounds = 0;
      room.humanActedThisRound = false;
      return false;
    }
    while (room.lastRound < round) {
      room.lastRound += 1;
      room.idleRounds = room.humanActedThisRound ? 0 : room.idleRounds + 1;
      room.humanActedThisRound = false;
    }
    if (room.state.phase === 'GAME_OVER') return false;
    if (room.idleRounds >= IDLE_ROUND_LIMIT) {
      this.closeRoom(room.state.roomCode, `所有真人玩家连续 ${IDLE_ROUND_LIMIT} 回合没有操作，房间已关闭`);
      return true;
    }
    if (room.idleRounds === IDLE_ROUND_WARNING && !room.state.logs.some((l) => l.id === `idle-warn-${round}`)) {
      room.state.logs.push({
        id: `idle-warn-${round}`,
        timestamp: Date.now(),
        type: 'INFO',
        message: `再有 ${IDLE_ROUND_LIMIT - IDLE_ROUND_WARNING} 回合没人操作，房间将关闭`,
      });
    }
    return false;
  }

  /** The seat an account holds in a room, if any. */
  /** Whether the game is waiting on this player right now (their turn, or a trade offer to answer). */
  private actsNow(state: RoomState, playerId: string): boolean {
    if (state.phase === 'TRADING') return state.trade?.responderId === playerId;
    if (state.phase === 'AUCTION' || state.phase === 'MOVING') return false;
    return state.players[state.currentPlayerIndex]?.id === playerId;
  }

  /**
   * Seats this socket's account holds in rooms the socket is not in: in use by another tab or
   * device (or a dead connection the server has not noticed yet), left on purpose, or empty.
   * Joining the room takes the seat over (see joinRoom and attachSeat).
   */
  heldSeats(socket: Socket): HeldSeat[] {
    const account = accountOf(socket);
    if (!account) return [];
    const here = this.socketIndex.get(socket.id);
    const seats: HeldSeat[] = [];
    for (const room of this.rooms.values()) {
      const s = room.state;
      if (here?.roomCode === s.roomCode) continue;
      const player = this.seatOf(room, account.id);
      if (!player || player.isAI) continue;
      const host = s.players.find((p) => p.isHost) ?? s.players.find((p) => !p.isAI);
      seats.push({
        roomCode: s.roomCode,
        roomName: s.settings.roomName || `${host?.name ?? '无名'} 的房间`,
        phase: s.phase === 'WAITING' ? 'WAITING' : s.phase === 'GAME_OVER' ? 'GAME_OVER' : 'PLAYING',
        round: s.round,
        autoPilot: player.autoPilot,
        elsewhere: room.sockets.has(player.id),
        left: room.leftHumans.has(player.id),
      });
    }
    return seats.sort((a, b) => Number(b.phase === 'PLAYING') - Number(a.phase === 'PLAYING'));
  }

  private seatOf(room: ManagedRoom, accountId: string): Player | undefined {
    for (const [playerId, owner] of room.accounts) {
      if (owner === accountId) return room.state.players.find((p) => p.id === playerId);
    }
    return undefined;
  }

  /**
   * Puts a socket into a seat. Another socket of the same account that held it (a second tab or
   * device) is told and dropped.
   */
  private attachSeat(socket: Socket, room: ManagedRoom, player: Player): void {
    const code = room.state.roomCode;
    const prevSocketId = room.sockets.get(player.id);
    if (prevSocketId && prevSocketId !== socket.id) {
      this.socketIndex.delete(prevSocketId);
      this.io.to(prevSocketId).emit('room:kicked', { reason: '你的账号在别处进入了这个房间' });
      this.io.sockets.sockets.get(prevSocketId)?.leave(code);
    }
    this.detachSocket(socket);
    const inGame = room.state.phase !== 'WAITING' && room.state.phase !== 'GAME_OVER';
    const wasAutoPilot = player.autoPilot;
    if (inGame && (!player.connected || wasAutoPilot)) {
      const message = wasAutoPilot ? `${player.name} 回来了，接回了托管` : `${player.name} 重新连上了`;
      room.state.logs.push({ id: genId('log'), timestamp: Date.now(), type: 'INFO', message });
    }
    player.connected = true;
    player.autoPilot = false;
    if (inGame) {
      // Back from autopilot on their own turn: a fresh turn clock, or the deadline the autopilot
      // was working against would hand the seat straight back to it.
      if (wasAutoPilot && this.actsNow(room.state, player.id)) refreshTurnTimer(room.state, Date.now());
      // Drop the move the autopilot had already queued for this seat.
      this.scheduleRoomProgression(room);
    }
    room.leftHumans.delete(player.id);
    room.noHumanSince = undefined;
    room.state.lastActivityAt = Date.now();
    room.sockets.set(player.id, socket.id);
    this.socketIndex.set(socket.id, { roomCode: code, playerId: player.id });
    socket.join(code);
    this.emitMap(room, socket.id);
    this.broadcastState(room);
    socket.emit('chat:history', room.chats);
  }

  /**
   * A map was saved, restored or deleted on the server. Rooms still waiting on it take the new
   * version (or the default map when it is gone); games in progress keep the map object they
   * started with, so nobody's game changes under them. Returns how many rooms switched.
   */
  refreshMap(mapId: string, message: (room: { mapName: string; gone: boolean }) => string): number {
    let switched = 0;
    for (const room of this.rooms.values()) {
      if (room.state.phase !== 'WAITING') continue;
      if (room.map.compiled.id !== mapId || room.map === room.customMap) continue;
      const next = this.maps.get(mapId) ?? this.maps.getDefault();
      if (next === room.map) continue;
      const gone = next.compiled.id !== mapId;
      switchRoomMap(room.state, next.compiled, room.map.compiled);
      room.map = next;
      room.state.logs.push({
        id: genId('log'),
        timestamp: Date.now(),
        type: 'INFO',
        message: message({ mapName: gone ? next.compiled.name : room.map.compiled.name, gone }),
      });
      this.emitMap(room);
      this.broadcastState(room);
      switched += 1;
    }
    return switched;
  }

  /** Sends the room's map definition (clients compile it themselves). */
  private emitMap(room: ManagedRoom, socketId?: string): void {
    const target = socketId ? this.io.to(socketId) : this.io.to(room.state.roomCode);
    target.emit('room:map', { map: room.map.def });
  }

  private pickAvailableAvatar(
    room: ManagedRoom,
    preferredColor?: string,
    preferredIcon?: string
  ): { color: string; icon: string } {
    // Shape and colour are both unique per room: land ownership is shown by the owner's colour.
    const usedIcons = new Set(room.state.players.map((p) => p.avatarIcon));
    const usedColors = new Set(room.state.players.map((p) => p.avatarColor.toLowerCase()));
    const freeIcon = TOKEN_SHAPES.find((s) => !usedIcons.has(s)) ?? TOKEN_SHAPES[0];
    const freeColor = PLAYER_COLORS.find((c) => !usedColors.has(c.toLowerCase())) ?? PLAYER_COLORS[0];
    return {
      color: preferredColor && !usedColors.has(preferredColor.toLowerCase()) ? preferredColor : freeColor,
      icon: preferredIcon && !usedIcons.has(preferredIcon) ? preferredIcon : freeIcon,
    };
  }

  createRoom(
    socket: Socket,
    payload: {
      /** Ignored: players are named after their account. Kept for older clients. */
      name?: string;
      avatarColor?: string;
      avatarIcon?: string;
      settings?: RoomSettingsPatch;
      /** A full map definition, validated here; the room plays on it. */
      customMap?: unknown;
    }
  ): { ok: true; roomCode: string; playerId: string; playerToken: string } | { ok: false; error: string } {
    const account = accountOf(socket);
    if (!account) return { ok: false, error: '请先登录' };
    const name = account.displayName;

    let customMap: LoadedMap | undefined;
    if (payload.customMap !== undefined && payload.customMap !== null) {
      const loaded = loadCustomMap(payload.customMap);
      if (!loaded.ok) return { ok: false, error: loaded.error };
      customMap = loaded.map;
    }

    const roomCode = this.generateRoomCode();
    const playerId = genId('p');
    const playerToken = genToken();
    const avatar = { color: PLAYER_COLORS[0], icon: TOKEN_SHAPES[0] };
    const map = customMap ?? this.maps.get(payload.settings?.mapId) ?? this.maps.getDefault();
    const settings = { ...payload.settings };
    delete settings.mapId;
    settings.visibility = settings.visibility === 'private' ? 'private' : 'public';
    settings.roomName = cleanRoomName(settings.roomName) || `${name} 的房间`;
    if (typeof settings.turnLimit === 'number') settings.turnLimit = clampTurnLimit(settings.turnLimit);
    if (typeof settings.goalNetWorth === 'number') {
      settings.goalNetWorth = clampGoal(settings.goalNetWorth, settings.startingCash ?? map.compiled.rules.startCash);
    }

    const state = createInitialRoomState(
      roomCode,
      {
        id: playerId,
        token: playerToken,
        name,
        avatarColor: payload.avatarColor || avatar.color,
        avatarIcon: payload.avatarIcon || avatar.icon,
        isAI: false,
        isHost: true,
        connected: true,
      },
      map.compiled,
      settings
    );

    const room: ManagedRoom = {
      state,
      map,
      customMap,
      chats: [],
      sockets: new Map([[playerId, socket.id]]),
      accounts: new Map([[playerId, account.id]]),
      leftHumans: new Set(),
      idleRounds: 0,
      humanActedThisRound: false,
      lastRound: state.round,
    };
    this.rooms.set(roomCode, room);
    this.detachSocket(socket);
    this.socketIndex.set(socket.id, { roomCode, playerId });
    socket.join(roomCode);

    this.emitMap(room, socket.id);
    this.broadcastState(room);
    socket.emit('chat:history', room.chats);
    return { ok: true, roomCode, playerId, playerToken };
  }

  joinRoom(
    socket: Socket,
    payload: {
      roomCode: string;
      /** Ignored: players are named after their account. */
      name?: string;
      avatarColor?: string;
      avatarIcon?: string;
    }
  ): { ok: true; roomCode: string; playerId: string; playerToken: string } | { ok: false; error: string } {
    const account = accountOf(socket);
    if (!account) return { ok: false, error: '请先登录' };
    const code = String(payload?.roomCode ?? '').trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) return { ok: false, error: '房间不存在或已过期销毁' };

    // The account already has a seat here (another tab, another device, or back after leaving).
    const seat = this.seatOf(room, account.id);
    if (seat) {
      this.attachSeat(socket, room, seat);
      return { ok: true, roomCode: code, playerId: seat.id, playerToken: seat.token };
    }

    if (room.state.phase !== 'WAITING') return { ok: false, error: '对局已开始，无法中途加入' };
    if (room.state.players.length >= MAX_PLAYERS) return { ok: false, error: '房间人数已满（最多 6 人）' };

    const name = account.displayName;

    const playerId = genId('p');
    const playerToken = genToken();
    const avatar = this.pickAvailableAvatar(room, payload.avatarColor, payload.avatarIcon);

    const newPlayer: Player = createPlayer(
      room.map.compiled,
      {
        id: playerId,
        token: playerToken,
        name,
        avatarColor: avatar.color,
        avatarIcon: avatar.icon,
        isAI: false,
        isHost: false,
        connected: true,
      },
      room.state.settings.startingCash
    );

    room.state.players.push(newPlayer);
    room.accounts.set(playerId, account.id);
    room.state.lastActivityAt = Date.now();
    room.state.logs.push({
      id: genId('log'),
      timestamp: Date.now(),
      type: 'INFO',
      message: `${name} 加入了房间`,
    });

    this.detachSocket(socket);
    room.sockets.set(playerId, socket.id);
    this.socketIndex.set(socket.id, { roomCode: code, playerId });
    socket.join(code);

    this.emitMap(room, socket.id);
    this.broadcastState(room);
    socket.emit('chat:history', room.chats);
    return { ok: true, roomCode: code, playerId, playerToken };
  }

  /**
   * Puts a freshly connected socket back in its seat when its account holds one that nobody is
   * using: the answer to "create" or "join" was lost when the line dropped, the browser lost its
   * saved session, or the player came back on another device. Seats the player left, and seats
   * in use by another tab, are left alone. Returns the seat, so the client can remember it.
   */
  resumeSeat(socket: Socket): { roomCode: string; playerToken: string } | null {
    const account = accountOf(socket);
    if (!account) return null;
    for (const room of this.rooms.values()) {
      const code=room.state.roomCode;
      if(socket.data?.blockedMatches?.includes(code)||(socket.data?.resumeOnly && socket.data.resumeOnly!==code))continue;
      for (const [playerId, accountId] of room.accounts) {
        if (accountId !== account.id || room.sockets.has(playerId) || room.leftHumans.has(playerId)) continue;
        const player = room.state.players.find((p) => p.id === playerId && !p.isAI);
        if (!player) continue;
        this.attachSeat(socket, room, player);
        return { roomCode: room.state.roomCode, playerToken: player.token };
      }
    }
    return null;
  }

  reconnect(
    socket: Socket,
    payload: { roomCode: string; playerToken: string }
  ): { ok: true; roomCode: string; playerId: string } | { ok: false; error: string } {
    const account = accountOf(socket);
    if (!account) return { ok: false, error: '请先登录' };
    const code = String(payload?.roomCode ?? '').trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) return { ok: false, error: '房间不存在或已超时清理' };

    const player = room.state.players.find((p) => p.token === payload.playerToken && !p.isAI);
    if (!player) return { ok: false, error: '重连凭证无效或已被移出房间' };
    if (room.accounts.get(player.id) !== account.id) return { ok: false, error: '这个座位不属于当前账号' };

    // Already put back in this seat when it connected (resumeSeat): don't send the map again.
    if (room.sockets.get(player.id) !== socket.id) this.attachSeat(socket, room, player);
    return { ok: true, roomCode: code, playerId: player.id };
  }

  addAI(socket: Socket): { ok: boolean; error?: string } {
    const ctx = this.getContext(socket);
    if (!ctx) return { ok: false, error: '未加入任何房间' };
    const { room, player } = ctx;

    if (!player.isHost) return { ok: false, error: '只有房主可以添加 AI' };
    if (room.state.phase !== 'WAITING') return { ok: false, error: '游戏开始后无法添加 AI' };
    if (room.state.players.length >= MAX_PLAYERS) return { ok: false, error: '房间已满 6 人' };

    const aiNum = room.state.players.filter((p) => p.isAI).length + 1;
    const avatar = this.pickAvailableAvatar(room);
    const aiPlayer: Player = createPlayer(
      room.map.compiled,
      {
        id: genId('ai'),
        token: genToken(),
        name: `AI 富豪 ${aiNum}`,
        avatarColor: avatar.color,
        avatarIcon: avatar.icon,
        isAI: true,
        isHost: false,
        connected: true,
      },
      room.state.settings.startingCash
    );

    room.state.players.push(aiPlayer);
    room.state.lastActivityAt = Date.now();
    room.state.logs.push({
      id: genId('log'),
      timestamp: Date.now(),
      type: 'INFO',
      message: `添加了 ${aiPlayer.name}`,
    });
    this.broadcastState(room);
    return { ok: true };
  }

  removePlayer(socket: Socket, targetPlayerId: string): { ok: boolean; error?: string } {
    const ctx = this.getContext(socket);
    if (!ctx) return { ok: false, error: '未加入任何房间' };
    const { room, player } = ctx;

    if (!player.isHost) return { ok: false, error: '只有房主可以移除玩家' };
    if (room.state.phase !== 'WAITING') return { ok: false, error: '游戏开始后无法踢人' };
    if (targetPlayerId === player.id) return { ok: false, error: '房主不能踢出自己' };

    const idx = room.state.players.findIndex((p) => p.id === targetPlayerId);
    if (idx === -1) return { ok: false, error: '目标玩家不存在' };

    const [removed] = room.state.players.splice(idx, 1);
    room.accounts.delete(removed.id);
    room.leftHumans.delete(removed.id);
    const sid = room.sockets.get(removed.id);
    if (sid) {
      room.sockets.delete(removed.id);
      this.socketIndex.delete(sid);
      this.io.to(sid).emit('room:kicked', { reason: '你已被房主移出房间' });
      this.io.sockets.sockets.get(sid)?.leave(room.state.roomCode);
    }

    room.state.lastActivityAt = Date.now();
    room.state.logs.push({
      id: genId('log'),
      timestamp: Date.now(),
      type: 'INFO',
      message: `${removed.name} 离开了房间`,
    });
    this.broadcastState(room);
    return { ok: true };
  }

  updateSettings(socket: Socket, settings: RoomSettingsPatch): { ok: boolean; error?: string } {
    const ctx = this.getContext(socket);
    if (!ctx) return { ok: false, error: '未加入任何房间' };
    const { room, player } = ctx;

    if (!player.isHost) return { ok: false, error: '只有房主可以修改房间设置' };
    if (room.state.phase !== 'WAITING') {
      // Visibility and the room name can change at any time; everything else only before the start.
      const onlyListing = Object.keys(settings ?? {}).every((k) => k === 'visibility' || k === 'roomName');
      if (!onlyListing) return { ok: false, error: '游戏开始后无法修改设置' };
      if (settings.visibility === 'public' || settings.visibility === 'private') room.state.settings.visibility = settings.visibility;
      if (typeof settings.roomName === 'string') {
        room.state.settings.roomName = cleanRoomName(settings.roomName) || room.state.settings.roomName;
      }
      this.broadcastState(room);
      return { ok: true };
    }

    let mapChanged = false;
    if (typeof settings.mapId === 'string' && settings.mapId !== room.map.compiled.id) {
      // The room's own custom map wins over a built-in map with the same id.
      const next = room.customMap?.compiled.id === settings.mapId ? room.customMap : this.maps.get(settings.mapId);
      if (!next) return { ok: false, error: '地图不存在' };
      switchRoomMap(room.state, next.compiled, room.map.compiled);
      room.map = next;
      mapChanged = true;
      room.state.logs.push({
        id: genId('log'),
        timestamp: Date.now(),
        type: 'INFO',
        message: `房主将地图切换为【${next.compiled.name}】`,
      });
    }

    const nextCash =
      typeof settings.startingCash === 'number'
        ? Math.min(5000, Math.max(500, Math.round(settings.startingCash)))
        : room.state.settings.startingCash;
    const nextTimeout =
      typeof settings.turnTimeoutSec === 'number'
        ? Math.min(120, Math.max(15, Math.round(settings.turnTimeoutSec)))
        : room.state.settings.turnTimeoutSec;
    const nextAuctionMode =
      settings.auctionMode === 'OPEN' || settings.auctionMode === 'SEALED'
        ? settings.auctionMode
        : room.state.settings.auctionMode;
    const nextJackpot =
      typeof settings.freeParkingJackpot === 'boolean'
        ? settings.freeParkingJackpot
        : room.state.settings.freeParkingJackpot;
    const nextTurnLimit =
      typeof settings.turnLimit === 'number' ? clampTurnLimit(settings.turnLimit) : room.state.settings.turnLimit;
    // Re-clamped even when unchanged, so raising the starting cash past the goal moves the goal up.
    const nextGoal = clampGoal(
      typeof settings.goalNetWorth === 'number' ? settings.goalNetWorth : room.state.settings.goalNetWorth ?? 0,
      nextCash
    );

    room.state.settings = {
      ...room.state.settings,
      startingCash: nextCash,
      turnTimeoutSec: nextTimeout,
      auctionMode: nextAuctionMode,
      freeParkingJackpot: nextJackpot,
      turnLimit: nextTurnLimit,
      goalNetWorth: nextGoal,
      visibility:
        settings.visibility === 'public' || settings.visibility === 'private'
          ? settings.visibility
          : room.state.settings.visibility ?? 'public',
      roomName:
        typeof settings.roomName === 'string'
          ? cleanRoomName(settings.roomName) || room.state.settings.roomName
          : room.state.settings.roomName,
      // A map switch above already reset these to the new map's house rules.
      houseRules:
        settings.houseRules !== undefined
          ? mergeHouseRules(room.state.settings.houseRules, settings.houseRules)
          : room.state.settings.houseRules,
    };

    for (const p of room.state.players) {
      p.cash = nextCash;
    }
    room.state.lastActivityAt = Date.now();
    if (mapChanged) this.emitMap(room);
    this.broadcastState(room);
    return { ok: true };
  }

  leaveRoom(socket: Socket): void {
    const info = this.socketIndex.get(socket.id);
    if (!info) return;
    const room = this.rooms.get(info.roomCode);
    this.socketIndex.delete(socket.id);
    socket.leave(info.roomCode);
    if (!room) return;

    room.sockets.delete(info.playerId);
    const pIdx = room.state.players.findIndex((p) => p.id === info.playerId);
    if (pIdx === -1) return;

    if (room.state.phase === 'WAITING') {
      const [removed] = room.state.players.splice(pIdx, 1);
      room.accounts.delete(removed.id);
      const nextHuman = room.state.players.find((p) => !p.isAI);
      if (!nextHuman) {
        // A room only lives while it has a human seat.
        this.closeRoom(info.roomCode, '房间里没有真人玩家了，已关闭');
        return;
      }
      if (removed.isHost) nextHuman.isHost = true;
      room.state.logs.push({
        id: genId('log'),
        timestamp: Date.now(),
        type: 'INFO',
        message: `${removed.name} 退出了房间`,
      });
      this.broadcastState(room);
      return;
    }

    // In a game (or after it) the seat stays, on autopilot; the room closes once every human has left.
    const player = room.state.players[pIdx];
    player.connected = false;
    if (room.state.phase !== 'GAME_OVER') player.autoPilot = true;
    if (!player.isAI) room.leftHumans.add(player.id);
    const humans = room.state.players.filter((p) => !p.isAI);
    if (humans.every((p) => room.leftHumans.has(p.id))) {
      this.closeRoom(info.roomCode, '真人玩家都离开了，房间已关闭');
      return;
    }
    this.broadcastState(room);
    this.scheduleRoomProgression(room);
  }

  handleDisconnect(socket: Socket): void {
    const info = this.socketIndex.get(socket.id);
    if (!info) return;
    this.socketIndex.delete(socket.id);
    const room = this.rooms.get(info.roomCode);
    if (!room) return;

    // Only mark disconnected if this socket is still the active socket for player
    if (room.sockets.get(info.playerId) === socket.id) {
      room.sockets.delete(info.playerId);
      const player = room.state.players.find((p) => p.id === info.playerId);
      if (player) {
        player.connected = false;
        // No autopilot yet: a flaky line drops for a few seconds and comes back. The player's turn
        // clock keeps running, and when it runs out the usual timeout puts them on autopilot.
        if (room.state.phase !== 'WAITING' && room.state.phase !== 'GAME_OVER') {
          room.state.logs.push({
            id: genId('log'),
            timestamp: Date.now(),
            type: 'INFO',
            message: `${player.name} 断线了，正在重连（倒计时照常走）`,
          });
        }
        this.broadcastState(room);
        this.scheduleRoomProgression(room);
      }
    }
  }

  handleIntent(
    socket: Socket,
    intent: ClientIntent
  ): { ok: boolean; error?: string } {
    const ctx = this.getContext(socket);
    if (!ctx) return { ok: false, error: '未加入任何房间' };
    const { room, player } = ctx;

    // Human manual input disables autoPilot
    player.autoPilot = false;
    if (!player.isAI) this.markHumanActivity(room);
    return this.executeIntent(room, player.id, intent);
  }

  sendChat(socket: Socket, text: string): { ok: boolean; error?: string } {
    const ctx = this.getContext(socket);
    if (!ctx) return { ok: false, error: '未加入任何房间' };
    const { room, player } = ctx;

    const clean = text.trim().slice(0, 200);
    if (!clean) return { ok: false, error: '消息不能为空' };

    const msg: ChatMessage = {
      id: genId('chat'),
      senderId: player.id,
      senderName: player.name,
      senderColor: player.avatarColor,
      text: clean,
      timestamp: Date.now(),
    };
    room.chats.push(msg);
    if (room.chats.length > 50) room.chats = room.chats.slice(-50);
    this.markHumanActivity(room);
    this.io.to(room.state.roomCode).emit('chat:message', msg);
    return { ok: true };
  }

  private executeIntent(
    room: ManagedRoom,
    actorId: string,
    intent: ClientIntent
  ): { ok: boolean; error?: string } {
    const res = applyIntent(room.state, room.map.compiled, actorId, intent);
    if (!res.ok) return { ok: false, error: res.error };

    room.state = res.state;
    if (this.trackRounds(room)) return { ok: true };
    this.broadcastState(room);
    this.scheduleRoomProgression(room);
    return { ok: true };
  }

  private scheduleRoomProgression(room: ManagedRoom): void {
    this.clearRoomTimers(room);
    const state = room.state;
    if (state.phase === 'WAITING' || state.phase === 'GAME_OVER') return;

    const now = Date.now();

    // 1. Handle MOVING animation window
    if (state.phase === 'MOVING') {
      const stepsCount = state.lastMove?.steps.length ?? 4;
      const delayMs = Math.min(1200, Math.max(450, stepsCount * 115));
      const curr = state.players[state.currentPlayerIndex];
      room.moveTimer = setTimeout(() => {
        if (room.state.phase === 'MOVING') {
          this.executeIntent(room, curr.id, { type: 'FINISH_MOVING' });
        }
      }, delayMs);
      return;
    }

    // 2. Handle AUCTION timer + AI bidders
    if (state.phase === 'AUCTION' && state.auction) {
      const remaining = Math.max(150, state.auction.endsAt - now);
      room.auctionTimer = setTimeout(() => {
        if (room.state.phase === 'AUCTION') {
          const starter = room.state.players[room.state.currentPlayerIndex].id;
          this.executeIntent(room, starter, { type: 'FINALIZE_AUCTION' });
        }
      }, remaining);

      const aiBidder = state.players.find(
        (p) =>
          !p.bankrupt &&
          (p.isAI || p.autoPilot) &&
          chooseAIIntent(state, room.map.compiled, p.id) !== null
      );
      if (aiBidder) {
        room.aiTimer = setTimeout(() => {
          const intent = chooseAIIntent(room.state, room.map.compiled, aiBidder.id);
          if (intent) this.executeIntent(room, aiBidder.id, intent);
        }, 700);
      }
      return;
    }

    // 3. Handle TRADING AI/autoPilot responder or timeout
    if (state.phase === 'TRADING' && state.trade) {
      const responder = state.players.find((p) => p.id === state.trade!.responderId);
      if (responder && (responder.isAI || responder.autoPilot)) {
        room.aiTimer = setTimeout(() => {
          if (!this.isBotControlled(room, responder.id)) return;
          const intent = chooseAIIntent(room.state, room.map.compiled, responder.id);
          if (intent) this.executeIntent(room, responder.id, intent);
        }, 800);
        return;
      }
      if (state.turnEndsAt) {
        room.turnTimer = setTimeout(() => {
          if (room.state.phase === 'TRADING' && room.state.trade) {
            this.executeIntent(room, room.state.trade.responderId, { type: 'REJECT_TRADE' });
          }
        }, Math.max(200, state.turnEndsAt - now));
      }
      return;
    }

    // 4. Current player is AI or autoPilot
    const current = state.players[state.currentPlayerIndex];
    if (current && !current.bankrupt && (current.isAI || current.autoPilot)) {
      room.aiTimer = setTimeout(() => {
        if (!this.isBotControlled(room, current.id)) return;
        const intent = this.autoIntent(room, current.id);
        if (intent) {
          this.executeIntent(room, current.id, intent);
        }
      }, 650);
      return;
    }

    // 5. Human turn timeout -> autoPilot
    if (state.turnEndsAt && current && !current.bankrupt) {
      const delay = Math.max(200, state.turnEndsAt - now);
      room.turnTimer = setTimeout(() => {
        const currNow = room.state.players[room.state.currentPlayerIndex];
        if (!currNow || currNow.id !== current.id) return;
        currNow.autoPilot = true;
        room.state.logs.push({
          id: genId('log'),
          timestamp: Date.now(),
          type: 'INFO',
          message: `${currNow.name} 操作超时，已由系统自动托管`,
        });
        refreshTurnTimer(room.state, Date.now());
        const intent = this.autoIntent(room, currNow.id);
        if (intent) {
          this.executeIntent(room, currNow.id, intent);
        } else {
          this.broadcastState(room);
        }
      }, delay);
    }
  }

  /** A bot, or a human seat still on autopilot (checked again when a queued move fires). */
  private isBotControlled(room: ManagedRoom, playerId: string): boolean {
    const p = room.state.players.find((x) => x.id === playerId);
    return Boolean(p && (p.isAI || p.autoPilot));
  }

  /**
   * What a bot or a timed-out / disconnected human does next. Humans on autopilot never spend
   * money on a revisit upgrade: they skip it.
   */
  private autoIntent(room: ManagedRoom, playerId: string): ClientIntent | null {
    const state = room.state;
    const player = state.players.find((p) => p.id === playerId);
    if (player && !player.isAI && state.phase === 'ACTION_PENDING' && state.pendingAction === 'UPGRADE_OR_SKIP') {
      return { type: 'SKIP_UPGRADE' };
    }
    return chooseAIIntent(state, room.map.compiled, playerId);
  }

  private detachSocket(socket: Socket): void {
    const prev = this.socketIndex.get(socket.id);
    if (!prev) return;
    socket.leave(prev.roomCode);
    this.socketIndex.delete(socket.id);
    const prevRoom = this.rooms.get(prev.roomCode);
    if (prevRoom && prevRoom.sockets.get(prev.playerId) === socket.id) {
      prevRoom.sockets.delete(prev.playerId);
    }
  }

  private getContext(
    socket: Socket
  ): { room: ManagedRoom; player: Player } | null {
    const info = this.socketIndex.get(socket.id);
    if (!info) return null;
    const room = this.rooms.get(info.roomCode);
    if (!room) return null;
    const player = room.state.players.find((p) => p.id === info.playerId);
    if (!player) return null;
    return { room, player };
  }
}
