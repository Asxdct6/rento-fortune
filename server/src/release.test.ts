import {it,expect} from 'vitest';
import {gameDirectory} from './games.js';
import {released,SERVER_VERSION} from './release.js';
import {clientIssue,requiredClient} from './clientPolicy.js';

it('compares numeric release components and honors the operational allowlist',()=>{
  expect(released('1.10.0','1.9.9')).toBe(true);
  expect(released('0.99.99','1.0.0')).toBe(false);
  expect(()=>released('1.0','1.0.0')).toThrow();
  expect(gameDirectory({},3001).serverVersion).toBe(SERVER_VERSION);
  const games=(env:NodeJS.ProcessEnv)=>gameDirectory(env,3001).games.map(g=>g.id);
  expect(games({HALL_SERVER_VERSION:'0.99.99'})).not.toContain('jelly');
  expect(games({HALL_SERVER_VERSION:'1.0.0'})).toContain('jelly');
  expect(games({HALL_SERVER_VERSION:'1.1.0',OPEN_GAMES:'rento'})).toEqual(['rento']);
  const dev={HALL_SERVER_VERSION:'0.1.0',NODE_ENV:'development',HOST:'127.0.0.1',HALL_DEV_GAMES:'1'};
  expect(games(dev)).toContain('jelly');
  expect(games({...dev,NODE_ENV:'production'})).not.toContain('jelly');
  expect(games({...dev,HOST:'0.0.0.0'})).not.toContain('jelly');
});
it('rejects old, missing, newer, malformed builds and missing configured manifests',()=>{
  for(const version of [undefined,'0.2.18','0.2.20','0.2.19-beta','']){
    expect(clientIssue({'x-gameclient-version':version},'0.2.19')?.code).toBe('UPDATE_REQUIRED');
  }
  expect(clientIssue({'x-gameclient-version':'0.2.19'},'0.2.19')).toBeUndefined();
  expect(clientIssue({'user-agent':'Mozilla/5.0'},'0.2.19')).toBeUndefined();
  expect(()=>requiredClient({NODE_ENV:'production'})).toThrow();
  expect(()=>requiredClient({HALL_CLIENT_MANIFEST:'/nonexistent/test'})).toThrow();
});
