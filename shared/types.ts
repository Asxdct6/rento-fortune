import type { MapDeckType, MapHouseRules } from './map/types.js';

export type GamePhase =
  | 'WAITING'
  | 'ROLLING'
  /** The roll can end on more than one tile: the mover picks one of pendingMove.options. */
  | 'CHOOSING_PATH'
  | 'MOVING'
  | 'ACTION_PENDING'
  | 'TRADING'
  | 'AUCTION'
  | 'TURN_END'
  | 'GAME_OVER';

/*
 * Board, tile and card types live in ./map (MapDef, CompiledMap, CompiledTile, MapCard).
 * Runtime state refers to tiles by CompiledTile.index (a number), which is stable for a given map file.
 */

export type GameEndReason = 'LAST_STANDING' | 'ROUND_LIMIT' | 'GOAL';

export interface CardDraw {
  deck: MapDeckType;
  id: string;
  title: string;
  text: string;
}

export interface PropertyOwnership {
  ownerId: string;
  /** 0-4 houses, 5 = hotel */
  houses: number;
  mortgaged: boolean;
}

export interface Player {
  id: string;
  token: string;
  name: string;
  avatarColor: string;
  avatarIcon: string;
  isAI: boolean;
  isHost: boolean;
  connected: boolean;
  cash: number;
  /** Tile index in the room's compiled map. */
  position: number;
  /**
   * Tiles this player stepped on, oldest first, newest last (the current tile is not repeated here).
   * Capped at 64. Used for the no-U-turn rule and for backward card moves.
   */
  trail: number[];
  inJail: boolean;
  jailTurns: number;
  getOutOfJailCards: number;
  bankrupt: boolean;
  doublesCount: number;
  rolledDoublesThisTurn: boolean;
  autoPilot: boolean;
}

export type PublicPlayer = Omit<Player, 'token'>;

/** UPGRADE_OR_SKIP: the mover ended on their own lot under a revisit house rule (pendingTileIndex = the lot). */
export type PendingActionType = 'BUY_OR_AUCTION' | 'DEBT_SETTLEMENT' | 'UPGRADE_OR_SKIP';

export type PostDebtTransition =
  | 'END_TURN'
  | 'GO_TO_JAIL'
  | 'RESUME_JAIL_MOVE'
  /** The debt came from a toll passed mid-move; once settled, resolve the landing tile. */
  | 'RESOLVE_LANDING';

export interface DebtContext {
  debtorId: string;
  creditorId: string | 'BANK';
  amount: number;
  reason: string;
  postDebtTransition: PostDebtTransition;
  resumeDice?: [number, number];
}

export type AuctionMode = 'OPEN' | 'SEALED';

export interface AuctionState {
  tileIndex: number;
  mode: AuctionMode;
  highestBid: number;
  highestBidderId: string | null;
  passedPlayerIds: string[];
  /** Server-only sealed bids map; sanitized before sending to clients */
  sealedBids: Record<string, number>;
  /** Player IDs who already placed a sealed bid */
  sealedSubmittedIds: string[];
  endsAt: number;
  startedByPlayerId: string;
}

/** One round of a trade: what the proposer of that round gives and asks for. */
export interface TradeTerms {
  round: number;
  proposerId: string;
  offerCash: number;
  offerProperties: number[];
  offerJailCards: number;
  requestCash: number;
  requestProperties: number[];
  requestJailCards: number;
}

export interface TradeOffer extends TradeTerms {
  id: string;
  responderId: string;
  /** Earlier rounds of this trade, oldest first; the current round is the offer itself. */
  history: TradeTerms[];
  returnPhase: GamePhase;
  returnPendingAction: PendingActionType | null;
}

export type LogType =
  | 'INFO'
  | 'ROLL'
  | 'BUY'
  | 'RENT'
  | 'CARD'
  | 'JAIL'
  | 'AUCTION'
  | 'TRADE'
  | 'BUILD'
  | 'BANKRUPT'
  | 'WIN';

export interface LogEntry {
  id: string;
  timestamp: number;
  type: LogType;
  message: string;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderColor: string;
  text: string;
  timestamp: number;
}

