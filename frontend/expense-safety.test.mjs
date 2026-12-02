import assert from 'node:assert/strict';
import test from 'node:test';
import {createExpenseSync} from './expense-sync.mjs';
import {makeFinanceBackup} from './finance-backup.mjs';
import {makeExpenseRecovery,readExpenseRecovery,recoveryCandidates} from './expense-recovery.mjs';

const ownerId = 'isolated-owner';
const value = {date:'2026-12-01',amount:4930,category:'食費',note:'合成データ'};
const row = {id:'receipt',...value,version:1,deleted:false};
const pending = {id:row.id,operationId:'unsent',action:'update',version:1,value:{...value,amount:5300}};
const initial = {cursor:0,active:false,complete:false,records:{},pending:[],reviewed:{},migration:null};
const response = (cursor,records,hasMore=false)=>({ownerId,active:true,cursor,records,hasMore});

function harness(requestJson, start = initial) {
  let state = structuredClone(start), failNext = false, next = 0;
  const store = {
    read:async()=>structuredClone(state),
    change:async transform=>{
      if (failNext) { failNext = false; throw new Error('端末の保存容量不足'); }
      state = transform(structuredClone(state));
      return structuredClone(state);
    },
  };
  const open = () => createExpenseSync({ownerId,store,requestJson,makeId:()=>`op-${++next}`,getLegacy:()=>({})});
  return {open,store,fail:()=>{failNext=true;}};
}

test('partial first sync retains its cursor, stays provisional on failure and takes another device addition on resume',async()=>{
  const cursors = [];
  let failing = true;
  const {open} = harness(async path=>{
    const cursor = Number(path.split('=').at(-1));
    cursors.push(cursor);
    if (cursor===0) return response(1,[row],true);
    if (failing) throw new Error('simulated interrupted second page');
    return response(2,[{...row,id:'another-device',amount:400}]);
  });
  const a = open();
  await a.sync();
  assert.equal(a.status().status,'同期エラー');
  assert.equal(a.hasCompleteView(),false);
  assert.equal(a.canShowZero('2026-11'),false);
  assert.equal(a.visibleExpenses()[row.date][0].amount,4930);
  a.close();
  failing = false;
  const b = open();
  await b.sync();
  assert.deepEqual(cursors,[0,1,1]);
  assert.equal(b.hasCompleteView(),true);
  assert.deepEqual(b.visibleExpenses()[row.date].map(item=>item.amount),[4930,400]);
  b.close();
});

test('cursor rollback holds the snapshot and queued operations through restart, with no retry POST or reset',async()=>{
  const calls = [];
  const {open,store} = harness(async (path,options)=>{
    calls.push({path,options});
    throw Object.assign(new Error('rollback'),{status:409,data:{resetCursor:true}});
  },{...initial,cursor:8,active:true,complete:true,records:{[row.id]:row},pending:[pending]});
  const first = open();
  await first.sync();
  assert.match(first.status().failure,/後退/);
  assert.equal(first.hasCompleteView(),false);
  first.close();
  const second = open();
  await second.sync();
  assert.equal(calls.length,1);
  assert.equal(calls[0].options.method,'GET');
  assert.deepEqual((await store.read()).pending,[pending]);
  assert.equal((await store.read()).cursor,8);
  second.close();
});

test('same-origin tabs serialize edits over the durable version and aborted IndexedDB writes do not change either record',async()=>{
  const {open,store,fail} = harness(async()=>{throw new Error('unexpected network');},
    {...initial,active:true,complete:true,records:{[row.id]:row}});
  const a = open(), b = open();
  await Promise.all([a.load(),b.load()]);
  const edits = await Promise.allSettled([a.write(row.id,pending.value,1),b.write(row.id,{...value,amount:6200},1)]);
  assert.deepEqual(edits.map(item=>item.status),['fulfilled','rejected']);
  fail();
  await assert.rejects(a.write('new',value,0),/保存容量不足/);
  const saved = await store.read();
  assert.equal(saved.pending.length,1);
  assert.equal(saved.pending[0].value.amount,5300);
  assert.deepEqual(saved.records[row.id],row);
  a.close(); b.close();
});

test('recovery archives normalize private data, validate owner, versions and tombstones, and preserve every staged category',async()=>{
  const original = makeFinanceBackup(ownerId,{expenses:{[row.date]:[{...row,token:'SYNTHETIC_SECRET'}]},shifts:{},
    budget:{fixed:'',saving:''},incomeMode:'auto',manualIncome:'',hourly:''});
  const tombstone = {...row,deleted:true,version:3};
  const op = {id:'unconfirmed-import',operationId:'import-id',action:'import',version:0,value};
  const file = makeExpenseRecovery(ownerId,'backup',original,{archives:[{id:'legacy',value:original}],account:{
    ...initial,cursor:3,complete:true,records:{[row.id]:tombstone},
    pending:[{...pending,conflict:true}],reviewedConflicts:[{...pending,operationId:'archived'}],recovery:[],
    migration:{id:'job',operations:[op],outcomes:[],next:0,report:null},
  }});
  const json = JSON.stringify(file);
  assert.doesNotMatch(json,/SYNTHETIC_SECRET|token/);
  assert.deepEqual(readExpenseRecovery(json,ownerId),file);
  assert.throws(()=>readExpenseRecovery(json,'other'));
  assert.throws(()=>readExpenseRecovery(JSON.stringify({...file,records:[{...tombstone,deleted:'true'}]}),ownerId));
  assert.throws(()=>readExpenseRecovery(JSON.stringify({...file,pending:[{...pending,version:0}]}),ownerId));
  assert.throws(()=>readExpenseRecovery(JSON.stringify({...file,pending:[pending,pending]}),ownerId));
  const candidates = await recoveryCandidates(file);
  assert.equal(candidates.length,2);
  assert.equal(candidates.find(item=>item.id===row.id).blocked,true);
  assert.equal(file.resolved[0].operationId,'archived');
  assert.equal(file.archives[0].id,'legacy');
  const cached = {...row,id:'cache-only'};
  const withCache = {...file,records:[tombstone,cached]};
  const options = await recoveryCandidates(withCache,{cursor:1,records:[]});
  assert.match(options.find(op=>op.id===cached.id).operationId,/^cache-/);
  assert.equal(options.find(op=>op.id===cached.id).blocked,true);
  assert.equal(options.find(op=>op.id===row.id).minimumCursor,3);
});
