import {expect,it} from 'vitest';
import {Island,seat} from './jelly.js';
import {gameDirectory} from './games.js';

it('shares the authenticated hall port and respects the list',()=>{
  expect(gameDirectory({OPEN_GAMES:'rento,jelly',HALL_SERVER_VERSION:'1.0.0'},3001).games.map(g=>g.port)).toEqual([3001,3001]);
  expect(gameDirectory({OPEN_GAMES:'rento'},3001).games).toHaveLength(1);
});
function game(n=2){
  const g=new Island();
  g.seats=Array.from({length:n},(_,i)=>seat(String(i),String(i)));
  g.start();return g;
}
it('rejects stale turns and out-of-range input, applies the crater once',()=>{
  const g=game();
  g.ground.fill(400);
  const m={seq:g.seq,power:38,angle:45,dx:20,kind:0};
  for(const change of [{dx:211},{power:Infinity},{kind:-1},{angle:0},{seq:0}]){
    expect(g.play({...m,...change})).toBe(false);
  }
  expect(g.play(m)).toBe(true);
  expect(g.ground.some(h=>h>400)).toBe(true);
  expect(g.play(m,g.ready)).toBe(false);
  expect(g.play({...m,seq:g.seq},g.ready-1)).toBe(false);
});
it('keeps players and supplies on deep ground through 20 full rounds',()=>{
  const g=game();
  g.ground.fill(810);
  const supplies=[...g.supplies];
  for(let i=0;i<40;i++){
    const m={seq:g.seq,angle:g.turn===0?175:5,power:100,dx:0,kind:0};
    expect(g.play(m,g.ready)).toBe(true);
  }
  expect(g.round).toBe(21);
  expect(g.seats.map(p=>p.hp)).toEqual([100,100]);
  expect(g.supplies).toEqual(supplies);
  expect(g.phase).toBe('play');
  expect(g.walk(10)).toBe(g.seats[0].x+10);
  expect(g.play({seq:g.seq,angle:30,power:45,dx:10,kind:3},g.ready)).toBe(true);
  expect(g.seats[0].x).toBeGreaterThan(400);
});
it('caps craters within the visible terrain',()=>{
  const g=game();g.ground.fill(750);g.ledges=[];
  expect(g.play({seq:g.seq,angle:30,power:45,dx:0,kind:0})).toBe(true);
  expect(Math.max(...g.ground)).toBe(810);
});
it('ends when the last opponent loses all health and resets',()=>{
  const g=game(4);
  g.seats[2].hp=g.seats[3].hp=0;
  g.seats[1].hp=1;
  g.ground.fill(500);g.ledges=[];
  const m={seq:g.seq,angle:30,power:45,dx:0,kind:0};
  g.seats[1].x=Math.round(g.trace(m).x);
  expect(g.play(m)).toBe(true);
  expect(g.phase).toBe('end');
  expect(g.seats.filter(p=>p.hp).length).toBeLessThan(2);
  g.start();expect(g.phase).toBe('play');
  expect(g.seats.every(p=>p.hp===100)).toBe(true);
  expect(g.fx).toBeNull();
});
it('lands on open ground, consumes warp charges and does not dig',()=>{
  const g=game();g.ground.fill(500);
  const x=g.seats[0].x;
  expect(g.play({seq:g.seq,power:35,angle:45,dx:0,kind:3})).toBe(true);
  expect(g.seats[0].x).toBeGreaterThan(x+100);
  expect(g.seats[0].warps).toBe(1);
  expect(g.ground.every(h=>h===500)).toBe(true);
});
it('builds terrain without lifting bystanders, collects a supply and raises a shield',()=>{
  const g=game();g.ground.fill(500);
  const p=g.seats[0];p.hp=45;
  expect(g.play({seq:g.seq,power:40,angle:45,dx:165,kind:4,guard:true})).toBe(true);
  expect(p.hp).toBe(73);expect(p.charges).toBe(1);expect(p.shield).toBe(true);
  expect(g.floor(p.x)).toBe(500);expect(Math.min(...g.ground)).toBeLessThan(400);
  expect(g.supplies).not.toContain(p.x);
  expect(g.seats[1].hp).toBe(100);
});
it('blocks a direct hit once and rejects exhausted options',()=>{
  const g=game();g.ground.fill(500);
  const p=g.seats[0];p.warps=0;p.ramps=0;p.charges=0;
  const base={seq:g.seq,power:40,angle:45,dx:0,kind:0};
  expect(g.play({...base,guard:true})).toBe(false);
  for(const kind of [3,4,5])expect(g.play({...base,kind})).toBe(false);
  const other=g.seats[1];other.x=Math.round(g.trace(base).x);other.shield=true;
  expect(g.play(base)).toBe(true);
  expect(other.shield).toBe(false);expect(other.hp).toBe(100);
});

