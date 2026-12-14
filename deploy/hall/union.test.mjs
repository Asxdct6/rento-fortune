import test from 'node:test';
import assert from 'node:assert/strict';
import {union} from './union.mjs';
const uid=id=>'u_'+Buffer.from(id).toString('hex').padEnd(12,'0');
const hall=(id,username)=>({id:uid(id),username,displayName:'Player',salt:'a'.repeat(32),passwordHash:'b'.repeat(128),createdAt:7,role:'user',status:'active'});
const profile=(id,name,hallSubject)=>({id,name,hallSubject:uid(hallSubject),passwordHash:'',isAdmin:false,createdAt:8});
const db=(users=[],profiles=[])=>({hall:{version:1,users,sessions:[]},poker:{v:1,users:profiles,sessions:[],invites:[]}});
const merge=(a,b)=>union(a,[{source:'n3',data:b}]);
test('same login preserves both identities, rights, profiles and target sessions only',()=>{
  const a=db([hall('a','player')],[profile('p','Alice','a')]);
  a.hall.sessions.push({userId:'a'});
  const b=db([{...hall('b','player'),status:'disabled',role:'admin'},hall('c','player_n3')],[profile('q','ＡLICE','b')]);
  b.poker.sessions.push({userId:'q'});
  b.poker.invites.push({createdBy:'q'});
  b.hall.sessions.push({userId:'b'});
  const {merged,report}=merge(a,b);
  assert.deepEqual(merged.hall.users.map(u=>u.username),['player','player_n3_2','player_n3']);
  assert.equal(merged.hall.users[1].status,'disabled');
  assert.equal(merged.hall.users[1].role,'admin');
  assert.deepEqual(merged.poker.users[1],{...b.poker.users[0],name:'ＡLICE_n3'});
  assert.deepEqual(merged.hall.sessions,a.hall.sessions);
  assert.deepEqual(merged.poker.sessions,[]);
  assert.deepEqual(merged.poker.invites,[]);
  assert.equal(report.aliases.length,2);
  assert.equal(a.hall.users.length,1);
  assert.deepEqual(merge(merged,b).merged,merged);
});
test('same identity does not restore a previous administrative role or status',()=>{
 const u=hall('a','alice');
 const base=db([{...u,status:'disabled'}]);
 assert.deepEqual(merge(base,db([{...u,role:'admin'}])).merged,base);
});
test('ambiguous identities, duplicate or missing profile owners fail closed',()=>{
 const a=db([hall('a','alice')],[profile('p','Poker','a')]);
 assert.throws(()=>merge(a,db([{...hall('a','alice'),salt:'c'.repeat(32)}])),/identity/);
 assert.throws(()=>merge(a,db([],[profile('q','Poker','x')])),/Unresolved/);
 assert.throws(()=>merge(a,db([hall('a','alice')],[profile('q','Player','a')])),/duplicate/);
 assert.throws(()=>merge(a,db([hall('b','alice')],[{...profile('q','Player','b'),isAdmin:true}])),/Unsafe/);
});
test('multiple sources and long usernames remain importable',()=>{
 const long='z'.repeat(20);
 const {merged}=union(db([hall('a',long)]),['n2','n3','n4'].map(source=>({source,data:db([hall(source,long)])})));
 assert.equal(merged.hall.users.length,4);
 assert.ok(merged.hall.users.every(u=>u.username.length<=20));
});