export interface RoomSettings {
  startingCash: number;
  turnTimeoutSec: number;
  auctionMode: AuctionMode;
  auctionTimeoutSec: number;
  freeParkingJackpot: boolean;
  /** Id of a map the server loaded from maps/*.map.json. */
  mapId: string;
  /** Rounds before the game ends and the highest net worth wins. 0 = no limit. */
  turnLimit: number;
  /**
   * A player whose net worth (cash plus liquidation value) reaches this at the end of their
   * own turn wins at once. 0 or absent = off. New rooms take the map's rules.goalNetWorth.
   */
  goalNetWorth?: number;
  /**
   * House rules for this room. Start from the map's rules.houseRules; the host patches them with
   * room:update_settings { houseRules: Partial<MapHouseRules> }; switching maps resets them.
   */
  houseRules: Required<MapHouseRules>;
  /** public rooms show up in everyone's room list; private ones are reachable only by code or link. Default public. */
  visibility?: RoomVisibility;
  /** Shown in the room list; defaults to "<host> 的房间". */
  roomName?: string;
}

export type RoomVisibility = 'public' | 'private';

/** One row of the lobby's room list (rooms:list) and of the admin room list. */
export interface RoomListing {
  roomCode: string;
  name: string;
  hostName: string;
  mapName: string;
  humans: number;
  ai: number;
  maxPlayers: number;
  phase: 'WAITING' | 'PLAYING' | 'GAME_OVER';
  round: number;
  visibility: RoomVisibility;
  createdAt: number;
}

/**
 * A seat the account holds in a room it is not connected to from this socket. The lobby offers
 * to go back to it, which takes the seat over from any other connection of the account.
 */
export interface HeldSeat {
  roomCode: string;
  roomName: string;
  phase: RoomListing['phase'];
  round: number;
  /** The seat is played by the autopilot right now. */
  autoPilot: boolean;
  /** Another connection of the account holds the seat (another tab or device, or a dead line not yet noticed). */
  elsewhere: boolean;
  /** The player left the room on purpose. */
  left: boolean;
}

export type AccountRole = 'admin' | 'user';
export type AccountStatus = 'pending' | 'active' | 'disabled';

/** An account as the API returns it (never the password hash). */
export interface AccountInfo {
  id: string;
  username: string;
  displayName: string;
  role: AccountRole;
  status: AccountStatus;
  createdAt: number;
  lastLoginAt: number | null;
  /**
   * Map designer: may create maps on the server and change anything in maps made there, but only
   * the numbers of built-in maps. Admins always may, and may change everything. (Named for its
   * first form, numbers only; kept so existing grants still hold.)
   */
  canTuneMaps?: boolean;
}

/** What an account may do with server maps: everything, a designer's share (see canTuneMaps), or nothing. */
export type MapAccess = 'full' | 'tune' | null;

export function mapAccessOf(account: Pick<AccountInfo, 'role' | 'canTuneMaps'> | null | undefined): MapAccess {
  if (!account) return null;
  if (account.role === 'admin') return 'full';
  return account.canTuneMaps ? 'tune' : null;
}

/** Where a server map comes from: a repo file as shipped, a repo file saved over on the server, or a map made on the server. */
export type MapOrigin = 'builtin' | 'edited' | 'new';

/** A saved version of a server map. */
export interface MapVersionInfo {
  version: string;
  savedAt: number;
  savedBy: string;
  note: string;
}

/** What room:update_settings and room:create accept: any settings, with house rules as a patch. */
export type RoomSettingsPatch = Omit<Partial<RoomSettings>, 'houseRules'> & { houseRules?: Partial<MapHouseRules> };

/** Lobby listing of a map the server can host. */
export interface MapSummary {
  id: string;
  name: string;
  description: string;
  tileCount: number;
  districtCount: number;
  junctionCount: number;
  origin?: MapOrigin;
}

export interface MoveOption {
  /** Destination tile index. */
  to: number;
  /** Tile indices stepped on, in order, excluding the starting tile; the last one equals `to`. */
  path: number[];
  passesStart: boolean;
  /** Sum of toll fees on the path, destination included. */
  tollTotal: number;
}