it.each([0,1,2])('weapon %i damages without displacing either player',weapon=>{
  const g=game();g.ground.fill(500);
  g.seats[0].weapon=weapon;
  const m={seq:g.seq,angle:45,power:40,kind:0,dx:0};
  const other=g.seats[1];
  other.x=Math.round(g.trace(m).x)+12;
  const positions=g.seats.map(q=>q.x);
  expect(g.play(m)).toBe(true);
  expect(other.hp).toBeLessThan(100);
  expect(g.seats.map(q=>q.x)).toEqual(positions);
});
it.each([0,1,2])('six seats spawn separately and settle for mode %i', mode=>{
  for(let theme=0;theme<3;theme++){
    const g=new Island();
    g.seats=[seat('a','host'),seat('b','guest')];g.theme=theme;
    g.configure('mode',mode);
    g.configure('width',4200);
    if(mode)expect(g.start()).toBe(false);
    g.configure('fill',null);
    expect(g.configure('shift',1)).toBe(true);
    expect(g.seats[2].id).toBe('b');
    expect(g.start()).toBe(true);
    expect(g.width).toBe(4200);
    expect(g.ledges.length).toBeGreaterThanOrEqual(6);
    g.seats.forEach((p,i)=>{
      expect(p.team).toBe(mode?i%(mode+1):i);
      expect(g.feet(p)).toBeLessThanOrEqual(g.floor(p.x));
      if(i)expect(p.x-g.seats[i-1].x).toBe(688);
    });
    for(let i=0;i<6&&g.phase==='play';i++)expect(g.play(g.auto(),g.ready)).toBe(true);
    for(const p of g.seats)if(p.team!==g.seats[g.turn].team)p.hp=0;
    expect(g.play({seq:g.seq,angle:45,power:45,dx:0,kind:0},g.ready)).toBe(true);
    expect(g.phase).toBe('end');
    expect(new Set(g.seats.filter(p=>p.hp).map(p=>p.team)).size).toBeLessThanOrEqual(1);
    expect(g.start()).toBe(true);
    expect(g.seats.every(p=>p.hp===100)).toBe(true);
  }
});
it('rejects free lifts and lets two players share x on different floors',()=>{
  const g=game();
  g.seats[1].x=g.seats[0].x;g.seats[1].high=true;
  const move={seq:g.seq,angle:45,power:40,kind:0,dx:0,lift:true};
  expect(g.play(move)).toBe(false);
  expect(g.play({...move,lift:false})).toBe(true);
  expect(g.seats[0].high).toBe(false);
});
it('protects allies, skips eliminated seats and awards the remaining team',()=>{
  const g=new Island();g.seats=[seat('a','host')];g.mode=1;g.configure('fill',null);g.start();
  g.ground.fill(540);g.ledges=[];g.seats[1].hp=0;
  const m={seq:g.seq,power:33,angle:45,dx:0,kind:0};
  g.seats[2].x=Math.round(g.trace(m).x);
  expect(g.play(m)).toBe(true);
  expect(g.seats[2].hp).toBe(100);expect(g.turn).toBe(2);
  g.seats.filter(p=>p.team===1).forEach(p=>p.hp=0);
  expect(g.play({...m,seq:g.seq},g.ready)).toBe(true);
  expect(g.phase).toBe('end');
});

