import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_APP_ORIGIN } from '../src/app-origin';
import migration1 from '../migrations/0001_shared_calendar.sql?raw';
import migration2 from '../migrations/0002_member_calendar_entries.sql?raw';
import migration3 from '../migrations/0003_auth_users.sql?raw';
import migration21 from '../migrations/0021_account_expenses.sql?raw';
import { applySQL } from './migration-helper';

let owner: Awaited<ReturnType<typeof createAccount>>;
let other: Awaited<ReturnType<typeof createAccount>>;
const value = {date:'2026-12-01',amount:4930,category:'食費',note:'合成データ'};

async function api(path:string, cookie = '', payload?:unknown, origin = PUBLIC_APP_ORIGIN) {
  const response = await SELF.fetch('https://example.com'+path,{
    method:payload === undefined ? 'GET' : 'POST',
    headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie},
    body:payload === undefined ? undefined : JSON.stringify(payload),
  });
  return {status:response.status, data:await response.json<any>(), headers:response.headers};
}
async function createAccount() {
  const response = await api('/api/auth/register','',{
    displayName:'Synthetic expense user',email:crypto.randomUUID()+'@example.invalid',
    password:'Synthetic-pw-1234',passwordConfirm:'Synthetic-pw-1234',
  });
  expect(response.status).toBe(200);
  const session = response.headers.get('set-cookie')!.split(';')[0];
  return {id:response.data.user.id as string,session};
}
const pull = (account = owner,cursor = 0) => api('/api/expenses/sync?cursor='+cursor,account.session);
const activate = (account = owner) => api('/api/expenses/activate',account.session,{ownerId:account.id,confirmed:true});
const batch = (operations:unknown[],account = owner) =>
  api('/api/expenses/operations',account.session,{ownerId:account.id,operations,importConfirmed:true});

beforeAll(async()=>{
  for (const source of [migration1,migration2,migration3]) await applySQL(env.DB,source);
  owner = await createAccount();
  other = await createAccount();
  const pre = await pull();
  expect(pre.status).toBe(500);
  expect(pre.headers.get('cache-control')).toBe('no-store');
  const budget = await api('/api/budget',owner.session,{income:10000,fixed:0,saving:0,spent:4930});
  expect(budget.data.remaining).toBe(5070);
  await applySQL(env.DB,migration21);
  expect((await api('/api/auth/me',owner.session)).data.user.id).toBe(owner.id);
  expect((await api('/api/budget',owner.session,{income:10000,fixed:0,saving:0,spent:4930})).data.remaining).toBe(5070);
});