export interface PendingMove {
  steps: number;
  /**
   * One option per reachable destination. options[0] is the default: it follows each tile's
   * next[0] (never a U-turn) and is what timeouts and fallbacks take.
   */
  options: MoveOption[];
  /** Whether passing the start tile on this move pays the start bonus. */
  collectStart: boolean;
}

export interface MoveAnimation {
  playerId: string;
  from: number;
  to: number;
  steps: number[];
  passedGo: boolean;
  seq: number;
}

export interface RoomState {
  roomCode: string;
  phase: GamePhase;
  pendingAction: PendingActionType | null;
  pendingTileIndex: number | null;
  debt: DebtContext | null;
  auction: AuctionState | null;
  trade: TradeOffer | null;
  players: Player[];
  currentPlayerIndex: number;
  /** Keyed by tile index. */
  properties: Record<number, PropertyOwnership>;
  /** Card ids in draw order, per deck of the room's map. */
  decks: Record<MapDeckType, string[]>;
  lastDice: [number, number] | null;
  lastCard: CardDraw | null;
  /** Set only in phase CHOOSING_PATH. */
  pendingMove: PendingMove | null;
  lastMove: MoveAnimation | null;
  moveSeq: number;
  pendingMoveModifiers?: {
    /** Multiplies transit rent on the landing tile (move_nearest cards). */
    stationMultiplier?: number;
    /** Utility rent = dice total × this, replacing the owned-count multiplier. */
    overrideUtilityMultiplier?: number;
    /** Multiplies property rent on the landing tile (move_nearest cards aimed at properties). */
    rentMultiplier?: number;
  } | null;
  turnEndsAt: number | null;
  winnerId: string | null;
  /** How the game ended; null until GAME_OVER. */
  endReason: GameEndReason | null;
  settings: RoomSettings;
  logs: LogEntry[];
  freeParkingPot: number;
  turnNumber: number;
  /** Full rounds started, 1-based; compared against settings.turnLimit. */
  round: number;
  /** Trades the current player has proposed this turn (reset each turn). Lets the AI propose once per turn. */
  tradeProposalsThisTurn?: number;
  createdAt: number;
  lastActivityAt: number;
}

export interface PublicRoomState extends Omit<RoomState, 'players' | 'auction'> {
  players: PublicPlayer[];
  auction: Omit<AuctionState, 'sealedBids'> | null;
  youPlayerId?: string;
}

export interface TradeDraft {
  responderId: string;
  offerCash: number;
  offerProperties: number[];
  offerJailCards: number;
  requestCash: number;
  requestProperties: number[];
  requestJailCards: number;
}

export type ClientIntent =
  | { type: 'START_GAME' }
  | { type: 'ROLL_DICE' }
  | { type: 'CHOOSE_PATH'; optionIndex: number }
  | { type: 'FINISH_MOVING' }
  | { type: 'BUY_PROPERTY' }
  | { type: 'DECLINE_PROPERTY' }
  /** House rule revisit/both: add one level to the lot you just landed on. */
  | { type: 'UPGRADE_PROPERTY' }
  | { type: 'SKIP_UPGRADE' }
  | { type: 'PAY_JAIL_BAIL' }
  | { type: 'USE_JAIL_CARD' }
  | { type: 'PLACE_BID'; amount: number }
  | { type: 'PASS_AUCTION' }
  | { type: 'FINALIZE_AUCTION' }
  | { type: 'BUILD_HOUSE'; tileIndex: number }
  | { type: 'SELL_HOUSE'; tileIndex: number }
  | { type: 'MORTGAGE_PROPERTY'; tileIndex: number }
  | { type: 'UNMORTGAGE_PROPERTY'; tileIndex: number }
  | { type: 'PROPOSE_TRADE'; draft: TradeDraft }
  | { type: 'ACCEPT_TRADE' }
  | { type: 'REJECT_TRADE' }
  | { type: 'COUNTER_TRADE'; draft: TradeDraft }
  | { type: 'SETTLE_DEBT' }
  | { type: 'DECLARE_BANKRUPTCY' }
  | { type: 'END_TURN' }
  | { type: 'PLAY_AGAIN' };

export interface ActionError {
  ok: false;
  error: string;
}

export interface ActionSuccess {
  ok: true;
  state: RoomState;
}

export type EngineResult = ActionSuccess | ActionError;