it.each([3360,4200])('keeps selected map and width %i across seat counts',width=>{
  for(const theme of [0,1,2]){
    const g=new Island();
    g.seats=[seat('a','a'),seat('b','b')];
    expect(g.configure('map',3)).toBe(false);
    expect(g.configure('width',0)).toBe(false);
    expect(g.configure('map',theme)).toBe(true);
    expect(g.configure('width',width)).toBe(true);
    g.start();
    expect(g.configure('map',1)).toBe(false);
    expect(g.width).toBe(width);
    expect(g.theme).toBe(theme);
    const {ground,ledges,supplies}=g;
    for(let n=3;n<=6;n++){
      g.phase='wait';g.seats.push(seat(String(n),'p'));g.start();
      expect([g.ground,g.ledges,g.supplies]).toEqual([ground,ledges,supplies]);
    }
  }
});
it('charges for reversal and climbing, rejecting walls and forged moves',()=>{
  const g=game(),m={seq:g.seq,power:40,angle:45,kind:0,dx:0};
  g.ground.fill(500);
  const steps=Array.from({length:210},(_,i)=>i%2?-1:1);
  expect(g.destination({dx:0,steps}).remaining).toBe(0);
  for(const path of [[0],[2],[-1],[...steps,1,-1]])expect(g.play({...m,steps:path})).toBe(false);
  expect(g.play({...m,lift:true})).toBe(false);
  g.ground[96]=495;
  expect(g.destination({dx:2}).remaining).toBe(198);
  expect(g.play({...m,dx:210})).toBe(false);
  g.ground[96]=480;
  expect(g.play({...m,dx:2})).toBe(false);
  expect(g.play({...m,steps})).toBe(true);
});
it('stays on the ground after stepping off an island and reversing',()=>{
  const g=game(),p=g.seats[0];
  p.high=true;p.x+=g.ledges[0].r;
  expect(g.play({seq:g.seq,angle:45,power:35,kind:0,dx:0,steps:[1,-1]})).toBe(true);
  expect(p.high).toBe(false);
});

