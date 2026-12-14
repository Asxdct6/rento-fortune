import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

function check(ok,reason) {
  if(!ok) throw Error(reason);
}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = name => name.normalize('NFKC')
  .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,'')
  .replace(/\s+/g,' ').trim().toLowerCase();

function validate({hall,poker}) {
  check(hall?.version===1 && poker?.v===1 && Array.isArray(poker.invites),'Unsupported file version');
  const subjects=new Set();
  for(const db of [hall,poker]){
    check(Array.isArray(db.users) && Array.isArray(db.sessions),'Invalid account file');
    const ids=new Set(), names=new Set();
    for(const row of db.users){
      const name=db===hall?row.username:row.name;
      check(typeof name==='string' && key(name) && !names.has(key(name)),'Invalid or repeated login in one store');
      check(typeof row.id==='string' && row.id && !ids.has(row.id) && Number.isSafeInteger(row.createdAt),'Invalid or repeated account ID');
      names.add(key(name));
      ids.add(row.id);
      if(db===hall){
        check(/^u_[a-f0-9]{12}$/.test(row.id) && /^[a-z0-9_]{3,20}$/.test(name) && ['active','pending','disabled'].includes(row.status)
          && ['user','admin'].includes(row.role),'Invalid hall account');
        check(/^[a-f0-9]{32}$/.test(row.salt) && /^[a-f0-9]{128}$/.test(row.passwordHash),'Invalid hall credential format');
      }else{
        check(typeof row.isAdmin==='boolean','Invalid poker role');
        if(row.hallSubject!==undefined){
          check(!row.shared && !row.isAdmin && row.passwordHash==='' && !subjects.has(row.hallSubject),'Unsafe or duplicate hall profile');
          subjects.add(row.hallSubject);
        }else{
          check(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/.test(row.passwordHash),'Unsupported poker credential format');
        }
      }
    }
  }
  const hallIds=new Set(hall.users.map(u=>u.id));
  for(const subject of subjects) check(hallIds.has(subject),'Unresolved poker profile owner');
}

function alias(original,source,limit,used) {
  for(let i=1;;i++){
    const suffix='_'+source+(i===1?'':'_'+i);
    check(suffix.length<limit,'Alias too long');
    const name=[...original].slice(0,limit-suffix.length).join('')+suffix;
    if(!used.has(key(name))) return name;
  }
}

function append(target,incoming,source,game,report) {
  const hall=game==='hall', field=hall?'username':'name';
  const byId=new Map(target.users.map(u=>[u.id,u]));
  const used=new Set(target.users.map(u=>key(u[field])));
  // Reserve distinct original logins before assigning suffixes.
  const reserved=new Set([...used,...incoming.users.map(u=>key(u[field]))]);
  const counts={before:target.users.length,added:0,existing:0,renamed:0,adminsAdded:0};
  for(const row of incoming.users){
    const old=byId.get(row.id);
    if(old){
      // Replaying an import must never restore old passwords or privileges.
      check(old.createdAt===row.createdAt && old.hallSubject===row.hallSubject &&
        old.passwordHash===row.passwordHash && old.salt===row.salt,
        'Conflicting account identity in '+game+' from '+source+'; manual reconciliation required');
      counts.existing++;
      continue;
    }
    const user=structuredClone(row);
    if(used.has(key(row[field]))){
      user[field]=alias(row[field],source,hall?20:16,reserved);
      report.aliases.push({source,game,id:row.id,from:row[field],to:user[field]});
      counts.renamed++;
    }
    if(user.role==='admin'||user.isAdmin) counts.adminsAdded++;
    target.users.push(user);
    used.add(key(user[field]));
    reserved.add(key(user[field]));
    byId.set(user.id,user);
    counts.added++;
  }
  return {...counts,total:target.users.length};
}

export function union(base,sources){
  validate(base);
  const merged=structuredClone(base);
  const report={sources:[],aliases:[]};
  const seen=new Set();
  for(const {source,data} of sources){
    check(/^[a-z][a-z0-9]{0,7}$/.test(source)&&!seen.has(source),'Use unique short lowercase source IDs');
    seen.add(source);
    validate(data);
    const hall=append(merged.hall,data.hall,source,'hall',report);
    const poker=append(merged.poker,data.poker,source,'poker',report);
    validate(merged);
    report.sources.push({source,hall,poker});
  }
  return {merged,report};
}

const files={hall:'accounts.json',poker:'users.json'};
function load(dir){
  return Object.fromEntries(Object.entries(files).map(([name,file])=>{
    const text=readFileSync(join(dir,file),'utf8');
    try{return [name,JSON.parse(text)]}catch{throw Error('Invalid JSON in '+file)}
  }));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [baseDir,...args]=process.argv.slice(2);
  const out=args.at(-1)?.startsWith('--out=')?args.pop().slice(6):null;
  check(baseDir && args.length && out!=='','Usage: node union.mjs BASE n2=DIR [n3=DIR...] [--out=NEW_DIR]');
  const base=load(baseDir);
  const inputs=args.map(arg=>{
    const pos=arg.indexOf('=');
    check(pos>0,'Expected source=DIR');
    return {source:arg.slice(0,pos),data:load(arg.slice(pos+1))};
  });
  const {merged,report}=union(base,inputs);
  if(out){
    mkdirSync(out,{mode:0o700});
    const save=(file,obj)=>writeFileSync(join(out,file),JSON.stringify(obj,null,2),{mode:0o600,flag:'wx'});
    for(const [name,file] of Object.entries(files)) save(file,merged[name]);
    save('report.json',{...report,baseDigest:digest(base),resultDigest:digest(merged)});
  }
  console.log(JSON.stringify(report.sources,null,2));
}
