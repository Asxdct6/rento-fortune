// Shared simulation for the server and pass-and-play. Coordinates are in stage pixels.
export type Seat={weapon:number,rage:number,slow:boolean,spirit:number,pick:number,stars:number,team:number,high:boolean,id:string,name:string,bot:boolean,x:number,hp:number,shield:boolean,charges:number,warps:number,ramps:number};
export type Move={boost?:boolean,split?:boolean,burst?:boolean,pow?:boolean,rest?:boolean,seq:number,dx:number,power:number,angle:number,kind:number,guard?:boolean,steps?:number[],lift?:boolean};
export const seat=(id:string,name:string,bot=false):Seat=>({weapon:0,rage:0,slow:false,spirit:2,pick:0,stars:0,team:0,high:false,id,name,bot,x:0,hp:100,shield:false,charges:1,warps:2,ramps:2});
const clamp=(v:number,a:number,b:number)=>Math.max(a,Math.min(b,v));
// Leave 50 pixels below the deepest crater inside the 860-pixel camera limit.
const BEDROCK=810;
type Flight={path:number[][],kind:number,x:number,y:number,hit:boolean};
type Wave=Flight & {extra:Flight[],weapon:number,pow:boolean,rest:boolean,boost:boolean};
type Midpoint={ground:number[],ledges:Island['ledges'],seats:Seat[],turn:number};
export class Island {
  seats:Seat[]=[];
  mode=0; // free for all, two teams, three teams
  ledges:{x:number,y:number,r:number}[]=[];
  equip(id:string,weapon:unknown){
    const p=this.seats.find(q=>q.id===id);
    if(this.phase!=='wait'||!p||typeof weapon!=='number'||![0,1,2].includes(weapon))return false;
    p.weapon=weapon;
    return true;
  }
  prepare(){
    if(this.phase!=='end')return false;
    this.phase='wait';this.fx=null;
    return true;
  }
  configure(cmd:string,data:unknown){
    if(this.phase!=='wait')return false;
    if(cmd==='mode' && (data===0||data===1||data===2))this.mode=data;
    else if(cmd==='map' && (data===0||data===1||data===2))this.theme=data;
    else if(cmd==='width' && (data===3360||data===4200))this.width=data;
    else if(cmd==='fill'){
      while(this.seats.length<6){
        const i=this.seats.length;
        let id='fill'+i;
        while(this.seats.some(p=>p.id===id))id+='x';
        this.seats.push(seat(id,'果冻仔 '+(i+1),true));
      }
    }else if(cmd==='shift' && typeof data==='number' && Number.isInteger(data)&&data>0&&data<this.seats.length-1){
      const i=data;
      [this.seats[i],this.seats[i+1]]=[this.seats[i+1],this.seats[i]];
    }else return false;
    return true;
  }
  level(x:number,high=false){
    const land=this.floor(x);
    if(!high)return land;
    return this.ledges.find(l=>Math.abs(x-l.x)<=l.r&&l.y<land)?.y??land;
  }
  feet(p:Seat){return this.level(p.x,p.high)}
  stamina=210;
  destination({dx,steps}:Pick<Move,'dx'|'steps'>){
    const p=this.seats[this.turn];
    let x=p.x,y=this.feet(p),high=p.high,remaining=this.stamina;
    const count=steps?.length??Math.abs(dx);
    for(let i=0;i<count;i++){
      const step=steps?steps[i]:Math.sign(dx);
      if(step!==1&&step!==-1)return {x,y,remaining,valid:false};
      const next=x+step,ny=this.level(next,high);
      const climb=Math.max(0,y-ny),cost=1+2*climb;
      if(next<24||next>this.width-24||climb>10||
         cost>remaining||this.occupied(p,next,ny))return {x,y,remaining,valid:false};
      x=next;y=ny;remaining-=cost;
      high=y<this.floor(x);
    }
    return {x,y,remaining,valid:x===p.x+dx};
  }
  ground:number[]=[];
  turn=0;
  seq=0;
  round=0;
  width=3360;
  supplies:number[]=[];
  wind=0;
  phase='wait';
  theme=0;
  ready=0;
  deadline=0;
  fx:null|(Wave & {second?:Wave,mid?:Midpoint})=null;
  start(){
    const n=this.seats.length;
    if(n<2||n>6||(this.mode!==0&&n!==6)||this.phase==='play')return false;
    const offset=[0.4,2,4][this.theme];
    const spacing=(this.width-760)/5;
    const pads=Array.from({length:6},(_,i)=>380+i*spacing);
    const slots=[[],[],this.width===4200?[1,4]:[0,5],[0,2,5],[0,1,4,5],[0,1,2,4,5],[0,1,2,3,4,5]][n];
    this.seats.forEach((p,i)=>{
      p.x=pads[slots[i]];
      p.team=this.mode?i%(this.mode+1):i;
      p.high=n===6?(this.mode===1?[2,3].includes(i):i%2===1):false;
      p.rage=0;p.slow=false;p.spirit=2;p.pick=0;p.stars=0;
      p.hp=100;p.shield=false;p.charges=1;p.warps=2;p.ramps=2;
    });
    this.ground=Array.from({length:this.width/4+1},(_,i)=>{
      const x=i*4;
      const wave=Math.sin(x*.006+offset);
      const valley=Math.abs(Math.sin((x-380)*Math.PI/spacing));
      const shape=[
        550+wave*68+valley**5*100+24*Math.sin(x*.021),
        590+66*Math.cos(x*.009+offset)-145*valley**4,
        525+wave*102+95*Math.sin(x*.013)+50*valley,
      ][this.theme];
      const spawn=pads.find(px=>Math.abs(x-px)<165);
      const flat=spawn?clamp((165-Math.abs(x-spawn))/75,0,1):0;
      return Math.round(clamp(shape*(1-flat)+(582+wave*24)*flat,340,735));
    });
    this.ledges=pads.map((x,i)=>({
      x,y:[315,268,227][this.theme]+(i%3-1)*42,r:[152,184,139][this.theme]
    }));
    if(this.theme!==0){
      for(let i=0;i<pads.length-1;i++)this.ledges.push({x:Math.round(380+spacing*(i+.5)),y:this.theme===1?170:290,r:116});
    }
    this.supplies=pads.map((x,i)=>x+(i%2?-165:165));
    this.supplies.push(this.width/2);
    this.stamina=210;this.fx=null;this.wind=0;this.turn=0;this.round=1;this.seq++;this.phase='play';
    this.ready=Date.now();this.deadline=this.ready+45000;
    return true;
  }
  floor(x:number){return this.ground[clamp(Math.round(x/4),0,this.ground.length-1)]}
  occupied(p:Seat,x:number,y:number){
    const high=y<this.floor(x);
    return this.seats.some(q=>q!==p&&q.hp&&Math.abs(q.x-x)<54&&q.high===high);
  }
  walk(dx:number){return this.destination({dx}).x}
  trace(m:Move){
    const p=this.seats[this.turn], start=this.destination(m);
    let x=start.x,y=start.y-39;
    const rad=m.angle*Math.PI/180;
    let vx=m.power*.199*Math.cos(rad),vy=-m.power*.199*Math.sin(rad);
    const path:number[][]=[[x,y]];
    for(let i=1;i<=400;i++){
      const prevY=y;
      x+=vx;y+=vy;vx+=this.wind*.002;vy+=.118;
      if(i%3===0)path.push([Math.round(x),Math.round(y)]);
      if(x<0||x>this.width)break;
      const platform=this.ledges.find(l=>Math.abs(x-l.x)<=l.r && prevY<l.y && y>=l.y && l.y<this.floor(x));
      if(platform)y=platform.y;
      if(platform||y>=this.floor(x)||this.seats.some(q=>q.team!==p.team&&q.hp&&Math.hypot(x-q.x,y-this.feet(q)+22)<26)){
        path.push([x,y]);return {path,x,y,kind:m.kind,hit:true};
      }
    }
    return {path,x,y,kind:m.kind,hit:false};
  }
  // Each surviving span remains a walkable platform and a minimap segment.
  cutLedges(x:number,y:number,r:number){
    this.ledges=this.ledges.flatMap(l=>{
      const d=r*r-(y-l.y)**2;
      if(d<=0)return [l];
      const gap=Math.sqrt(d),a=l.x-l.r,b=l.x+l.r;
      if(x-gap>=b||x+gap<=a)return [l];
      return [[a,x-gap],[x+gap,b]].filter(([lo,hi])=>hi-lo>=54)
        .map(([lo,hi])=>({x:(lo+hi)/2,y:l.y,r:(hi-lo)/2}));
    });
    for(const q of this.seats)if(q.high&&this.feet(q)===this.floor(q.x))q.high=false;
  }
  // Out-of-turn actions never advance the clock or alter movement.
  ghost(id:string,data:{seq:number,choice:number},now=Date.now()){
    const p=this.seats.find(q=>q.id===id);
    if(this.phase!=='play'||now<this.ready||now>=this.deadline||!p||p.bot||p.hp||
       data?.seq!==this.seq||p.pick||![1,2].includes(data.choice))return false;
    const allies=this.seats.filter(q=>q.team===p.team&&q.hp);
    if(allies.length){
      if(!p.spirit)return false;
      const heal=data.choice===1;
      const key=heal?'hp':'rage';
      const target=allies.sort((a,b)=>a[key]-b[key])[0];
      const cap=heal?100:200;
      if(target[key]>=cap)return false;
      target[key]=Math.min(cap,target[key]+(heal?15:35));
      p.spirit--;
    }
    p.pick=allies.length?3:data.choice;
    return true;
  }
  play(m:Move,now=Date.now()){
    if(this.phase!=='play'||now<this.ready||!m||m.seq!==this.seq||
      ![m.angle,m.power,m.dx,m.kind].every(Number.isInteger)||m.angle<5||m.angle>175||
      m.power<1||m.power>100||Math.abs(m.dx)>this.stamina||![0,3,4].includes(m.kind)||
      (m.guard!==undefined&&typeof m.guard!=='boolean'))return false;
    if((m.lift!==undefined&&m.lift!==false)||
       (m.steps!==undefined&&(!Array.isArray(m.steps)||m.steps.length>this.stamina)))return false;
    const p=this.seats[this.turn];
    const dest=this.destination(m);
    if(!dest.valid||this.occupied(p,dest.x,dest.y))return false;
    if((m.kind===3&&!p.warps)||(m.kind===4&&!p.ramps)||(m.guard&&(!p.charges||p.shield)))return false;
    const {pow=false,rest=false}=m;
    if('weapon' in m||typeof pow!=='boolean'||typeof rest!=='boolean'||
       (pow&&(p.rage<200||m.kind>=3))||(rest&&(pow||m.guard||m.kind!==0)))return false;
    const {boost=false,split=false,burst=false}=m;
    if(![boost,split,burst].every(v=>typeof v==='boolean'))return false;
    const cost=(boost?50:0)+(split?65:0)+(burst?85:0);
    if(cost>dest.remaining||(cost&&(rest||m.kind!==0)))return false;
    const weapon=p.weapon;
    const offsets=weapon===1&&m.kind===0&&!rest?(pow?[-10,-5,5,10]:[-6,6]):[];
    const baseCount=1+offsets.length;
    if(split)offsets.push(...(weapon===1?[-13,13]:[-6,6]));
    const scale=(boost?1.5:1)*(burst ? .68 : 1)*(split?(baseCount+.35)/(baseCount+2):1);
    p.rage=pow?0:Math.min(200,p.rage+(rest?80:35));
    p.slow=false;
    let damagedEnemy=false;
    p.x=dest.x;p.high=dest.y<this.floor(p.x);
    if(m.guard){p.shield=true;p.charges--}
    const resolveWave=():Wave=>{
      const move={...m,dx:0,steps:undefined};
      const extra=offsets.map(offset=>this.trace({...move,angle:clamp(m.angle+offset,1,179)}));
      const point=[p.x,this.feet(p)-39];
      const main=rest?{x:point[0],y:point[1],path:[point],kind:0,hit:false}:this.trace(move);
      const fx={...main,weapon,extra,pow,rest,boost};
      const shots=[fx,...extra].filter(f=>f.hit);
      if(m.kind===3){
        p.warps--;
        const x=Math.round(fx.x);
        const high=this.ledges.some(l=>Math.abs(l.x-x)<=l.r&&Math.abs(l.y-fx.y)<60);
        const y=this.level(x,high);
        if(fx.hit&&x>=24&&x<=this.width-24&&
          !this.occupied(p,x,y)){
          p.x=x;p.high=y<this.floor(x);
        }
      }else if(m.kind===4){
        p.ramps--;
        if(fx.hit)this.ground=this.ground.map((h,i)=>{
          const x=i*4;
          if(this.seats.some(q=>q.hp&&Math.abs(q.x-x)<32))return h;
          const raise=Math.max(0,158-Math.abs(x-fx.x)*1.05);
          const shelf=this.ledges.find(l=>Math.abs(l.x-x)<=l.r);
          return raise?Math.min(h,Math.max(shelf?shelf.y+100:160,Math.round(h-raise))):h;
        });
      }else if(shots.length){
        const r=112*(weapon===2?(pow?1.65:1.22):1);
        for(const q of this.seats){
          if(!q.hp||(q!==p&&q.team===p.team))continue;
          const factor=shots.reduce((sum,f)=>sum+Math.max(0,1-Math.hypot(q.x-f.x,this.feet(q)-22-f.y)/r),0);
          if(!factor)continue;
          if(q.shield){q.shield=false;continue}
          const damage=Math.ceil(52*scale*factor*(pow?[1.7,.43,1.25]:[1,.38,.81])[weapon]);
          const lost=Math.min(q.hp,damage);
          q.hp-=lost;
          if(q!==p){
            damagedEnemy=true;
            q.rage=Math.min(200,q.rage+lost*2);
            if(weapon===1&&pow)q.slow=true;
          }
        }
        const radius=97*(weapon===1 ? .7 : weapon===2 ? (pow?1.65:1.2) : 1);
        for(const {x,y} of shots)this.cutLedges(x,y,radius);
        for(const {x,y} of shots)this.ground=this.ground.map((h,i)=>{
          const a=radius**2-(i*4-x)**2;
          return a>0?clamp(Math.round(y+Math.sqrt(a)),h,BEDROCK):h;
        });
      }
      return fx;
    };
    const fx:NonNullable<Island['fx']>=resolveWave();
    if(burst&&p.hp&&this.seats.some(q=>q.hp&&q.team!==p.team)){
      fx.mid={ground:this.ground,ledges:this.ledges,seats:this.seats.map(q=>({...q})),turn:this.turn};
      fx.second=resolveWave();
    }
    this.fx=fx;
    for(const q of this.seats){
      if(!rest&&q.pick===(damagedEnemy?1:2))q.stars++;
      q.pick=0;
    }
    this.supplies=this.supplies.filter(x=>{
      const q=this.seats.find(v=>v.hp&&!v.high&&Math.abs(v.x-x)<48);
      if(!q)return true;
      q.hp=Math.min(100,q.hp+28);q.charges=Math.min(2,q.charges+1);
      return false;
    });
    this.seq++;
    if(this.turn===this.seats.length-1||!this.seats.slice(this.turn+1).some(q=>q.hp)){
      this.round++;
    }
    if(new Set(this.seats.filter(q=>q.hp).map(q=>q.team)).size<2)this.phase='end';
    else do {this.turn=(this.turn+1)%this.seats.length}while(!this.seats[this.turn].hp);
    this.stamina=this.seats[this.turn].slow?105:210;
    this.wind=Math.floor(Math.random()*13)-6;
    const duration=(wave:Wave)=>Math.min(2400,wave.path.length*23)+650;
    this.ready=now+duration(fx)+(fx.second?duration(fx.second):0);
    this.deadline=this.ready+45000;
    return true;
  }
  auto(){
    const p=this.seats[this.turn];
    const targets=this.seats.filter(q=>q.team!==p.team&&q.hp);
    let best=Infinity,choice!:Move;
    const nearest=targets.sort((a,b)=>Math.abs(a.x-p.x)-Math.abs(b.x-p.x))[0];
    const advance=this.walk(Math.sign(nearest.x-p.x)*160)-p.x;
    for(let i=0;i<44;i++){
      const m={seq:this.seq,angle:Math.round(9+Math.random()*162),power:Math.round(30+Math.random()*70),kind:0,dx:i%2?advance:0,guard:!p.shield&&p.charges>0&&p.hp<80};
      const f=this.trace(m);
      const dist=Math.min(...targets.map(q=>Math.hypot(f.x-q.x,f.y-this.feet(q)+22)))+(f.hit?0:300)+Math.random()*42;
      if(dist<best){best=dist;choice=m}
    }
    // AI commits to an imperfect move. Resolution stays identical to human turns.
    choice.angle=clamp(choice.angle+Math.round((Math.random()-.5)*8),5,175);
    choice.power=clamp(choice.power+Math.round((Math.random()-.5)*12),15,100);
    const available=this.destination(choice).remaining;
    if(Math.random()<.4&&available>=65)choice.split=true;
    else if(Math.random()<.25&&available>=85)choice.burst=true;
    else if(available>=50&&Math.random()<.3)choice.boost=true;
    choice.pow=p.rage===200;
    return choice;
  }
}