it('locks weapons at start and validates POW, utility and rest',()=>{
 const g=new Island();g.seats=[seat('a','a'),seat('b','b')];
 expect(g.equip('a',3)).toBe(false);
 expect(g.equip('a',1)).toBe(true);
 g.start();
 expect(g.equip('a',0)).toBe(false);
 const p=g.seats[0],m={seq:g.seq,angle:45,power:1,kind:0,dx:0};
 for(const change of [{weapon:0},{pow:true},{rest:1},{power:0},{power:101}])
   expect(g.play(JSON.parse(JSON.stringify({...m,...change})))).toBe(false);
 p.rage=200;
 expect(g.play({...m,pow:true,kind:3})).toBe(false);
 expect(g.play({...m,pow:true})).toBe(true);
 expect(g.fx?.extra).toHaveLength(4);expect(p.rage).toBe(0);
 g.phase='end';expect(g.prepare()).toBe(true);
 expect(g.equip('a',2)).toBe(true);
 g.start();
 const ground=g.ground.slice();
 expect(g.play({...m,seq:g.seq,rest:true})).toBe(true);
 expect(p.rage).toBe(80);expect(g.ground).toEqual(ground);expect(g.turn).toBe(1);
});
it('chills for one turn, rejects excess walking and clears on replay',()=>{
 const g=game(),m={seq:g.seq,angle:45,power:40,kind:0,dx:0};
 g.ground.fill(540);g.ledges=[];
 g.seats[1].x=Math.round(g.trace(m).x)+12;
 g.seats[0].weapon=1;g.seats[0].rage=200;
 expect(g.play({...m,pow:true})).toBe(true);
 expect(g.stamina).toBe(105);
 expect(g.play({...m,seq:g.seq,dx:106},g.ready)).toBe(false);
 expect(g.play({...m,seq:g.seq,kind:4},g.ready)).toBe(true);
 expect(g.seats[1].slow).toBe(false);
 g.phase='end';g.start();
 expect(g.stamina).toBe(210);expect(g.seats[0].rage).toBe(0);
});
it('limits spirits to their own team and one action per turn',()=>{
 const g=game(6);g.mode=1;g.phase='end';g.start();
 const [a,b,c]=g.seats;c.hp=0;a.hp=75;b.hp=5;
 const pick={seq:g.seq,choice:1},deadline=g.deadline;
 expect(g.ghost(a.id,pick)).toBe(false);
 expect(g.ghost(c.id,pick,deadline)).toBe(false);
 expect(g.ghost(c.id,pick)).toBe(true);
 expect(g.ghost(c.id,pick)).toBe(false);
 expect([a.hp,b.hp,c.spirit,g.deadline]).toEqual([90,5,1,deadline]);
 expect(g.play({seq:g.seq,angle:175,power:100,dx:0,kind:0})).toBe(true);
 expect(g.ghost(c.id,pick,g.ready)).toBe(false);
 expect(g.ghost(c.id,{seq:g.seq,choice:2},g.ready)).toBe(true);
 expect(c.spirit).toBe(0);
});
it('scores ghost predictions without changing the living players',()=>{
 const g=game(3);g.seats[2].hp=0;
 expect(g.ghost('2',{seq:g.seq,choice:2})).toBe(true);
 g.play({seq:g.seq,angle:175,power:100,dx:0,kind:0});
 expect(g.seats[2].stars).toBe(1);
 expect(g.seats[2].pick).toBe(0);
});

it('charges movement and modifiers together before changing any state',()=>{
 const g=game();g.ground.fill(550);
 const m={seq:g.seq,dx:11,power:40,angle:45,kind:0,boost:true,split:true,burst:true};
 for(const bad of [m,{...m,dx:0,rest:true},{...m,dx:0,kind:3},{...m,dx:0,boost:1}]){
   expect(g.play(JSON.parse(JSON.stringify(bad)))).toBe(false);
 }
 expect(g.seats[0].rage).toBe(0);
 expect(g.play({...m,dx:10})).toBe(true);
 expect(g.fx?.extra).toHaveLength(2);
 expect(g.fx?.second?.extra).toHaveLength(2);
 expect(g.seats[0].rage).toBe(35);
 expect(g.seq).toBe(m.seq+1);
});
it('breaks cover on wave one and recalculates wave two through the opening',()=>{
 const g=game();g.ground.fill(600);g.ledges=[];
 const m={seq:g.seq,dx:0,power:60,angle:65,kind:0,burst:true};
 const path=g.trace(m).path;
 const x=path.filter(v=>v[1]<350).at(-1)![0];
 g.ledges=[{x,y:350,r:180}];
 expect(g.play(m)).toBe(true);
 expect(g.fx?.y).toBe(350);
 expect(g.fx?.second?.y).toBeGreaterThanOrEqual(600);
 expect(g.fx?.mid?.ledges).toHaveLength(2);
 expect(g.fx?.mid?.ground).not.toEqual(g.ground);
});
it('boost increases damage and only the first wave consumes a shield',()=>{
 function lost(boost:boolean,burst:boolean,shield:boolean){
   const g=game();g.ledges=[];g.ground.fill(550);
   const m={seq:g.seq,dx:0,power:40,angle:45,kind:0,boost,burst};
   const q=g.seats[1];q.x=Math.round(g.trace(m).x);q.shield=shield;
   expect(g.play(m)).toBe(true);return 100-q.hp;
 }
 expect(lost(true,false,false)).toBeGreaterThan(lost(false,false,false));
 expect(lost(false,false,true)).toBe(0);
 expect(lost(false,true,true)).toBeGreaterThan(0);
});