describe('private expense sync on local D1',()=>{
  it('requires a session and explicit activation, rejects claimed owner and bad origin',async()=>{
    const guest = await api('/api/expenses/sync');
    expect(guest.status).toBe(401);
    expect(guest.headers.get('cache-control')).toBe('no-store');
    expect((await pull()).data).toEqual({ownerId:owner.id,active:false,records:[],cursor:0,hasMore:false});
    expect((await api('/api/expenses/activate',owner.session,{ownerId:owner.id,confirmed:false})).status).toBe(400);
    expect((await api('/api/expenses/activate',owner.session,{ownerId:other.id,confirmed:true})).status).toBe(403);
    expect((await api('/api/expenses/activate',owner.session,{ownerId:owner.id,confirmed:true},'https://example.invalid')).status).toBe(403);
  });

  it('imports once, retains distinct same-day same-price rows and scopes every delta',async()=>{
    expect((await activate()).status).toBe(200);
    const initial = {id:'legacy-4930',operationId:'import-1',action:'import',version:0,value};
    const first = await batch([initial]);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.data.outcomes[0]).toMatchObject({outcome:'applied',record:{amount:4930,version:1}});
    expect((await batch([initial])).data).toEqual(first.data);
    expect((await batch([{...initial,value:{...value,amount:5000}}])).data.outcomes[0].outcome).toBe('operation-id-conflict');
    expect((await batch([{...initial,operationId:'import-2'}])).data.outcomes[0].outcome).toBe('duplicate');
    expect((await batch([{...initial,id:'separate-4930',operationId:'import-3'}])).data.outcomes[0].outcome).toBe('applied');
    expect((await batch([{...initial,operationId:'import-4',value:{...value,amount:5000}}])).data.outcomes[0].outcome).toBe('conflict');
    const delta = (await pull()).data;
    expect(new Set(delta.records.map((row:any)=>row.id)).size).toBe(2);
    expect((await pull(owner,delta.cursor)).data.records).toEqual([]);
    expect((await pull(other)).data.records).toEqual([]);
    await activate(other);
    for (const action of ['update','delete']) {
      const response = await batch([{...initial,operationId:'outside-'+action,action,version:1}],other);
      expect(response.data.outcomes[0]).toMatchObject({outcome:'conflict',record:null});
    }
  });

  it('retains tombstones and rejects stale edits and re-imports',async()=>{
    await activate();
    const base = {id:'stale-row',operationId:'create-stale',action:'create',version:0,value};
    expect((await batch([base])).data.outcomes[0].outcome).toBe('applied');
    const future = { ...base, operationId:'future-version',action:'update',version:2,value:{...value,amount:9000} };
    const rejected = await batch([future]);
    expect(rejected.data.outcomes[0]).toMatchObject({outcome:'conflict',record:{version:1}});
    const first = { ...base, operationId:'edit-a',action:'update',version:1,value:{...value,amount:5000} };
    const concurrent = await Promise.all([batch([first]),batch([{...first,operationId:'edit-b',value:{...value,amount:6000}}])]);
    expect(concurrent.map(result=>result.data.outcomes[0].outcome).sort()).toEqual(['applied','conflict']);
    expect((await batch([future])).data).toEqual(rejected.data);
    const deletion = {...base,operationId:'delete-stale',action:'delete',version:2,value:null};
    expect((await batch([deletion])).data.outcomes[0]).toMatchObject({outcome:'applied',record:{deleted:true,version:3}});
    for (const action of ['import','create','update']) {
      const op = {...base,operationId:'after-delete-'+action,action,version:action==='update'?2:0};
      expect((await batch([op])).data.outcomes[0]).toMatchObject({outcome:'conflict',record:{deleted:true,version:3}});
    }
    expect((await pull()).data.records.at(-1)).toMatchObject({id:'stale-row',deleted:true,version:3});
    expect((await api('/api/wage',owner.session,{hourly:1000,hours:2})).data.wage).toBe(2000);
    expect((await pull()).data.records.at(-1).deleted).toBe(true);
    expect((await env.DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  });

  it('rejects malformed, oversized, excessive and duplicate operations before writing',async()=>{
    await activate();
    const base = {id:'invalid-rows',operationId:'invalid-op',action:'create',version:0,value};
    for (const overrides of [{date:'2026-02-30'},{amount:-1},{amount:1.2},{amount:1_000_000_001},{category:'unknown'},{note:'x'.repeat(81)}]) {
      expect((await batch([{...base,value:{...value,...overrides}}])).status).toBe(400);
    }
    expect((await batch([base,base])).status).toBe(400);
    expect((await batch(Array(21).fill(base))).status).toBe(400);
    expect((await batch([{...base,extra:'x'.repeat(33*1024)}])).status).toBe(413);
    expect((await pull()).data.records.some((row:any)=>row.id===base.id)).toBe(false);
  });

  it('commits and replays a full 20-operation batch, and rejects a cursor beyond the current history',async()=>{
    await activate();
    const operations = Array.from({length:20},(_,index)=>({
      id:'limit-'+index,operationId:'batch-limit-'+index,action:'import',version:0,
      value:{...value,note:'照'.repeat(80)},
    }));
    const first = await batch(operations);
    expect(first.status).toBe(200);
    expect(first.data.outcomes).toHaveLength(20);
    expect(first.data.outcomes.every((entry:{outcome:string})=>entry.outcome==='applied')).toBe(true);
    const current = (await pull()).data.cursor;
    expect((await batch(operations)).data).toEqual(first.data);
    expect((await pull(owner,current)).data.records).toEqual([]);
    expect(await pull(owner,current+1)).toMatchObject({status:409,data:{resetCursor:true}});
  });

  it('cascades user deletion to activation, expenses, receipts and the session without deleting another account',async()=>{
    const victim = await createAccount();
    await activate(victim);
    await activate(other);
    const first = {id:'delete-account-row',operationId:'create-account-row',action:'create',version:0,value};
    expect((await batch([first],victim)).data.outcomes[0].outcome).toBe('applied');
    expect((await batch([first],other)).data.outcomes[0].outcome).toBe('applied');
    await env.DB.prepare('DELETE FROM users WHERE id=?').bind(victim.id).run();
    const counts = await env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM expense_sync_users WHERE user_id=?1) activation,
      (SELECT COUNT(*) FROM account_expenses WHERE user_id=?1) expenses,
      (SELECT COUNT(*) FROM expense_sync_operations WHERE user_id=?1) operations`).bind(victim.id).first();
    expect(counts).toEqual({activation:0,expenses:0,operations:0});
    expect((await pull(victim)).status).toBe(401);
    expect((await pull(other)).data.records).toContainEqual(expect.objectContaining({id:first.id}));
    expect((await env.DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  });
});
