import { describe, it, expect } from 'vitest';
import { gameDirectory } from './games.js';

describe('game directory', () => {
  it('advertises the public ports in configured order', () => {
    expect(gameDirectory({OPEN_GAMES:'holdem, rento,holdem',HOLDEM_PUBLIC_PORT:'443'},3001).games)
      .toEqual([{id:'holdem',name:'德州扑克',port:443},{id:'rento',name:'地产大亨',port:3001}]);
  });
  it('respects an empty and a partial list', () => {
    expect(gameDirectory({OPEN_GAMES:''},3001).games).toEqual([]);
    expect(gameDirectory({OPEN_GAMES:'holdem'},3001).games.map(g=>g.port)).toEqual([3000]);
  });
  it('lists a game that runs on the player\'s machine without a port', () => {
    expect(gameDirectory({OPEN_GAMES:'rento,holdem,duel'},3001).games)
      .toEqual([{id:'rento',name:'地产大亨',port:3001},{id:'holdem',name:'德州扑克',port:3000},{id:'duel',name:'对角巷决斗'}]);
    expect(gameDirectory({OPEN_GAMES:'duel'},3001).games).toEqual([{id:'duel',name:'对角巷决斗'}]);
  });
  it('rejects ambiguous or invalid configuration', () => {
    expect(()=>gameDirectory({HOLDEM_PUBLIC_PORT:'3001'},3001)).toThrow();
    expect(()=>gameDirectory({OPEN_GAMES:'x'},3001)).toThrow();
    expect(()=>gameDirectory({HOLDEM_PUBLIC_PORT:'65536'},3001)).toThrow();
  });
});
