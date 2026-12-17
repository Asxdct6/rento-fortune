// Bump this constant with a server release. Client versions are independent.
export const SERVER_VERSION='0.2.20';
export const GAME_RELEASES={rento:'0.0.0',holdem:'0.0.0',duel:'0.0.0',jelly:'1.0.0'} as const;
function parts(version:string){
  if(!/^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(version))throw Error('Invalid server version: '+version);
  return version.split('.').map(Number);
}
export function released(version:string,minimum:string){
  const a=parts(version),b=parts(minimum);
  for(let i=0;i<3;i++)if(a[i]!==b[i])return a[i]>b[i];
  return true;
}
export function enabledGames(env:NodeJS.ProcessEnv,port:number){
  const version=env.HALL_SERVER_VERSION??SERVER_VERSION;
  parts(version);
  const dev=env.NODE_ENV==='development'&&['127.0.0.1','::1'].includes(env.HOST??'')&&env.HALL_DEV_GAMES==='1';
  const list=env.OPEN_GAMES??(port===3000?'rento':'rento,holdem,duel,jelly');
  const ids=[...new Set(list.split(',').map(s=>s.trim()).filter(Boolean))].filter(id=>{
    if(!Object.hasOwn(GAME_RELEASES,id))throw Error('Unsupported OPEN_GAMES entry: '+id);
    return dev||released(version,GAME_RELEASES[id as keyof typeof GAME_RELEASES]);
  });
  return {version,ids};
}
